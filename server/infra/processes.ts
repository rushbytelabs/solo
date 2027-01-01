/**
 * SOLO infra — centralised background process manager.
 *
 * Owns every server-spawned long-running child (task runner, live preview):
 *   - start / stop (graceful → tree-kill escalation) / restart
 *   - rolling output buffers emitted on the infra event stream
 *   - exit codes, states, timings
 *   - guaranteed termination on dispose so no child is orphaned
 */
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import type {
  InfraEvent,
  InfraFail,
  ManagedProcessKind,
  ManagedProcessState,
  ProcessInfo,
  ProcessOutputChunk,
  ProcessOutputResponse,
} from "../../shared/infra.ts";
import { killProcessTree } from "./proc-kill.ts";
import { newId } from "./util.ts";

const MAX_CHUNKS = 1600;
const MAX_CHUNK_CHARS = 32 * 1024;
const MAX_TAIL_BYTES = 256 * 1024;

export interface StartProcessOptions {
  kind: ManagedProcessKind;
  workspaceId: string | null;
  taskId?: string | null;
  label: string;
  /** Shell command line; executed through cmd.exe (Windows) or /bin/sh. */
  command: string;
  cwd: string;
  env?: Record<string, string>;
  /** Optional explicit executable + args instead of a shell command line. */
  file?: string;
  args?: string[];
}

interface ProcRecord {
  info: ProcessInfo;
  child: ChildProcess | null;
  chunks: ProcessOutputChunk[];
  nextSeq: number;
  bufferedBytes: number;
  exit: Promise<void>;
  resolveExit: () => void;
  timeoutTimer: ReturnType<typeof setTimeout> | null;
}

export class ProcessManager {
  private procs = new Map<string, ProcRecord>();
  private readonly emit: (event: InfraEvent) => void;
  private disposed = false;
  private listeners = new Set<(info: ProcessInfo) => void>();
  private outputListeners = new Set<(processId: string, chunk: ProcessOutputChunk) => void>();

  constructor(emit: (event: InfraEvent) => void) {
    this.emit = emit;
  }

  /** Subscribe to every process state transition (start/running/exit/stop). */
  onUpdate(listener: (info: ProcessInfo) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Subscribe to output chunks before they are broadcast (in-process consumers). */
  onOutput(listener: (processId: string, chunk: ProcessOutputChunk) => void): () => void {
    this.outputListeners.add(listener);
    return () => {
      this.outputListeners.delete(listener);
    };
  }

  list(): ProcessInfo[] {
    return [...this.procs.values()].map((r) => ({ ...r.info })).sort((a, b) => b.startedAt - a.startedAt);
  }

  get(id: string): ProcessInfo | null {
    const r = this.procs.get(id);
    return r ? { ...r.info } : null;
  }

  get runningCount(): number {
    let n = 0;
    for (const r of this.procs.values()) if (r.info.state === "starting" || r.info.state === "running") n++;
    return n;
  }

  start(opts: StartProcessOptions): { ok: true; process: ProcessInfo } | InfraFail {
    if (this.disposed) return { ok: false, status: 503, error: "Process manager is shutting down" };
    const command = (opts.command ?? "").trim();
    if (!command) return { ok: false, status: 400, error: "Empty command" };
    const id = newId("proc");
    const now = Date.now();
    const info: ProcessInfo = {
      id,
      kind: opts.kind,
      workspaceId: opts.workspaceId,
      taskId: opts.taskId ?? null,
      label: opts.label,
      command,
      cwd: opts.cwd,
      pid: null,
      state: "starting",
      exitCode: null,
      signal: null,
      startedAt: now,
      endedAt: null,
      lastSeq: 0,
    };
    let resolveExit!: () => void;
    const exit = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    const rec: ProcRecord = {
      info,
      child: null,
      chunks: [],
      nextSeq: 1,
      bufferedBytes: 0,
      exit,
      resolveExit,
      timeoutTimer: null,
    };
    this.procs.set(id, rec);

    const env: NodeJS.ProcessEnv = { ...process.env, ...(opts.env ?? {}) };
    // Never let a child inherit a stray colour-hostile or interactive flag.
    env.SOLO_PROCESS_ID = id;
    if (opts.workspaceId) env.SOLO_WORKSPACE = opts.cwd;

    let child: ChildProcess;
    try {
      if (opts.file) {
        child = spawn(opts.file, opts.args ?? [], {
          cwd: opts.cwd,
          env,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          detached: process.platform !== "win32",
        });
      } else {
        child = spawn(command, {
          cwd: opts.cwd,
          env,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          shell: true,
          detached: process.platform !== "win32",
        });
      }
    } catch (err) {
      this.procs.delete(id);
      return { ok: false, status: 500, error: `Could not start process: ${err instanceof Error ? err.message : String(err)}` };
    }
    rec.child = child;
    child.on("spawn", () => {
      if (rec.info.state === "starting") {
        rec.info.state = "running";
        rec.info.pid = child.pid ?? null;
        this.publish(rec);
      }
    });
    child.on("error", (err) => {
      this.push(rec, "stderr", `[solo] process error: ${err.message}\r\n`);
      if (rec.info.state === "starting") this.finish(rec, null, null, "failed");
    });
    child.stdout?.on("data", (b: Buffer) => this.push(rec, "stdout", b.toString("utf8")));
    child.stderr?.on("data", (b: Buffer) => this.push(rec, "stderr", b.toString("utf8")));
    child.on("exit", (code, signal) => this.finish(rec, code, signal, code === 0 ? "exited" : "failed"));
    child.on("close", (code, signal) => {
      // Some wrappers emit exit late; `close` guarantees stdio drained.
      if (rec.info.state !== "exited" && rec.info.state !== "failed" && rec.info.state !== "stopped") {
        this.finish(rec, code, signal, code === 0 ? "exited" : "failed");
      }
    });

    // If the process exits before 'spawn' fires (bad cwd, ENOENT), `error` handles it.
    this.publish(rec);
    return { ok: true, process: { ...rec.info } };
  }

  private publish(rec: ProcRecord): void {
    const snapshot = { ...rec.info };
    try {
      this.emit({ type: "process", at: Date.now(), info: snapshot });
    } catch {
      /* listener errors never kill a process */
    }
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch (err) {
        console.error("[solo] process listener failed", err);
      }
    }
  }

