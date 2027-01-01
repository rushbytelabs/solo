/**
 * Same-server reverse proxy for the web build's embedded browser.
 *
 * Pages that refuse framing (X-Frame-Options / CSP frame-ancestors) cannot be
 * shown in an iframe directly. The pane routes those pages through here
 * instead: HTML/CSS are rewritten so every request stays under
 * `/api/infra/browser/proxy/<token>/<scheme>/<host>/…`, a tiny runtime shim is
 * injected for click/fetch/history interception and parent reporting, and the
 * page loads inside a sandboxed iframe.
 *
 * The per-process token keeps this from acting as an open proxy for any other
 * website that can reach the loopback server.
 */
import { randomBytes } from "node:crypto";
import type http from "node:http";

const PROXY_PATH_ROOT = "/api/infra/browser/proxy/";
const PREFIX = PROXY_PATH_ROOT;
const TOKEN = randomBytes(16).toString("hex");
const UPSTREAM_TIMEOUT_MS = 25_000;
const MAX_BODY_BYTES = 32 * 1024 * 1024;

export function browserProxyToken(): string {
  return TOKEN;
}

/** Raw request pathname (query stripped) belongs to the proxy route. */
export function isProxyRequestPath(rawUrl: string): boolean {
  const q = rawUrl.indexOf("?");
  const path = q >= 0 ? rawUrl.slice(0, q) : rawUrl;
  return path.startsWith(PREFIX);
}

/* ── cookie jar (per upstream host, server-side) ─────────────────────── */

const jars = new Map<string, Map<string, string>>();

function jarFor(host: string): Map<string, string> {
  let jar = jars.get(host);
  if (!jar) {
    jar = new Map();
    jars.set(host, jar);
  }
  return jar;
}

