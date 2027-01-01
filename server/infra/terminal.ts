/**
 * SOLO infra — integrated terminal service.
 *
 * Real PSY sessions via `node-pty` (optional native dependency, loaded
 * dynamically) with a pipe-backed shell fallback when the module is missing.
 * Multiple sessions per workspace, input/output streaming via the infra event
 * stream, resize handling, explicit termination and persisted scrollback so
 * shells can be restored (read-only history) after a server restart.
 *
 * Terminal processes are owned by the server process; `dispose()` kills every
 * live session so shutdown never leaves orphaned shells.
 */
import { spawn as spawnChild, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import type {
  InfraEvent,
  InfraFail,
  TerminalChunk,
  TerminalCreateOptions,
  TerminalOutputResponse,
  TerminalSessionInfo,
} from "../../shared/infra.ts";
import { newId } from "./util.ts";
import { killProcessTree } from "./proc-kill.ts";
import { atomicWriteJson, clamp, errorText, readJsonFile } from "./util.ts";

interface PtyDisposable {
  dispose(): void;
}

interface PtyProcess {
  pid: number;
  onData(cb: (data: string) => void): PtyDisposable;
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): PtyDisposable;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
}

interface PtyModule {
  spawn(
    file: string,
    args: string[] | string,
    opts: { name?: string; cols: number; rows: number; cwd: string; env: Record<string, string> },
  ): PtyProcess;
}

let ptyModule: PtyModule | null | undefined;
let ptyLoadError = "";

function loadPty(): PtyModule | null {
  if (ptyModule !== undefined) return ptyModule;
  try {
    const require = createRequire(import.meta.url);
    let mod: PtyModule;
    try {
      mod = require("node-pty") as PtyModule;
    } catch (firstError) {
      // Packaged server: node-pty ships as `pty/` next to the bundled index.cjs
      // (outside node_modules, loaded through the same require).
      try {
        mod = require("./pty") as PtyModule;
      } catch {
        throw firstError;
      }
    }
    if (typeof mod?.spawn !== "function") throw new Error("node-pty has no spawn()");
    ptyModule = mod;
  } catch (err) {
    ptyModule = null;
    ptyLoadError = errorText(err);
  }
  return ptyModule;
}

export function ptyAvailable(): { available: boolean; error: string } {
  const mod = loadPty();
  return { available: mod !== null, error: mod ? "" : ptyLoadError };
}

export interface ShellChoice {
  file: string;
  args: string[];
  label: string;
}

/** Detect the interactive shell for the current platform. */
export function detectShell(override?: string | null): ShellChoice {
  const isWin = process.platform === "win32";
  const explicit = (override ?? process.env.SOLO_SHELL ?? "").trim();
  if (explicit) {
    const base = path.basename(explicit).toLowerCase();
    const args = base.includes("powershell") || base.includes("pwsh") ? ["-NoLogo"] : base.includes("bash") || base.includes("zsh") ? ["-i"] : [];
    return { file: explicit, args, label: base };
  }
  if (isWin) {
    const comspec = process.env.ComSpec || "cmd.exe";
    const base = path.basename(comspec).toLowerCase();
    return { file: comspec, args: [], label: base };
  }
  const shell = process.env.SHELL || "/bin/bash";
  const base = path.basename(shell).toLowerCase();
  const args = /(bash|zsh|fish|sh)$/.test(base) ? ["-i"] : [];
  return { file: shell, args, label: base };
}

function cleanEnv(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") out[k] = v;
  }
  out.TERM = "xterm-256color";
  out.COLORTERM = "truecolor";
  out.SOLO_WORKSPACE = root;
  if (process.platform === "win32") out.TERM_PROGRAM = "solo";
  return out;
}

