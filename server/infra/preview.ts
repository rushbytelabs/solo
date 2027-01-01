/**
 * SOLO infra — live preview service.
 *
 * Detects the project's dev command (or falls back to a built-in static file
 * server), starts it through the shared ProcessManager, discovers the URL the
 * server actually announces (or the PORT it was given), probes it until it
 * answers, then keeps watching: console lines, runtime errors, exit codes.
 * Restart/stop/viewport are exposed through the shared PreviewState contract.
 */
import { createReadStream, existsSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { stat, readdir } from "node:fs/promises";
import path from "node:path";
import type {
  InfraEvent,
  InfraFail,
  PreviewConsoleLine,
  PreviewState,
  PreviewViewport,
  ProcessInfo,
  ProcessOutputChunk,
  WorkspaceSettings,
} from "../../shared/infra.ts";
import { isInternalPath } from "./ignore.ts";
import type { ProcessManager } from "./processes.ts";
import type { TaskRunner } from "./tasks.ts";
import { pickDevTask } from "./tasks.ts";
import { clamp, errorText, newId, normalizeRelPath, stripAnsi } from "./util.ts";

const READY_TIMEOUT_MS = 40_000;
const PROBE_INTERVAL_MS = 250;
const MAX_CONSOLE_LINES = 400;
const MAX_ERRORS = 20;

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".wasm": "application/wasm",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".pdf": "application/pdf",
};

export function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error("no port assigned"))));
    });
  });
}

function probeHttp(url: string, timeoutMs = 1500): Promise<number | null> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v: number | null) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    const req = http.get(url, { timeout: timeoutMs, headers: { accept: "*/*" } }, (res) => {
      res.resume();
      done(res.statusCode ?? 0);
    });
    req.on("timeout", () => {
      req.destroy();
      done(null);
    });
    req.on("error", () => done(null));
    setTimeout(() => {
      req.destroy();
      done(null);
    }, timeoutMs + 200).unref?.();
  });
}

interface UrlCandidate {
  url: string;
  port: number;
  score: number;
}

function extractUrlCandidates(text: string, preferredPort: number): UrlCandidate[] {
  const out: UrlCandidate[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    let u = raw.replace(/[),.;]+$/g, "").replace(/\x1b.*$/, "");
    try {
      const parsed = new URL(u);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
      const host = parsed.hostname;
      if (host === "0.0.0.0" || host === "[::]" || host === "::") parsed.hostname = "127.0.0.1";
      if (host === "[::1]" || host === "::1") parsed.hostname = "127.0.0.1";
      u = parsed.toString();
      const key = u;
      if (seen.has(key)) return;
      seen.add(key);
      const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
      let score = 1;
      if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") score += 3;
      if (port === preferredPort) score += 2;
      if (/localhost/i.test(u)) score += 1;
      if (u.length > 80) score -= 1;
      // Vite prints both local and "Network" URLs; localhost already scores highest.
      out.push({ url: u.endsWith("/") ? u : `${u}/`, port, score });
    } catch {
      /* not a URL */
    }
  };
  const re = /https?:\/\/[^\s"'<>`]+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) push(m[0]);
  return out;
}

export interface PreviewServiceOptions {
  workspaceId: string;
  root: string;
  processes: ProcessManager;
  tasks: TaskRunner;
  emit: (event: InfraEvent) => void;
  getSettings: () => Pick<WorkspaceSettings, "previewViewport">;
  updateSettings: (patch: Partial<WorkspaceSettings>) => Promise<unknown> | unknown;
}

export class PreviewService {
  readonly workspaceId: string;
  private readonly root: string;
  private readonly processes: ProcessManager;
  private readonly tasks: TaskRunner;
  private readonly emit: (event: InfraEvent) => void;
  private readonly getSettings: () => Pick<WorkspaceSettings, "previewViewport">;
  private readonly updateSettings: (patch: Partial<WorkspaceSettings>) => Promise<unknown> | unknown;

  private state: PreviewState;
  private staticServer: http.Server | null = null;
  private staticPort: number | null = null;
  private probeTimer: ReturnType<typeof setInterval> | null = null;
  private readyTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribe: () => void;
  private consoleLines: PreviewConsoleLine[] = [];
  private lineBuffers = new Map<string, string>();
  private partialAnsi = "";
  private candidates: UrlCandidate[] = [];
  private preferredPort: number | null = null;
  private mode: "dev-server" | "static" | null = null;
  private starting = false;