function cookieHeader(host: string): string {
  const jar = jars.get(host);
  if (!jar || jar.size === 0) return "";
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

function storeCookies(host: string, lines: string[]): void {
  const jar = jarFor(host);
  for (const line of lines) {
    const first = line.split(";")[0];
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    if (!name) continue;
    const lower = line.toLowerCase();
    const dead = /max-age\s*=\s*0\b/.test(lower) || /max-age\s*=\s*-/.test(lower) || /expires\s*=\s*thu, 01 jan 1970/.test(lower);
    if (dead || value === "") jar.delete(name);
    else jar.set(name, value);
  }
}

/* ── URL mapping ─────────────────────────────────────────────────────── */

function proxyPrefixFor(url: URL): string {
  const scheme = url.protocol === "http:" ? "http" : "https";
  return `${PREFIX}${TOKEN}/${scheme}/${url.host}`;
}

function proxyPathFor(url: URL): string {
  const path = url.pathname && url.pathname.startsWith("/") ? url.pathname : `/${url.pathname}`;
  return `${proxyPrefixFor(url)}${path}${url.search}${url.hash}`;
}

/* ── HTML / CSS rewriting ────────────────────────────────────────────── */

function isIgnorableUrl(value: string): boolean {
  const s = value.trim();
  return !s || s.startsWith("#") || /^(javascript|data|blob|about|mailto|tel):/i.test(s);
}

function mapResourceUrl(raw: string, base: URL): string {
  if (isIgnorableUrl(raw)) return raw;
  const s = raw.trim();
  if (s.startsWith(PROXY_PATH_ROOT)) return raw;
  try {
    const u = new URL(s, base);
    if (u.protocol !== "http:" && u.protocol !== "https:") return raw;
    return u.origin === base.origin ? proxyPathFor(u) : u.href;
  } catch {
    return raw;
  }
}

function mapNavUrl(raw: string, base: URL): string {
  if (isIgnorableUrl(raw)) return raw;
  const s = raw.trim();
  if (s.startsWith(PROXY_PATH_ROOT)) return raw;
  try {
    const u = new URL(s, base);
    if (u.protocol !== "http:" && u.protocol !== "https:") return raw;
    return proxyPathFor(u);
  } catch {
    return raw;
  }
}

function rewriteCss(css: string, base: URL): string {
  return css
    .replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi, (m, quote: string, url: string) => {
      const mapped = mapResourceUrl(url, base);
      return mapped === url ? m : `url(${quote}${mapped}${quote})`;
    })
    .replace(/@import\s+(['"])(.*?)\1/gi, (m, quote: string, url: string) => {
      const mapped = mapResourceUrl(url, base);
      return mapped === url ? m : `@import ${quote}${mapped}${quote}`;
    });
}

function rewriteSrcset(value: string, base: URL): string {
  return value
    .split(",")
    .map((candidate) => {
      const trimmed = candidate.trim();
      if (!trimmed) return trimmed;
      const sp = trimmed.search(/\s/);
      if (sp < 0) return mapResourceUrl(trimmed, base);
      return `${mapResourceUrl(trimmed.slice(0, sp), base)}${trimmed.slice(sp)}`;
    })
    .join(", ");
}

const RESOURCE_ATTRS = new Set(["src", "poster", "data", "data-src", "data-lazy-src"]);
const NAV_ATTRS = new Set(["href", "action", "formaction"]);

function rewriteTag(tag: string, base: URL): string {
  return tag.replace(
    /(\s)([a-zA-Z_:][-a-zA-Z0-9_:.]*)(\s*=\s*)("([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g,
    (whole, ws: string, rawName: string, eq: string, _q: string, dq?: string, sq?: string, bare?: string) => {
      const name = rawName.toLowerCase();
      const value = dq ?? sq ?? bare ?? "";
      if (name === "integrity") return "";
      if (name === "style") return `${ws}${rawName}${eq}"${rewriteCss(value, base).replace(/"/g, "&quot;")}"`;
      if (name === "srcset") return `${ws}${rawName}${eq}"${rewriteSrcset(value, base).replace(/"/g, "&quot;")}"`;
      if (RESOURCE_ATTRS.has(name)) {
        const mapped = mapResourceUrl(value, base);
        return mapped === value ? whole : `${ws}${rawName}${eq}"${mapped}"`;
      }
      if (NAV_ATTRS.has(name)) {
        const mapped = mapNavUrl(value, base);
        return mapped === value ? whole : `${ws}${rawName}${eq}"${mapped}"`;
      }
      return whole;
    },
  );
}

/** Find the end of a tag starting at `start` (`<`), honouring quoted attrs. */
function tagEnd(html: string, start: number): number {
  let quote = "";
  for (let i = start + 1; i < html.length; i += 1) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

function injectHead(html: string, snippet: string): string {
  const headOpen = /<head\b[^>]*>/i.exec(html);
  if (headOpen && headOpen.index !== undefined) {
    const at = headOpen.index + headOpen[0].length;
    return html.slice(0, at) + snippet + html.slice(at);
  }
  const htmlOpen = /<html\b[^>]*>/i.exec(html);
  if (htmlOpen && htmlOpen.index !== undefined) {
    const at = htmlOpen.index + htmlOpen[0].length;
    return html.slice(0, at) + `<head>${snippet}</head>` + html.slice(at);
  }
  return snippet + html;
}

function rewriteHtml(html: string, targetUrl: string): string {
  const base = new URL(targetUrl);
  let out = "";
  let i = 0;
  const len = html.length;

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt < 0) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, lt);

    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      const stop = end < 0 ? len : end + 3;
      out += html.slice(lt, stop);
      i = stop;
      continue;
    }

    const end = tagEnd(html, lt);
    if (end < 0) {
      out += html.slice(lt);
      break;
    }
    const tag = html.slice(lt, end + 1);
    const m = /^<\s*([a-zA-Z][\w:-]*)/.exec(tag);
    if (!m) {
      out += tag;
      i = end + 1;
      continue;
    }
    const name = m[1].toLowerCase();

    if (name === "meta" && /http-equiv\s*=\s*["']?\s*content-security-policy/i.test(tag)) {
      i = end + 1;
      continue;
    }
    if (name === "base") {
      i = end + 1;
      continue;
    }
    if (name === "script" || name === "style") {
      const selfClosing = /\/\s*>$/.test(tag);
      if (!selfClosing) {
        const closeRe = new RegExp(`</${name}\\s*>`, "i");
        const rest = html.slice(end + 1);
        const close = closeRe.exec(rest);
        if (close && close.index !== undefined) {
          const body = rest.slice(0, close.index);
          const rebuilt = rewriteTag(tag, base);
          if (name === "style") {
            out += rebuilt + rewriteCss(body, base) + rest.slice(close.index, close.index + close[0].length);
          } else {
            out += rebuilt + body + rest.slice(close.index, close.index + close[0].length);
          }
          i = end + 1 + close.index + close[0].length;
          continue;
        }
      }
    }

    out += rewriteTag(tag, base);
    i = end + 1;
  }

  return injectHead(out, `<script>${buildShim(base)}</script>`);
}

