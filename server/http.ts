/**
 * SOLO — HTTP + SSE layer. No framework: node:http, JSON, static files.
 *
 * Local-first security: the API has no authentication because it only binds
 * 127.0.0.1, so it must never be reachable from a random website the user has
 * open. No CORS headers are sent at all; state-changing requests from a
 * non-loopback Origin (or any `sec-fetch-site: cross-site` request) are refused
 * with 403. Loopback dev origins (Vite on :5173) are allowed so `npm run dev`
 * keeps working through its proxy.
 */
import http from "node:http";
import { createReadStream, existsSync, readFileSync, statSync, type Stats } from "node:fs";
import path from "node:path";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import { APP_NAME, APP_VERSION, type ClientCommand, type HealthResponse, type ServerEvent } from "../shared/protocol.ts";
import { readWorkspaceFile, readWorkspaceTree } from "./files.ts";
import {
  deleteWorkspace,
  listWorkspaceDir,
  MAX_UPLOAD_BYTES,
  mkdirWorkspace,
  readWorkspaceDownload,
  renameWorkspace,
  searchWorkspace,
  writeWorkspaceFile,
} from "./fsops.ts";
import { invalidateWorkspaceDiff } from "./workspace.ts";
import type { RoomService, WorkspaceFsRequest, WorkspaceFsResult } from "./service.ts";
import type { InfraHub } from "./infra/hub.ts";
import { handleInfraRequest } from "./infra/router.ts";
import { browserProxyToken, handleBrowserProxy, isProxyRequestPath } from "./infra/browser-proxy.ts";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".map": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
};