  constructor(opts: PreviewServiceOptions) {
    this.workspaceId = opts.workspaceId;
    this.root = path.resolve(opts.root);
    this.processes = opts.processes;
    this.tasks = opts.tasks;
    this.emit = opts.emit;
    this.getSettings = opts.getSettings;
    this.updateSettings = opts.updateSettings;
    this.state = this.emptyState();
    this.unsubscribe = opts.processes.onUpdate((info) => this.onProcessUpdate(info));
  }

  private emptyState(): PreviewState {
    return {
      workspaceId: this.workspaceId,
      status: "idle",
      url: null,
      port: null,
      command: null,
      mode: null,
      processId: null,
      startedAt: null,
      readyAt: null,
      exitCode: null,
      error: null,
      httpStatus: null,
      recentErrors: [],
      viewport: { ...this.getSettings().previewViewport },
    };
  }

  getState(): PreviewState {
    return { ...this.state, viewport: { ...this.state.viewport }, recentErrors: [...this.state.recentErrors] };
  }

  console(): PreviewConsoleLine[] {
    return this.consoleLines.slice(-MAX_CONSOLE_LINES);
  }

  private setState(patch: Partial<PreviewState>): void {
    this.state = { ...this.state, ...patch };
    try {
      this.emit({ type: "preview.state", at: Date.now(), workspaceId: this.workspaceId, state: this.getState() });
    } catch {
      /* ignore */
    }
  }

  // ── start / stop / restart ───────────────────────────────────────────────

  async start(opts: { taskId?: string; mode?: "auto" | "static" | "dev" } = {}): Promise<{ ok: true; state: PreviewState } | InfraFail> {
    if (this.starting) return { ok: false, status: 409, error: "Preview is already starting" };
    if (this.state.status === "running" || this.state.status === "ready") {
      return { ok: true, state: this.getState() };
    }
    this.starting = true;
    try {
      // Clean any stale resources first.
      await this.teardown();

      this.consoleLines = [];
      this.candidates = [];
      this.lineBuffers.clear();
      this.partialAnsi = "";
      this.preferredPort = null;

      let mode: "dev-server" | "static" | null = null;
      let task = null as Awaited<ReturnType<TaskRunner["detect"]>>[number] | null;
      if (opts.mode !== "static") {
        const tasks = await this.tasks.detect();
        task = opts.taskId ? (tasks.find((t) => t.id === opts.taskId) ?? null) : pickDevTask(tasks);
        if (opts.taskId && !task) return { ok: false, status: 404, error: `Task not found: ${opts.taskId}` };
        if (task) mode = "dev-server";
      }
      if (!task) {
        if (opts.mode === "dev") return { ok: false, status: 404, error: "No development server task detected for this project" };
        mode = "static";
      }

      if (mode === "static") return this.startStatic();

      // dev-server
      const port = await getFreePort();
      this.preferredPort = port;
      this.mode = "dev-server";
      const started = this.processes.start({
        kind: "preview",
        workspaceId: this.workspaceId,
        label: `preview: ${task!.label}`,
        command: task!.line,
        cwd: this.root,
        env: { PORT: String(port), BROWSER: "none" },
      });
      if (started.ok === false) return started;
      this.setState({
        status: "starting",
        url: null,
        port: null,
        command: task!.line,
        mode: "dev-server",
        processId: started.process.id,
        startedAt: Date.now(),
        readyAt: null,
        exitCode: null,
        error: null,
        httpStatus: null,
        recentErrors: [],
      });
      this.startReadyWatcher(port);
      return { ok: true, state: this.getState() };
    } finally {
      this.starting = false;
    }
  }

