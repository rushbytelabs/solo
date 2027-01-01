/**
 * SOLO — workspace infrastructure adapter.
 *
 * Implements the `window.SoloServices` seam (terminal + task runs) on top of
 * the server's `/api/infra/*` API: real PTY shells through `TerminalService`
 * and detected project scripts through `TaskService`, with history replay so a
 * reattached shell shows what it printed while the dock was closed.
 */
import type {
  InfraEvent,
  PreviewConsoleLine,
  PreviewState,
  TaskDefinition,
  TaskRun as InfraTaskRun,
  TasksResponse,
  TerminalOutputResponse,
  TerminalSessionInfo,
} from "../../../shared/infra";
import type {
  PreviewService,
  SoloServices,
  TaskRun,
  TaskService,
  TaskStatus,
  TerminalService,
  TerminalSession,
} from "./services";

/* ── HTTP + shared event stream ───────────────────────────────────── */

class InfraError extends Error {}

async function readJson<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => null)) as (T & { ok?: boolean; error?: string }) | null;
  if (!body) throw new InfraError(`Workspace service request failed (${res.status})`);
  if (body.ok === false) throw new InfraError(body.error || `Workspace service request failed (${res.status})`);
  return body;
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { cache: "no-store" });
  return readJson<T>(res);
}

async function postJson<T>(url: string, payload: unknown): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  return readJson<T>(res);
}

type HubListener = (event: InfraEvent) => void;

interface InfraHub {
  on(listener: HubListener): () => void;
}

/** One shared `/api/infra/stream` connection, opened while someone listens. */
function createHub(): InfraHub {
  const listeners = new Set<HubListener>();
  let source: EventSource | null = null;

  const open = () => {
    if (source || typeof EventSource === "undefined") return;
    const es = new EventSource("/api/infra/stream");
    es.onmessage = (msg) => {
      let event: InfraEvent | { type: "hello" } | null = null;
      try {
        event = JSON.parse(msg.data) as InfraEvent | { type: "hello" };
      } catch {
        return;
      }
      if (!event || event.type === "hello") return;
      for (const listener of [...listeners]) {
        try {
          listener(event as InfraEvent);
        } catch {
          /* one broken listener must not stop the rest */
        }
      }
    };
    // EventSource reconnects on its own; `close()` happens when the last listener leaves.
    source = es;
  };

  return {
    on(listener) {
      listeners.add(listener);
      open();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && source) {
          source.close();
          source = null;
        }
      };
    },
  };
}

/* ── Terminal ─────────────────────────────────────────────────────── */