const MAX_BODY = 256 * 1024;
/** Inline code/text attachments can carry up to the AttachmentManager's 60k-char cap after JSON escaping. */
const MAX_ATTACH_BODY = 2 * 1024 * 1024;
/** JSON-escaped worst case for a 2 MiB text write, and base64 for a 10 MiB upload. */
const MAX_WRITE_BODY = 14 * 1024 * 1024;
const MAX_UPLOAD_BODY = Math.ceil((MAX_UPLOAD_BYTES * 4) / 3) + 64 * 1024;
const FS_MUTATIONS = new Set(["mkdir", "write", "upload", "rename", "delete"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const HTML_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
  "font-src 'self' data:; connect-src 'self'; " +
  // The browser pane frames both loopback dev servers and (when they allow it)
  // external pages directly; blocked pages go through the same-origin proxy.
  "frame-src 'self' http: https:; " +
  "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const DEV_HINT = `<!doctype html><meta charset="utf-8"><title>${APP_NAME} · server</title>
<body style="font-family:system-ui;background:#080b11;color:#dbe3ee;padding:40px;line-height:1.6">
<h2 style="letter-spacing:.2em;margin:0 0 8px">${APP_NAME} · v${APP_VERSION}</h2>
<p>The API is running. The interface bundle is not present in this build.</p>
<pre style="color:#8b98ad">GET /api/health · /api/state · /api/stream · POST /api/command</pre>
</body>`;

function isAllowedOrigin(origin: string, host: string | undefined): boolean {
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  if (!LOOPBACK_HOSTS.has(u.hostname)) return false;
  if (host && u.host === host) return true;
  return u.port === "5173"; // Vite dev server proxying to this backend
}

/** Browsers always send Origin on cross-origin writes and Sec-Fetch-Site everywhere. */
function requestAllowed(req: http.IncomingMessage): boolean {
  const site = req.headers["sec-fetch-site"];
  if (typeof site === "string" && site === "cross-site") return false;
  const origin = req.headers.origin;
  if (typeof origin !== "string" || origin === "") return true;
  return isAllowedOrigin(origin, req.headers.host);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, headOnly = false): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(headOnly ? undefined : payload);
}

class BodyTooLargeError extends Error {}

function readBody(req: http.IncomingMessage, limit: number = MAX_BODY): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        // Stop buffering but keep draining so the 413 response can be delivered
        // instead of resetting the socket under the client.
        settled = true;
        chunks.length = 0;
        reject(new BodyTooLargeError("Request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

const FS_OPS = new Set(["list", "search", "mkdir", "write", "upload", "download", "rename", "delete"]);

// ── intelligence API routing (shared by live + mock) ──────────────────────
interface IntelRoute {
  op: string;
  params: Record<string, unknown>;
}

/** Operations that mutate intelligence state and therefore require POST. */
const INTEL_WRITE_OPS = new Set([
  "memory/add",
  "memory/update",
  "memory/delete",
  "memory/promote",
  "memory/doc",
  "context/preview",
  "rollback",
  "providers/refresh",
  "attach",
  "detach",
]);

function intelRoute(pathname: string): IntelRoute | null {
  if (pathname === "/api/intelligence" || pathname === "/api/intelligence/") return { op: "state", params: {} };
  if (pathname.startsWith("/api/intelligence/")) {
    const op = pathname.slice("/api/intelligence/".length).replace(/\/+$/, "");
    if (!op) return { op: "state", params: {} };
    return { op, params: {} };
  }
  if (pathname === "/api/memory" || pathname === "/api/memory/") return { op: "memory", params: {} };
  if (pathname.startsWith("/api/memory/")) {
    return { op: `memory/${pathname.slice("/api/memory/".length).replace(/\/+$/, "")}`, params: {} };
  }
  if (pathname === "/api/context/preview") return { op: "context/preview", params: {} };
  if (pathname === "/api/usage") return { op: "usage", params: {} };
  if (pathname === "/api/timeline") return { op: "timeline", params: {} };
  if (pathname === "/api/providers") return { op: "providers", params: {} };
  if (pathname === "/api/providers/refresh") return { op: "providers/refresh", params: {} };
  if (pathname === "/api/checkpoints") return { op: "checkpoints", params: {} };
  if (pathname === "/api/rollback") return { op: "rollback", params: {} };
  if (pathname === "/api/attachments") return { op: "attach", params: {} };
  if (pathname === "/api/attachments/detach") return { op: "detach", params: {} };
  if (pathname === "/api/tasks") return { op: "tasks", params: {} };
  if (pathname.startsWith("/api/tasks/")) {
    const id = pathname.slice("/api/tasks/".length).replace(/\/+$/, "");
    if (id && !id.includes("/")) return { op: "task", params: { taskId: id } };
    return null;
  }
  return null;
}

/** Map a POST /api/workspace/<op> JSON body to the service-neutral request. */
function buildFsRequest(op: string, body: Record<string, unknown>): WorkspaceFsRequest {
  const p = typeof body.path === "string" ? body.path : "";
  switch (op) {
    case "list":
      return { op: "list", path: p };
    case "search":
      return {
        op: "search",
        query: typeof body.query === "string" ? body.query : "",
        caseSensitive: body.caseSensitive === true,
        regex: body.regex === true,
        limit: typeof body.limit === "number" ? body.limit : undefined,
      };
    case "mkdir":
      return { op: "mkdir", path: p };
    case "download":
      return { op: "download", path: p };
    case "delete":
      return { op: "delete", path: p };
    case "rename":
      return { op: "rename", path: p, to: typeof body.to === "string" ? body.to : "" };
    case "write":
    case "upload":
      return {
        op: "write",
        path: p,
        content: op === "write" && typeof body.content === "string" ? body.content : undefined,
        base64: typeof body.base64 === "string" ? body.base64 : undefined,
        createOnly: body.createOnly === true,
        expectedMtime: typeof body.expectedMtime === "number" ? body.expectedMtime : undefined,
        upload: op === "upload",
      };
    default:
      throw new Error(`Unsupported workspace operation: ${op}`);
  }
}

/** Run one filesystem request against the mock's virtual FS or the real disk. */
async function runFs(service: RoomService, op: WorkspaceFsRequest): Promise<WorkspaceFsResult> {
  if (service.workspaceFs) return service.workspaceFs(op);
  const dir = service.room.state.workspace.directory;
  switch (op.op) {
    case "list":
      return listWorkspaceDir(dir, op.path);
    case "search":
      return searchWorkspace(dir, op.query, {
        caseSensitive: op.caseSensitive,
        regex: op.regex,
        limit: op.limit,
      });
    case "mkdir":
      return mkdirWorkspace(dir, op.path);
    case "write":
      return writeWorkspaceFile(dir, op.path, {
        content: op.upload ? undefined : op.content,
        base64: op.base64,
        createOnly: op.createOnly,
        expectedMtime: op.expectedMtime,
        maxBytes: op.upload ? MAX_UPLOAD_BYTES : undefined,
      });
    case "download":
      return readWorkspaceDownload(dir, op.path);
    case "rename":
      return renameWorkspace(dir, op.path, op.to);
    case "delete":
      return deleteWorkspace(dir, op.path);
  }
}

export interface HttpHandle {
  server: http.Server;
  close: () => Promise<void>;
  /** Swap the RoomService backing `/api/state`, `/api/stream`, `/api/command`, `/api/workspace/*` (workspace switch). */
  rebind: (next: RoomService) => void;
}

export interface CreateHttpOptions {
  port: number;
  staticDir?: string;
  /** Dev UI origin (Vite). When reachable, HTML page requests redirect there instead of serving a stale bundle. */
  devServerUrl?: string;
  /** Workspace/development infrastructure hub (`/api/infra/*`). 503 when omitted (bench harnesses). */
  hub?: InfraHub;
}

export function createHttp(service: RoomService, opts: CreateHttpOptions): HttpHandle {
  const assets = opts.staticDir && existsSync(opts.staticDir) ? new StaticAssets(path.resolve(opts.staticDir)) : null;
  const devServerUrl = opts.devServerUrl?.replace(/\/+$/, "") ?? "";
  let devProbe = { at: 0, up: false };
  const devServerUp = async (): Promise<boolean> => {
    if (!devServerUrl) return false;
    if (Date.now() - devProbe.at < 3000) return devProbe.up;
    let up = false;
    try {
      const res = await fetch(`${devServerUrl}/`, { signal: AbortSignal.timeout(400) });
      up = res.ok;
    } catch {
      up = false;
    }
    devProbe = { at: Date.now(), up };
    return up;
  };
  const clients = new Set<http.ServerResponse>();
  const version = APP_VERSION;
  const startedAt = Date.now();

  const broadcast = (event: ServerEvent) => {
    if (clients.size === 0) return;
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of clients) {
      try {
        res.write(payload);
      } catch {
        clients.delete(res);
      }
    }
  };
  service.room.setSink(broadcast);

  /** Workspace switch: the new room service owns the SSE sink from now on. */
  const rebind = (next: RoomService): void => {
    service.room.setSink(() => {});
    service = next;
    next.room.setSink(broadcast);
    const payload = `data: ${JSON.stringify({ type: "snapshot", state: next.room.state })}\n\n`;
    for (const res of clients) {
      try {
        res.write(payload);
      } catch {
        clients.delete(res);
      }
    }
  };

  const server = http.createServer(async (req, res) => {
    let pathname: string;
    let method: string;
    try {
      pathname = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
      method = (req.method ?? "GET").toUpperCase();
    } catch {
      return sendJson(res, 400, { ok: false, error: "Malformed request path" });
    }

    // Embedded-browser reverse proxy: tokenised, handles its own CORS (the
    // sandboxed iframe is an opaque origin, so it arrives cross-site).
    const rawUrl = req.url ?? "/";
    if (isProxyRequestPath(rawUrl)) {
      await handleBrowserProxy(req, res, rawUrl);
      return;
    }

    if (!requestAllowed(req)) {
      return sendJson(res, 403, { ok: false, error: "Cross-origin requests are not allowed" });
    }

    if (method === "OPTIONS") {
      res.writeHead(204, { allow: "GET, HEAD, POST, OPTIONS" });
      res.end();
      return;
    }

    try {
      if (pathname === "/api/ping") {
        res.setHeader("cache-control", "no-store");
        return sendJson(res, 200, { ok: true, t: Date.now() }, method === "HEAD");
      }

      if (pathname === "/api/infra/browser/token" && method === "GET") {
        return sendJson(res, 200, { ok: true, token: browserProxyToken() });
      }

      if (pathname === "/api/health") {
        const body: HealthResponse = {
          ok: true,
          mock: service.mock,
          workspace: service.room.state.workspace.directory,
          version,
          uptimeSec: Math.round((Date.now() - startedAt) / 100) / 10,
        };
        return sendJson(res, 200, body, method === "HEAD");
      }

      if (pathname === "/api/state") {
        return sendJson(res, 200, service.room.state, method === "HEAD");
      }

      if (pathname === "/api/workspace/tree") {
        if (method !== "GET" && method !== "HEAD") return sendJson(res, 405, { ok: false, error: "Method not allowed" });
        const tree = service.workspaceTree
          ? await service.workspaceTree()
          : await readWorkspaceTree(service.room.state.workspace.directory);
        res.setHeader("cache-control", "no-store");
        return sendJson(res, 200, tree, method === "HEAD");
      }

      if (pathname === "/api/workspace/file") {
        if (method !== "GET" && method !== "HEAD") return sendJson(res, 405, { ok: false, error: "Method not allowed" });
        const wanted = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("path") ?? "";
        if (!wanted.trim()) return sendJson(res, 400, { ok: false, error: "Missing path parameter" });
        const result = service.workspaceFile
          ? await service.workspaceFile(wanted)
          : await readWorkspaceFile(service.room.state.workspace.directory, wanted);
        if (!result.ok) {
          // WorkspaceFileResult failures carry HTTP-ish status (403 escape / 404 missing).
          const status = result.status === 404 ? 404 : result.status === 400 ? 400 : 403;
          return sendJson(res, status, { ok: false, error: result.error });
        }
        res.setHeader("cache-control", "no-store");
        return sendJson(res, 200, result, method === "HEAD");
      }

      // Workspace file manager: JSON POSTs, real disk (or the mock's virtual FS).
      if (pathname.startsWith("/api/workspace/")) {
        const fsOp = pathname.slice("/api/workspace/".length);
        if (!FS_OPS.has(fsOp)) return sendJson(res, 404, { ok: false, error: "Not found" });
        if (method !== "POST") return sendJson(res, 405, { ok: false, error: "Method not allowed" });
        const limit = fsOp === "upload" ? MAX_UPLOAD_BODY : fsOp === "write" ? MAX_WRITE_BODY : MAX_BODY;
        const raw = await readBody(req, limit);
        let body: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(raw || "{}");
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
          body = parsed as Record<string, unknown>;
        } catch {
          return sendJson(res, 400, { ok: false, error: "Body must be a JSON object" });
        }
        const result = await runFs(service, buildFsRequest(fsOp, body));
        if (result.ok && FS_MUTATIONS.has(fsOp)) {
          invalidateWorkspaceDiff(service.room.state.workspace.directory);
          service.workspaceChanged?.();
        }
        res.setHeader("cache-control", "no-store");
        return sendJson(res, result.ok ? 200 : result.status, result);
      }

      if (pathname === "/api/stream") {
        req.socket?.setNoDelay(true);
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
          "x-content-type-options": "nosniff",
        });
        res.flushHeaders();
        res.write(`data: ${JSON.stringify({ type: "snapshot", state: service.room.state })}\n\n`);
        clients.add(res);
        req.on("close", () => {
          clients.delete(res);
        });
        return;
      }

      if (pathname === "/api/command") {
        if (method !== "POST") return sendJson(res, 405, { ok: false, error: "Method not allowed" });
        const raw = await readBody(req, MAX_ATTACH_BODY);
        let cmd: ClientCommand;
        try {
          cmd = JSON.parse(raw || "null") as ClientCommand;
        } catch {
          return sendJson(res, 400, { ok: false, error: "Body must be JSON" });
        }
        if (!cmd || typeof cmd !== "object" || typeof (cmd as { type?: unknown }).type !== "string") {
          return sendJson(res, 400, { ok: false, error: "Missing command type" });
        }
        const result = await service.command(cmd);
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      // Intelligence runtime: unified provider engine, modes, memory, context
      // preview, usage, tasks, timeline, providers, checkpoints, rollback,
      // attachments. Origin/CIDR checks above apply; bodies stay capped.
      const intel = pathname.startsWith("/api/") ? intelRoute(pathname) : null;
      if (intel) {
        if (!service.intelOp) {
          return sendJson(res, 503, { ok: false, status: 503, error: "Intelligence runtime is not enabled on this server" });
        }
        const write = INTEL_WRITE_OPS.has(intel.op);
        if (write ? method !== "POST" : method !== "GET" && method !== "HEAD") {
          return sendJson(res, 405, { ok: false, error: "Method not allowed" });
        }
        let body: Record<string, unknown> = intel.params;
        if (write) {
          const raw = await readBody(req, intel.op === "attach" ? MAX_ATTACH_BODY : MAX_BODY);
          if (raw.trim()) {
            try {
              const parsed: unknown = JSON.parse(raw);
              if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
              body = { ...(parsed as Record<string, unknown>), ...intel.params };
            } catch {
              return sendJson(res, 400, { ok: false, error: "Body must be a JSON object" });
            }
          }
        }
        const result = await service.intelOp(intel.op, body);
        if (result.ok && intel.op === "rollback" && !service.mock) {
          invalidateWorkspaceDiff(service.room.state.workspace.directory);
        }
        res.setHeader("cache-control", "no-store");
        return sendJson(res, result.ok ? 200 : (result.status ?? 400), result, method === "HEAD");
      }

      // Workspace & development infrastructure (Agent 2): workspaces, index,
      // search, documents, history/checkpoints, git, terminals, tasks, preview,
      // project intelligence, filesystem engine, backups.
      if (pathname === "/api/infra" || pathname.startsWith("/api/infra/")) {
        if (!opts.hub) {
          return sendJson(res, 503, { ok: false, status: 503, error: "Infrastructure services are not enabled on this server" });
        }
        const infraUrl = new URL(req.url ?? "/", "http://127.0.0.1");
        await handleInfraRequest(req, res, infraUrl, opts.hub);
        return;
      }

      if (pathname.startsWith("/api/")) {
        return sendJson(res, 404, { ok: false, error: "Not found" });
      }

      if (method !== "GET" && method !== "HEAD") {
        return sendJson(res, 405, { ok: false, error: "Method not allowed" });
      }

      if (await devServerUp()) {
        const reqUrl = req.url ?? "/";
        const location = `${devServerUrl}${reqUrl.startsWith("/") ? reqUrl : `/${reqUrl}`}`;
        res.writeHead(302, { location, "cache-control": "no-store" });
        res.end(method === "HEAD" ? undefined : `Redirecting to ${location}`);
        return;
      }

      if (!assets) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(method === "HEAD" ? undefined : DEV_HINT);
        return;
      }

      assets.serve(req, res, pathname, method === "HEAD");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) {
        if (err instanceof BodyTooLargeError) {
          res.setHeader("connection", "close");
          sendJson(res, 413, { ok: false, error: message });
        } else {
          sendJson(res, 400, { ok: false, error: message });
        }
      } else {
        try {
          res.end();
        } catch {
          /* ignore */
        }
      }
    }
  });

  const heartbeat = setInterval(() => {
    for (const res of clients) {
      try {
        res.write(": ping\n\n");
      } catch {
        clients.delete(res);
      }
    }
  }, 15_000);
  heartbeat.unref?.();

  return {
    server,
    rebind,
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(heartbeat);
        for (const res of clients) {
          try {
            res.end();
          } catch {
            /* ignore */
          }
        }
        clients.clear();
        service.room.setSink(null);
        server.close(() => resolve());
        // Don't let keep-alive sockets hold the process open.
        server.closeAllConnections?.();
      }),
  };
}

