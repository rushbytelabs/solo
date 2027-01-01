/**
 * SOLO infra — HTTP router for every `/api/infra/*` route.
 *
 * Owned by the workspace/development infrastructure layer. `server/http.ts`
 * delegates anything under `/api/infra/` here after its own loopback/origin
 * checks. All responses are `application/json` with `cache-control: no-store`
 * (except the SSE event stream), and every handler returns either a typed
 * success object or `{ ok: false, status, error }`.
 */
import type http from "node:http";
import type {
  CreateSnapshotRequest,
  FsBulkRequest,
  InfraEvent,
  InfraFail,
  SaveDocumentRequest,
  SearchRequest,
  TerminalCreateOptions,
  WorkspaceCreateRequest,
  WorkspaceSettings,
} from "../../shared/infra.ts";
import type { InfraHub } from "./hub.ts";
import { probeFrameable } from "./browser-probe.ts";
import { errorText, isFail, safeDecode } from "./util.ts";
import type { WorkspaceRuntime } from "./workspace-runtime.ts";

const MAX_JSON_BODY = 1024 * 1024;
const MAX_UPLOAD_BODY = 64 * 1024 * 1024;

function sendJson(res: http.ServerResponse, status: number, body: unknown, headOnly = false): void {
  if (res.headersSent) {
    try {
      res.end();
    } catch {
      /* already gone */
    }
    return;
  }
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(payload.length),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(headOnly || status === 204 ? undefined : payload);
}

function readBody(req: http.IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const failWith = (status: number, message: string) => {
      if (done) return;
      done = true;
      const err = new Error(message) as Error & { status?: number };
      err.status = status;
      reject(err);
    };
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        req.pause();
        failWith(413, "Request body too large");
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

async function readJsonObject(req: http.IncomingMessage, limit = MAX_JSON_BODY): Promise<Record<string, unknown>> {
  const raw = await readBody(req, limit);
  if (!raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("Body must be valid JSON"), { status: 400 });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw Object.assign(new Error("Body must be a JSON object"), { status: 400 });
  }
  return parsed as Record<string, unknown>;
}

function str(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function num(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

function bool(v: unknown): boolean {
  return v === true || v === "1" || v === "true";
}

function strList(v: unknown): string[] | undefined {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
  if (typeof v === "string") return v ? v.split(",").map((s) => s.trim()).filter(Boolean) : [];
  return undefined;
}

interface RouteContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  method: string;
  path: string; // path relative to /api/infra/, e.g. "workspaces/open"
  url: URL;
  body: () => Promise<Record<string, unknown>>;
  hub: InfraHub;
}

export async function handleInfraRequest(req: http.IncomingMessage, res: http.ServerResponse, url: URL, hub: InfraHub): Promise<void> {
  const full = safeDecode(url.pathname);
  const rel = full.slice("/api/infra/".length);
  const method = (req.method ?? "GET").toUpperCase();
  const ctx: RouteContext = {
    req,
    res,
    method,
    path: rel,
    url,
    hub,
    body: () => readJsonObject(req, rel === "fs/upload" ? MAX_UPLOAD_BODY : MAX_JSON_BODY),
  };

  try {
    // SSE stream does not follow the JSON response convention.
    if (rel === "stream" && (method === "GET" || method === "HEAD")) {
      return openEventStream(ctx);
    }
    if (method === "HEAD") {
      // HEAD is accepted for every GET route.
      req.method = "GET";
    }
    const active = await hub.ensureStarted();
    const result = await dispatch(ctx, active);
    if (result === undefined) {
      return sendJson(res, 404, { ok: false, status: 404, error: `Unknown infra route: ${method} /api/infra/${rel}` });
    }
    if (isFail(result)) {
      return sendJson(res, result.status || 500, result, req.method === "HEAD");
    }
    return sendJson(res, 200, result, false);
  } catch (err) {
    const status = typeof (err as { status?: unknown }).status === "number" ? ((err as { status: number }).status) : 500;
    sendJson(res, status, { ok: false, status, error: errorText(err) });
  }
}

function openEventStream(ctx: RouteContext): void {
  const { req, res, hub } = ctx;
  req.socket?.setNoDelay(true);
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
    "x-content-type-options": "nosniff",
  });
  res.flushHeaders();
  const send = (event: InfraEvent | { type: "hello"; at: number }) => {
    try {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    } catch {
      /* socket closed */
    }
  };
  send({ type: "hello", at: Date.now() });
  const unsubscribe = hub.subscribe((event) => send(event));
  // Keep-alive comment every 15s so proxies/browsers don't close the stream.
  const ping = setInterval(() => {
    try {
      res.write(`: ping ${Date.now()}\n\n`);
    } catch {
      /* ignore */
    }
  }, 15_000);
  ping.unref?.();
  const cleanup = () => {
    clearInterval(ping);
    unsubscribe();
  };
  req.on("close", cleanup);
  res.on("error", cleanup);
}

