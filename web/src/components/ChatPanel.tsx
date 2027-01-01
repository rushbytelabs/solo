import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentCore, FeedItem, WorkspaceState } from "../../../shared/protocol";
import type { ApprovalRequest, AttachmentInput, AttachmentSummary } from "../../../shared/intelligence";
import { attachmentKindLabel, attachmentSize, filesToAttachmentInputs } from "../lib/attachments";
import { classNames } from "../lib/format";
import { MODES, modeInfo, type ChatMode } from "../lib/modes";
import { usePrefs } from "../lib/prefs";
import { AttachmentKindIcon } from "./AttachmentKindIcon";
import { FeedList } from "./Feed";
import {
  IconCheck,
  IconChevronDown,
  IconFolder,
  IconPanelRight,
  IconPlus,
  IconSend,
  IconStop,
  IconUpload,
  IconX,
  LogoMark,
} from "./icons";

const STATUS_COPY: Record<AgentCore["status"], string> = {
  idle: "Ready",
  thinking: "Thinking",
  acting: "Working",
};

/** Unsent composer text is kept per chat so switching chats never leaks drafts across. */
const draftKeyFor = (chatId: string) => `solo.draft.${chatId}`;

const NO_APPROVALS: ApprovalRequest[] = [];

interface Props {
  chatId: string;
  agent: AgentCore;
  feed: FeedItem[];
  running: boolean;
  task: string | null;
  /** Title of the active chat (shown in the header; auto/renamed in the sidebar). */
  chatTitle: string;
  workspace: WorkspaceState;
  changesOpen: boolean;
  /** True when the server itself is unreachable (health probe failed). */
  offline: boolean;
  mode: ChatMode;
  onModeChange: (mode: ChatMode) => void;
  /** Server-side attachment queue waiting to ride with the next prompt. */
  attachments: AttachmentSummary[];
  /** True while uploaded files are being read/converted. */
  attaching?: boolean;
  onRemoveAttachment: (id: string) => void;
  onClearAttachments: () => void;
  /** Queue files, snippets or notes on the server for this chat. */
  onAttach: (inputs: AttachmentInput[]) => void | Promise<void>;
  /** Open a workspace attachment from a sent message. */
  onOpenPath?: (path: string, view?: "file" | "diff") => void;
  /** Surface local file-conversion problems (notifications). */
  onNotify?: (message: string) => void;
  /** Pending gates raised by the intelligence engine's mode policy (`ask`). */
  intelApprovals?: ApprovalRequest[];
  onAnswerApproval: (id: string, decision: "approve" | "decline") => void;
  onOpenEditor: () => void;
  onReviewChanges: () => void;
  onToggleChanges: () => void;
  /** Project / workspace label shown in the breadcrumb (SOLO-style "Project / Session"). */
  workspaceName?: string;
  onSend: (text: string) => void;
  onInterrupt: () => void;
  /** Narrow layout used when two chats are shown side by side. */
  compact?: boolean;
}

