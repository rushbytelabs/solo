import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AgentStatus, FeedItem, TextFeedItem } from "../../../shared/protocol";
import type { FeedAttachment } from "../../../shared/intelligence";
import { attachmentKindLabel, attachmentSize } from "../lib/attachments";
import { copyText, formatClock } from "../lib/format";
import { Markdown } from "../lib/markdown";
import { cleanPromptForDisplay } from "../lib/modes";
import { usePrefs } from "../lib/prefs";
import { AttachmentKindIcon } from "./AttachmentKindIcon";
import { IconArrowDown, IconChevronDown, IconCopy, IconX } from "./icons";
import { ToolFeedRow } from "./ToolFeedRow";

interface FeedProps {
  items: FeedItem[];
  running: boolean;
  status: AgentStatus;
  /** Open a workspace attachment path from a sent user message. */
  onOpenPath?: (path: string, view?: "file" | "diff") => void;
  /** Workspace root, used to show tool file paths relative to the project. */
  workspaceDir?: string;
}

/**
 * Chat-style transcript: the user's messages, the assistant's replies (and
 * collapsed reasoning), inline notices (queued auto-resume / service rotation)
 * and errors. A compact live-activity row stands in while the agent is between
 * streamed text blocks, and tool/system runs stay in RoomState for the header.
 */
type VisibleItem = Exclude<FeedItem, { kind: "system" }>;

function isVisible(item: FeedItem): item is VisibleItem {
  return item.kind !== "system";
}

function itemTail(item: VisibleItem | undefined): string {
  if (!item) return "";
  if (item.kind === "tool") {
    return `t:${item.tool.status}:${item.tool.output?.length ?? 0}:${item.tool.files?.join(",") ?? ""}`;
  }
  return `${item.text.length}:${item.streaming ? 1 : 0}`;
}

export function FeedList({ items, running, status, onOpenPath, workspaceDir }: FeedProps) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const prefs = usePrefs();

  const visible = useMemo(
    () =>
      items.filter(
        (item): item is VisibleItem => isVisible(item) && (prefs.showReasoning || item.kind !== "reasoning"),
      ),
    [items, prefs.showReasoning],
  );
  const last = visible[visible.length - 1];
  const signature = `${visible.length}:${last?.id ?? ""}:${itemTail(last)}`;
  const busy = running || status !== "idle";
  const lastStreaming = Boolean(
    last && (last.kind === "text" || last.kind === "reasoning") && last.streaming,
  );

  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (el && prefs.autoScroll && pinnedRef.current) el.scrollTop = el.scrollHeight;
  }, [signature, busy, prefs.autoScroll]);

  const onScroll = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const pinned = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
    pinnedRef.current = pinned;
    setShowJump(!pinned);
  }, []);

  const jumpToLatest = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    pinnedRef.current = true;
    setShowJump(false);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, []);

  return (
    <div className="feed-wrap">
      <div
        className="feed"
        ref={scrollerRef}
        onScroll={onScroll}
        role="log"
        aria-live="polite"
        aria-busy={busy}
        aria-label="Conversation"
      >
        {visible.length === 0 ? (
          <div className="feed-empty">
            <span className="empty-working">
              {busy ? (
                <>
                  <span className="spinner" aria-hidden /> Working…
                </>
              ) : null}
            </span>
          </div>
        ) : (
          <div className="feed-inner">
            {visible.map((item) => (
              <Row
                key={item.id}
                item={item}
                stamps={prefs.showStamps}
                onOpenPath={onOpenPath}
                workspaceDir={workspaceDir}
              />
            ))}
            {busy && !lastStreaming && <ActivityRow status={status} />}
          </div>
        )}
      </div>
      {showJump && (
        <button type="button" className="feed-jump" onClick={jumpToLatest} aria-label="Jump to latest message">
          <IconArrowDown size={14} />
          Latest
        </button>
      )}
    </div>
  );
}

const ActivityRow = memo(function ActivityRow({ status }: { status: AgentStatus }) {
  return (
    <div className="feed-activity" role="status">
      <span className="spinner" aria-hidden />
      <span className="feed-activity-label">
        {status === "thinking" ? "Thinking through the next step…" : "Working…"}
      </span>
    </div>
  );
});

/** Copy-to-clipboard affordance under a finished assistant reply. */
const ReplyActions = memo(function ReplyActions({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );
  const copy = async () => {
    if (!(await copyText(text))) return;
    setCopied(true);
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1400);
  };
  return (
    <div className="msg-actions">
      <button
        type="button"
        className="msg-action"
        onClick={() => void copy()}
        aria-label="Copy reply"
        title="Copy the full reply as markdown"
      >
        <IconCopy size={12} />
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
});

