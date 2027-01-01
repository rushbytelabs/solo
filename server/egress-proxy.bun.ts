/**
 * SOLO egress proxy sidecar — runs under Bun.
 *
 * Loaded by server/egress.ts (Node) because SOLO's main process cannot make
 * the upstream provider accept its requests: the free model's gateway wants
 * a genuine opencode request from a fresh egress, and Bun's fetch (unlike
 * Node's) is accepted by the upstream. This sidecar:
 *
 *   - listens on 127.0.0.1:<port> as an OpenAI-compatible /v1 proxy
 *   - forwards via the active route: Cloudflare WARP (SOCKS -> local HTTP
 *     CONNECT bridge, because Bun proxies over HTTP) or direct
 *   - on 429 asks the core to rotate: `warp-cli tunnel rotate-keys` until the
 *     public IP changes, with a reconnect fallback and direct fallback
 *   - persists rotation state next to SOLO's runtime state
 *
 * Usage: bun egress-proxy.bun.ts --port <port> --state <file> [--upstream <url>]
 * Env: SOLO_WARP_SOCKS (default socks5://127.0.0.1:40000), SOLO_DIRECT_PROXY,
 *      SOLO_TRACE_URL, WARP_CLI_PATH
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import {
  EGRESS_DEFAULTS,
  EgressProxy,
  ipKey,
  type EgressRequestInit,
  type EgressRotation,
  type EgressRoute,
} from "./egress-core.ts";

interface BunServer {
  port: number;
  stop(closeActiveConnections?: boolean): void;
}
interface BunRuntime {
  serve(options: {
    hostname?: string;
    port?: number;
    idleTimeout?: number;
    fetch(request: Request): Response | Promise<Response>;
    error?(error: Error): Response;
  }): BunServer;
  version: string;
}
declare const Bun: BunRuntime;

type FetchOpts = RequestInit & { proxy?: string; decompress?: boolean };
const bunFetch = fetch as unknown as (input: string, init?: FetchOpts) => Promise<Response>;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ── args / config ────────────────────────────────────────────────────────
function argValue(argv: string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
}

const argv = process.argv.slice(2);
const PORT = Number(argValue(argv, "--port")) || 0;
if (!PORT) {
  console.error("[egress] missing --port");
  process.exit(2);
}
const STATE_FILE = argValue(argv, "--state") || path.join(process.cwd(), ".solo", "egress-state.json");
const UPSTREAM = argValue(argv, "--upstream") || EGRESS_DEFAULTS.upstreamBase;
const WARP_SOCKS = process.env.SOLO_WARP_SOCKS || "socks5://127.0.0.1:40000";
const TRACE_URL = process.env.SOLO_TRACE_URL || "https://opencode.ai/cdn-cgi/trace";

function parseHostPort(value: string, fallbackPort: number): { host: string; port: number } {
  try {
    const u = new URL(value);
    return { host: u.hostname || "127.0.0.1", port: Number(u.port) || fallbackPort };
  } catch {
    return { host: "127.0.0.1", port: fallbackPort };
  }
}
const WARP_SOCKS_ADDR = parseHostPort(WARP_SOCKS, 40000);

function readStateFile(): { egress?: unknown; config?: { directProxy?: string | null } } {
  try {
    if (!existsSync(STATE_FILE)) return {};
    const raw = JSON.parse(readFileSync(STATE_FILE, "utf8")) as unknown;
    return typeof raw === "object" && raw !== null ? (raw as { egress?: unknown; config?: { directProxy?: string | null } }) : {};
  } catch {
    return {};
  }
}

const saved = readStateFile();
const DIRECT_PROXY = process.env.SOLO_DIRECT_PROXY || saved.config?.directProxy || null;

function findWarpCli(): string {
  const envPath = process.env.WARP_CLI_PATH;
  if (envPath && existsSync(envPath)) return envPath;
  const standard = path.join(process.env.ProgramFiles || "C:\\Program Files", "Cloudflare", "Cloudflare WARP", "warp-cli.exe");
  if (existsSync(standard)) return standard;
  return "warp-cli.exe";
}
const WARP_CLI = findWarpCli();

// ── SOCKS5 → HTTP CONNECT bridge (for Bun's `proxy` option) ──────────────
function startSocksBridge(): Promise<{ port: number; close: () => void }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((client) => {
      let head = Buffer.alloc(0);
      const onData = (chunk: Buffer) => {
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf("\r\n\r\n");
        if (end < 0) {
          if (head.length > 16 * 1024) client.destroy();
          return;
        }
        client.removeListener("data", onData);
        const lines = head.subarray(0, end).toString("latin1").split("\r\n");
        const first = (lines[0] || "").trim();
        const rest = head.subarray(end + 4);
        const connect = /^CONNECT\s+\[?([^\]]+?)\]?:(\d+)\s+HTTP\/1\.[01]$/i.exec(first);
        // HTTPS targets arrive as CONNECT tunnels; plain-HTTP targets arrive
        // as absolute-form proxy requests. Both forward over the WARP SOCKS5
        // link; the plain-HTTP head is rewritten to origin-form for the server.
        const plain = connect ? null : /^([A-Z]+)\s+http:\/\/([^/\s]+)(\/\S*)?\s+(HTTP\/1\.[01])$/i.exec(first);
        if (!connect && !plain) {
          client.end("HTTP/1.1 405 Method Not Allowed\r\n\r\n");
          return;
        }
        let host = connect ? connect[1] : "";
        let port = connect ? Number(connect[2]) : 80;
        let outHead = "";
        if (plain) {
          const authority = plain[2];
          const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(authority);
          if (bracketed) {
            host = bracketed[1];
            port = Number(bracketed[2] || 80);
          } else {
            const colon = authority.lastIndexOf(":");
            host = colon >= 0 ? authority.slice(0, colon) : authority;
            port = colon >= 0 ? Number(authority.slice(colon + 1)) || 80 : 80;
          }
          lines[0] = `${plain[1]} ${plain[3] || "/"} ${plain[4]}`;
          outHead = `${lines.join("\r\n")}\r\n\r\n`;
        }
        openSocks(host, port, (err, upstream) => {
          if (err || !upstream) {
            client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
            return;
          }
          if (connect) client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          else upstream.write(outHead);
          if (rest.length) upstream.write(rest);
          upstream.pipe(client);
          client.pipe(upstream);
          upstream.on("error", () => client.destroy());
          upstream.on("close", () => client.destroy());
          client.on("error", () => upstream.destroy());
        });
      };
      client.on("data", onData);
      client.on("error", () => {});
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({ port, close: () => server.close() });
    });
  });
}

function openSocks(host: string, port: number, cb: (err: Error | null, socket?: net.Socket) => void): void {
  const sock = net.connect(WARP_SOCKS_ADDR.port, WARP_SOCKS_ADDR.host);
  let phase = 0;
  let buf = Buffer.alloc(0);
  let settled = false;
  const fail = (message: string) => {
    if (settled) return;
    settled = true;
    sock.destroy();
    cb(new Error(message));
  };
  const onData = (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (phase === 0) {
        if (buf.length < 2) return;
        if (buf[0] !== 5 || buf[1] !== 0) return fail("socks auth refused");
        buf = buf.subarray(2);
        phase = 1;
        const hb = Buffer.from(host, "utf8");
        sock.write(Buffer.concat([Buffer.from([5, 1, 0, 3, hb.length]), hb, Buffer.from([(port >> 8) & 0xff, port & 0xff])]));
      }
      if (phase === 1) {
        if (buf.length < 4) return;
        if (buf[1] !== 0) return fail(`socks connect failed (${buf[1]})`);
        const atyp = buf[3];
        let need = 0;
        if (atyp === 1) need = 4 + 4 + 2;
        else if (atyp === 3) {
          if (buf.length < 5) return;
          need = 4 + 1 + buf[4] + 2;
        } else if (atyp === 4) need = 4 + 16 + 2;
        else return fail("socks bad address type");
        if (buf.length < need) return;
        const leftover = buf.subarray(need);
        sock.removeListener("data", onData);
        sock.removeListener("error", onError);
        sock.removeListener("close", onClose);
        settled = true;
        if (leftover.length) sock.unshift(leftover);
        cb(null, sock);
        return;
      }
    }
  };
  const onError = (err: Error) => fail(err.message);
  const onClose = () => fail("socks closed during handshake");
  sock.on("connect", () => sock.write(Buffer.from([5, 1, 0])));
  sock.on("data", onData);
  sock.on("error", onError);
  sock.on("close", onClose);
}

let warpBridgePort = 0;
let warpBridgeClose: (() => void) | null = null;

async function resetWarpBridge(): Promise<void> {
  const before = warpBridgePort;
  const next = await startSocksBridge();
  warpBridgePort = next.port;
  const old = warpBridgeClose;
  warpBridgeClose = next.close;
  if (before !== next.port) {
    console.log(`[egress] warp bridge 127.0.0.1:${next.port} -> ${WARP_SOCKS_ADDR.host}:${WARP_SOCKS_ADDR.port}`);
  }
  if (old) old();
}

function warpProxyUrl(): string | undefined {
  return warpBridgePort ? `http://127.0.0.1:${warpBridgePort}` : undefined;
}

function routeProxy(route: EgressRoute): string | undefined {
  if (route === "warp") return warpProxyUrl();
  return DIRECT_PROXY || undefined;
}

// ── probes ───────────────────────────────────────────────────────────────
interface TraceProbe {
  ok: boolean;
  ip: string | null;
  key: string;
  colo: string | null;
  error?: string;
}

async function probeRoute(route: EgressRoute, timeoutMs: number): Promise<TraceProbe> {
  const proxy = routeProxy(route);
  if (route === "warp" && !proxy) return { ok: false, ip: null, key: "", colo: null, error: "no warp bridge" };
  try {
    const res = await bunFetch(TRACE_URL, {
      headers: { "user-agent": "solo-egress/1.0", "cache-control": "no-cache" },
      proxy,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, ip: null, key: "", colo: null, error: `trace HTTP ${res.status}` };
    const text = await res.text();
    const ip = /^ip=(.+)$/m.exec(text)?.[1]?.trim() || null;
    const colo = /^colo=(.+)$/m.exec(text)?.[1]?.trim() || null;
    if (!ip) return { ok: false, ip: null, key: "", colo, error: "trace had no ip" };
    return { ok: true, ip, key: ipKey(ip), colo };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, ip: null, key: "", colo: null, error: msg.slice(0, 120) };
  }
}

// ── warp-cli rotation ────────────────────────────────────────────────────
function runCli(command: string, args: string[], timeoutMs: number): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    let out = "";
    let settled = false;
    const child = spawn(command, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, out: out.replace(/\s+/g, " ").trim().slice(0, 240) });
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      finish(null);
    }, timeoutMs);
    const grab = (chunk: Buffer) => {
      out += chunk.toString("utf8");
      if (out.length > 2000) out = out.slice(-2000);
    };
    child.stdout?.on("data", grab);
    child.stderr?.on("data", grab);
    child.on("error", (err) => {
      out += ` ${err.message}`;
      finish(null);
    });
    child.on("close", (code) => finish(code));
  });
}

/**
 * Poll the WARP egress until the IP leaves the old /64. A candidate that lands
 * in a burnt /64 is returned immediately as rejected so the caller can rotate
 * again instead of waiting out the whole timeout on a spent subnet.
 */