// ── static assets: compression, validators, bounded cache ─────────────────

/** Text-ish payloads worth compressing; images/fonts are already compressed. */
const COMPRESSIBLE = new Set([".html", ".js", ".mjs", ".css", ".json", ".svg", ".txt", ".map", ".xml", ".webmanifest"]);
const MIN_COMPRESS_BYTES = 1024;
/** Compress in memory only up to 4 MB per file; larger files stream identity. */
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
/** Raw bytes kept across all compressed assets before the oldest entries are dropped. */
const MAX_CACHE_BYTES = 24 * 1024 * 1024;
/** Fast-tier Brotli: a few ms per 260 kB bundle, still ~70% smaller than raw. */
const BROTLI_QUALITY = 5;
const GZIP_LEVEL = 9;

interface StaticAsset {
  file: string;
  size: number;
  mtimeMs: number;
  ext: string;
  etag: string;
  lastModified: string;
  cacheControl: string;
  csp: string | null;
  /** Raw bytes when small and compressible enough to precompress; null = stream from disk. */
  buffer: Buffer | null;
  br: Buffer | null;
  gz: Buffer | null;
}

interface AcceptedEncodings {
  br: boolean;
  gzip: boolean;
}

const NO_ENCODING: AcceptedEncodings = { br: false, gzip: false };