/** Reasoning block: opens itself while the model thinks, then stays as the user left it. */
const ReasoningRow = memo(function ReasoningRow({ item }: { item: TextFeedItem }) {
  const [open, setOpen] = useState(Boolean(item.streaming));
  const wasStreaming = useRef(Boolean(item.streaming));
  const chars = item.text.length;

  // Reasoning opens while it streams and folds itself once the thought is done.
  useEffect(() => {
    if (wasStreaming.current && !item.streaming) setOpen(false);
    wasStreaming.current = Boolean(item.streaming);
  }, [item.streaming]);

  return (
    <details
      className="feed-item msg-reasoning"
      open={open}
      onToggle={(e) => {
        const next = e.currentTarget.open;
        if (next !== open) setOpen(next);
      }}
    >
      <summary>
        <IconChevronDown size={12} className="reasoning-chevron" />
        <span>{item.streaming ? "Thinking…" : "Thought"}</span>
        {chars > 0 && <span className="reasoning-meta">{chars.toLocaleString()} chars</span>}
      </summary>
      <div className="msg-reasoning-body">
        {item.text}
        {item.streaming ? <span className="stream-cursor" aria-hidden /> : null}
      </div>
    </details>
  );
});

/** Attachments that rode with a sent user message, shown as compact file chips. */
function MessageAttachments({
  attachments,
  onOpenPath,
}: {
  attachments: readonly FeedAttachment[];
  onOpenPath?: (path: string, view?: "file" | "diff") => void;
}) {
  if (attachments.length === 0) return null;
  return (
    <div className="msg-attachments" aria-label="Attachments sent with this message">
      {attachments.map((a, i) => {
        const tip = [
          a.path ?? a.name,
          `${attachmentKindLabel(a.kind)}${a.size > 0 ? ` · ${attachmentSize(a.size)}` : ""}${a.tokens > 0 ? ` · ~${a.tokens} tokens` : ""}`,
          a.truncated ? "Truncated to fit the context budget" : "",
        ]
          .filter(Boolean)
          .join("\n");
        const inner = (
          <>
            <AttachmentKindIcon kind={a.kind} size={12} />
            <span className="msg-attachment-name">{a.name}</span>
            <span className="msg-attachment-meta">
              {a.truncated ? "truncated" : a.kind === "file" && a.size > 0 ? attachmentSize(a.size) : attachmentKindLabel(a.kind)}
            </span>
          </>
        );
        if (a.path && onOpenPath) {
          return (
            <button
              key={`${a.id ?? a.name}:${i}`}
              type="button"
              className="msg-attachment"
              onClick={() => onOpenPath(a.path!)}
              title={`${tip}\nClick to open`}
            >
              {inner}
            </button>
          );
        }
        return (
          <span key={`${a.id ?? a.name}:${i}`} className="msg-attachment" data-static="true" title={tip}>
            {inner}
          </span>
        );
      })}
    </div>
  );
}

const Row = memo(function Row({
  item,
  stamps,
  onOpenPath,
  workspaceDir,
}: {
  item: VisibleItem;
  stamps: boolean;
  onOpenPath?: (path: string, view?: "file" | "diff") => void;
  workspaceDir?: string;
}) {
  if (item.kind === "tool") {
    return <ToolFeedRow item={item} workspaceDir={workspaceDir} onOpenPath={onOpenPath} />;
  }

  if (item.kind === "text") {
    return (
      <div className="feed-item msg-text">
        {stamps && !item.streaming && <time className="msg-time">{formatClock(item.at)}</time>}
        <Markdown text={item.text} streaming={item.streaming} />
        {!item.streaming && item.text.trim().length > 0 && <ReplyActions text={item.text} />}
      </div>
    );
  }

  if (item.kind === "reasoning") {
    return <ReasoningRow item={item} />;
  }

  if (item.kind === "user") {
    const userText = cleanPromptForDisplay(item.text);
    return (
      <div className="feed-item msg-user" data-attachments={item.attachments?.length ? true : undefined}>
        {stamps && <time className="msg-time">{formatClock(item.at)}</time>}
        {item.attachments && item.attachments.length > 0 && (
          <MessageAttachments attachments={item.attachments} onOpenPath={onOpenPath} />
        )}
        {userText.trim().length > 0 && <p className="msg-body">{userText}</p>}
      </div>
    );
  }

  if (item.kind === "notice") {
    return (
      <div className="feed-item msg-notice" role="status">
        <span className="msg-notice-dot" aria-hidden />
        <span className="msg-notice-text">{item.text}</span>
      </div>
    );
  }

  // error
  return (
    <div className="feed-item msg-error" role="alert">
      <IconX size={13} />
      <p className="msg-body">{item.text}</p>
    </div>
  );
});