interface TerminalRecord {
  info: TerminalSessionInfo;
  chunks: TerminalChunk[];
  nextSeq: number;
  pty: PtyProcess | null;
  child: ChildProcess | null;
  chunkSubs: PtyDisposable[];
  persistTimer: ReturnType<typeof setTimeout> | null;
  killTimer: ReturnType<typeof setTimeout> | null;
  exited: boolean;
  /** Tail of the last output line for a friendly session title. */
  lastLine: string;
}

const MAX_CHUNKS = 2500;
const MAX_CHUNK_CHARS = 64 * 1024;
const PERSIST_CHUNKS = 600;
const PERSIST_DEBOUNCE_MS = 600;

export interface TerminalServiceOptions {
  workspaceId: string;
  root: string;
  /** `<root>/.solo/terminals` */
  stateDir: string;
  shell?: string | null;
  emit: (event: InfraEvent) => void;
}

export class TerminalService {
  readonly workspaceId: string;
  private readonly root: string;
  private readonly stateDir: string;
  private shellOverride: string | null;
  private readonly emit: (event: InfraEvent) => void;
  private sessions = new Map<string, TerminalRecord>();
  private restored = false;

  /** Change the shell used by subsequently created sessions. */
  setShellOverride(shell: string | null): void {
    this.shellOverride = shell;
  }

  constructor(opts: TerminalServiceOptions) {
    this.workspaceId = opts.workspaceId;
    this.root = path.resolve(opts.root);
    this.stateDir = opts.stateDir;
    this.shellOverride = opts.shell ?? null;
    this.emit = opts.emit;
  }

  // ── persistence ──────────────────────────────────────────────────────────

  private stateFile(id: string): string {
    return path.join(this.stateDir, `${id}.json`);
  }

  /** Load persisted scrollback from a previous server run (read-only sessions). */
  async restorePersisted(): Promise<void> {
    if (this.restored) return;
    this.restored = true;
    let names: string[];
    try {
      names = await readdir(this.stateDir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -5);
      if (this.sessions.has(id)) continue;
      const saved = await readJsonFile<{ info: TerminalSessionInfo; chunks: TerminalChunk[]; nextSeq?: number }>(path.join(this.stateDir, name));
      if (!saved?.info || !Array.isArray(saved.chunks) || saved.info.id !== id) continue;
      const info: TerminalSessionInfo = {
        ...saved.info,
        state: "exited",
        pid: null,
        restored: true,
        workspaceId: this.workspaceId,
      };
      this.sessions.set(id, {
        info,
        chunks: saved.chunks.slice(-MAX_CHUNKS),
        nextSeq: saved.nextSeq ?? (saved.chunks[saved.chunks.length - 1]?.seq ?? 0) + 1,
        pty: null,
        child: null,
        chunkSubs: [],
        persistTimer: null,
        killTimer: null,
        exited: true,
        lastLine: "",
      });
    }
  }

  private schedulePersist(rec: TerminalRecord): void {
    if (rec.persistTimer) return;
    rec.persistTimer = setTimeout(() => {
      rec.persistTimer = null;
      void this.persist(rec);
    }, PERSIST_DEBOUNCE_MS);
    rec.persistTimer.unref?.();
  }

  private async persist(rec: TerminalRecord): Promise<void> {
    try {
      await mkdir(this.stateDir, { recursive: true });
      await atomicWriteJson(this.stateFile(rec.info.id), {
        info: { ...rec.info, pid: null },
        chunks: rec.chunks.slice(-PERSIST_CHUNKS),
        nextSeq: rec.nextSeq,
      });
    } catch {
      /* scrollback persistence is best-effort */
    }
  }

  // ── public API ───────────────────────────────────────────────────────────

  list(): TerminalSessionInfo[] {
    return [...this.sessions.values()].map((r) => ({ ...r.info })).sort((a, b) => a.createdAt - b.createdAt);
  }

  get(id: string): TerminalSessionInfo | null {
    const r = this.sessions.get(id);
    return r ? { ...r.info } : null;
  }

  get runningCount(): number {
    let n = 0;
    for (const r of this.sessions.values()) if (r.info.state === "running") n++;
    return n;
  }