/** Wait for ensureStarted to settle if a workspace switch is in flight, then return runtime or throw. */
function needRuntime(active: WorkspaceRuntime | null, hub: InfraHub): WorkspaceRuntime {
  if (active) return active;
  const extra = hub.lastError();
  throw Object.assign(new Error(extra ?? "No workspace is open"), { status: 404 });
}

async function dispatch(c: RouteContext, active: WorkspaceRuntime | null): Promise<unknown> {
  const { hub, method, url, path: p } = c;

  // ── embedded browser frame probe ─────────────────────────────────────────
  if (p === "browser/probe" && method === "GET") {
    return probeFrameable(url.searchParams.get("url") ?? "", url.searchParams.get("parent") ?? "");
  }

  // ── system / workspaces ──────────────────────────────────────────────────
  if (p === "system" && method === "GET") {
    return { ok: true, ...hub.system(), activeId: hub.activeIdOrNull(), error: hub.lastError() };
  }
  if (p === "workspaces" && method === "GET") return hub.list();
  if (p === "workspaces/open" && method === "POST") {
    const b = await c.body();
    return hub.open(str(b.dir ?? b.path));
  }
  if (p === "workspaces/create" && method === "POST") {
    const b = await c.body();
    const req: WorkspaceCreateRequest = {
      parentDir: str(b.parentDir),
      name: str(b.name),
      template: (["empty", "git", "node", "static", "python"] as const).includes(b.template as never) ? (b.template as WorkspaceCreateRequest["template"]) : "empty",
    };
    return hub.createWorkspace(req);
  }
  if (p === "workspaces/switch" && method === "POST") {
    const b = await c.body();
    return hub.switchTo(str(b.id));
  }
  if (p === "workspaces/close" && method === "POST") {
    return hub.closeWorkspace();
  }
  if (p === "workspaces/remove" && method === "POST") {
    const b = await c.body();
    return hub.removeWorkspace(str(b.id));
  }
  if (p === "workspaces/settings" && method === "POST") {
    const b = await c.body();
    return hub.updateSettings(str(b.id), (b.patch && typeof b.patch === "object" ? b.patch : {}) as Partial<WorkspaceSettings>);
  }
  if (p === "workspaces/pin" && method === "POST") {
    const b = await c.body();
    return hub.setPinned(str(b.id), b.pinned === true);
  }
  if (p === "workspaces/info" && method === "GET") {
    const id = url.searchParams.get("id") ?? hub.activeIdOrNull() ?? "";
    const info = await hub.getInfo(id);
    return info ? { ok: true, workspace: info } : { ok: false, status: 404, error: "Workspace not found" };
  }
  if (p === "workspaces/integrity" && method === "GET") {
    const rt = needRuntime(active, hub);
    return { ok: true, report: await rt.integrity() };
  }
  if (p === "workspaces/integrity/last" && method === "GET") {
    const rt = needRuntime(active, hub);
    return { ok: true, report: await rt.lastIntegrity() };
  }

  // ── index ────────────────────────────────────────────────────────────────
  if (p === "index/status" && method === "GET") {
    const rt = needRuntime(active, hub);
    return { ok: true, status: rt.index.status() };
  }
  if (p === "index/scan" && method === "POST") {
    const rt = needRuntime(active, hub);
    const status = await rt.index.scan();
    return { ok: true, status };
  }
  if (p === "index/sync" && method === "POST") {
    const rt = needRuntime(active, hub);
    await rt.index.syncPending();
    return { ok: true, status: rt.index.status() };
  }

  // ── search ───────────────────────────────────────────────────────────────
  if (p === "search" && (method === "GET" || method === "POST")) {
    const rt = needRuntime(active, hub);
    const q = url.searchParams;
    const b = method === "POST" ? await c.body() : {};
    const req: SearchRequest = method === "GET"
      ? {
          query: q.get("q") ?? q.get("query") ?? "",
          kind: (["content", "filename", "folder", "all"].includes(q.get("kind") ?? "") ? (q.get("kind") as SearchRequest["kind"]) : undefined),
          caseSensitive: q.get("case") === "1" || q.get("caseSensitive") === "1",
          regex: q.get("regex") === "1",
          extensions: q.get("ext") ? q.get("ext")!.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
          include: q.get("include") ?? undefined,
          exclude: q.get("exclude") ?? undefined,
          limit: num(q.get("limit")),
          maxFileSize: num(q.get("maxFileSize")),
          searchId: q.get("searchId") ?? undefined,
        }
      : {
          query: str(b.query),
          kind: (["content", "filename", "folder", "all"].includes(str(b.kind)) ? (b.kind as SearchRequest["kind"]) : undefined),
          caseSensitive: bool(b.caseSensitive),
          regex: bool(b.regex),
          extensions: strList(b.extensions),
          include: typeof b.include === "string" ? b.include : undefined,
          exclude: typeof b.exclude === "string" ? b.exclude : undefined,
          limit: num(b.limit),
          maxFileSize: num(b.maxFileSize),
          searchId: typeof b.searchId === "string" ? b.searchId : undefined,
        };
    return rt.search.search(req);
  }
  if (p === "search/cancel" && method === "POST") {
    const rt = needRuntime(active, hub);
    const b = await c.body();
    return { ok: true, cancelled: rt.search.cancel(str(b.searchId)) };
  }

  // ── documents ────────────────────────────────────────────────────────────
  if (p === "documents" && method === "GET") {
    const rt = needRuntime(active, hub);
    return { ok: true, documents: rt.documents.list() };
  }
  if (p === "documents/get" && (method === "GET" || method === "POST")) {
    const rt = needRuntime(active, hub);
    const id = method === "GET" ? url.searchParams.get("docId") ?? "" : str((await c.body()).docId);
    const doc = rt.documents.get(id);
    return doc ? { ok: true, document: doc } : { ok: false, status: 404, error: "Document is not open" };
  }
  if (p === "documents/open" && method === "POST") {
    const rt = needRuntime(active, hub);
    const b = await c.body();
    return rt.documents.open(str(b.path));
  }
  if (p === "documents/read" && (method === "GET" || method === "POST")) {
    // Read-through: returns the open (or newly opened) document for a path.
    const rt = needRuntime(active, hub);
    const raw = method === "GET" ? url.searchParams.get("path") ?? "" : str((await c.body()).path);
    const opened = await rt.documents.open(raw);
    return opened.ok === false ? opened : { ok: true, document: opened.document };
  }
  if (p === "documents/edit" && method === "POST") {
    const rt = needRuntime(active, hub);
    const b = await c.body();
    return rt.documents.edit(str(b.docId), typeof b.content === "string" ? b.content : "", { expectedVersion: num(b.expectedVersion) });
  }
  if (p === "documents/save" && method === "POST") {
    const rt = needRuntime(active, hub);
    const b = await c.body();
    const req: SaveDocumentRequest = { docId: str(b.docId) };
    if (typeof b.content === "string") req.content = b.content;
    if (num(b.expectedVersion) !== undefined) req.expectedVersion = num(b.expectedVersion);
    if (b.force === true) req.force = true;
    return rt.documents.save(req.docId, req);
  }
  if (p === "documents/close" && method === "POST") {
    const rt = needRuntime(active, hub);
    return rt.documents.close(str((await c.body()).docId));
  }
  if (p === "documents/reload" && method === "POST") {
    const rt = needRuntime(active, hub);
    return rt.documents.reload(str((await c.body()).docId));
  }
  if (p === "documents/resync" && method === "POST") {
    const rt = needRuntime(active, hub);
    await rt.documents.resyncAll();
    return { ok: true, documents: rt.documents.list() };
  }

  // ── history / checkpoints ────────────────────────────────────────────────
  if (p === "history" && method === "GET") {
    const rt = needRuntime(active, hub);
    return rt.history.list(Math.min(200, Math.max(1, num(url.searchParams.get("limit")) ?? 50)));
  }
  if (p === "history/get" && method === "GET") {
    const rt = needRuntime(active, hub);
    const id = url.searchParams.get("id") ?? "";
    const info = await rt.history.get(id, { changes: url.searchParams.get("changes") === "1" || url.searchParams.get("changes") === "true", includeFiles: url.searchParams.get("files") === "1" });
    return info ? { ok: true, snapshot: info } : { ok: false, status: 404, error: "Snapshot not found" };
  }
  if (p === "history/create" && method === "POST") {
    const rt = needRuntime(active, hub);
    const b = await c.body();
    const req: CreateSnapshotRequest = {
      label: typeof b.label === "string" ? b.label : undefined,
      kind: typeof b.kind === "string" ? (b.kind as CreateSnapshotRequest["kind"]) : "manual",
      source: typeof b.source === "string" ? (b.source as CreateSnapshotRequest["source"]) : "manual",
      paths: strList(b.paths),
    };
    return { ok: true, snapshot: await rt.history.takeSnapshot(req) };
  }
  if ((p === "history/restore" || p === "checkpoints/restore") && method === "POST") {
    const rt = needRuntime(active, hub);
    const b = await c.body();
    return rt.history.restore(str(b.id), { confirm: b.confirm === true, paths: strList(b.paths) });
  }
  if (p === "history/file" && method === "GET") {
    const rt = needRuntime(active, hub);
    return rt.history.fileHistory(url.searchParams.get("path") ?? "");
  }
  if (p === "history/content" && method === "GET") {
    const rt = needRuntime(active, hub);
    return rt.history.readVersion(url.searchParams.get("hash") ?? "", Math.min(2 * 1024 * 1024, num(url.searchParams.get("maxBytes")) ?? 512 * 1024));
  }
  if (p === "history/diff" && method === "GET") {
    const rt = needRuntime(active, hub);
    return rt.history.diff(url.searchParams.get("a") || null, url.searchParams.get("b") ?? "", {
      path: url.searchParams.get("path") ?? undefined,
      patches: url.searchParams.get("patches") !== "0",
    });
  }
  if (p === "history/versions/diff" && method === "GET") {
    const rt = needRuntime(active, hub);
    return rt.history.diffVersions(
      url.searchParams.get("path") ?? "",
      url.searchParams.get("a") || null,
      url.searchParams.get("b") || null,
    );
  }
  if (p === "history/delete" && method === "POST") {
    const rt = needRuntime(active, hub);
    return rt.history.deleteSnapshot(str((await c.body()).id));
  }
  if (p === "history/flush" && method === "POST") {
    const rt = needRuntime(active, hub);
    return { ok: true, snapshot: await rt.history.flushAutoNow() };
  }
  // Agent 3 checkpoint aliases
  if (p === "checkpoints" && method === "GET") return (needRuntime(active, hub)).history.list(Math.min(200, num(url.searchParams.get("limit")) ?? 50));
  if (p === "checkpoints" && method === "POST") {
    const rt = needRuntime(active, hub);
    const b = await c.body();
    const snapshot = await rt.history.takeSnapshot({
      label: str(b.label, "Checkpoint"),
      kind: (typeof b.kind === "string" ? b.kind : "checkpoint") as CreateSnapshotRequest["kind"],
      source: (typeof b.source === "string" ? b.source : "agent") as CreateSnapshotRequest["source"],
      paths: strList(b.paths ?? b.files),
    });
    return { ok: true, checkpoint: snapshot, snapshot };
  }

  // ── git ──────────────────────────────────────────────────────────────────
  if (p === "git/status" && method === "GET") return needRuntime(active, hub).git.status();
  if (p === "git/branches" && method === "GET") return needRuntime(active, hub).git.branches();
  if (p === "git/branch/switch" && method === "POST") return needRuntime(active, hub).git.switchBranch(str((await c.body()).name));
  if (p === "git/branch/create" && method === "POST") {
    const b = await c.body();
    return needRuntime(active, hub).git.createBranch(str(b.name), typeof b.startPoint === "string" && b.startPoint ? b.startPoint : undefined);
  }
  if (p === "git/stage" && method === "POST") return needRuntime(active, hub).git.stage(strList((await c.body()).paths) ?? []);
  if (p === "git/unstage" && method === "POST") return needRuntime(active, hub).git.unstage(strList((await c.body()).paths) ?? []);
  if (p === "git/diff" && method === "GET") {
    return needRuntime(active, hub).git.diff({
      path: url.searchParams.get("path") ?? undefined,
      staged: url.searchParams.get("staged") === "1" || url.searchParams.get("staged") === "true",
    });
  }
  if (p === "git/commit" && method === "POST") {
    const b = await c.body();
    return needRuntime(active, hub).git.commit(str(b.message), { stageAll: b.stageAll === true, paths: strList(b.paths) });
  }
  if (p === "git/log" && method === "GET") {
    return needRuntime(active, hub).git.log({
      limit: num(url.searchParams.get("limit")),
      skip: num(url.searchParams.get("skip")),
      path: url.searchParams.get("path") ?? undefined,
    });
  }
  if (p === "git/show" && method === "GET") return needRuntime(active, hub).git.show(url.searchParams.get("hash") ?? "");
  if (p === "git/discard" && method === "POST") {
    const b = await c.body();
    return needRuntime(active, hub).git.discard(strList(b.paths) ?? [], b.confirm === true);
  }
  if (p === "git/init" && method === "POST") return needRuntime(active, hub).git.init();

  // ── terminals ────────────────────────────────────────────────────────────
  if (p === "terminals" && method === "GET") {
    const rt = needRuntime(active, hub);
    return { ok: true, sessions: rt.terminal.list(), pty: hub.system().pty };
  }
  if (p === "terminals/create" && method === "POST") {
    const rt = needRuntime(active, hub);
    const b = await c.body();
    const opts: TerminalCreateOptions = {
      cwd: typeof b.cwd === "string" ? b.cwd : undefined,
      cols: num(b.cols),
      rows: num(b.rows),
      shell: typeof b.shell === "string" && b.shell.trim() ? b.shell.trim() : undefined,
    };
    return rt.terminal.create(opts);
  }
  if (p === "terminals/output" && method === "GET") {
    const rt = needRuntime(active, hub);
    return rt.terminal.output(url.searchParams.get("id") ?? "", num(url.searchParams.get("since")) ?? 0);
  }
  if (p === "terminals/input" && method === "POST") {
    const rt = needRuntime(active, hub);
    const b = await c.body();
    return rt.terminal.write(str(b.id), str(b.data));
  }
  if (p === "terminals/resize" && method === "POST") {
    const rt = needRuntime(active, hub);
    const b = await c.body();
    return rt.terminal.resize(str(b.id), num(b.cols) ?? 100, num(b.rows) ?? 30);
  }
  if (p === "terminals/kill" && method === "POST") {
    const rt = needRuntime(active, hub);
    return rt.terminal.kill(str((await c.body()).id));
  }
  if (p === "terminals/remove" && method === "POST") {
    const rt = needRuntime(active, hub);
    return rt.terminal.remove(str((await c.body()).id));
  }

  // ── tasks ────────────────────────────────────────────────────────────────
  if (p === "tasks" && method === "GET") {
    const rt = needRuntime(active, hub);
    const tasks = await rt.tasks.detect();
    return rt.tasks.snapshot(tasks);
  }
  if (p === "tasks/run" && method === "POST") {
    const rt = needRuntime(active, hub);
    const b = await c.body();
    return rt.tasks.start(str(b.taskId), {
      args: strList(b.args),
      env: b.env && typeof b.env === "object" ? (b.env as Record<string, string>) : undefined,
    });
  }
  if (p === "tasks/stop" && method === "POST") {
    const rt = needRuntime(active, hub);
    const b = await c.body();
    return rt.tasks.stop(typeof b.runId === "string" ? b.runId : typeof b.taskId === "string" ? b.taskId : undefined);
  }
  if (p === "tasks/restart" && method === "POST") {
    const rt = needRuntime(active, hub);
    const b = await c.body();
    return rt.tasks.restart(str(b.taskId), { args: strList(b.args) });
  }
  if (p === "tasks/clear" && method === "POST") return needRuntime(active, hub).tasks.clearHistory();

  // ── processes ────────────────────────────────────────────────────────────
  if (p === "processes" && method === "GET") {
    const rt = needRuntime(active, hub);
    return { ok: true, processes: rt.processes.list() };
  }
  if (p === "processes/output" && method === "GET") {
    const rt = needRuntime(active, hub);
    return rt.processes.output(url.searchParams.get("id") ?? "", num(url.searchParams.get("since")) ?? 0);
  }
  if (p === "processes/stop" && method === "POST") {
    const rt = needRuntime(active, hub);
    return rt.processes.stop(str((await c.body()).id));
  }
  if (p === "processes/prune" && method === "POST") {
    const rt = needRuntime(active, hub);
    rt.processes.prune(20);
    return { ok: true, processes: rt.processes.list() };
  }

  // ── preview ──────────────────────────────────────────────────────────────
  if (p === "preview" && method === "GET") {
    const rt = needRuntime(active, hub);
    return { ok: true, state: rt.preview.getState(), console: rt.preview.console() };
  }
  if (p === "preview/start" && method === "POST") {
    const rt = needRuntime(active, hub);
    const b = await c.body();
    const mode = b.mode === "static" || b.mode === "dev" || b.mode === "auto" ? b.mode : "auto";
    return rt.preview.start({ taskId: typeof b.taskId === "string" && b.taskId ? b.taskId : undefined, mode });
  }
  if (p === "preview/stop" && method === "POST") return needRuntime(active, hub).preview.stop();
  if (p === "preview/restart" && method === "POST") return needRuntime(active, hub).preview.restart();
  if (p === "preview/viewport" && method === "POST") {
    const rt = needRuntime(active, hub);
    const b = await c.body();
    return rt.preview.setViewport(num(b.width) ?? 1280, num(b.height) ?? 800);
  }
  if (p === "preview/console" && method === "GET") {
    return { ok: true, lines: needRuntime(active, hub).preview.console() };
  }

  // ── project intelligence ─────────────────────────────────────────────────
  if (p === "project" && method === "GET") {
    const rt = needRuntime(active, hub);
    const overview = await rt.inspector.overview({ refresh: bool(url.searchParams.get("refresh")) });
    return { ok: true, overview };
  }

  // ── enhanced filesystem ──────────────────────────────────────────────────
  if (p === "fs/list" && (method === "GET" || method === "POST")) {
    const rt = needRuntime(active, hub);
    const b = method === "POST" ? await c.body() : {};
    const dir = method === "GET" ? url.searchParams.get("path") ?? "" : str(b.path);
    return rt.fs.listEnhanced(dir);
  }
  if (p === "fs/meta" && (method === "GET" || method === "POST")) {
    const rt = needRuntime(active, hub);
    const b = method === "POST" ? await c.body() : {};
    const target = method === "GET" ? url.searchParams.get("path") ?? "" : str(b.path);
    return rt.fs.metadata(target);
  }
  if (p === "fs/bulk" && method === "POST") {
    const rt = needRuntime(active, hub);
    const b = await c.body();
    const req: FsBulkRequest = {
      op: b.op as FsBulkRequest["op"],
      paths: strList(b.paths) ?? [],
      destination: typeof b.destination === "string" ? b.destination : undefined,
      overwrite: b.overwrite === true,
      confirm: b.confirm === true,
      permanent: b.permanent === true,
    };
    return rt.fs.bulk(req);
  }
  if (p === "fs/upload" && method === "POST") {
    const rt = needRuntime(active, hub);
    const b = await c.body();
    const files = Array.isArray(b.files)
      ? (b.files as Array<Record<string, unknown>>).map((f) => ({ name: str(f?.name), base64: str(f?.base64), overwrite: f?.overwrite === true }))
      : [];
    return rt.fs.upload(str(b.path), files);
  }
  if (p === "fs/trash" && method === "GET") {
    const rt = needRuntime(active, hub);
    return { ok: true, entries: await rt.fs.trashList() };
  }
  if (p === "fs/trash/restore" && method === "POST") return needRuntime(active, hub).fs.restoreTrash(str((await c.body()).id));
  if (p === "fs/trash/purge" && method === "POST") return needRuntime(active, hub).fs.purgeTrash(str((await c.body()).id));
  if (p === "fs/trash/empty" && method === "POST") return needRuntime(active, hub).fs.emptyTrash();

  // ── backups ──────────────────────────────────────────────────────────────
  if (p === "backups" && method === "GET") {
    const rt = needRuntime(active, hub);
    return { ok: true, backups: await rt.backups.list(), schedule: rt.backups.scheduleState() };
  }
  if (p === "backups/create" && method === "POST") {
    const rt = needRuntime(active, hub);
    const b = await c.body();
    return rt.backups.create({ label: typeof b.label === "string" ? b.label : undefined, kind: "manual" });
  }
  if (p === "backups/validate" && method === "POST") return needRuntime(active, hub).backups.validate(str((await c.body()).id));
  if (p === "backups/restore" && method === "POST") {
    const b = await c.body();
    return needRuntime(active, hub).backups.restore(str(b.id), { confirm: b.confirm === true });
  }
  if (p === "backups/remove" && method === "POST") return needRuntime(active, hub).backups.remove(str((await c.body()).id));
  if (p === "backups/schedule" && method === "GET") {
    const rt = needRuntime(active, hub);
    return { ok: true, schedule: rt.backups.scheduleState(), settings: rt.record.settings };
  }
  if (p === "backups/schedule/run" && method === "POST") {
    const rt = needRuntime(active, hub);
    return rt.backups.create({ kind: "scheduled", label: "Scheduled backup (manual trigger)" });
  }

  return undefined;
}

export type { InfraFail };
export { sendJson as sendInfraJson };