/** Parse `Accept-Encoding` q-values; `*` covers unlisted codings, `q=0` refuses one. */
function acceptedEncodings(header: string | string[] | undefined): AcceptedEncodings {
  if (!header) return NO_ENCODING;
  const raw = Array.isArray(header) ? header.join(",") : header;
  let br: number | null = null;
  let gzip: number | null = null;
  let star: number | null = null;
  for (const part of raw.split(",")) {
    const [nameRaw, ...params] = part.trim().toLowerCase().split(";");
    const name = nameRaw.trim();
    if (!name) continue;
    let q = 1;
    for (const param of params) {
      const m = /^\s*q\s*=\s*([0-9.]+)\s*$/.exec(param);
      if (m) {
        const v = Number(m[1]);
        q = Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
      }
    }
    if (name === "br") br = Math.max(br ?? 0, q);
    else if (name === "gzip" || name === "x-gzip") gzip = Math.max(gzip ?? 0, q);
    else if (name === "*") star = Math.max(star ?? 0, q);
  }
  return { br: (br ?? star ?? 0) > 0, gzip: (gzip ?? star ?? 0) > 0 };
}

function statFile(file: string): Stats | null {
  try {
    const st = statSync(file);
    return st.isFile() ? st : null;
  } catch {
    return null;
  }
}