  create(opts: TerminalCreateOptions = {}): { ok: true; session: TerminalSessionInfo } | InfraFail {
    const cols = clamp(opts.cols ?? 100, 10, 500);
    const rows = clamp(opts.rows ?? 30, 4, 200);
    let cwd = this.root;
    if (opts.cwd) {
      const resolved = path.resolve(this.root, opts.cwd);
      if (resolved !== this.root && !resolved.startsWith(this.root + path.sep)) {
        return { ok: false, status: 400, error: "cwd must stay inside the workspace" };
      }
      // A synthetic or missing folder (mock workspace label, deleted
      // subfolder) must not break the shell: fall back to the workspace root.
      if (existsSync(resolved)) cwd = resolved;
    }
    const shell = detectShell(opts.shell ?? this.shellOverride);
    const env = cleanEnv(this.root);
    const id = newId("term");
    const info: TerminalSessionInfo = {
      id,
      workspaceId: this.workspaceId,
      cwd,
      shell: shell.label || path.basename(shell.file),
      cols,
      rows,
      state: "running",
      pty: false,
      pid: null,
      createdAt: Date.now(),
      exitCode: null,
      title: `Shell (${shell.label || path.basename(shell.file)})`,
    };
    const rec: TerminalRecord = {
      info,
      chunks: [],
      nextSeq: 1,
      pty: null,
      child: null,
      chunkSubs: [],
      persistTimer: null,
      killTimer: null,
      exited: false,
      lastLine: "",
    };

    const pty = loadPty();
    if (pty) {
      try {
        const proc = pty.spawn(shell.file, shell.args, {
          name: "xterm-256color",
          cols,
          rows,
          cwd,
          env,
        });
        rec.pty = proc;
        rec.info.pty = true;
        rec.info.pid = proc.pid;
        this.sessions.set(id, rec);
        rec.chunkSubs.push(proc.onData((data) => this.onData(rec, data)));
        rec.chunkSubs.push(
          proc.onExit(({ exitCode }) => {
            this.onExit(rec, typeof exitCode === "number" ? exitCode : null);
          }),
        );
        this.emitCreated(rec);
        return { ok: true, session: { ...rec.info } };
      } catch (err) {
        // Fall through to the pipe shell.
        rec.info.pty = false;
        this.onData(rec, `\r\n[solo] PTY spawn failed, using pipe shell: ${errorText(err)}\r\n`);
      }
    }

    try {
      const child = spawnChild(shell.file, shell.args, { cwd, env, stdio: "pipe", windowsHide: true });
      rec.child = child;
      rec.info.pid = child.pid ?? null;
      this.sessions.set(id, rec);
      child.stdout?.on("data", (b: Buffer) => this.onData(rec, b.toString("utf8")));
      child.stderr?.on("data", (b: Buffer) => this.onData(rec, b.toString("utf8")));
      child.stdin?.on("error", () => {});
      child.on("error", (err) => {
        this.onData(rec, `\r\n[solo] shell error: ${errorText(err)}\r\n`);
        this.onExit(rec, 1);
      });
      child.on("exit", (code) => this.onExit(rec, code));
      if (!pty) {
        this.onData(rec, `[solo] node-pty unavailable${ptyLoadError ? ` (${ptyLoadError})` : ""}; pipe shell mode.\r\n`);
      }
      this.emitCreated(rec);
      return { ok: true, session: { ...rec.info } };
    } catch (err) {
      this.sessions.delete(id);
      return { ok: false, status: 500, error: `Could not start ${shell.file}: ${errorText(err)}` };
    }
  }

  private emitCreated(rec: TerminalRecord): void {
    this.emit({ type: "terminal.created", at: Date.now(), workspaceId: this.workspaceId, session: { ...rec.info } });
    this.schedulePersist(rec);
  }