  private push(rec: ProcRecord, stream: "stdout" | "stderr", raw: string): void {
    if (!raw) return;
    let data = raw.replace(/\r\n/g, "\n");
    while (data.length > 0) {
      const piece = data.length > MAX_CHUNK_CHARS ? data.slice(0, MAX_CHUNK_CHARS) : data;
      data = data.length > MAX_CHUNK_CHARS ? data.slice(MAX_CHUNK_CHARS) : "";
      const seq = rec.nextSeq++;
      const chunk: ProcessOutputChunk = { seq, stream, data: piece, at: Date.now() };
      rec.chunks.push(chunk);
      rec.bufferedBytes += piece.length;
      while (rec.chunks.length > MAX_CHUNKS || (rec.bufferedBytes > MAX_TAIL_BYTES && rec.chunks.length > 1)) {
        const dropped = rec.chunks.shift();
        if (!dropped) break;
        rec.bufferedBytes -= dropped.data.length;
      }
      rec.info.lastSeq = seq;
      try {
        this.emit({ type: "process.output", at: chunk.at, workspaceId: rec.info.workspaceId, processId: rec.info.id, chunk });
      } catch {
        /* ignore */
      }
      for (const listener of this.outputListeners) {
        try {
          listener(rec.info.id, chunk);
        } catch (err) {
          console.error("[solo] process output listener failed", err);
        }
      }
    }
  }

  private finish(rec: ProcRecord, code: number | null, signal: string | null, state: ManagedProcessState): void {
    if (rec.info.state === "exited" || rec.info.state === "failed") return;
    if (rec.timeoutTimer) {
      clearTimeout(rec.timeoutTimer);
      rec.timeoutTimer = null;
    }
    const keepStopped = rec.info.state === "stopping" || state === "stopped";
    rec.info.state = keepStopped ? "stopped" : state;
    rec.info.exitCode = code;
    rec.info.signal = signal;
    rec.info.endedAt = Date.now();
    rec.info.pid = null;
    rec.child = null;
    rec.resolveExit();
    this.publish(rec);
  }

  async stop(id: string, timeoutMs = 4000): Promise<{ ok: true; process: ProcessInfo } | InfraFail> {
    const rec = this.procs.get(id);
    if (!rec) return { ok: false, status: 404, error: "Process not found" };
    if (rec.info.state !== "running" && rec.info.state !== "starting") {
      return { ok: true, process: { ...rec.info } };
    }
    const pid = rec.child?.pid ?? rec.info.pid;
    rec.info.state = "stopping";
    rec.info.signal = "SIGTERM";
    this.publish(rec);

    if (process.platform === "win32") {
      // Windows console children have no usable signal path, and killing the
      // shell alone (cmd.exe → npm → node) would orphan the dev server /
      // task's grandchildren. taskkill /T /F takes the whole tree down.
      if (pid) {
        rec.info.signal = "SIGKILL";
        await killProcessTree(pid, { force: true });
        if (!(await this.waitExit(rec, 2000)) && pid) {
          await killProcessTree(pid, { force: true });
          await this.waitExit(rec, 2000);
        }
      } else {
        try {
          rec.child?.kill();
        } catch {
          /* already gone */
        }
        await this.waitExit(rec, timeoutMs);
      }
    } else {
      // Graceful first: signal the whole process group, escalate to SIGKILL.
      if (pid) {
        try {
          process.kill(-pid, "SIGTERM");
        } catch {
          try {
            rec.child?.kill("SIGTERM");
          } catch {
            /* already gone */
          }
        }
      } else {
        try {
          rec.child?.kill("SIGTERM");
        } catch {
          /* already gone */
        }
      }
      const exitedInTime = await this.waitExit(rec, timeoutMs);
      if (!exitedInTime) {
        rec.info.signal = "SIGKILL";
        if (pid) await killProcessTree(pid);
        await this.waitExit(rec, 2000);
      }
    }
    if (rec.info.state === "stopping") {
      // The OS reaped it but no exit event arrived — settle the record.
      this.finish(rec, rec.info.exitCode, rec.info.signal, "stopped");
    }
    return { ok: true, process: { ...rec.info } };
  }