const ROTATE_POLL_MS = 180;
const PRIMARY_ROTATE_WAIT_MS = 6500;
const RECONNECT_WAIT_MS = 6500;
const SECOND_ROTATE_WAIT_MS = 5000;
const WARP_RECOVERY_INTERVAL_MS = 15_000;

async function waitForCandidate(
  beforeKey: string,
  timeoutMs: number,
  burnt: Set<string>,
): Promise<{ probe: TraceProbe | null; rejected?: TraceProbe }> {
  const deadline = Date.now() + timeoutMs;
  let rejected: TraceProbe | undefined;
  for (;;) {
    const remaining = deadline - Date.now();
    const probe = await probeRoute("warp", Math.min(3000, Math.max(600, remaining)));
    if (probe.ok && probe.ip && probe.key !== beforeKey) {
      if (!burnt.has(probe.key)) return { probe };
      // Spent subnet: keep polling in case the tunnel settles onto a fresh
      // one, then report the rejection so the caller can rotate again.
      rejected = probe;
    }
    if (Date.now() >= deadline) break;
    await sleep(ROTATE_POLL_MS);
  }
  return rejected ? { probe: null, rejected } : { probe: null };
}

function freshWarpRotation(
  currentIp: string | null,
  probe: TraceProbe | null,
  rejected: TraceProbe | undefined,
  notes: string[],
): EgressRotation | null {
  if (probe && probe.ip) {
    return {
      ok: true,
      route: "warp",
      ip: probe.ip,
      detail: `WARP tunnel (${probe.colo ?? "?"}): ${currentIp ?? "?"} -> ${probe.ip}`,
    };
  }
  if (rejected && rejected.ip) notes.push(`spent subnet ${rejected.ip}`);
  return null;
}

