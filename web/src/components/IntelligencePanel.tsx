/**
 * SOLO — Intelligence panel.
 *
 * A side drawer over the existing workspace showing the Agent 3 runtime state:
 * live approvals, the active task with plan / evidence / verification,
 * timeline, checkpoints with rollback, project memory, context preview, usage
 * and provider status. Every control maps to a ClientCommand or the
 * `/api/intelligence/*` endpoints; nothing here talks to a model directly.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ClientCommand, CommandResult } from "../../../shared/protocol";
import type {
  AgentMode,
  AgentTask,
  ApprovalRequest,
  ContextPreview,
  IntelligenceState,
  MemoryEntry,
  MemoryKind,
  MemorySnapshot,
  PermissionClass,
  PermissionPolicy,
  TaskStatus,
  TimelineEvent,
} from "../../../shared/intelligence";
import { AGENT_MODES, MEMORY_KINDS, MODES, PERMISSION_CLASSES } from "../../../shared/intelligence";

interface Props {
  intelligence: IntelligenceState | null | undefined;
  open: boolean;
  onClose: () => void;
  onCommand: (cmd: ClientCommand) => Promise<CommandResult> | void;
  flash: (text: string) => void;
}

type Tab = "task" | "timeline" | "memory" | "context" | "usage";

const TABS: Array<{ id: Tab; label: string }> = [
  { id: "task", label: "Task" },
  { id: "timeline", label: "Timeline" },
  { id: "memory", label: "Memory" },
  { id: "context", label: "Context" },
  { id: "usage", label: "Usage" },
];

const STATUS_LABEL: Record<TaskStatus, string> = {
  queued: "Queued",
  running: "Running",
  paused: "Paused",
  awaiting_approval: "Awaiting approval",
  verifying: "Verifying",
  completed: "Completed",
  unverified: "Unverified",
  failed: "Failed",
  cancelled: "Cancelled",
  interrupted: "Interrupted",
};

const PERMISSIONS: PermissionClass[] = PERMISSION_CLASSES;

function fmtTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return "";
  }
}

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function fmtDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

async function jsonGet<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url, { cache: "no-store" });
    const body = (await res.json().catch(() => null)) as (T & { ok?: boolean }) | null;
    if (!res.ok || !body || body.ok !== true) return null;
    return body;
  } catch {
    return null;
  }
}

export function IntelligencePanel({ intelligence, open, onClose, onCommand, flash }: Props) {
  const [tab, setTab] = useState<Tab>("task");
  const [task, setTask] = useState<AgentTask | null>(null);
  const [memory, setMemory] = useState<MemorySnapshot | null>(null);
  const [docDraft, setDocDraft] = useState("");
  const [docDirty, setDocDirty] = useState(false);
  const [memKind, setMemKind] = useState<MemoryKind>("status");
  const [memText, setMemText] = useState("");
  const [query, setQuery] = useState("");
  const [preview, setPreview] = useState<ContextPreview | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  const approvals = useMemo(() => (intelligence?.approvals ?? []).filter((a) => a.status === "pending"), [intelligence]);
  const active = intelligence?.activeTask ?? null;
  const tasks = intelligence?.tasks ?? [];
  const usage = intelligence?.usage;
  const checkpoints = intelligence?.checkpoints ?? [];
  const attachments = intelligence?.attachments ?? [];
  const selectedId = active?.id ?? tasks[0]?.id ?? null;
  const permissions = intelligence?.permissions ?? null;
  const mode = intelligence?.mode ?? "build";
  const memoryStats = intelligence?.memory;

  // Escape closes the drawer.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  // Load the full task (prompt, plan, evidence) for the selected id.
  useEffect(() => {
    if (!open || !selectedId) {
      setTask(null);
      return;
    }
    let cancelled = false;
    void jsonGet<{ task: AgentTask }>(`/api/tasks/${encodeURIComponent(selectedId)}`).then((res) => {
      if (!cancelled && res && res.task) setTask(res.task);
    });
    return () => {
      cancelled = true;
    };
  }, [open, selectedId, active?.status, active?.updatedAt]);

  const loadMemory = useCallback(() => {
    void jsonGet<{ memory: MemorySnapshot }>("/api/memory").then((res) => {
      if (!res || !res.memory) return;
      setMemory(res.memory);
      setDocDraft((cur) => (docDirty ? cur : res.memory!.document));
    });
  }, [docDirty]);

  // Memory reloads when the tab opens or the snapshot stats change.
  useEffect(() => {
    if (open && tab === "memory") loadMemory();
  }, [open, tab, loadMemory, memoryStats?.verified, memoryStats?.proposed, memoryStats?.updatedAt]);

  const run = useCallback(
    async (cmd: ClientCommand, okText?: string) => {
      setBusy(true);
      try {
        const res = await onCommand(cmd);
        if (res && res.ok === false) {
          flash(res.error || "Command failed");
          return false;
        }
        if (okText) flash(okText);
        return true;
      } finally {
        setBusy(false);
      }
    },
    [onCommand, flash],
  );

  const setMode = useCallback(
    (next: AgentMode) => {
      void run({ type: "mode", mode: next }, `Mode: ${next}`);
    },
    [run],
  );

  const setPermission = useCallback(
    (cls: PermissionClass, decision: PermissionPolicy[PermissionClass]) => {
      void run({ type: "permissions", permissions: { [cls]: decision } });
    },
    [run],
  );

  const answer = useCallback(
    (a: ApprovalRequest, decision: "approve" | "decline") => {
      void run({ type: "approval", id: a.id, decision }, decision === "approve" ? "Approved" : "Declined");
    },
    [run],
  );

  const runPreview = useCallback(async () => {
    setPreviewBusy(true);
    try {
      const res = await fetch("/api/context/preview", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query, budgetTokens: 6000 }),
      });
      const body = (await res.json().catch(() => null)) as { ok?: boolean; preview?: ContextPreview; error?: string } | null;
      if (!res.ok || !body || body.ok !== true || !body.preview) {
        flash(body?.error || "Context preview failed");
        return;
      }
      setPreview(body.preview);
    } catch (err) {
      flash(err instanceof Error ? err.message : "Context preview failed");
    } finally {
      setPreviewBusy(false);
    }
  }, [query, flash]);

  if (!open) return null;

  const modeInfo = MODES[mode];
  const planTask = tasks.find((t) => t.mode === "plan" && t.status === "completed") ?? null;
  const canPause = active && (active.status === "running" || active.status === "awaiting_approval" || active.status === "verifying");
  const canResume = active && active.status === "paused";
  const canCancel = active && ["running", "paused", "awaiting_approval", "verifying"].includes(active.status);
  const latestTask = tasks[0] ?? null;

  return (
    <aside className="intel-drawer" aria-label="SOLO intelligence" data-open="true">
      <header className="intel-head">
        <div className="intel-head-main">
          <span className="intel-eyebrow">Intelligence</span>
          <span className="intel-mode-line">
            <span className="intel-mode-name">{modeInfo.name}</span>
            <span className="intel-mode-tag">{modeInfo.tagline}</span>
          </span>
        </div>
        <button type="button" className="btn-ghost intel-close" onClick={onClose} aria-label="Close intelligence panel" title="Close (Esc)">
          ✕
        </button>
      </header>

      {approvals.length > 0 && (
        <section className="intel-approvals" aria-label="Pending approvals" role="alert">
          {approvals.map((a) => (
            <div className="intel-approval" key={a.id}>
              <div className="intel-approval-top">
                <span className="intel-badge intel-badge-warn">Approval needed</span>
                <span className="intel-approval-perm">{a.permission}</span>
              </div>
              <div className="intel-approval-summary">{a.summary}</div>
              {a.inputPreview && <code className="intel-approval-input">{a.inputPreview}</code>}
              <div className="intel-approval-actions">
                <button type="button" className="btn-primary intel-btn-sm" disabled={busy} onClick={() => answer(a, "approve")}>
                  Approve once
                </button>
                <button type="button" className="btn-subtle intel-btn-sm" disabled={busy} onClick={() => answer(a, "decline")}>
                  Decline
                </button>
              </div>
            </div>
          ))}
        </section>
      )}

      <div className="intel-mode-bar" role="group" aria-label="Execution mode">
        {AGENT_MODES.map((id) => {
          const m = MODES[id];
          return (
            <button
              key={id}
              type="button"
              className="intel-mode-btn"
              data-active={mode === id || undefined}
              disabled={busy}
              title={m.description}
              onClick={() => mode !== id && setMode(id)}
            >
              {m.name}
            </button>
          );
        })}
      </div>

      {permissions && (
        <div className="intel-perms" aria-label="Permission policy">
          {PERMISSIONS.map((cls) => (
            <label key={cls} className="intel-perm">
              <span>{cls}</span>
              <select
                value={permissions[cls]}
                disabled={busy || !modeInfo.canModify || cls === "read"}
                onChange={(e) => setPermission(cls, e.target.value as PermissionPolicy[PermissionClass])}
                aria-label={`${cls} permission`}
              >
                <option value="allow">allow</option>
                <option value="ask">ask</option>
                <option value="deny">deny</option>
              </select>
            </label>
          ))}
        </div>
      )}

      <nav className="intel-tabs" role="tablist" aria-label="Intelligence sections">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            className="intel-tab"
            data-active={tab === t.id || undefined}
            onClick={() => setTab(t.id)}
          >
            {t.label}
            {t.id === "memory" && memoryStats && memoryStats.proposed > 0 && (
              <span className="intel-tab-dot" title={`${memoryStats.proposed} proposed`}>
                {memoryStats.proposed}
              </span>
            )}
          </button>
        ))}
      </nav>

      <div className="intel-body">
        {tab === "task" && (
          <div className="intel-pane">
            {active ? (
              <div className="intel-card">
                <div className="intel-card-head">
                  <span className={`intel-status intel-status-${active.status}`}>{STATUS_LABEL[active.status]}</span>
                  <span className="intel-card-title">{active.title}</span>
                </div>
                <div className="intel-actions">
                  {canPause && (
                    <button type="button" className="btn-subtle intel-btn-sm" disabled={busy} onClick={() => void run({ type: "task-pause" })}>
                      Pause
                    </button>
                  )}
                  {canResume && (
                    <button type="button" className="btn-primary intel-btn-sm" disabled={busy} onClick={() => void run({ type: "task-resume" })}>
                      Resume
                    </button>
                  )}
                  {canCancel && (
                    <button type="button" className="btn-subtle intel-btn-sm" disabled={busy} onClick={() => void run({ type: "task-cancel" }, "Task cancelled")}>
                      Cancel
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <p className="intel-empty">No task is running. Start one from the composer — mode {modeInfo.name} is active.</p>
            )}

            {latestTask && !active && (
              <div className="intel-card">
                <div className="intel-card-head">
                  <span className={`intel-status intel-status-${latestTask.status}`}>{STATUS_LABEL[latestTask.status]}</span>
                  <span className="intel-card-title">{latestTask.title}</span>
                </div>
                {latestTask.summary && <p className="intel-note">{latestTask.summary}</p>}
                {latestTask.error && <p className="intel-note intel-err">{latestTask.error}</p>}
                <div className="intel-actions">
                  <button
                    type="button"
                    className="btn-subtle intel-btn-sm"
                    disabled={busy}
                    onClick={() => void run({ type: "task-retry", taskId: latestTask.id }, "Retrying task")}
                  >
                    Retry
                  </button>
                  {planTask && (
                    <button
                      type="button"
                      className="btn-primary intel-btn-sm"
                      disabled={busy}
                      onClick={() => void run({ type: "plan-implement", taskId: planTask.id }, "Implementing plan in Build mode")}
                    >
                      Implement plan
                    </button>
                  )}
                </div>
              </div>
            )}

            {task && (
              <div className="intel-card">
                <div className="intel-card-sub">Plan</div>
                {task.plan.length === 0 ? (
                  <p className="intel-empty">No plan steps recorded for this task.</p>
                ) : (
                  <ol className="intel-plan">
                    {task.plan.map((step) => (
                      <li key={step.id} data-status={step.status}>
                        <span className="intel-step-title">{step.title}</span>
                        {step.detail && <span className="intel-step-detail">{step.detail}</span>}
                        {step.evidence.length > 0 && (
                          <span className="intel-step-evidence">{step.evidence.slice(-1)[0]}</span>
                        )}
                      </li>
                    ))}
                  </ol>
                )}
                {task.modifiedFiles.length > 0 && (
                  <>
                    <div className="intel-card-sub">Modified files</div>
                    <ul className="intel-files">
                      {task.modifiedFiles.map((f) => (
                        <li key={f}>
                          <code>{f}</code>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
                {task.verification.length > 0 && (
                  <>
                    <div className="intel-card-sub">Verification</div>
                    <ul className="intel-files">
                      {task.verification.map((v, i) => (
                        <li key={i}>{v}</li>
                      ))}
                    </ul>
                  </>
                )}
                {task.error && <p className="intel-note intel-err">{task.error}</p>}
              </div>
            )}

            <div className="intel-card">
              <div className="intel-card-sub">Checkpoints</div>
              {checkpoints.length === 0 ? (
                <p className="intel-empty">No checkpoints yet. Build mode snapshots the workspace before a task edits it.</p>
              ) : (
                <ul className="intel-checkpoints">
                  {checkpoints.map((cp) => (
                    <li key={cp.id}>
                      <div className="intel-checkpoint-main">
                        <span className="intel-checkpoint-label">{cp.label}</span>
                        <span className="intel-checkpoint-meta">
                          {cp.files.length} files · {cp.provider} · {fmtTime(cp.createdAt)}
                          {cp.status !== "ready" ? ` · ${cp.status}` : ""}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="btn-subtle intel-btn-sm"
                        disabled={busy}
                        title="Restore workspace files to this checkpoint"
                        onClick={() => void run({ type: "rollback", checkpointId: cp.id }, "Workspace restored")}
                      >
                        Roll back
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="intel-card">
              <div className="intel-card-sub">Attachments for this chat</div>
              {attachments.length === 0 ? (
                <p className="intel-empty">No file or text attachments on the active chat.</p>
              ) : (
                <ul className="intel-attachments">
                  {attachments.map((a) => (
                    <li key={a.id}>
                      <span className="intel-att-kind">{a.kind}</span>
                      <span className="intel-att-name">{a.name}</span>
                      <span className="intel-att-meta">
                        ~{fmtTokens(a.tokens)} tok{a.truncated ? " · truncated" : ""}
                      </span>
                      <button
                        type="button"
                        className="btn-subtle intel-btn-sm"
                        disabled={busy}
                        onClick={() => void run({ type: "detach", attachmentId: a.id })}
                      >
                        Remove
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}

        {tab === "timeline" && (
          <div className="intel-pane">
            {(intelligence?.timeline ?? []).length === 0 ? (
              <p className="intel-empty">Timeline is empty. Task events appear here as the agent works.</p>
            ) : (
              <ol className="intel-timeline">
                {[...(intelligence?.timeline ?? [])].reverse().map((ev: TimelineEvent) => (
                  <li key={ev.id} className={`intel-tl intel-tl-${ev.status}`}>
                    <div className="intel-tl-head">
                      <span className="intel-tl-title">{ev.title}</span>
                      <span className="intel-tl-time">{fmtTime(ev.ts)}</span>
                    </div>
                    {ev.detail && <p className="intel-tl-detail">{ev.detail}</p>}
                    <span className="intel-tl-type">{ev.type.replace(/_/g, " ")}</span>
                  </li>
                ))}
              </ol>
            )}
          </div>
        )}

        {tab === "memory" && (
          <div className="intel-pane">
            <div className="intel-card">
              <div className="intel-card-sub">Add a verified fact</div>
              <div className="intel-mem-form">
                <select value={memKind} onChange={(e) => setMemKind(e.target.value as MemoryKind)} aria-label="Memory kind">
                  {MEMORY_KINDS.map((k) => (
                    <option key={k} value={k}>
                      {k}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  value={memText}
                  placeholder="e.g. Server routes live in server/http.ts"
                  onChange={(e) => setMemText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && memText.trim()) {
                      void run({ type: "memory-add", kind: memKind, text: memText.trim() }, "Memory saved").then((ok) => {
                        if (ok) setMemText("");
                      });
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn-primary intel-btn-sm"
                  disabled={busy || !memText.trim()}
                  onClick={() => {
                    void run({ type: "memory-add", kind: memKind, text: memText.trim() }, "Memory saved").then((ok) => {
                      if (ok) setMemText("");
                    });
                  }}
                >
                  Add
                </button>
              </div>
            </div>

            {(memory?.entries ?? []).length === 0 ? (
              <p className="intel-empty">No project memory yet. Verified facts are injected into future prompts; proposed entries stay out until promoted.</p>
            ) : (
              <ul className="intel-memory">
                {(memory?.entries ?? []).map((e: MemoryEntry) => (
                  <li key={e.id} data-status={e.status}>
                    <div className="intel-mem-top">
                      <span className={`intel-badge ${e.status === "verified" ? "intel-badge-ok" : "intel-badge-warn"}`}>
                        {e.status}
                      </span>
                      <span className="intel-mem-kind">{e.kind}</span>
                      <span className="intel-mem-source">{e.source}</span>
                    </div>
                    <p className="intel-mem-text">{e.text}</p>
                    <div className="intel-mem-actions">
                      {e.status === "proposed" && (
                        <button
                          type="button"
                          className="btn-primary intel-btn-sm"
                          disabled={busy}
                          onClick={() => void run({ type: "memory-promote", id: e.id }, "Memory promoted")}
                        >
                          Promote
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn-subtle intel-btn-sm"
                        disabled={busy}
                        onClick={() => void run({ type: "memory-delete", id: e.id }, "Memory deleted")}
                      >
                        Delete
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}

            <div className="intel-card">
              <div className="intel-card-sub">Memory document (markdown)</div>
              <textarea
                className="intel-doc"
                value={docDraft}
                rows={12}
                spellCheck={false}
                onChange={(e) => {
                  setDocDraft(e.target.value);
                  setDocDirty(true);
                }}
                aria-label="Project memory document"
              />
              <div className="intel-actions">
                <button
                  type="button"
                  className="btn-primary intel-btn-sm"
                  disabled={busy || !docDirty}
                  onClick={() => {
                    void run({ type: "memory-doc", markdown: docDraft }, "Memory document saved").then((ok) => {
                      if (ok) {
                        setDocDirty(false);
                        loadMemory();
                      }
                    });
                  }}
                >
                  Save document
                </button>
                <button
                  type="button"
                  className="btn-subtle intel-btn-sm"
                  disabled={busy || !docDirty}
                  onClick={() => {
                    setDocDirty(false);
                    loadMemory();
                  }}
                >
                  Revert
                </button>
              </div>
            </div>
          </div>
        )}

        {tab === "context" && (
          <div className="intel-pane">
            <div className="intel-card">
              <div className="intel-card-sub">Preview the context SOLO would send</div>
              <div className="intel-mem-form">
                <input
                  type="text"
                  value={query}
                  placeholder="Prompt to preview…"
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void runPreview();
                  }}
                />
                <button type="button" className="btn-primary intel-btn-sm" disabled={previewBusy} onClick={() => void runPreview()}>
                  {previewBusy ? "Building…" : "Preview"}
                </button>
              </div>
            </div>
            {preview && (
              <>
                <p className="intel-note">
                  {preview.items.length} items · ~{fmtTokens(preview.totalTokens)} / {fmtTokens(preview.budgetTokens)} tokens
                  {preview.dropped.length > 0 ? ` · ${preview.dropped.length} dropped` : ""}
                </p>
                <ul className="intel-context">
                  {preview.items.map((it, i) => (
                    <li key={`${it.path}-${i}`}>
                      <div className="intel-ctx-head">
                        <span className="intel-ctx-kind">{it.kind}</span>
                        <code className="intel-ctx-path">{it.path}</code>
                        <span className="intel-ctx-tokens">~{fmtTokens(it.tokens)}</span>
                      </div>
                      <span className="intel-ctx-reason">{it.reason}</span>
                    </li>
                  ))}
                </ul>
                {preview.dropped.length > 0 && (
                  <p className="intel-empty">
                    Dropped: {preview.dropped.slice(0, 8).map((d) => `${d.path} (${d.reason})`).join(", ")}
                  </p>
                )}
              </>
            )}
          </div>
        )}

        {tab === "usage" && (
          <div className="intel-pane">
            {!usage || usage.requests === 0 ? (
              <p className="intel-empty">No usage recorded yet in this workspace.</p>
            ) : (
              <>
                <div className="intel-stats">
                  <div>
                    <span>Requests</span>
                    <strong>{usage.requests}</strong>
                  </div>
                  <div>
                    <span>Tokens</span>
                    <strong>{fmtTokens(usage.totalTokens)}</strong>
                  </div>
                  <div>
                    <span>In / out</span>
                    <strong>
                      {fmtTokens(usage.inputTokens)} / {fmtTokens(usage.outputTokens)}
                    </strong>
                  </div>
                  <div>
                    <span>Cost</span>
                    <strong>{usage.costUsd !== null ? `$${usage.costUsd.toFixed(4)}` : "—"}</strong>
                  </div>
                  <div>
                    <span>Avg turn</span>
                    <strong>{fmtDuration(usage.avgDurationMs)}</strong>
                  </div>
                  <div>
                    <span>Avg TTFT</span>
                    <strong>{fmtDuration(usage.avgTtftMs)}</strong>
                  </div>
                  <div>
                    <span>Tool calls</span>
                    <strong>
                      {usage.toolCalls}
                      {usage.toolErrors > 0 ? ` (${usage.toolErrors} failed)` : ""}
                    </strong>
                  </div>
                  <div>
                    <span>Tasks</span>
                    <strong>
                      {usage.tasksCompleted} done / {usage.tasksFailed} failed
                    </strong>
                  </div>
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