export const ChatPanel = memo(function ChatPanel({
  chatId,
  agent,
  feed,
  running,
  task,
  chatTitle,
  workspace,
  changesOpen,
  offline,
  mode,
  onModeChange,
  attachments,
  attaching = false,
  onRemoveAttachment,
  onClearAttachments,
  onAttach,
  onOpenPath,
  onNotify,
  intelApprovals = NO_APPROVALS,
  onAnswerApproval,
  onOpenEditor,
  onReviewChanges,
  onToggleChanges,
  workspaceName,
  onSend,
  onInterrupt,
  compact = false,
}: Props) {
  const prefs = usePrefs();
  const hasUser = feed.some((item) => item.kind === "user");
  const inSession = hasUser || running;
  const busy = agent.status === "thinking" || agent.status === "acting";
  const changesCount = workspace.files.length;
  const info = modeInfo(mode);

  const stateLabel = offline ? "Server offline" : running ? "Running" : STATUS_COPY[agent.status];

  /* ── Approval gates: intelligence-engine policy prompts + tool-run gates ── */
  const approvals = useMemo(() => {
    const out: Array<{ callID: string; name: string; title: string; detail?: string; files?: string[]; id: string }> = [];
    for (const a of intelApprovals) {
      const preview = a.inputPreview && a.inputPreview !== "null" && a.inputPreview !== '""' ? a.inputPreview : undefined;
      out.push({
        callID: "",
        name: a.permission ? `${a.tool} · ${a.permission}` : a.tool,
        id: a.id,
        title: a.summary,
        detail: preview,
      });
    }
    const seen = new Set(out.map((a) => a.id));
    for (const item of feed) {
      if (item.kind !== "tool" || !item.tool.approval) continue;
      const a = item.tool.approval;
      if (item.tool.status !== "running" || seen.has(a.id)) continue;
      seen.add(a.id);
      out.push({ callID: item.tool.callID, name: item.tool.name, id: a.id, title: a.title, detail: a.detail, files: a.files });
    }
    return out;
  }, [feed, intelApprovals]);

  /* ── File change summary: totals from workspace changes ── */
  const changeSummary = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const f of workspace.files) {
      additions += f.additions;
      deletions += f.deletions;
    }
    return { additions, deletions };
  }, [workspace.files]);

  /* ── Composer state ── */
  const [text, setText] = useState(() => {
    try {
      return localStorage.getItem(draftKeyFor(chatId)) ?? "";
    } catch {
      return "";
    }
  });
  const taRef = useRef<HTMLTextAreaElement>(null);
  const attachRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragDepth = useRef(0);
  const [attachOpen, setAttachOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [modeOpen, setModeOpen] = useState(false);
  const modeRef = useRef<HTMLDivElement>(null);
  const modSend = prefs.sendKey === "mod-enter";
  const sendChord = modSend ? "Ctrl+Enter" : "Enter";

  useEffect(() => {
    try {
      const saved = localStorage.getItem(draftKeyFor(chatId)) ?? "";
      setText(saved);
    } catch {
      setText("");
    }
    setAttachOpen(false);
    setModeOpen(false);
    dragDepth.current = 0;
    setDragOver(false);
  }, [chatId]);

  /* ── Browser files: picker, drag & drop, paste ── */
  const attachBrowserFiles = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
      const { inputs, errors } = await filesToAttachmentInputs(files);
      if (errors.length > 0) {
        onNotify?.(errors.length === 1 ? errors[0] : `${errors[0]} (+${errors.length - 1} more skipped)`);
      }
      if (inputs.length > 0) await onAttach(inputs);
    },
    [onAttach, onNotify],
  );

  const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer.types ?? []).includes("Files");

  const onDragEnter = useCallback((e: React.DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth.current += 1;
    if (dragDepth.current === 1) setDragOver(true);
  }, []);

  const onDragOver = useCallback((e: React.DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  }, []);

  const onDragLeave = useCallback((e: React.DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragOver(false);
  }, []);

  const onDrop = useCallback(
    (e: React.DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth.current = 0;
      setDragOver(false);
      const files = Array.from(e.dataTransfer.files ?? []);
      // Rejected files (images/binaries/empty) go through the same converter so
      // the user gets one clear reason instead of silence.
      void attachBrowserFiles(files);
    },
    [attachBrowserFiles],
  );

  useEffect(() => {
    try {
      if (text) localStorage.setItem(draftKeyFor(chatId), text);
      else localStorage.removeItem(draftKeyFor(chatId));
    } catch {
      /* storage unavailable */
    }
  }, [chatId, text]);

  const autosize = useCallback(() => {
    const el = taRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 132)}px`;
  }, []);

  useEffect(() => {
    autosize();
  }, [text, autosize]);

  // Close the attach / mode popovers on outside clicks.
  useEffect(() => {
    if (!attachOpen && !modeOpen) return;
    const onDown = (e: PointerEvent) => {
      if (attachOpen && attachRef.current && !attachRef.current.contains(e.target as Node)) setAttachOpen(false);
      if (modeOpen && modeRef.current && !modeRef.current.contains(e.target as Node)) setModeOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setAttachOpen(false);
        setModeOpen(false);
      }
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [attachOpen, modeOpen]);

  // Esc interrupts a live run from anywhere in the panel (outside inputs/overlays).
  const onKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key !== "Escape" || !running || e.defaultPrevented) return;
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === "TEXTAREA" || tag === "INPUT" || target?.isContentEditable) return;
      if (document.querySelector(".set-scrim, .cmdk, .ed-menu")) return;
      e.preventDefault();
      onInterrupt();
    },
    [onInterrupt, running],
  );

  const submit = useCallback(() => {
    if (!text.trim()) return;
    onSend(text);
    setText("");
    requestAnimationFrame(() => {
      autosize();
      taRef.current?.focus();
    });
  }, [autosize, onSend, text]);

  const variant = inSession ? "dock" : "hero";
  const shown = busy ? Math.max(1, Math.round(((agent.latency?.ttftMs ?? 700) / 700) * 45)) : inSession ? 100 : 0;
  const canSend = text.trim().length > 0;
  const uploadFiles = () => {
    setAttachOpen(false);
    fileInputRef.current?.click();
  };

  return (
    <section
      className={classNames("chat-panel", compact && "chat-panel-compact")}
      data-running={running || undefined}
      data-empty={!inSession || undefined}
      data-dragging={dragOver || undefined}
      aria-label="Session"
      onKeyDown={onKeyDown}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {dragOver && (
        <div className="chat-drop" role="status" aria-live="polite">
          <span className="chat-drop-icon" aria-hidden>
            <IconUpload size={20} />
          </span>
          <span className="chat-drop-title">Drop files to attach</span>
          <span className="chat-drop-sub">Text and code files ride with your next message</span>
        </div>
      )}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="attach-file-input"
        tabIndex={-1}
        aria-hidden
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = "";
          void attachBrowserFiles(files);
        }}
      />
      <header className="session-header">
        <div className="session-heading">
          <span className="solo-crumb-mark" aria-hidden>
            <LogoMark size={18} />
          </span>
          {workspaceName && <span className="solo-crumb-ws">{workspaceName}</span>}
          {workspaceName && (
            <span className="solo-crumb-sep" aria-hidden>
              /
            </span>
          )}
          <h1 className="session-title" title={task ? `${chatTitle} — ${task}` : chatTitle} key={chatTitle}>
            {chatTitle || "New chat"}
          </h1>
          {(running || agent.status === "thinking" || agent.status === "acting") && (
            <span className="session-state" data-running={running || undefined} data-status={agent.status} data-offline={offline} title={stateLabel}>
              <span className="session-state-dot" />
              {stateLabel}
            </span>
          )}
        </div>
        <div className="session-actions">
          {running && (
            <button type="button" className="btn-ghost btn-stop" onClick={onInterrupt} title="Interrupt the run (Esc)">
              <IconStop size={13} />
              <span className="btn-label">Stop</span>
            </button>
          )}
          <button
            type="button"
            className="btn-ghost btn-ghost-icon"
            data-on={changesOpen || undefined}
            onClick={onToggleChanges}
            title="Toggle workbench (Alt+Shift+W)"
            aria-label="Toggle workbench"
            aria-pressed={changesOpen}
          >
            <IconPanelRight size={15} />
          </button>
        </div>
        {inSession && (
          <div className="run-progress" data-running={running || undefined} aria-hidden>
            <span style={{ width: `${shown}%` }} />
          </div>
        )}
      </header>

      {approvals.length > 0 && (
        <div className="approvals" role="alert" aria-label="Approval requests">
          {approvals.map((a) => (
            <div className="approval-card" key={`${a.callID || "intel"}:${a.id}`}>
              <div className="approval-head">
                <span className="approval-badge">Approval needed</span>
                <span className="approval-name">{a.name}</span>
              </div>
              <div className="approval-title">{a.title}</div>
              {a.detail && <p className="approval-detail">{a.detail}</p>}
              {a.files && a.files.length > 0 && (
                <div className="approval-files">
                  {a.files.map((f) => (
                    <code key={f}>{f}</code>
                  ))}
                </div>
              )}
              <div className="approval-actions">
                <button type="button" className="btn-subtle approval-yes" onClick={() => onAnswerApproval(a.id, "approve")}>
                  <IconCheck size={13} /> Approve
                </button>
                <button type="button" className="btn-subtle approval-no" onClick={() => onAnswerApproval(a.id, "decline")}>
                  <IconX size={13} /> Decline
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {!inSession ? (
        <div className="hero">
          <div className="hero-inner">
            <div className="hero-mark">
              <LogoMark size={56} />
            </div>
            <h2 className="hero-title">One agent. One workspace.</h2>
          </div>
        </div>
      ) : (
        <FeedList
          items={feed}
          running={running}
          status={agent.status}
          onOpenPath={onOpenPath}
          workspaceDir={workspace.directory}
        />
      )}

      {inSession && changesCount > 0 && (
        <div className="change-summary" role="status">
          <span className="change-summary-icon" aria-hidden>
            <IconFolder size={13} />
          </span>
          <span className="change-summary-text">
            <span className="change-summary-count">
              {changesCount} {changesCount === 1 ? "file" : "files"} changed
            </span>
            <span className="change-summary-stats">
              <span className="fp-meta-add">+{changeSummary.additions}</span>
              <span className="fp-meta-del">−{changeSummary.deletions}</span>
            </span>
          </span>
          <span className="change-summary-files">
            {workspace.files.slice(0, 3).map((f) => (
              <button
                key={f.file}
                type="button"
                className="change-summary-file"
                onClick={() => {
                  onOpenEditor();
                }}
                title={`Open ${f.file}`}
              >
                {f.file.slice(f.file.lastIndexOf("/") + 1)}
              </button>
            ))}
            {changesCount > 3 && <span className="change-summary-more">+{changesCount - 3}</span>}
          </span>
          <span className="change-summary-spacer" />
          <button type="button" className="btn-subtle change-summary-btn" onClick={onReviewChanges} title="Open the Changes tree and editor">
            Review changes
          </button>
        </div>
      )}

      <div className={classNames("composer", variant === "hero" && "composer-hero")}>
        <div className="composer-box">
          {(attachments.length > 0 || attaching) && (
            <div className="attach-tray" aria-label="Attachments queued for the next message">
              <span className="attach-tray-label">
                {attaching ? "Reading files…" : `Attached · sent with next message`}
              </span>
              {attachments.map((a) => {
                const tip = [
                  a.path ?? a.name,
                  `${attachmentKindLabel(a.kind)} · ${a.tokens > 0 ? `~${a.tokens} tokens` : "metadata only"}`,
                  a.truncated ? "Longer than the prompt budget — only the first part is sent." : "",
                  a.preview,
                ]
                  .filter(Boolean)
                  .join("\n");
                const body = (
                  <>
                    <AttachmentKindIcon kind={a.kind} size={12} />
                    <span className="attach-chip-text">{a.name}</span>
                    {a.path && a.kind === "file" && (
                      <span className="attach-chip-meta">{attachmentSize(a.size)}</span>
                    )}
                    {a.truncated && (
                      <span className="attach-chip-flag" title="Truncated to fit the context budget">
                        cut
                      </span>
                    )}
                  </>
                );
                return (
                  <span
                    className="attach-chip"
                    key={a.id}
                    data-kind={a.kind}
                    data-truncated={a.truncated || undefined}
                    title={tip}
                  >
                    {a.path && onOpenPath ? (
                      <button
                        type="button"
                        className="attach-chip-main"
                        onClick={() => onOpenPath(a.path!)}
                        title={`Open ${a.path} · ${tip}`}
                      >
                        {body}
                      </button>
                    ) : (
                      <span className="attach-chip-main">{body}</span>
                    )}
                    <button
                      type="button"
                      className="attach-chip-x"
                      onClick={() => onRemoveAttachment(a.id)}
                      aria-label={`Remove attachment ${a.name}`}
                      title="Remove attachment"
                    >
                      <IconX size={10} />
                    </button>
                  </span>
                );
              })}
              {attachments.length > 0 && (
                <button type="button" className="attach-clear" onClick={onClearAttachments} title="Remove all attachments">
                  Clear
                </button>
              )}
            </div>
          )}

          <textarea
            ref={taRef}
            value={text}
            rows={1}
            placeholder={busy ? "Queue a follow-up for this run…" : "Ask anything, / for commands, or drop files to attach..."}
            aria-label="Message SOLO"
            spellCheck={false}
            onChange={(e) => setText(e.target.value)}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData?.files ?? []);
              if (files.length === 0) return;
              e.preventDefault();
              void attachBrowserFiles(files);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                if (modSend ? e.ctrlKey || e.metaKey : !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  submit();
                }
              }
            }}
          />

          <div className="composer-bar">
            <div className="composer-tools">
              {/* Attach — upload only, sits ahead of the mode (Build) button */}
              <div className="composer-pop" ref={attachRef}>
                <button
                  type="button"
                  className="composer-icon-btn"
                  data-on={attachments.length > 0 || attaching || undefined}
                  aria-haspopup="menu"
                  aria-expanded={attachOpen}
                  onClick={() => setAttachOpen((v) => !v)}
                  title="Upload files"
                  aria-label={`Upload files${attachments.length > 0 ? ` (${attachments.length} queued)` : ""}`}
                >
                  <IconPlus size={14} />
                  {attachments.length > 0 && <span className="composer-count">{attachments.length}</span>}
                </button>
                {attachOpen && (
                  <div className="composer-menu composer-menu-attach" role="menu" aria-label="Upload files">
                    <button
                      type="button"
                      role="menuitem"
                      className="composer-menu-item"
                      onClick={uploadFiles}
                    >
                      <span className="composer-menu-glyph" aria-hidden>
                        <IconUpload size={13} />
                      </span>
                      <span className="composer-menu-text">
                        <span className="composer-menu-title">Upload files…</span>
                        <span className="composer-menu-hint">Text or code from this computer — or drop / paste them here</span>
                      </span>
                    </button>
                  </div>
                )}
              </div>

              {/* Mode selector */}
              <div className="composer-pop" ref={modeRef}>
                <button
                  type="button"
                  className="composer-select"
                  data-mode={mode}
                  aria-haspopup="menu"
                  aria-expanded={modeOpen}
                  onClick={() => setModeOpen((v) => !v)}
                  title={info.hint}
                >
                  <span className="mode-glyph mode-glyph-sm" aria-hidden>
                    {info.glyph}
                  </span>
                  <span className="composer-select-label">{info.label}</span>
                  <IconChevronDown size={11} />
                </button>
                {modeOpen && (
                  <div className="composer-menu composer-menu-mode" role="menu" aria-label="Chat mode">
                    <div className="composer-menu-head">Mode</div>
                    {MODES.map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={m.id === mode}
                        className="composer-menu-item"
                        data-active={m.id === mode || undefined}
                        onClick={() => {
                          onModeChange(m.id);
                          setModeOpen(false);
                        }}
                      >
                        <span className="mode-glyph mode-glyph-sm" aria-hidden>
                          {m.glyph}
                        </span>
                        <span className="composer-menu-text">
                          <span className="composer-menu-title">{m.label}</span>
                          <span className="composer-menu-hint">{m.hint}</span>
                        </span>
                        {m.id === mode && <IconCheck size={13} />}
                      </button>
                    ))}
                    <div className="composer-menu-foot">The mode shapes how the agent approaches the task.</div>
                  </div>
                )}
              </div>

              {mode !== "chat" && (
                <span className="composer-mode-note" data-mode={mode} title={info.hint}>
                  {info.label} mode
                </span>
              )}
            </div>

            <span className="composer-spacer" />
            <button
              type="button"
              className="send-btn"
              aria-label={busy ? "Queue message" : "Send message"}
              title={busy ? `Queue for the current run (${sendChord})` : `Send (${sendChord})`}
              disabled={!canSend}
              onClick={submit}
            >
              <IconSend size={15} />
            </button>
          </div>
        </div>
        {variant === "dock" && (
          <div className="composer-hint">
            {busy ? (
              <>
                <span className="composer-busy">
                  <span className="spinner" aria-hidden /> working…
                </span>
                <span className="hint-sep hint-long" aria-hidden>·</span>
                <span className="hint-long">
                  <kbd>{modSend ? "Ctrl" : "Enter"}</kbd>
                  {modSend && (
                    <>
                      +<kbd>Enter</kbd>
                    </>
                  )}{" "}
                  queues for this run <span aria-hidden>·</span> <kbd>Esc</kbd> interrupts
                </span>
              </>
            ) : (
              <>
                <span className="hint-long">
                  {modSend ? (
                    <>
                      <kbd>Ctrl</kbd>+<kbd>Enter</kbd> send <span aria-hidden>·</span> <kbd>Enter</kbd> newline
                    </>
                  ) : (
                    <>
                      <kbd>Enter</kbd> send <span aria-hidden>·</span> <kbd>Shift</kbd>+<kbd>Enter</kbd> newline
                    </>
                  )}
                </span>
                <span className="hint-tail">
                  <span className="hint-sep" aria-hidden>·</span>
                  <span className="hint-dim">drafts survive reloads</span>
                </span>
              </>
            )}
          </div>
        )}
      </div>
    </section>
  );
});