async function rotateWarp(currentIp: string | null, burnt: Set<string>): Promise<EgressRotation> {
  const before = ipKey(currentIp);
  const notes: string[] = [];

  const first = await runCli(WARP_CLI, ["tunnel", "rotate-keys"], 12_000);
  notes.push(`rotate-keys exit=${first.code ?? "timeout"}`);
  await resetWarpBridge();
  if (first.code === 0) {
    // Poll at once and often: WARP usually hands out the new address within
    // a few seconds, and every 180 ms we save is latency the user never sees.
    const { probe, rejected } = await waitForCandidate(before, PRIMARY_ROTATE_WAIT_MS, burnt);
    const ok = freshWarpRotation(currentIp, probe, rejected, notes);
    if (ok) return ok;
  }

  // Fallback: a full reconnect usually hands out a new address.
  await runCli(WARP_CLI, ["disconnect"], 6000);
  const conn = await runCli(WARP_CLI, ["connect"], 12_000);
  notes.push(`reconnect exit=${conn.code ?? "timeout"}`);
  {
    const { probe, rejected } = await waitForCandidate(before, RECONNECT_WAIT_MS, burnt);
    const ok = freshWarpRotation(currentIp, probe, rejected, notes);
    if (ok) return ok;
  }

  // One more key rotation after the fresh connection.
  const again = await runCli(WARP_CLI, ["tunnel", "rotate-keys"], 12_000);
  notes.push(`rotate-keys#2 exit=${again.code ?? "timeout"}`);
  await resetWarpBridge();
  if (again.code === 0) {
    const { probe, rejected } = await waitForCandidate(before, SECOND_ROTATE_WAIT_MS, burnt);
    const ok = freshWarpRotation(currentIp, probe, rejected, notes);
    if (ok) return ok;
  }
  return { ok: false, detail: notes.join("; ") };
}