/* ── Runtime shim injected into proxied pages ────────────────────────── */

function buildShim(base: URL): string {
  const config = JSON.stringify({
    root: `${PROXY_PATH_ROOT}${TOKEN}/`,
    prefix: proxyPrefixFor(base),
    origin: base.origin,
  });
  return `(function(){
var C=${config};
var ROOT=C.root, PREFIX=C.prefix, ORIGIN=C.origin;
var DOC=Math.random().toString(36).slice(2)+Date.now().toString(36);
function isProxyUrl(s){return s.indexOf(ROOT)===0||s.indexOf('/api/infra/browser/proxy/')===0||/^https?:\\/\\/[^/]+\\/api\\/infra\\/browser\\/proxy\\//i.test(s);}
function originPath(u){var s=u.protocol==='http:'?'http':'https';return ROOT+s+'/'+u.host+u.pathname+u.search+u.hash;}
function targetCurrent(){var p=location.pathname;if(p.indexOf(PREFIX)===0){var rest=p.slice(PREFIX.length)||'/';return ORIGIN+rest+location.search+location.hash;}return ORIGIN+'/';}
function navUrl(raw){try{var s=String(raw);if(!s||s[0]==='#'||/^(javascript|data|blob|about|mailto|tel):/i.test(s))return raw;if(isProxyUrl(s))return raw;var u=new URL(s,targetCurrent());if(u.protocol!=='http:'&&u.protocol!=='https:')return raw;return originPath(u);}catch(e){return raw;}}
function apiUrl(raw){try{var s=String(raw);if(!s||/^(data|blob):/i.test(s))return raw;if(isProxyUrl(s))return raw;var u=new URL(s,targetCurrent());return u.origin===ORIGIN?originPath(u):raw;}catch(e){return raw;}}
try{var _fetch=window.fetch;if(_fetch){window.fetch=function(input,init){try{if(typeof input==='string'||input instanceof URL){input=apiUrl(String(input));}else if(typeof Request!=='undefined'&&input instanceof Request){var mapped=apiUrl(input.url);if(mapped!==input.url)input=new Request(mapped,input);}}catch(e){}return _fetch.call(this,input,init);};}}catch(e){}
try{var _open=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(){var a=[].slice.call(arguments);if(a.length>1){a[1]=apiUrl(a[1]);}return _open.apply(this,a);};}catch(e){}
try{var _beacon=navigator.sendBeacon&&navigator.sendBeacon.bind(navigator);if(_beacon){navigator.sendBeacon=function(u,d){return _beacon(apiUrl(u),d);};}}catch(e){}
try{var _es=window.EventSource;if(_es){window.EventSource=function(u,c){return new _es(apiUrl(u),c);};window.EventSource.prototype=_es.prototype;}}catch(e){}
try{['pushState','replaceState'].forEach(function(k){var o=history[k];if(!o)return;history[k]=function(state,title,url){if(arguments.length>2&&url!=null){try{arguments[2]=navUrl(url);}catch(e){}}var r=o.apply(this,arguments);scheduleReport();return r;};});}catch(e){}
try{var _wo=window.open;if(_wo){window.open=function(u){return _wo.call(window,u==null?u:navUrl(u));};}}catch(e){}
try{document.addEventListener('click',function(e){if(e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;var t=e.target;var a=t&&t.closest?t.closest('a[href]'):null;if(!a)return;var raw=a.getAttribute('href');if(!raw||raw[0]==='#')return;var mapped=navUrl(raw);if(mapped!==raw){e.preventDefault();location.href=mapped;}},true);}catch(e){}
try{document.addEventListener('submit',function(e){var f=e.target;if(!f||!f.getAttribute)return;var raw=f.getAttribute('action');if(!raw)return;var mapped=navUrl(raw);if(mapped!==raw)f.setAttribute('action',mapped);},true);}catch(e){}
try{var _ls=window.localStorage;_ls.getItem('__solo');}catch(e){try{var mk=function(){var m={};return{getItem:function(k){return Object.prototype.hasOwnProperty.call(m,String(k))?m[String(k)]:null;},setItem:function(k,v){m[String(k)]=String(v);},removeItem:function(k){delete m[String(k)];},clear:function(){m={};},key:function(i){return Object.keys(m)[i]||null;},get length(){return Object.keys(m).length;}};};Object.defineProperty(window,'localStorage',{value:mk(),configurable:true});Object.defineProperty(window,'sessionStorage',{value:mk(),configurable:true});}catch(e2){}}
try{if(!document.cookie){} }catch(e){try{var _ck={};Object.defineProperty(document,'cookie',{configurable:true,get:function(){return Object.keys(_ck).map(function(k){return k+'='+_ck[k];}).join('; ');},set:function(v){var p=String(v).split(';')[0];var i=p.indexOf('=');if(i>0){_ck[p.slice(0,i).trim()]=p.slice(i+1).trim();}}});}catch(e2){}}
var _last='';
var _alive=true;
function report(){try{if(!_alive)return;var k=targetCurrent()+'\\n'+document.title;if(k!==_last){_last=k;parent.postMessage({__soloBrowser:1,id:DOC,url:targetCurrent(),title:document.title||''},'*');}}catch(e){}}
function scheduleReport(){setTimeout(report,0);setTimeout(report,120);}
window.addEventListener('pagehide',function(){_alive=false;});window.addEventListener('beforeunload',function(){_alive=false;});
document.addEventListener('DOMContentLoaded',report);window.addEventListener('load',report);window.addEventListener('popstate',scheduleReport);window.addEventListener('hashchange',scheduleReport);
setInterval(report,600);report();
})();`;
}