  /** Stop + start a new process with the same options (new process id). */
  async restart(id: string, opts: StartProcessOptions, timeoutMs = 4000): Promise<{ ok: true; process: ProcessInfo; previous: ProcessInfo } | InfraFail> {
    const prev = this.procs.get(id);
    if (prev) {
      const stop = await this.stop(id);
      if (stop.ok === false) return stop;
    }
    const started = this.start(opts);
    if (started.ok === false) return started;
    return { ok: true, process: started.process, previous: prev ? { ...prev.info } : ({ ...started.process, id: "", state: "exited" } as ProcessInfo) };
  }

  private waitExit(rec: ProcRecord, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(false);
      }, timeoutMs);
      timer.unref?.();
      rec.exit.then(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  /** Cancel when the process is still "starting" or running (alias for stop). */
  cancel(id: string, timeoutMs = 4000): Promise<{ ok: true; process: ProcessInfo } | InfraFail> {
    return this.stop(id, timeoutMs);
  }

  output(id: string, since = 0): ProcessOutputResponse | InfraFail {
    const rec = this.procs.get(id);
    if (!rec) return { ok: false, status: 404, error: "Process not found" };
    return {
      ok: true,
      processId: id,
      chunks: since > 0 ? rec.chunks.filter((c) => c.seq >= since) : rec.chunks.slice(),
      nextSeq: rec.nextSeq,
      state: rec.info.state,
      exitCode: rec.info.exitCode,
    };
  }

  /** Last `maxChars` characters of merged output (ANSI includes control codes; callers may strip). */
  tail(id: string, maxChars = 4000): string {
    const rec = this.procs.get(id);
    if (!rec) return "";
    let out = "";
    for (let i = rec.chunks.length - 1; i >= 0 && out.length < maxChars; i--) {
      out = rec.chunks[i].data + out;
    }
    return out.length > maxChars ? out.slice(out.length - maxChars) : out;
  }

  /** Drop a finished process record (its output is no longer retained). */
  remove(id: string): boolean {
    const rec = this.procs.get(id);
    if (!rec) return false;
    if (rec.info.state === "running" || rec.info.state === "starting" || rec.info.state === "stopping") return false;
    this.procs.delete(id);
    return true;
  }

  /** Trim finished records beyond `keep` (oldest first) so memory stays bounded. */
  prune(keep = 40): void {
    const finished = [...this.procs.values()]
      .filter((r) => r.info.state === "exited" || r.info.state === "failed" || r.info.state === "stopped")
      .sort((a, b) => (a.info.endedAt ?? 0) - (b.info.endedAt ?? 0));
    while (finished.length > keep) {
      const r = finished.shift();
      if (r) this.procs.delete(r.info.id);
    }
  }

  /** Stop every process (graceful with escalation) and wait for all exits. */
  async dispose(): Promise<void> {
    this.disposed = true;
    const live = [...this.procs.values()].filter((r) => r.info.state === "running" || r.info.state === "starting" || r.info.state === "stopping");
    await Promise.all(live.map((r) => this.stop(r.info.id, 1500).catch(() => undefined)));
    // Belt and braces: anything still listed as live gets a hard tree kill.
    for (const rec of this.procs.values()) {
      if (rec.info.state === "running" || rec.info.state === "starting") {
        const pid = rec.child?.pid ?? rec.info.pid;
        if (pid) await killProcessTree(pid);
        this.finish(rec, null, "SIGKILL", "stopped");
      }
    }
  }
}

/** Validate that a cwd stays inside the workspace root. */
export function confineCwd(root: string, cwd?: string): { ok: true; cwd: string } | InfraFail {
  const base = path.resolve(root);
  const target = cwd ? path.resolve(base, cwd) : base;
  if (target !== base && !target.startsWith(base + path.sep)) {
    return { ok: false, status: 400, error: "Working directory must stay inside the workspace" };
  }
  return { ok: true, cwd: target };
}