async function rotateRoute(
  route: EgressRoute,
  currentIp: string | null,
  burntIps: readonly string[] = [],
): Promise<EgressRotation> {
  const burnt = new Set(burntIps.map((ip) => ipKey(ip)).filter(Boolean));
  const currentKey = ipKey(currentIp);
  if (currentKey) burnt.add(currentKey);

  if (route === "warp") {
    const warp = await rotateWarp(currentIp, burnt);
    if (warp.ok) return warp;
    // Last resort: fall back to the direct uplink if it is a different, fresh IP.
    const direct = await probeRoute("direct", 7000);
    if (direct.ok && direct.ip && !burnt.has(direct.key)) {
      return {
        ok: true,
        route: "direct",
        ip: direct.ip,
        detail: `direct fallback (${direct.colo ?? "?"}) after ${warp.detail ?? "warp failure"}: ${currentIp ?? "?"} -> ${direct.ip}`,
      };
    }
    return { ok: false, detail: `${warp.detail ?? "warp rotation failed"}; direct has no fresh IP` };
  }

  // Direct route: WARP is the only other identity we can switch to.
  const warp = await rotateWarp(currentIp, burnt);
  if (warp.ok) return warp;
  return { ok: false, detail: `direct route has no alternate egress (${warp.detail ?? "warp unavailable"})` };
}

// ── state persistence ────────────────────────────────────────────────────
function saveState(egressState: unknown): void {
  try {
    mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    const tmp = `${STATE_FILE}.tmp`;
    const payload = {
      version: 1,
      savedAt: Date.now(),
      egress: egressState,
      config: { directProxy: DIRECT_PROXY, warpSocks: WARP_SOCKS },
    };
    writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf8");
    renameSync(tmp, STATE_FILE);
  } catch {
    /* best effort */
  }
}