  private onData(rec: TerminalRecord, raw: string): void {
    if (!raw || rec.exited) return;
    // Bound pathological single chunks so a `yes` never eats memory.
    let data = raw;
    while (data.length > 0) {
      const piece = data.length > MAX_CHUNK_CHARS ? data.slice(0, MAX_CHUNK_CHARS) : data;
      data = data.length > MAX_CHUNK_CHARS ? data.slice(MAX_CHUNK_CHARS) : "";
      const seq = rec.nextSeq++;
      const chunk: TerminalChunk = { seq, data: piece, at: Date.now() };
      rec.chunks.push(chunk);
      if (rec.chunks.length > MAX_CHUNKS) rec.chunks.splice(0, rec.chunks.length - MAX_CHUNKS);
      this.emit({ type: "terminal.data", at: chunk.at, workspaceId: this.workspaceId, sessionId: rec.info.id, seq, data: piece });
    }
    // Derive a title from the tail of output (OSC sequences stripped, last non-empty line).
    const stripped = raw.replace(/\u001b\][^\u0007]*\u0007/g, "").replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
    for (const line of stripped.split(/\r?\n/)) {
      const t = line.replace(/[\r\u0007]/g, "").trim();
      if (t) rec.lastLine = t.slice(-80);
    }
    if (rec.lastLine && rec.info.title.startsWith("Shell (")) rec.info.title = rec.lastLine.slice(0, 60);
    this.schedulePersist(rec);
  }

  private onExit(rec: TerminalRecord, exitCode: number | null): void {
    if (rec.exited) return;
    rec.exited = true;
    rec.info.state = "exited";
    rec.info.exitCode = exitCode;
    rec.info.pid = null;
    if (rec.killTimer) {
      clearTimeout(rec.killTimer);
      rec.killTimer = null;
    }
    for (const sub of rec.chunkSubs) {
      try {
        sub.dispose();
      } catch {
        /* ignore */
      }
    }
    rec.chunkSubs = [];
    rec.pty = null;
    rec.child = null;
    const notice = `\r\n[solo] process exited with code ${exitCode ?? "?"}\r\n`;
    const seq = rec.nextSeq++;
    rec.chunks.push({ seq, data: notice, at: Date.now() });
    if (rec.chunks.length > MAX_CHUNKS) rec.chunks.splice(0, rec.chunks.length - MAX_CHUNKS);
    this.emit({ type: "terminal.data", at: Date.now(), workspaceId: this.workspaceId, sessionId: rec.info.id, seq, data: notice });
    this.emit({ type: "terminal.exit", at: Date.now(), workspaceId: this.workspaceId, sessionId: rec.info.id, exitCode });
    void this.persist(rec);
  }

  write(id: string, data: string): { ok: true } | InfraFail {
    const rec = this.sessions.get(id);
    if (!rec) return { ok: false, status: 404, error: "Terminal session not found" };
    if (rec.info.state !== "running") return { ok: false, status: 409, error: "Terminal session has exited" };
    if (typeof data !== "string" || data.length === 0) return { ok: true };
    if (data.length > 1024 * 1024) return { ok: false, status: 413, error: "Input too large" };
    try {
      if (rec.pty) rec.pty.write(data);
      else if (rec.child?.stdin && rec.child.stdin.writable) rec.child.stdin.write(data);
      else return { ok: false, status: 409, error: "Terminal input is not writable" };
      return { ok: true };
    } catch (err) {
      return { ok: false, status: 500, error: `Terminal write failed: ${errorText(err)}` };
    }
  }

  resize(id: string, cols: number, rows: number): { ok: true; session: TerminalSessionInfo } | InfraFail {
    const rec = this.sessions.get(id);
    if (!rec) return { ok: false, status: 404, error: "Terminal session not found" };
    if (rec.info.state !== "running") return { ok: false, status: 409, error: "Terminal session has exited" };
    const c = clamp(cols, 10, 500);
    const r = clamp(rows, 4, 200);
    rec.info.cols = c;
    rec.info.rows = r;
    try {
      rec.pty?.resize(c, r);
    } catch {
      /* resize can fail while the process is exiting */
    }
    this.emit({ type: "terminal.resized", at: Date.now(), workspaceId: this.workspaceId, session: { ...rec.info } });
    return { ok: true, session: { ...rec.info } };
  }

  /** Terminate a session (idempotent). Returns once the kill has been requested. */
  async kill(id: string): Promise<{ ok: true; killed: boolean; session: TerminalSessionInfo } | InfraFail> {
    const rec = this.sessions.get(id);
    if (!rec) return { ok: false, status: 404, error: "Terminal session not found" };
    if (rec.info.state !== "running") return { ok: true, killed: false, session: { ...rec.info } };
    const pid = rec.info.pid;
    try {
      rec.pty?.kill();
    } catch {
      /* may already be dead */
    }
    if (rec.child) {
      try {
        rec.child.kill();
      } catch {
        /* ignore */
      }
    }
    // Escalate to a process-tree kill if the shell ignores the polite signal.
    rec.killTimer = setTimeout(() => {
      rec.killTimer = null;
      if (!rec.exited && pid) {
        void killProcessTree(pid).then(() => {
          if (!rec.exited) this.onExit(rec, null);
        });
      }
    }, 700);
    rec.killTimer.unref?.();
    // Wait briefly for the exit to be observed so callers get the final state.
    const deadline = Date.now() + 2500;
    while (!rec.exited && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    if (!rec.exited && pid) {
      if (rec.killTimer) {
        clearTimeout(rec.killTimer);
        rec.killTimer = null;
      }
      await killProcessTree(pid);
      const deadline2 = Date.now() + 600;
      while (!rec.exited && Date.now() < deadline2) {
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    if (!rec.exited) this.onExit(rec, null);
    return { ok: true, killed: true, session: { ...rec.info } };
  }

  /** Remove a session from the list (running sessions are killed first). */
  async remove(id: string): Promise<{ ok: true } | InfraFail> {
    const rec = this.sessions.get(id);
    if (!rec) return { ok: false, status: 404, error: "Terminal session not found" };
    if (rec.info.state === "running") await this.kill(id);
    if (rec.persistTimer) {
      clearTimeout(rec.persistTimer);
      rec.persistTimer = null;
    }
    this.sessions.delete(id);
    await rm(this.stateFile(id), { force: true }).catch(() => {});
    this.emit({ type: "terminal.closed", at: Date.now(), workspaceId: this.workspaceId, session: { ...rec.info } });
    return { ok: true };
  }

  output(id: string, since = 0): TerminalOutputResponse | InfraFail {
    const rec = this.sessions.get(id);
    if (!rec) return { ok: false, status: 404, error: "Terminal session not found" };
    const chunks = since > 0 ? rec.chunks.filter((c) => c.seq >= since) : rec.chunks.slice();
    return { ok: true, chunks, nextSeq: rec.nextSeq, state: rec.info.state };
  }

  /** Kill every running session without waiting (used by dispose + shutdown). */
  async dispose(): Promise<void> {
    const live = [...this.sessions.values()].filter((r) => r.info.state === "running");
    for (const rec of live) {
      if (rec.persistTimer) {
        clearTimeout(rec.persistTimer);
        rec.persistTimer = null;
      }
      if (rec.killTimer) {
        clearTimeout(rec.killTimer);
        rec.killTimer = null;
      }
      const pid = rec.info.pid;
      try {
        rec.pty?.kill();
      } catch {
        /* ignore */
      }
      try {
        rec.child?.kill();
      } catch {
        /* ignore */
      }
      if (pid) await killProcessTree(pid);
      // Node-pty exit callbacks may still fire; force the terminal state here.
      rec.exited = true;
      rec.info.state = "exited";
      rec.info.pid = null;
    }
    // Flush scrollback for all known sessions.
    for (const rec of this.sessions.values()) await this.persist(rec);
    this.sessions.clear();
  }
}
