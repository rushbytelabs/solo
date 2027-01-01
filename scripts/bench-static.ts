/**
 * SOLO — static-delivery benchmark & contract check.
 *
 *   npx tsx scripts/bench-static.ts [--dist <dir>]
 *
 * Boots the real HTTP layer (server/http.ts) on an ephemeral loopback port
 * with a stub RoomService, points it at a built web directory (default
 * dist/web), then for every asset referenced by index.html measures raw vs
 * gzip vs Brotli bytes and verifies:
 *   - content-encoding + Vary + Content-Length are consistent
 *   - decoded gzip / br bodies are byte-identical to the identity body
 *   - strong ETag + If-None-Match → 304 with an empty body
 *   - q=0 and missing Accept-Encoding fall back to identity
 *   - HEAD returns the headers without a body
 *   - path traversal is refused and oversized command bodies return 413 JSON
 */
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { createHttp } from "../server/http.ts";
import type { RoomService } from "../server/service.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function argValue(flag: string): string | null {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : null;
}

const distDir = path.resolve(argValue("--dist") ?? path.join(ROOT, "dist", "web"));
if (!existsSync(path.join(distDir, "index.html"))) {
  console.error(`bench-static: no index.html in ${distDir} — run "npm run build" first.`);
  process.exit(1);
}

// Minimal RoomService stub: the HTTP layer only touches room.state, room.setSink and command().
const state = {
  running: false,
  mock: true,
  error: null,
  task: null,
  agent: {
    status: "idle",
    model: { id: "deepseek-v4.1-flash-free", providerID: "opencode", name: "SOLO-1", variant: "max" },
    tokens: { input: 0, output: 0 },
    cost: 0,
  },
  feed: [],
  workspace: { directory: "(bench)", branch: null, files: [] },
};
const service = {
  mock: true,
  room: { state, setSink: () => {} },
  command: async () => ({ ok: true }),
  dispose: () => {},
} as unknown as RoomService;

const handle = createHttp(service, { port: 0, staticDir: distDir });
await new Promise<void>((resolve) => handle.server.listen(0, "127.0.0.1", () => resolve()));
handle.server.keepAliveTimeout = 65_000;
const address = handle.server.address();
if (!address || typeof address === "string") throw new Error("no port");
const BASE = `http://127.0.0.1:${address.port}`;

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  ms: number;
}

function request(urlPath: string, opts: { method?: string; headers?: Record<string, string>; body?: Buffer | string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const started = process.hrtime.bigint();
    const req = http.request(
      {
        host: "127.0.0.1",
        port: address.port,
        path: urlPath,
        method: opts.method ?? "GET",
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
            ms: Number(process.hrtime.bigint() - started) / 1e6,
          });
        });
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