// ── main ─────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  await resetWarpBridge();

  let [warpProbe, directProbe] = await Promise.all([probeRoute("warp", 4500), probeRoute("direct", 4500)]);
  if (!warpProbe.ok) {
    // A just-rotated tunnel can refuse the first probe while it settles.
    await sleep(350);
    await resetWarpBridge();
    warpProbe = await probeRoute("warp", 4500);
  }
  const savedRoute = (saved.egress as { route?: unknown } | undefined)?.route;
  const initialRoute: EgressRoute = warpProbe.ok ? "warp" : directProbe.ok ? "direct" : savedRoute === "warp" ? "warp" : "direct";
  const probedIp = initialRoute === "warp" ? warpProbe.ip : directProbe.ip;

  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  const flush = (): void => {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    saveState(proxy.state);
  };
  const scheduleSave = (): void => {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      saveState(proxy.state);
    }, 250);
  };

  const forward = async (route: EgressRoute, url: string, init: EgressRequestInit): Promise<Response> => {
    const headers = new Headers();
    for (const [k, v] of Object.entries(init.headers)) headers.set(k, v);
    headers.set("accept-encoding", "gzip, deflate, br");
    const proxy = routeProxy(route);
    if (route === "warp" && !proxy) throw new Error("WARP bridge not ready");
    const opts: FetchOpts = {
      method: init.method,
      headers,
      body: init.body ? Buffer.from(init.body) : undefined,
      proxy,
      decompress: false,
      redirect: "manual",
    };
    try {
      return await bunFetch(url, opts);
    } catch (err) {
      // A dead pooled tunnel can surface as a connection reset: retry once on a fresh bridge.
      if (route === "warp") {
        await resetWarpBridge();
        return await bunFetch(url, { ...opts, proxy: warpProxyUrl() });
      }
      throw err;
    }
  };

  const proxy = new EgressProxy(
    {
      forward,
      rotate: (route, currentIp, burntIps) => rotateRoute(route, currentIp, burntIps),
      log: (level, text) => console.log(`[egress] ${level}: ${text}`),
      onChange: scheduleSave,
    },
    {
      upstreamBase: UPSTREAM,
      state: saved.egress,
      route: initialRoute,
      ...(probedIp ? { currentIp: probedIp } : {}),
    },
  );

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: PORT,
    idleTimeout: 255,
    fetch: (request) => proxy.handle(request),
    error: (err) => {
      console.error(`[egress] server error: ${err.message}`);
      return new Response(JSON.stringify({ error: { message: err.message } }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    },
  });

  // If WARP was unreachable at boot and we fell back to the direct uplink,
  // keep checking quietly and switch back as soon as WARP offers a fresh
  // (non-burnt) address. Never switch onto a spent subnet.
  let reclaiming = false;
  const reclaimTimer = setInterval(() => {
    if (reclaiming || proxy.state.route !== "direct") return;
    reclaiming = true;
    void (async () => {
      try {
        const probe = await probeRoute("warp", 3000);
        if (!probe.ok || !probe.ip || !probe.key) return;
        if (proxy.state.route !== "direct" || proxy.state.burntIps.includes(probe.key)) return;
        proxy.state.route = "warp";
        proxy.state.currentIp = probe.ip;
        proxy.state.updatedAt = Date.now();
        flush();
        console.log(`[egress] info: WARP is back — route direct -> warp (${probe.colo ?? "?"}) ${probe.ip}`);
      } finally {
        reclaiming = false;
      }
    })();
  }, WARP_RECOVERY_INTERVAL_MS);
  reclaimTimer.unref?.();

  const shutdown = (): void => {
    try {
      clearInterval(reclaimTimer);
      flush();
    } catch {
      /* ignore */
    }
    try {
      server.stop(true);
    } catch {
      /* ignore */
    }
    try {
      warpBridgeClose?.();
    } catch {
      /* ignore */
    }
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  console.log(
    `[egress] ready bun=${Bun.version} port=${server.port} route=${proxy.state.route} ip=${proxy.state.currentIp ?? "?"} warp=${warpProbe.ok ? `ok(${warpProbe.colo ?? "?"})` : `off(${warpProbe.error ?? "?"})`} direct=${directProbe.ok ? "ok" : "off"}`,
  );
}

main().catch((err) => {
  console.error(`[egress] fatal: ${err instanceof Error ? err.stack || err.message : String(err)}`);
  process.exit(1);
});
