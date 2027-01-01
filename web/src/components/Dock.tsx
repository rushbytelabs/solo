import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FeedItem, WorkspaceState } from "../../../shared/protocol";
import type { DockTab, LayoutState } from "../lib/layout";
import { DOCK_TABS } from "../lib/layout";
import { copyText, formatClock } from "../lib/format";
import { clearLogs, useLogs } from "../lib/logStore";
import {
  useServiceData,
  useSoloServices,
  type TaskRun,
  type TaskService,
  type TerminalSession,
} from "../lib/services";
import type { WorkspaceTreeHandle } from "../lib/useWorkspace";
import {
  IconActivity,
  IconAlert,
  IconCheck,
  IconCopy,
  IconHammer,
  IconList,
  IconPlay,
  IconStop,
  IconTerminal,
  IconTrash,
  IconX,
} from "./icons";

interface DockProps {
  layout: LayoutState;
  workspace: WorkspaceState;
  tree: WorkspaceTreeHandle;
  /** Current chat transcript for the Output tab. */
  feed: FeedItem[];
  /** Last room-level error for the Problems tab. */
  roomError: string | null;
  /** Persisted connection error (surfaced as a problem). */
  connection: "connecting" | "open" | "reconnecting";
  /** Bump to auto-start a terminal the moment the dock opens. */
  terminalRequest: number;
  onSelectTab: (tab: DockTab) => void;
  onClose: () => void;
  onOpenFile: (path: string) => void;
  /** Send text to the composer's attachment tray ("Ask SOLO about this"). */
  onAsk: (text: string) => void;
}

const TAB_META: Record<DockTab, { label: string; icon: typeof IconTerminal }> = {
  terminal: { label: "Terminal", icon: IconTerminal },
  problems: { label: "Problems", icon: IconAlert },
  output: { label: "Output", icon: IconList },
  logs: { label: "Logs", icon: IconActivity },
  tasks: { label: "Tasks", icon: IconHammer },
};