let passed = 0;
let failed = 0;
function check(ok: boolean, label: string, detail = ""): void {
  if (ok) {
    passed++;
    console.log(`  ok    ${label}`);
  } else {
    failed++;
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

async function timed(urlPath: string, headers: Record<string, string>, runs = 15): Promise<Reply> {
  let last: Reply | null = null;
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    last = await request(urlPath, { headers });
    times.push(last.ms);
  }
  last!.ms = median(times);
  return last!;
}

const kib = (n: number) => `${(n / 1024).toFixed(1)} KiB`;

try {
  // Discover the built assets from index.html (arrives gzip/br-decoded transparently below).
  const page = await request("/", { headers: { "accept-encoding": "identity" } });
  check(page.status === 200, "GET / → 200");
  const html = page.body.toString("utf8");
  const urls = ["/"];
  for (const m of html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)) urls.push(m[1]);
  check(urls.length >= 2, `discovered ${urls.length - 1} hashed assets in index.html`, urls.join(", "));

  console.log(`\nDist: ${distDir}\nPort: ${address.port}\n`);
  console.log(
    ["asset".padEnd(34), "raw".padStart(11), "gzip".padStart(11), "br".padStart(11), "br saved".padStart(9), "p50 br".padStart(8)].join(" "),
  );

  for (const url of urls) {
    const label = url.length > 34 ? `${url.slice(0, 13)}…${url.slice(-18)}` : url;
    const identity = await timed(url, { "accept-encoding": "identity" });
    const gzip = await timed(url, { "accept-encoding": "gzip" });
    const br = await timed(url, { "accept-encoding": "br, gzip" });
    console.log(
      [
        label.padEnd(34),
        kib(identity.body.length).padStart(11),
        kib(gzip.body.length).padStart(11),
        kib(br.body.length).padStart(11),
        `${(100 - (100 * br.body.length) / identity.body.length).toFixed(1)}%`.padStart(9),
        `${br.ms.toFixed(1)}ms`.padStart(8),
      ].join(" "),
    );

    check(identity.status === 200 && !identity.headers["content-encoding"], `${url} identity → 200 with no content-coding`);
    check(identity.headers.vary === "Accept-Encoding", `${url} sends Vary: Accept-Encoding`);
    check(typeof identity.headers.etag === "string" && identity.headers.etag.startsWith('"'), `${url} has a strong ETag`);

    check(gzip.status === 200 && gzip.headers["content-encoding"] === "gzip", `${url} gzip → content-encoding: gzip`);
    check(Number(gzip.headers["content-length"]) === gzip.body.length, `${url} gzip Content-Length matches body`);
    check(gunzipSync(gzip.body).equals(identity.body), `${url} gzip body decodes to identity bytes`);

    check(br.status === 200 && br.headers["content-encoding"] === "br", `${url} br → content-encoding: br`);
    check(Number(br.headers["content-length"]) === br.body.length, `${url} br Content-Length matches body`);
    check(brotliDecompressSync(br.body).equals(identity.body), `${url} br body decodes to identity bytes`);
    check(br.body.length < identity.body.length, `${url} br is smaller than raw`);

    // Conditional request: the ETag of the br representation must revalidate to 304.
    const revalidated = await request(url, { headers: { "accept-encoding": "br, gzip", "if-none-match": String(br.headers.etag) } });
    check(revalidated.status === 304 && revalidated.body.length === 0, `${url} If-None-Match → 304 with empty body`, `status ${revalidated.status}`);
    check(revalidated.headers.etag === br.headers.etag, `${url} 304 repeats the ETag`);

    // A body-language fallback: q=0 refuses a coding, unknown codings are ignored.
    const refused = await request(url, { headers: { "accept-encoding": "br;q=0, gzip;q=0" } });
    check(refused.status === 200 && !refused.headers["content-encoding"] && refused.body.equals(identity.body), `${url} q=0 fallback → identity`);
    const star = await request(url, { headers: { "accept-encoding": "*" } });
    check(star.status === 200 && star.headers["content-encoding"] === "br", `${url} Accept-Encoding: * → br`);

    const head = await request(url, { method: "HEAD", headers: { "accept-encoding": "br, gzip" } });
    check(
      head.status === 200 && head.body.length === 0 && Number(head.headers["content-length"]) === br.body.length,
      `${url} HEAD → br headers, empty body`,
    );

    if (url.startsWith("/assets/")) {
      check(identity.headers["cache-control"] === "public, max-age=31536000, immutable", `${url} fingerprinted asset is immutable`);
    } else {
      check(identity.headers["cache-control"] === "no-cache", `${url} HTML revalidates (no-cache)`);
      check(String(identity.headers["content-security-policy"] ?? "").includes("default-src 'self'"), `${url} keeps the CSP header`);
    }
  }

  // SPA fallback + traversal + body limit.
  const spa = await request("/some/route", { headers: { "accept-encoding": "identity" } });
  check(spa.status === 200 && spa.body.toString("utf8").includes('<div id="root">'), "extension-less SPA route falls back to index.html");
  const assetsRoute = await request("/assets/route", { headers: { "accept-encoding": "identity" } });
  check(
    assetsRoute.status === 200 && assetsRoute.headers["cache-control"] === "no-cache",
    "SPA fallback served under /assets/ is not cached as immutable",
    `cache-control: ${assetsRoute.headers["cache-control"]}`,
  );
  const missing = await request("/assets/nope.js");
  check(missing.status === 404, "missing asset → 404");
  const traversal = await request("/..%2f..%2fpackage.json");
  check(traversal.status === 403 || traversal.status === 404, `path traversal blocked (status ${traversal.status})`);
  const huge = await request("/api/command", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "start", task: "x".repeat(300 * 1024) }),
  });
  const hugeJson = (() => {
    try {
      return JSON.parse(huge.body.toString("utf8")) as { ok?: boolean };
    } catch {
      return {};
    }
  })();
  check(huge.status === 413 && hugeJson.ok === false, "oversized command body → 413 JSON", `status ${huge.status}`);
} catch (err) {
  failed++;
  console.log(`  FAIL  exception: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
} finally {
  await handle.close();
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