/* ── Error page ──────────────────────────────────────────────────────── */

function errorPage(message: string, targetUrl: string): string {
  const safeMsg = JSON.stringify(message);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Page not available</title>
<style>html,body{margin:0;height:100%;background:#141517;color:#d6d7da;font:13px/1.5 system-ui,sans-serif}body{display:grid;place-items:center}</style>
</head><body><div>${message.replace(/[<>&]/g, "")}</div>
<script>try{parent.postMessage({__soloBrowser:1,error:${safeMsg},url:${JSON.stringify(targetUrl)}},'*');}catch(e){}</script>
</body></html>`;
}

/* ── Handler ─────────────────────────────────────────────────────────── */

function readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function copyCors(res: http.ServerResponse): void {
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  res.setHeader("access-control-allow-headers", "content-type, accept, x-requested-with, range");
  res.setHeader("access-control-expose-headers", "content-type, content-range");
}

export async function handleBrowserProxy(req: http.IncomingMessage, res: http.ServerResponse, rawUrl: string): Promise<void> {
  const qi = rawUrl.indexOf("?");
  const rawPath = qi >= 0 ? rawUrl.slice(0, qi) : rawUrl;
  const rawSearch = qi >= 0 ? rawUrl.slice(qi) : "";
  const rest = rawPath.slice(PREFIX.length);
  const parts = rest.split("/");
  const token = parts[0] ?? "";
  const scheme = parts[1] ?? "";
  const host = parts[2] ?? "";
  const pathPart = parts.length > 3 ? `/${parts.slice(3).join("/")}` : "/";

  if (token !== TOKEN) {
    res.writeHead(403, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify({ ok: false, error: "Forbidden" }));
    return;
  }

  if (req.method === "OPTIONS") {
    copyCors(res);
    res.writeHead(204, { "cache-control": "no-store" });
    res.end();
    return;
  }

  const method = (req.method ?? "GET").toUpperCase();

  if (scheme !== "http" && scheme !== "https") {
    res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
    res.end("Unsupported scheme");
    return;
  }

  let target: URL;
  try {
    target = new URL(`${scheme}://${decodeURIComponent(host)}${pathPart}${rawSearch}`);
  } catch {
    res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
    res.end("Bad target URL");
    return;
  }
  if (!target.hostname) {
    res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
    res.end("Bad target host");
    return;
  }

  const headers: Record<string, string> = {
    "user-agent": String(req.headers["user-agent"] ?? "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 SOLO-Browser"),
    accept: String(req.headers["accept"] ?? "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"),
    "accept-language": String(req.headers["accept-language"] ?? "en-US,en;q=0.9"),
  };
  if (req.headers["content-type"]) headers["content-type"] = String(req.headers["content-type"]);
  if (req.headers["range"]) headers.range = String(req.headers["range"]);
  if (req.headers["x-requested-with"]) headers["x-requested-with"] = String(req.headers["x-requested-with"]);
  const cookies = cookieHeader(target.host);
  if (cookies) headers.cookie = cookies;

  // Requests coming from the proxy page itself carry the proxy origin; give
  // the upstream the origin it expects.
  const inOrigin = req.headers.origin;
  if (typeof inOrigin === "string" && inOrigin && inOrigin !== "null" && inOrigin !== target.origin) {
    if (inOrigin === "null" || inOrigin === `http://${req.headers.host}` || inOrigin === `https://${req.headers.host}`) {
      if (method !== "GET" && method !== "HEAD") headers.origin = target.origin;
    }
  }
  if (req.headers.referer) {
    const ref = String(req.headers.referer);
    const idx = ref.indexOf(PREFIX);
    if (idx >= 0) {
      const sub = ref.slice(idx + PREFIX.length).split("/");
      if (sub.length >= 3 && sub[0] === TOKEN && (sub[1] === "http" || sub[1] === "https")) {
        headers.referer = `${sub[1]}://${sub.slice(2).join("/")}`;
      }
    }
  }

  let body: Buffer | undefined;
  if (method !== "GET" && method !== "HEAD") {
    try {
      body = await readRequestBody(req);
    } catch (err) {
      res.writeHead(413, { "content-type": "text/plain; charset=utf-8" });
      res.end(err instanceof Error ? err.message : "Request failed");
      return;
    }
  }

  let upstream: Response;
  try {
    upstream = await fetch(target.href, {
      method,
      headers,
      body: body && body.length > 0 ? new Uint8Array(body) : undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      // Node fetch requires duplex for streamed bodies; Buffer is fine.
    });
  } catch (err) {
    const msg = err instanceof Error && /timeout|aborted/i.test(err.name + " " + err.message) ? "The site took too long to respond." : "Couldn't reach this site.";
    const page = Buffer.from(errorPage(msg, target.href), "utf8");
    copyCors(res);
    res.writeHead(502, {
      "content-type": "text/html; charset=utf-8",
      "content-length": String(page.length),
      "cache-control": "no-store",
    });
    res.end(method === "HEAD" ? undefined : page);
    return;
  }

  const setCookies = extractSetCookies(upstream.headers);
  if (setCookies.length) storeCookies(target.host, setCookies);

  // Redirects: point the browser back through the proxy.
  if (upstream.status >= 300 && upstream.status < 400 && upstream.headers.get("location")) {
    let location = upstream.headers.get("location") ?? "";
    try {
      const resolved = new URL(location, target);
      if (resolved.protocol === "http:" || resolved.protocol === "https:") {
        location = proxyPathFor(resolved);
      }
    } catch {
      /* keep the raw location */
    }
    copyCors(res);
    res.writeHead(upstream.status, {
      location,
      "cache-control": "no-store",
      "content-type": "text/plain; charset=utf-8",
    });
    res.end();
    return;
  }

  const contentType = upstream.headers.get("content-type") ?? "application/octet-stream";
  const lowerType = contentType.toLowerCase();
  const isHtml = lowerType.includes("text/html") || lowerType.includes("application/xhtml+xml");
  const isCss = lowerType.includes("text/css");

  if (!isHtml && !isCss) {
    let buf: Buffer;
    try {
      buf = Buffer.from(await upstream.arrayBuffer());
    } catch {
      buf = Buffer.alloc(0);
    }
    const outHeaders: Record<string, string | number> = {
      "content-type": contentType,
      "content-length": buf.length,
      "cache-control": "no-store",
    };
    const contentRange = upstream.headers.get("content-range");
    if (contentRange) outHeaders["content-range"] = contentRange;
    copyCors(res);
    res.writeHead(upstream.status, outHeaders);
    res.end(method === "HEAD" ? undefined : buf);
    return;
  }

  let text: string;
  try {
    const buf = Buffer.from(await upstream.arrayBuffer());
    text = buf.toString("utf8");
  } catch {
    text = "";
  }
  const finalUrl = upstream.url || target.href;
  let rewritten: string;
  if (isCss) {
    rewritten = rewriteCss(text, new URL(finalUrl));
  } else {
    rewritten = rewriteHtml(text, finalUrl);
  }
  const out = Buffer.from(rewritten, "utf8");
  copyCors(res);
  res.writeHead(upstream.status, {
    "content-type": isHtml ? "text/html; charset=utf-8" : "text/css; charset=utf-8",
    "content-length": out.length,
    "cache-control": "no-store",
  });
  res.end(method === "HEAD" ? undefined : out);
}

function extractSetCookies(headers: Headers): string[] {
  const anyHeaders = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof anyHeaders.getSetCookie === "function") return anyHeaders.getSetCookie();
  const raw = headers.get("set-cookie");
  if (!raw) return [];
  return raw.split(/,(?=[^;,]+=)/);
}