interface Chunk {
  seq: number;
  data: string;
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => p.replace(/[\\/]+$/, "").replace(/\//g, "\\").toLowerCase();
  return norm(a) === norm(b);
}

function attachTerminal(hub: InfraHub, info: TerminalSessionInfo, onKill: (id: string) => void): TerminalSession {
  const dataSubs = new Set<(chunk: string) => void>();
  const exitSubs = new Set<(code: number | null) => void>();
  const pending: Chunk[] = [];
  let lastSeq = 0;
  let loaded = false;
  let detached = false;
  let done = false;
  let history = "";
  let exitInfo: { code: number | null } | null = null;
  let killTimer: number | null = null;
  let size = { cols: info.cols, rows: info.rows };
  let stopListening: () => void = () => undefined;

  const emit = (text: string) => {
    history += text;
    if (history.length > 300_000) history = history.slice(-150_000);
    for (const cb of [...dataSubs]) cb(text);
  };

  const push = (chunk: Chunk) => {
    if (done || chunk.seq <= lastSeq) return;
    if (!loaded) {
      if (!pending.some((p) => p.seq === chunk.seq)) pending.push(chunk);
      return;
    }
    lastSeq = chunk.seq;
    emit(chunk.data);
  };

  const flush = () => {
    if (loaded) return;
    loaded = true;
    pending.sort((a, b) => a.seq - b.seq);
    const queued = pending.splice(0);
    for (const chunk of queued) {
      if (chunk.seq <= lastSeq) continue;
      lastSeq = chunk.seq;
      emit(chunk.data);
    }
  };

  const cleanup = () => {
    if (killTimer !== null) {
      window.clearTimeout(killTimer);
      killTimer = null;
    }
    stopListening();
  };

  const finish = (code: number | null) => {
    if (done) return;
    done = true;
    exitInfo = { code };
    cleanup();
    for (const cb of [...exitSubs]) cb(code);
  };

  stopListening = hub.on((event) => {
    if (event.type === "terminal.data" && event.sessionId === info.id) {
      push({ seq: event.seq, data: event.data });
    } else if (event.type === "terminal.exit" && event.sessionId === info.id) {
      finish(event.exitCode);
    } else if (event.type === "terminal.closed" && event.session.id === info.id) {
      finish(event.session.exitCode);
    }
  });

  // Replay everything the shell produced before this handle existed. Live
  // chunks that arrive during the read are queued and merged by sequence.
  void (async () => {
    try {
      const out = await getJson<TerminalOutputResponse>(`/api/infra/terminals/output?id=${encodeURIComponent(info.id)}&since=0`);
      if (detached) return;
      for (const chunk of out.chunks) push(chunk);
      flush();
      if (out.state === "exited") {
        let code: number | null = info.exitCode;
        try {
          const list = await getJson<{ sessions: TerminalSessionInfo[] }>("/api/infra/terminals");
          code = list.sessions.find((s) => s.id === info.id)?.exitCode ?? code;
        } catch {
          /* keep whatever code we already know */
        }
        finish(code);
      }
    } catch {
      flush();
      if (info.state === "exited") finish(info.exitCode);
    }
  })();

  const session: TerminalSession = {
    id: info.id,
    cwd: info.cwd,
    cols: size.cols,
    rows: size.rows,
    write(data) {
      if (done) return;
      void postJson("/api/infra/terminals/input", { id: info.id, data }).catch(() => undefined);
    },
    resize(cols, rows) {
      if (done || (cols === size.cols && rows === size.rows)) return;
      size = { cols, rows };
      session.cols = cols;
      session.rows = rows;
      void postJson("/api/infra/terminals/resize", { id: info.id, cols, rows }).catch(() => undefined);
    },
    onData(cb) {
      const first = dataSubs.size === 0;
      dataSubs.add(cb);
      if (first && history) cb(history);
      return () => {
        dataSubs.delete(cb);
      };
    },
    onExit(cb) {
      exitSubs.add(cb);
      if (exitInfo) cb(exitInfo.code);
      return () => {
        exitSubs.delete(cb);
      };
    },
    kill() {
      if (done || killTimer !== null) return;
      onKill(info.id);
      void postJson("/api/infra/terminals/kill", { id: info.id }).catch(() => undefined);
      // If the stream never reports the exit, close the handle anyway.
      killTimer = window.setTimeout(() => finish(null), 3000);
    },
    dispose() {
      detached = true;
      cleanup();
      dataSubs.clear();
      exitSubs.clear();
    },
  };
  return session;
}

export function createTerminalService(hub: InfraHub): TerminalService {
  const killed = new Set<string>();
  return {
    async create({ cwd, cols, rows }) {
      // A synthetic label like "(mock workspace)" is not a real folder: let the
      // server start the shell at the workspace root instead of failing spawn.
      const wantCwd = cwd && (cwd.includes("/") || cwd.includes("\\")) && !cwd.startsWith("(") ? cwd : undefined;
      let info: TerminalSessionInfo | null = null;
      try {
        const list = await getJson<{ sessions: TerminalSessionInfo[] }>("/api/infra/terminals");
        for (const s of list.sessions) {
          if (s.state === "running") continue;
          // Drop finished shells so the server's session list stays tidy.
          killed.delete(s.id);
          void postJson("/api/infra/terminals/remove", { id: s.id }).catch(() => undefined);
        }
        // Reattach to a shell that already belongs to this workspace so closing
        // and reopening the dock never orphans or duplicates a shell.
        const match = list.sessions.find(
          (s) => s.state === "running" && !s.restored && !killed.has(s.id) && (!wantCwd || samePath(s.cwd, wantCwd)),
        );
        if (match) info = match;
      } catch {
        /* list unavailable — try to create anyway */
      }
      if (!info) {
        const created = await postJson<{ session: TerminalSessionInfo }>("/api/infra/terminals/create", {
          cwd: wantCwd,
          cols,
          rows,
        });
        info = created.session;
      }
      const session = attachTerminal(hub, info, (id) => killed.add(id));
      if (info.cols !== cols || info.rows !== rows) session.resize(cols, rows);
      return session;
    },
  };
}

/* ── Task runs ────────────────────────────────────────────────────── */

function mapRunStatus(run: InfraTaskRun): TaskStatus {
  if (run.state === "running") return "running";
  if (run.state === "stopped") return "stopped";
  if (run.state === "exited" && run.exitCode === 0) return "passed";
  return "failed";
}

function mapRun(run: InfraTaskRun): TaskRun {
  return {
    id: run.id,
    name: run.label,
    command: run.command,
    status: mapRunStatus(run),
    startedAt: run.startedAt,
    endedAt: run.endedAt ?? undefined,
    exitCode: run.exitCode,
    output: run.outputTail || undefined,
    script: run.taskId,
  };
}

export function createTasksService(hub: InfraHub): TaskService {
  const listeners = new Set<(runs: TaskRun[]) => void>();
  let definitions: TaskDefinition[] = [];
  let latest: TaskRun[] = [];
  let inflight: Promise<TaskRun[]> | null = null;
  let refreshTimer: number | null = null;
  let unsubscribe: (() => void) | null = null;

  const publish = () => {
    for (const cb of [...listeners]) {
      try {
        cb(latest);
      } catch {
        /* ignore a broken subscriber */
      }
    }
  };

  const load = (): Promise<TaskRun[]> => {
    if (inflight) return inflight;
    inflight = getJson<TasksResponse>("/api/infra/tasks")
      .then((data) => {
        definitions = data.tasks;
        latest = data.runs.map(mapRun);
        return latest;
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  };

  const scheduleRefresh = () => {
    if (refreshTimer !== null) return;
    refreshTimer = window.setTimeout(() => {
      refreshTimer = null;
      void load().then(publish, () => undefined);
    }, 120);
  };

  const onChange = (event: InfraEvent) => {
    if (event.type === "task" || event.type === "workspace") scheduleRefresh();
  };

  return {
    list: () => load(),
    async scripts() {
      await load();
      return [...new Set(definitions.map((d) => d.label))];
    },
    async start(script) {
      const task = definitions.find((d) => d.label === script) ?? definitions.find((d) => d.id === script);
      if (!task) throw new Error(`Unknown task: ${script}`);
      const res = await postJson<{ run: InfraTaskRun }>("/api/infra/tasks/run", { taskId: task.id });
      const run = mapRun(res.run);
      latest = [run, ...latest.filter((r) => r.id !== run.id)];
      publish();
      scheduleRefresh();
      return run;
    },
    async stop(id) {
      await postJson("/api/infra/tasks/stop", { runId: id });
      scheduleRefresh();
    },
    subscribe(cb) {
      listeners.add(cb);
      if (!unsubscribe) unsubscribe = hub.on(onChange);
      return () => {
        listeners.delete(cb);
        if (listeners.size === 0 && unsubscribe) {
          unsubscribe();
          unsubscribe = null;
          if (refreshTimer !== null) {
            window.clearTimeout(refreshTimer);
            refreshTimer = null;
          }
        }
      };
    },
  };
}

/* ── Preview ──────────────────────────────────────────────────────── */

interface PreviewSnapshot {
  ok: true;
  state: PreviewState;
  console: PreviewConsoleLine[];
}

export function createPreviewService(hub: InfraHub): PreviewService {
  let last: PreviewState | null = null;

  const snapshot = async (): Promise<PreviewState> => {
    const data = await getJson<PreviewSnapshot>("/api/infra/preview");
    last = data.state;
    return last;
  };

  return {
    async get() {
      const data = await getJson<PreviewSnapshot>("/api/infra/preview");
      last = data.state;
      return { state: data.state, console: data.console };
    },
    async start(mode = "auto") {
      const res = await postJson<{ ok: true; state: PreviewState }>("/api/infra/preview/start", { mode });
      last = res.state;
      return res.state;
    },
    async stop() {
      const res = await postJson<{ ok: true; state: PreviewState }>("/api/infra/preview/stop", {});
      last = res.state;
      return res.state;
    },
    async restart() {
      const res = await postJson<{ ok: true; state: PreviewState }>("/api/infra/preview/restart", {});
      last = res.state;
      return res.state;
    },
    async setViewport(width, height) {
      await postJson<{ ok: true; viewport: PreviewState["viewport"] }>("/api/infra/preview/viewport", { width, height });
      return snapshot();
    },
    subscribe(cb) {
      return hub.on((event) => {
        if (event.type === "preview.state") {
          last = event.state;
          cb({ type: "state", state: event.state });
        } else if (event.type === "preview.console") {
          // Error-level lines already arrive here as console lines; `preview.error`
          // is only a notification and would duplicate them.
          cb({ type: "console", line: event.line });
        }
      });
    },
  };
}

/* ── Registration ─────────────────────────────────────────────────── */

/**
 * Register the infra-backed services on `window.SoloServices`. An external host
 * that already registered its own services is left untouched.
 */
export function installInfraServices(): void {
  if (typeof window === "undefined" || window.SoloServices) return;
  const hub = createHub();
  const services: SoloServices = {
    terminal: createTerminalService(hub),
    tasks: createTasksService(hub),
    preview: createPreviewService(hub),
  };
  window.SoloServices = services;
  window.dispatchEvent(new Event("solo:services"));
}