/* ── ANSI stripping: terminals emit OSC titles, CSI modes/colors and control bytes; the plain screen shows text ── */
/* eslint-disable no-control-regex */
const OSC_RE = /[\u001b\u009d]\][^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)?/g;
const CSI_RE = /[\u001b\u009b]\[[0-?]*[ -/]*[@-~]/g;
const CHARSET_RE = /[\u001b\u009b][()#][0-9A-Za-z]/g;
const CTRL_RE = /[\u0000-\u0008\u000b-\u001a\u001c-\u001f\u007f]/g;
/* eslint-enable no-control-regex */

export function cleanTerminal(data: string): string {
  return data
    .replace(OSC_RE, "")
    .replace(CSI_RE, "")
    .replace(CHARSET_RE, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(CTRL_RE, "");
}

export function Dock({
  layout,
  workspace,
  tree,
  feed,
  roomError,
  connection,
  terminalRequest,
  onSelectTab,
  onClose,
  onOpenFile,
  onAsk,
}: DockProps) {
  const active = layout.activeDock;
  const [visited, setVisited] = useState<Set<DockTab>>(() => new Set([active]));
  const services = useSoloServices();
  const [termAuto, setTermAuto] = useState(0);

  useEffect(() => {
    setVisited((prev) => {
      if (prev.has(active)) return prev;
      const next = new Set(prev);
      next.add(active);
      return next;
    });
  }, [active]);

  // Palette "New terminal": open the tab and ask the terminal pane to connect.
  useEffect(() => {
    if (terminalRequest > 0) setTermAuto((n) => n + 1);
  }, [terminalRequest]);

  // Problems are computed once and shared with the tab badge.
  const problems = useProblems(workspace, tree, roomError, connection);
  const counts: Partial<Record<DockTab, number>> = { problems: problems.length };

  return (
    <section className="dock" aria-label="Bottom dock">
      <header className="dock-head">
        <div className="dock-tabs" role="tablist" aria-label="Dock panels">
          {DOCK_TABS.map((tab) => {
            const meta = TAB_META[tab];
            const Icon = meta.icon;
            const isActive = tab === active;
            const n = counts[tab];
            return (
              <button
                key={tab}
                type="button"
                role="tab"
                id={`dock-tab-${tab}`}
                aria-selected={isActive}
                aria-controls={`dock-panel-${tab}`}
                tabIndex={isActive ? 0 : -1}
                className="dock-tab"
                data-active={isActive || undefined}
                onClick={() => onSelectTab(tab)}
                onKeyDown={(e) => {
                  const i = DOCK_TABS.indexOf(tab);
                  if (e.key === "ArrowRight") {
                    e.preventDefault();
                    const next = DOCK_TABS[(i + 1) % DOCK_TABS.length];
                    onSelectTab(next);
                    document.getElementById(`dock-tab-${next}`)?.focus();
                  } else if (e.key === "ArrowLeft") {
                    e.preventDefault();
                    const prev = DOCK_TABS[(i - 1 + DOCK_TABS.length) % DOCK_TABS.length];
                    onSelectTab(prev);
                    document.getElementById(`dock-tab-${prev}`)?.focus();
                  }
                }}
              >
                <Icon size={13} />
                <span>{meta.label}</span>
                {typeof n === "number" && n > 0 && <span className="dock-badge">{n > 99 ? "99+" : n}</span>}
              </button>
            );
          })}
        </div>
        <div className="dock-head-tools">
          <span className="dock-workspace" title={workspace.directory}>
            {workspace.directory}
          </span>
          <button type="button" className="wb-icon-btn" onClick={onClose} title="Close dock (Alt+Shift+J)" aria-label="Close dock">
            <IconX size={14} />
          </button>
        </div>
      </header>

      <div className="dock-body">
        {visited.has("terminal") && (
          <div
            className="dock-panel dock-terminal-panel"
            id="dock-panel-terminal"
            role="tabpanel"
            aria-labelledby="dock-tab-terminal"
            hidden={active !== "terminal"}
          >
            <TerminalPane service={services.terminal} cwd={workspace.directory} auto={termAuto} />
          </div>
        )}
        {visited.has("problems") && (
          <div
            className="dock-panel"
            id="dock-panel-problems"
            role="tabpanel"
            aria-labelledby="dock-tab-problems"
            hidden={active !== "problems"}
          >
            <ProblemsPane problems={problems} onOpenFile={onOpenFile} onAsk={onAsk} />
          </div>
        )}
        {visited.has("output") && (
          <div
            className="dock-panel"
            id="dock-panel-output"
            role="tabpanel"
            aria-labelledby="dock-tab-output"
            hidden={active !== "output"}
          >
            <OutputPane feed={feed} onAsk={onAsk} />
          </div>
        )}
        {visited.has("logs") && (
          <div
            className="dock-panel"
            id="dock-panel-logs"
            role="tabpanel"
            aria-labelledby="dock-tab-logs"
            hidden={active !== "logs"}
          >
            <LogsPane />
          </div>
        )}
        {visited.has("tasks") && (
          <div
            className="dock-panel"
            id="dock-panel-tasks"
            role="tabpanel"
            aria-labelledby="dock-tab-tasks"
            hidden={active !== "tasks"}
          >
            <TasksPane service={services.tasks} />
          </div>
        )}
      </div>
    </section>
  );
}

/* ───────────────────────── Terminal ───────────────────────── */

export type TerminalStatus = "idle" | "connecting" | "live" | "exited" | "error";

export function TerminalPane({
  service,
  cwd,
  auto,
  onStatus,
}: {
  service: ReturnType<typeof useSoloServices>["terminal"];
  cwd: string;
  auto: number;
  /** Reports connection state so the host header never claims "Connected" for a dead shell. */
  onStatus?: (status: TerminalStatus) => void;
}) {
  const screenRef = useRef<HTMLPreElement>(null);
  const sessionRef = useRef<TerminalSession | null>(null);
  const [session, setSession] = useState<TerminalSession | null>(null);
  const [output, setOutput] = useState("");
  const [status, setStatus] = useState<TerminalStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const [size, setSize] = useState({ cols: 96, rows: 22 });
  const startedFor = useRef<string | null>(null);

  useEffect(() => {
    onStatus?.(status);
  }, [status, onStatus]);

  const connect = useCallback(async () => {
    if (!service) return;
    setStatus("connecting");
    setError(null);
    try {
      const s = await service.create({ cwd, cols: size.cols, rows: size.rows });
      sessionRef.current = s;
      setSession(s);
      setStatus("live");
      setOutput("");
      s.onData((chunk) => {
        setOutput((prev) => {
          const next = prev + cleanTerminal(chunk);
          return next.length > 160_000 ? next.slice(next.length - 160_000) : next;
        });
      });
      s.onExit((code) => {
        setStatus("exited");
        setOutput((prev) => `${prev}\n[process exited${code === null ? "" : ` with code ${code}`}]`);
        sessionRef.current = null;
      });
    } catch (err) {
      setStatus("error");
      setError(err instanceof Error ? err.message : "Could not start the terminal");
    }
  }, [cwd, service, size.cols, size.rows]);

  // Auto-connect once per workspace when a service is available; a new
  // `auto` request (palette → New terminal) restarts the shell.
  const lastAuto = useRef(auto);
  useEffect(() => {
    if (!service) return;
    const restarted = lastAuto.current !== auto;
    lastAuto.current = auto;
    if (sessionRef.current) {
      if (startedFor.current !== cwd && !restarted) return;
      sessionRef.current.kill();
      sessionRef.current = null;
    } else if (startedFor.current === cwd && !restarted) {
      return;
    }
    startedFor.current = cwd;
    void connect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [service, cwd, auto]);

  // Propagate terminal size changes to the live session.
  useEffect(() => {
    sessionRef.current?.resize(size.cols, size.rows);
  }, [size]);

  // Leaving the view detaches from the shell: hosts with persistent sessions
  // keep it running for the next attach; others fall back to kill().
  useEffect(
    () => () => {
      const s = sessionRef.current;
      sessionRef.current = null;
      if (s) (s.dispose ?? s.kill).call(s);
    },
    [],
  );

  // Keep the view pinned to the bottom while output grows.
  useEffect(() => {
    const el = screenRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [output]);

  if (!service) {
    return (
      <div className="dock-empty">
        <span className="dock-empty-glyph" aria-hidden>
          <IconTerminal size={20} />
        </span>
        <span className="dock-empty-title">Terminal service not connected</span>
        <span className="dock-empty-text">
          The dock is wired to a process host through <code>window.SoloServices.terminal</code> (a{" "}
          <code>TerminalService</code> with one method, <code>create({`{ cwd, cols, rows }`})</code>, returning a session with{" "}
          <code>write</code>, <code>resize</code>, <code>onData</code>, <code>onExit</code> and <code>kill</code>). Attach the
          service host and this view connects automatically.
        </span>
      </div>
    );
  }

  const send = (data: string) => {
    const s = sessionRef.current;
    if (!s) return;
    s.write(data);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    if (!sessionRef.current) return;
    if ((e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "v") || (e.ctrlKey && e.key.toLowerCase() === "v" && e.shiftKey)) return;
    if (e.ctrlKey && !e.altKey && !e.metaKey) {
      const k = e.key.toLowerCase();
      if (k === "c" && !window.getSelection()?.toString()) {
        e.preventDefault();
        send("\x03");
        return;
      }
      if (k === "d") {
        e.preventDefault();
        send("\x04");
        return;
      }
      if (k === "l") {
        e.preventDefault();
        send("\x0c");
        return;
      }
      if (k === "z") {
        e.preventDefault();
        send("\x1a");
        return;
      }
      // Leave other Ctrl combos (C+V, etc.) to the browser.
      return;
    }
    if (e.altKey || e.metaKey) return;
    switch (e.key) {
      case "Enter":
        e.preventDefault();
        send("\r");
        break;
      case "Backspace":
        e.preventDefault();
        send("\x7f");
        break;
      case "Tab":
        e.preventDefault();
        send("\t");
        break;
      case "Escape":
        e.preventDefault();
        send("\x1b");
        break;
      case "ArrowUp":
        e.preventDefault();
        send("\x1b[A");
        break;
      case "ArrowDown":
        e.preventDefault();
        send("\x1b[B");
        break;
      case "ArrowRight":
        e.preventDefault();
        send("\x1b[C");
        break;
      case "ArrowLeft":
        e.preventDefault();
        send("\x1b[D");
        break;
      case "Home":
        e.preventDefault();
        send("\x1b[H");
        break;
      case "End":
        e.preventDefault();
        send("\x1b[F");
        break;
      case "Delete":
        e.preventDefault();
        send("\x1b[3~");
        break;
      case "PageUp":
        e.preventDefault();
        send("\x1b[5~");
        break;
      case "PageDown":
        e.preventDefault();
        send("\x1b[6~");
        break;
      default:
        if (e.key.length === 1) {
          e.preventDefault();
          send(e.key);
        }
    }
  };

  const label =
    status === "live"
      ? "Connected"
      : status === "connecting"
        ? "Starting shell…"
        : status === "idle"
          ? "Not started"
          : status === "exited"
            ? "Exited"
            : "Failed";

  return (
    <div className="term-pane">
      <div className="term-bar">
        <span className="term-status" data-state={status}>
          <span className="term-status-dot" aria-hidden />
          {label}
        </span>
        <span className="term-cwd" title={cwd}>
          {cwd}
        </span>
        <span className="term-spacer" />
        <span className="term-meta">
          {size.cols}×{size.rows}
        </span>
        {session && status === "live" ? (
          <button
            type="button"
            className="term-btn term-btn-stop"
            onClick={() => {
              sessionRef.current?.kill();
            }}
            title="Terminate the shell"
          >
            <IconStop size={12} /> Kill
          </button>
        ) : null}
        {status !== "live" && status !== "connecting" && (
          <button type="button" className="term-btn" onClick={() => void connect()} title="Start a shell">
            <IconPlay size={12} /> {status === "exited" || status === "error" ? "Restart" : "Start"}
          </button>
        )}
      </div>
      {error && (
        <div className="term-error" role="alert">
          {error}
        </div>
      )}
      {status === "live" || output ? (
        <pre
          ref={screenRef}
          className="term-screen"
          data-readonly={status !== "live" || undefined}
          tabIndex={status === "live" ? 0 : -1}
          role="log"
          aria-label={status === "live" ? "Terminal output — type to send input to the shell" : "Terminal output"}
          onKeyDown={status === "live" ? onKeyDown : undefined}
          onPaste={
            status === "live"
              ? (e) => {
                  e.preventDefault();
                  const text = e.clipboardData.getData("text/plain");
                  if (text) send(text.replace(/\r?\n/g, "\r"));
                }
              : undefined
          }
          onClick={(e) => {
            if (status === "live") e.currentTarget.focus();
          }}
          title={status === "live" ? "Click to focus · type to run commands" : undefined}
        >
          {output || "Connected. Type a command and press Enter.\n"}
        </pre>
      ) : (
        <div className="dock-empty dock-empty-small">
          {status === "connecting" ? (
            <>
              <span className="spinner" aria-hidden />
              <span className="dock-empty-text">Starting terminal in {cwd}…</span>
            </>
          ) : (
            <>
              <span className="dock-empty-title">{status === "exited" ? "Shell exited" : status === "error" ? "Terminal failed to start" : "No terminal running"}</span>
              <span className="dock-empty-text">Use Start to open a shell in the workspace folder.</span>
            </>
          )}
        </div>
      )}
      <div className="term-foot">
        <span>Keystrokes go to the connected shell · Ctrl+C interrupt · Ctrl+D end · Ctrl+V pastes through the browser</span>
        <span className="term-spacer" />
        <button
          type="button"
          className="term-btn"
          onClick={() => {
            setSize((s) => ({ cols: s.cols === 96 ? 112 : 96, rows: s.rows === 22 ? 28 : 22 }));
          }}
          title="Toggle the advertised terminal size"
        >
          {size.cols === 96 ? "112×28" : "96×22"}
        </button>
      </div>
    </div>
  );
}

/* ───────────────────────── Problems ───────────────────────── */

export interface Problem {
  id: string;
  severity: "error" | "warning" | "info";
  title: string;
  detail: string;
  path?: string;
}



export function useProblems(
  workspace: WorkspaceState,
  tree: WorkspaceTreeHandle,
  roomError: string | null,
  connection: "connecting" | "open" | "reconnecting",
): Problem[] {
  return useMemo(() => {
    const out: Problem[] = [];
    if (connection === "reconnecting") {
      out.push({
        id: "conn-reconnecting",
        severity: "warning",
        title: "Stream disconnected — reconnecting",
        detail: "The live event stream dropped. The browser retries automatically; use Reconnect if the runtime restarted.",
      });
    }
    if (roomError) {
      out.push({ id: "room-error", severity: "error", title: "Agent error", detail: roomError });
    }
    if (tree.error) {
      out.push({ id: "tree-error", severity: "warning", title: "Workspace refresh failed", detail: tree.error });
    }
    for (const file of workspace.files) {
      if (file.status === "deleted") {
        out.push({
          id: `deleted:${file.file}`,
          severity: "error",
          title: `${file.file} was deleted`,
          detail: `Deleted from the working tree (${file.deletions} lines removed). Review or restore before committing.`,
          path: file.file,
        });
      }
    }
    return out;
  }, [workspace.files, tree.error, roomError, connection]);
}

export function ProblemsPane({
  problems,
  onOpenFile,
  onAsk,
}: {
  problems: Problem[];
  onOpenFile: (path: string) => void;
  onAsk: (text: string) => void;
}) {
  if (problems.length === 0) {
    return (
      <div className="dock-empty">
        <span className="dock-empty-glyph" aria-hidden>
          <IconCheck size={20} />
        </span>
        <span className="dock-empty-title">No problems detected</span>
        <span className="dock-empty-text">
          Deleted files, agent errors, workspace refresh failures and a dropped stream are reported here while they apply.
        </span>
      </div>
    );
  }
  const errors = problems.filter((p) => p.severity === "error").length;
  const warnings = problems.filter((p) => p.severity === "warning").length;
  return (
    <div className="dock-list-pane">
      <div className="dock-summary">
        <span className="prob-count" data-sev="error">
          <IconAlert size={12} /> {errors} {errors === 1 ? "error" : "errors"}
        </span>
        <span className="prob-count" data-sev="warning">
          <IconAlert size={12} /> {warnings} {warnings === 1 ? "warning" : "warnings"}
        </span>
      </div>
      <ul className="prob-list">
        {problems.map((p) => (
          <li key={p.id} className="prob-row" data-sev={p.severity}>
            <span className="prob-icon" aria-hidden>
              <IconAlert size={13} />
            </span>
            <span className="prob-text">
              <span className="prob-title">{p.title}</span>
              <span className="prob-detail">{p.detail}</span>
            </span>
            {p.path && (
              <button type="button" className="term-btn" onClick={() => onOpenFile(p.path!)} title={`Open ${p.path}`}>
                Open file
              </button>
            )}
            <button
              type="button"
              className="term-btn"
              onClick={() => onAsk(`Explain and help me resolve this problem:\n\n${p.title}\n${p.detail}`)}
              title="Attach this problem to the composer"
            >
              Ask SOLO
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/* ───────────────────────── Output ───────────────────────── */

export function OutputPane({ feed, onAsk }: { feed: FeedItem[]; onAsk: (text: string) => void }) {
  const rows = useMemo(() => {
    const out: Array<{ id: string; at: number; kind: string; text: string; tone: string }> = [];
    for (const item of feed) {
      if (item.kind === "tool") {
        const t = item.tool;
        const detail = t.input ? String(t.input).slice(0, 400) : "";
        out.push({
          id: item.id,
          at: item.at,
          kind: `tool · ${t.name}`,
          text: `${t.status}${detail ? ` — ${detail}` : ""}`,
          tone: t.status === "error" ? "error" : t.status === "running" ? "live" : t.status === "done" ? "ok" : "dim",
        });
      } else if (item.kind === "system" || item.kind === "notice") {
        out.push({ id: item.id, at: item.at, kind: item.kind, text: item.text, tone: item.kind === "notice" ? "warn" : "dim" });
      } else if (item.kind === "error") {
        out.push({ id: item.id, at: item.at, kind: "error", text: item.text, tone: "error" });
      } else if (item.kind === "user") {
        out.push({ id: item.id, at: item.at, kind: "prompt", text: item.text, tone: "accent" });
      } else if (item.kind === "text") {
        out.push({ id: item.id, at: item.at, kind: "response", text: item.text, tone: "plain" });
      }
    }
    return out;
  }, [feed]);

  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = boxRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [rows.length]);

  if (rows.length === 0) {
    return (
      <div className="dock-empty">
        <span className="dock-empty-glyph" aria-hidden>
          <IconList size={20} />
        </span>
        <span className="dock-empty-title">No activity yet</span>
        <span className="dock-empty-text">Tool runs, prompts, notices and replies from the active chat stream here as they happen.</span>
      </div>
    );
  }

  const last = rows[rows.length - 1];
  return (
    <div className="output-pane">
      <div className="output-bar">
        <span className="output-count">
          {rows.length} {rows.length === 1 ? "entry" : "entries"}
        </span>
        <span className="term-spacer" />
        <button
          type="button"
          className="term-btn"
          onClick={() => void copyText(rows.map((r) => `[${formatClock(r.at)}] ${r.kind}: ${r.text}`).join("\n"))}
          title="Copy the full activity log"
        >
          <IconCopy size={12} /> Copy
        </button>
        <button
          type="button"
          className="term-btn"
          onClick={() => onAsk(`Summarise this activity from the current session:\n\n${rows.slice(-12).map((r) => `${r.kind}: ${r.text.slice(0, 300)}`).join("\n")}`)}
          title="Attach a summary of recent activity to the composer"
        >
          Ask SOLO
        </button>
      </div>
      <div className="output-log" ref={boxRef}>
        {rows.map((r) => (
          <div key={r.id} className="output-row" data-tone={r.tone}>
            <span className="output-time">{formatClock(r.at)}</span>
            <span className="output-kind">{r.kind}</span>
            <span className="output-text">{r.text.length > 600 ? `${r.text.slice(0, 600)}…` : r.text}</span>
          </div>
        ))}
      </div>
      <div className="output-last" title={last.text}>
        <span className="output-last-dot" aria-hidden />
        Last: {last.kind}
      </div>
    </div>
  );
}

/* ───────────────────────── Logs ───────────────────────── */

export function LogsPane() {
  const logs = useLogs();
  const [follow, setFollow] = useState(true);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!follow) return;
    const el = boxRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [logs, follow]);

  return (
    <div className="logs-pane">
      <div className="output-bar">
        <span className="output-count">
          {logs.length} {logs.length === 1 ? "line" : "lines"}
        </span>
        <button type="button" className="term-btn" data-on={follow || undefined} onClick={() => setFollow((v) => !v)} title="Follow new lines">
          Follow {follow ? "on" : "off"}
        </button>
        <span className="term-spacer" />
        <button
          type="button"
          className="term-btn"
          onClick={() => void copyText(logs.map((l) => `[${formatClock(l.at)}] ${l.level} ${l.text}`).join("\n"))}
          disabled={logs.length === 0}
          title="Copy all lines"
        >
          <IconCopy size={12} /> Copy
        </button>
        <button type="button" className="term-btn" onClick={clearLogs} disabled={logs.length === 0} title="Clear the log buffer">
          <IconTrash size={12} /> Clear
        </button>
      </div>
      {logs.length === 0 ? (
        <div className="dock-empty">
          <span className="dock-empty-glyph" aria-hidden>
            <IconActivity size={20} />
          </span>
          <span className="dock-empty-title">No log lines yet</span>
          <span className="dock-empty-text">Server log events appear here for the current connection. The buffer keeps the last 500 lines.</span>
        </div>
      ) : (
        <div className="logs-list" ref={boxRef} role="log" aria-label="Session log">
          {logs.map((l) => (
            <div key={l.id} className="logs-row" data-level={l.level}>
              <span className="output-time">{formatClock(l.at)}</span>
              <span className="logs-level">{l.level}</span>
              <span className="logs-text">{l.text}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ───────────────────────── Tasks ───────────────────────── */

const TASK_LABEL: Record<TaskRun["status"], string> = {
  queued: "Queued",
  running: "Running",
  passed: "Passed",
  failed: "Failed",
  stopped: "Stopped",
};

export function TasksPane({ service }: { service: TaskService | undefined }) {
  const runs = useServiceData<TaskRun[]>(
    service ? () => service.list() : null,
    service?.subscribe ? (cb) => service.subscribe!(cb) : null,
    service ? 1500 : 0,
    [service],
  );
  const [scripts, setScripts] = useState<string[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    if (service?.scripts) {
      void service
        .scripts()
        .then((list) => {
          if (alive) setScripts(list);
        })
        .catch(() => {
          if (alive) setScripts([]);
        });
    } else {
      setScripts([]);
    }
    return () => {
      alive = false;
    };
  }, [service]);

  if (!service) {
    return (
      <div className="dock-empty">
        <span className="dock-empty-glyph" aria-hidden>
          <IconHammer size={20} />
        </span>
        <span className="dock-empty-title">Task service not connected</span>
        <span className="dock-empty-text">
          The dock consumes <code>window.SoloServices.tasks</code> (<code>list()</code>, optional <code>scripts()</code>,{" "}
          <code>start(script)</code>, <code>stop(id)</code> and a <code>subscribe()</code> push channel; polling covers the rest).
          Runs appear here with status, duration and output.
        </span>
      </div>
    );
  }

  const start = async (script: string) => {
    if (!service.start) return;
    setBusy(script);
    setError(null);
    try {
      await service.start(script);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start the task");
    } finally {
      setBusy(null);
    }
  };

  const stop = async (id: string) => {
    try {
      await service.stop?.(id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not stop the task");
    }
  };

  const list = runs ?? [];

  return (
    <div className="tasks-pane">
      <div className="output-bar">
        <span className="output-count">
          {list.length} {list.length === 1 ? "run" : "runs"}
        </span>
        {scripts.length > 0 && <span className="term-spacer" />}
        {scripts.map((s) => (
          <button key={s} type="button" className="term-btn term-btn-run" onClick={() => void start(s)} disabled={busy !== null} title={`Run ${s}`}>
            <IconPlay size={11} /> {s}
          </button>
        ))}
      </div>
      {error && (
        <div className="term-error" role="alert">
          {error}
        </div>
      )}
      {list.length === 0 ? (
        <div className="dock-empty dock-empty-small">
          <span className="dock-empty-title">{scripts.length > 0 ? "No task runs yet" : "No runnable tasks detected"}</span>
          <span className="dock-empty-text">
            {scripts.length > 0
              ? "Pick a script above to start it."
              : "Add a package.json script, Makefile, Cargo, Go or Python entry to this workspace and its tasks appear here, ready to run."}
          </span>
        </div>
      ) : (
        <ul className="task-list">
          {list.map((run) => {
            const duration = (run.endedAt ?? Date.now()) - run.startedAt;
            return (
              <li key={run.id} className="task-row" data-status={run.status}>
                <span className="task-glyph" aria-hidden>
                  {run.status === "running" ? <span className="spinner" /> : run.status === "passed" ? <IconCheck size={13} /> : run.status === "failed" ? <IconAlert size={13} /> : <IconHammer size={13} />}
                </span>
                <span className="task-main">
                  <span className="task-name">
                    {run.name}
                    <span className="task-status">{TASK_LABEL[run.status]}</span>
                    <span className="task-time">{Math.max(0, Math.round(duration / 100) / 10)}s</span>
                  </span>
                  <code className="task-command">{run.command}</code>
                  {run.output && <pre className="task-output">{run.output.length > 4000 ? run.output.slice(-4000) : run.output}</pre>}
                </span>
                {run.status === "running" && service.stop && (
                  <button type="button" className="term-btn term-btn-stop" onClick={() => void stop(run.id)} title="Stop this task">
                    <IconStop size={11} /> Stop
                  </button>
                )}
                {run.output && (
                  <button type="button" className="term-btn" onClick={() => void copyText(run.output ?? "")} title="Copy task output">
                    <IconCopy size={11} />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