  private async startStatic(): Promise<{ ok: true; state: PreviewState } | InfraFail> {
    let indexFile: string | null = null;
    for (const candidate of ["index.html", "public/index.html"]) {
      if (existsSync(path.join(this.root, candidate))) {
        indexFile = candidate;
        break;
      }
    }
    if (!indexFile && !existsSync(this.root)) return { ok: false, status: 404, error: "Workspace folder does not exist" };
    let port: number;
    try {
      port = await getFreePort();
    } catch (err) {
      return { ok: false, status: 500, error: `Could not allocate a preview port: ${errorText(err)}` };
    }
    const server = http.createServer((req, res) => {
      void this.serveStatic(req, res, indexFile !== null);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => resolve());
      });
    } catch (err) {
      return { ok: false, status: 500, error: `Could not start the static preview server: ${errorText(err)}` };
    }
    server.unref();
    this.staticServer = server;
    this.staticPort = port;
    this.mode = "static";
    this.setState({
      status: "ready",
      url: `http://127.0.0.1:${port}/`,
      port,
      command: "built-in static server",
      mode: "static",
      processId: null,
      startedAt: Date.now(),
      readyAt: Date.now(),
      exitCode: null,
      error: null,
      httpStatus: 200,
      recentErrors: [],
    });
    return { ok: true, state: this.getState() };
  }

  private async serveStatic(req: http.IncomingMessage, res: http.ServerResponse, hasIndex: boolean): Promise<void> {
    try {
      const rawUrl = (req.url ?? "/").split("?")[0];
      let decoded: string;
      try {
        decoded = decodeURIComponent(rawUrl);
      } catch {
        res.writeHead(400).end("Bad request");
        return;
      }
      let rel = normalizeRelPath(decoded.replace(/^\/+/, ""));
      if (rel === null) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      if (rel === "" || rel.endsWith("/")) rel = `${rel}index.html`;
      if (isInternalPath(rel)) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      let abs = path.join(this.root, rel);
      if (!abs.startsWith(this.root + path.sep) && abs !== this.root) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      const servedIndex = rel.endsWith("index.html");
      let dirAbs: string | null = servedIndex ? path.dirname(abs) : null;
      let st = await stat(abs).catch(() => null);
      if (st?.isDirectory()) {
        dirAbs = abs;
        abs = path.join(abs, "index.html");
        st = await stat(abs).catch(() => null);
      }
      if ((!st || !st.isFile()) && dirAbs) {
        // No index.html in this folder: show a listing instead of a dead 404.
        const dirSt = await stat(dirAbs).catch(() => null);
        if (dirSt?.isDirectory()) {
          await this.sendListing(res, dirAbs);
          return;
        }
      }
      if (!st || !st.isFile()) {
        // SPA fallback: serve index.html for extension-less routes when one exists.
        if (hasIndex && !path.extname(rel)) {
          const fallback = path.join(this.root, "index.html");
          const fst = await stat(fallback).catch(() => null);
          if (fst?.isFile()) {
            res.writeHead(200, { "content-type": MIME[".html"], "cache-control": "no-store" });
            createReadStream(fallback).pipe(res);
            return;
          }
        }
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not found");
        return;
      }
      const mime = MIME[path.extname(abs).toLowerCase()] ?? "application/octet-stream";
      res.writeHead(200, { "content-type": mime, "content-length": String(st.size), "cache-control": "no-store" });
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      createReadStream(abs).pipe(res);
    } catch (err) {
      if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      res.end(`Preview error: ${errorText(err)}`);
    }
  }

  /**
   * Directory listing for static workspaces without an index.html — a plain
   * folder (docs, notes, assets) still previews as something useful.
   */
  private async sendListing(res: http.ServerResponse, dirAbs: string): Promise<void> {
    const entries = await readdir(dirAbs, { withFileTypes: true }).catch(() => []);
    const relDir = path.relative(this.root, dirAbs).split(path.sep).join("/");
    const visible = entries
      .filter((e) => e.name !== "index.html" && !isInternalPath(relDir ? `${relDir}/${e.name}` : e.name))
      .sort((a, b) => {
        const ad = a.isDirectory() ? 0 : 1;
        const bd = b.isDirectory() ? 0 : 1;
        return ad - bd || a.name.localeCompare(b.name);
      });
    const esc = (s: string) =>
      s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const where = relDir ? `${relDir}/` : path.basename(this.root) || "workspace";
    const items = visible
      .map((e) => {
        const href = encodeURIComponent(e.name) + (e.isDirectory() ? "/" : "");
        return `<li><a href="${href}">${esc(e.name)}${e.isDirectory() ? "/" : ""}</a></li>`;
      })
      .join("\n    ");
    const parent = relDir ? `<li><a class="up" href="../">../</a></li>` : "";
    const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${esc(where)} — SOLO preview</title>
<style>
  :root{color-scheme:dark}
  body{margin:0;padding:40px 28px;background:#0b0b0e;color:#ececf0;font:14px/1.5 "Segoe UI",system-ui,sans-serif}
  main{max-width:640px;margin:0 auto}
  h1{font-size:16px;font-weight:600;margin:0 0 4px}
  p{margin:0 0 18px;color:#8b8b97;font-size:12.5px}
  ul{list-style:none;margin:0;padding:0;border:1px solid rgba(255,255,255,.08);border-radius:10px;overflow:hidden}
  li+li{border-top:1px solid rgba(255,255,255,.06)}
  a{display:block;padding:9px 12px;color:#c9c3ff;text-decoration:none}
  a:hover{background:rgba(145,132,245,.12);color:#fff}
  a.up{color:#8b8b97}
  .empty{padding:14px 12px;color:#8b8b97}
</style></head>
<body><main>
  <h1>${esc(where)}</h1>
  <p>No index.html here — showing the folder contents instead.</p>
  <ul>
    ${parent}
    ${items || `<li class="empty">This folder is empty.</li>`}
  </ul>
</main></body></html>`;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(html);
  }

  private startReadyWatcher(fallbackPort: number): void {
    this.stopWatchers();
    let attempts = 0;
    const deadline = Date.now() + READY_TIMEOUT_MS;
    this.probeTimer = setInterval(() => {
      void (async () => {
        if (this.state.status !== "starting") {
          this.stopWatchers();
          return;
        }
        attempts++;
        if (Date.now() > deadline) {
          await this.failReady(`Timed out after ${Math.round(READY_TIMEOUT_MS / 1000)}s waiting for the dev server to respond`);
          return;
        }
        // Rank discovered URLs; probe the best candidate + the assigned PORT.
        const urls = this.urlsToTry(fallbackPort);
        for (const u of urls) {
          const status = await probeHttp(u, 1200);
          if (status !== null) {
            if (this.state.status !== "starting") return;
            let port = fallbackPort;
            try {
              const parsed = new URL(u);
              port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
            } catch {
              /* keep fallback */
            }
            this.stopWatchers();
            this.setState({ status: "ready", url: u, port, httpStatus: status, readyAt: Date.now(), error: null });
            return;
          }
        }
        if (attempts % 8 === 0) {
          // Periodic nudge to the UI while probing.
          this.emit({ type: "preview.state", at: Date.now(), workspaceId: this.workspaceId, state: this.getState() });
        }
      })();
    }, PROBE_INTERVAL_MS);
    this.probeTimer.unref?.();
  }

  private urlsToTry(fallbackPort: number): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const sorted = [...this.candidates].sort((a, b) => b.score - a.score || a.url.length - b.url.length);
    for (const c of sorted) {
      if (!seen.has(c.url)) {
        seen.add(c.url);
        out.push(c.url);
      }
    }
    const fallback = `http://127.0.0.1:${fallbackPort}/`;
    if (!seen.has(fallback)) out.push(fallback);
    return out.slice(0, 6);
  }

  private stopWatchers(): void {
    if (this.probeTimer) {
      clearInterval(this.probeTimer);
      this.probeTimer = null;
    }
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
  }

  private async failReady(message: string): Promise<void> {
    this.stopWatchers();
    const pid = this.state.processId;
    if (pid) {
      void this.processes.stop(pid).catch(() => {});
    }
    this.addError(message);
    this.setState({ status: "failed", error: message, url: null, port: null });
    this.emit({ type: "preview.error", at: Date.now(), workspaceId: this.workspaceId, message });
  }

  async stop(): Promise<{ ok: true; state: PreviewState }> {
    const wasActive = this.state.status === "starting" || this.state.status === "running" || this.state.status === "ready";
    await this.teardown();
    if (wasActive) {
      this.setState({ status: "stopped", url: null, port: null, processId: null, readyAt: null });
    } else if (this.state.status === "failed") {
      this.setState({ status: "stopped", url: null, port: null, processId: null });
    }
    return { ok: true, state: this.getState() };
  }

  private async teardown(): Promise<void> {
    this.stopWatchers();
    const procId = this.state.processId;
    if (procId) {
      await this.processes.stop(procId, 3000).catch(() => undefined);
    }
    if (this.staticServer) {
      await new Promise<void>((resolve) => {
        this.staticServer!.close(() => resolve());
        setTimeout(resolve, 500).unref?.();
      });
      this.staticServer = null;
      this.staticPort = null;
    }
  }

  async restart(): Promise<{ ok: true; state: PreviewState } | InfraFail> {
    const taskLine = this.state.command;
    const mode = this.mode;
    await this.stop();
    if (mode === "static") return this.start({ mode: "static" });
    // Find the task whose line matches the previous run, if any.
    const tasks = await this.tasks.detect();
    const prevTask = tasks.find((t) => t.line === taskLine);
    return this.start(prevTask ? { taskId: prevTask.id } : {});
  }

  // ── process events ───────────────────────────────────────────────────────

  private onProcessUpdate(info: ProcessInfo): void {
    if (info.kind !== "preview") return;
    if (info.id !== this.state.processId) return;
    if (info.state === "exited" || info.state === "failed" || info.state === "stopped") {
      const code = info.exitCode;
      this.stopWatchers();
      if (this.state.status === "ready" || this.state.status === "running") {
        this.setState({ status: "stopped", exitCode: code, url: null, port: null, readyAt: null });
      } else if (this.state.status === "starting") {
        const msg = `Preview server exited before it became ready (code ${code ?? "?"})`;
        this.addError(msg);
        this.setState({ status: "failed", exitCode: code, error: msg });
        this.emit({ type: "preview.error", at: Date.now(), workspaceId: this.workspaceId, message: msg });
      } else {
        this.setState({ exitCode: code });
      }
    }
  }

  /** Feed output from the infra event router (process.output). */
  handleOutput(processId: string, chunk: ProcessOutputChunk): void {
    if (processId !== this.state.processId) return;
    const cleaned = stripAnsi(chunk.data);
    for (const line of this.consumeLines(processId, cleaned)) {
      this.onConsoleLine(processId, chunk.stream, line);
    }
  }

  private consumeLines(processId: string, text: string): string[] {
    const prev = this.lineBuffers.get(processId) ?? "";
    const combined = prev + text;
    const parts = combined.split(/\r?\n/);
    const rest = parts.pop() ?? "";
    // Carriage-return progress lines (vite/webpack) overwrite: keep last segment.
    const tail = rest.split("\r").pop() ?? "";
    this.lineBuffers.set(processId, tail.slice(-4000));
    return parts.map((l) => l.replace(/\r/g, "")).filter((l) => l.length > 0);
  }

  private onConsoleLine(processId: string, stream: "stdout" | "stderr", rawLine: string): void {
    const text = rawLine.replace(/\s+$/, "");
    if (!text) return;
    if (this.state.status === "starting") {
      const found = extractUrlCandidates(text, this.preferredPort ?? 0);
      if (found.length > 0) {
        this.candidates.push(...found);
        if (this.candidates.length > 40) this.candidates.splice(0, this.candidates.length - 40);
      }
    }
    const level: PreviewConsoleLine["level"] =
      stream === "stderr" || /\b(error|ERR!|EADDRINUSE|Failed to compile|Unhandled|Uncaught)\b/i.test(text)
        ? "error"
        : /\bwarn(ing)?\b/i.test(text)
          ? "warn"
          : "log";
    const line: PreviewConsoleLine = { processId, stream, level, text: text.slice(0, 2000), at: Date.now() };
    this.consoleLines.push(line);
    if (this.consoleLines.length > MAX_CONSOLE_LINES) this.consoleLines.splice(0, this.consoleLines.length - MAX_CONSOLE_LINES);
    this.emit({ type: "preview.console", at: line.at, workspaceId: this.workspaceId, line });
    if (level === "error") {
      this.addError(line.text);
      this.emit({ type: "preview.error", at: line.at, workspaceId: this.workspaceId, message: line.text });
    }
  }

  private addError(message: string): void {
    const errs = [...this.state.recentErrors, message.slice(0, 500)];
    this.setState({ recentErrors: errs.slice(-MAX_ERRORS) });
  }

  // ── viewport ─────────────────────────────────────────────────────────────

  async setViewport(width: number, height: number): Promise<{ ok: true; viewport: PreviewViewport }> {
    const viewport: PreviewViewport = { width: clamp(width, 240, 3840), height: clamp(height, 240, 2160) };
    await this.updateSettings({ previewViewport: viewport });
    this.setState({ viewport });
    return { ok: true, viewport };
  }

  async dispose(): Promise<void> {
    this.unsubscribe();
    await this.teardown();
  }
}

export { newId as newPreviewId };