/** If-None-Match (weak comparison) with an If-Modified-Since fallback. */
function notModified(req: http.IncomingMessage, etag: string, mtimeMs: number): boolean {
  const inm = req.headers["if-none-match"];
  if (typeof inm === "string" && inm.trim()) {
    if (inm.trim() === "*") return true;
    return inm.split(",").some((candidate) => candidate.trim().replace(/^W\//, "") === etag);
  }
  const ims = req.headers["if-modified-since"];
  if (typeof ims === "string") {
    const since = Date.parse(ims);
    if (Number.isFinite(since)) return Math.floor(mtimeMs / 1000) * 1000 <= since;
  }
  return false;
}

/**
 * Serves `dist/web` with negotiated Brotli/gzip, strong ETags and 304s.
 *
 * Compressed bodies are built lazily once per file version and cached in
 * memory (bounded); validation stats are cached the same way, so a repeat
 * request costs one `statSync` plus one write. Identity / large / binary
 * files stream straight from disk.
 */
class StaticAssets {
  private readonly cache = new Map<string, StaticAsset>();
  private cachedBytes = 0;

  constructor(private readonly root: string) {}

  serve(req: http.IncomingMessage, res: http.ServerResponse, pathname: string, headOnly: boolean): void {
    let file = path.resolve(this.root, `.${pathname === "/" ? "/index.html" : pathname}`);
    if (file !== this.root && !file.startsWith(this.root + path.sep)) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }
    let st = statFile(file);
    if (!st && !path.extname(pathname)) {
      // SPA fallback: extension-less paths serve index.html.
      file = path.join(this.root, "index.html");
      st = statFile(file);
    }
    if (!st) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end(headOnly ? undefined : "Not found");
      return;
    }

    const asset = this.entry(file, st);
    const compressible = asset.buffer !== null;
    const accepted = compressible ? acceptedEncodings(req.headers["accept-encoding"]) : NO_ENCODING;
    const encoding: "br" | "gzip" | "identity" = accepted.br ? "br" : accepted.gzip ? "gzip" : "identity";
    const tag = `${asset.etag}${encoding === "br" ? "-br" : encoding === "gzip" ? "-gz" : ""}`;

    const headers: Record<string, string | number> = {
      "content-type": MIME[asset.ext] || "application/octet-stream",
      "cache-control": asset.cacheControl,
      "x-content-type-options": "nosniff",
      etag: tag,
      "last-modified": asset.lastModified,
    };
    if (compressible) headers.vary = "Accept-Encoding";
    if (asset.csp) headers["content-security-policy"] = asset.csp;

    if (notModified(req, tag, asset.mtimeMs)) {
      res.writeHead(304, headers);
      res.end();
      return;
    }

    if (!asset.buffer) {
      headers["content-length"] = asset.size;
      res.writeHead(200, headers);
      if (headOnly) {
        res.end();
        return;
      }
      const stream = createReadStream(file);
      stream.on("error", () => {
        try {
          res.end();
        } catch {
          /* ignore */
        }
      });
      stream.pipe(res);
      return;
    }

    const body = encoding === "identity" ? asset.buffer : this.variant(asset, encoding);
    if (encoding !== "identity") headers["content-encoding"] = encoding;
    headers["content-length"] = body.length;
    res.writeHead(200, headers);
    res.end(headOnly ? undefined : body);
  }

  /** Cache entry for the current file version (invalidated by mtime, size or cache policy). */
  private entry(file: string, st: Stats): StaticAsset {
    const ext = path.extname(file).toLowerCase();
    // Only hashed build output (assets/*, never HTML) is safe to cache forever.
    const rel = path.relative(this.root, file);
    const fingerprinted = rel.startsWith(`assets${path.sep}`) && ext !== ".html";
    const cacheControl = fingerprinted ? "public, max-age=31536000, immutable" : "no-cache";
    const prev = this.cache.get(file);
    if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size && prev.cacheControl === cacheControl) {
      return prev;
    }
    if (prev) this.evict(prev);

    let buffer: Buffer | null = null;
    if (COMPRESSIBLE.has(ext) && st.size >= MIN_COMPRESS_BYTES && st.size <= MAX_BUFFERED_BYTES) {
      try {
        buffer = readFileSync(file);
        if (buffer.length !== st.size) buffer = null;
      } catch {
        buffer = null;
      }
    }
    const asset: StaticAsset = {
      file,
      size: st.size,
      mtimeMs: st.mtimeMs,
      ext,
      etag: `"${st.size.toString(36)}-${Math.round(st.mtimeMs).toString(36)}"`,
      lastModified: new Date(st.mtimeMs).toUTCString(),
      cacheControl,
      csp: ext === ".html" ? HTML_CSP : null,
      buffer,
      br: null,
      gz: null,
    };
    this.cache.set(file, asset);
    this.cachedBytes += buffer?.length ?? 0;
    this.trim(asset);
    return asset;
  }

  private evict(asset: StaticAsset): void {
    if (this.cache.get(asset.file) !== asset) return;
    this.cache.delete(asset.file);
    this.cachedBytes -= asset.buffer?.length ?? 0;
  }

  /** Drop the oldest cached entries (never the one being served) until within budget. */
  private trim(keep: StaticAsset): void {
    if (this.cachedBytes <= MAX_CACHE_BYTES) return;
    for (const asset of this.cache.values()) {
      if (this.cachedBytes <= MAX_CACHE_BYTES) break;
      if (asset !== keep) this.evict(asset);
    }
  }

  private variant(asset: StaticAsset, encoding: "br" | "gzip"): Buffer {
    const raw = asset.buffer!;
    if (encoding === "br") {
      if (!asset.br) {
        asset.br = brotliCompressSync(raw, {
          params: {
            [zlibConstants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
            [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
            [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.length,
          },
        });
      }
      return asset.br;
    }
    if (!asset.gz) asset.gz = gzipSync(raw, { level: GZIP_LEVEL });
    return asset.gz;
  }
}
