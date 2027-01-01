/**
 * SOLO — shared contract (v3, one agent, one hardcoded model)
 *
 * One agent, one feed, one workspace, one model baked into the code:
 * the SOLO-1 engine at reasoning variant `max`. There is no model catalog,
 * no picker and no set-model command — the model is fixed for the lifetime
 * of the process.
 *
 * HTTP surface implemented by the server:
 *   GET  /api/ping     -> { ok, t } (no-store latency probe)
 *   GET  /api/state    -> RoomState
 *   GET  /api/stream   -> SSE of ServerEvent (opens with a `snapshot`)
 *   POST /api/command  -> body: ClientCommand, returns CommandResult
 *   GET  /api/health   -> HealthResponse
 *   GET  /api/workspace/tree      -> WorkspaceTreeResponse (read-only tree)
 *   GET  /api/workspace/file      -> WorkspaceFileResponse (read-only preview + diff)
 *   POST /api/workspace/list      -> FsListResponse   (one folder, non-recursive)
 *   POST /api/workspace/search    -> FsSearchResponse (content search)
 *   POST /api/workspace/mkdir     -> FsMkdirResponse  (create folder)
 *   POST /api/workspace/write     -> FsWriteResponse  (create / overwrite text or base64)
 *   POST /api/workspace/upload    -> FsWriteResponse  (binary upload, base64)
 *   POST /api/workspace/download  -> FsDataResponse   (file bytes, base64)
 *   POST /api/workspace/rename    -> FsActionResult   (rename / move file or folder)
 *   POST /api/workspace/delete    -> FsActionResult   (delete file or folder)
 */

import type {
  AgentMode,
  AttachmentInput,
  FeedAttachment,
  IntelligenceState,
  MemoryStatus,
  PermissionPolicy,
  TimelineEvent,
} from "./intelligence.ts";

/** Product identity — hardcoded for the v1.0.0 release. */
export const APP_NAME = "SOLO";
export const APP_VERSION = "1.0.0";

export type AgentStatus = "idle" | "thinking" | "acting";
export type Level = "info" | "warn" | "error";

/** Live delivery telemetry for the most recent turn (all optional on the wire). */
export interface LatencyStats {
  /** Time from prompt send to the first token (text or reasoning). */
  ttftMs: number | null;
  /** Output tokens per second over the streaming window. */
  tokensPerSec: number | null;
  /** Total wall time of the turn. */
  totalMs?: number | null;
}

/** One finished turn's telemetry, kept in `AgentCore.latencyHistory` (oldest → newest). */
export interface LatencySample extends LatencyStats {
  /** Epoch ms when the turn finished. */
  at: number;
  /** Provider-reported tokens for this turn, when known. */
  input?: number;
  output?: number;
  reasoning?: number;
  cacheRead?: number;
}

/**
 * Token counters for the session. `input` / `output` are always present; the
 * rest are live-provider detail parsed from opencode's cumulative usage.
 */
export interface TokenTotals {
  input: number;
  output: number;
  /** Reasoning tokens (reported separately from `output` by opencode). */
  reasoning?: number;
  /** Prompt tokens served from the provider's prompt cache. */
  cacheRead?: number;
  /** Prompt tokens written to the provider's prompt cache. */
  cacheWrite?: number;
}

/**
 * Summary of one stored chat, shown in the sidebar. The active chat's summary
 * is computed live from `RoomState` (feed, task, running) on every change.
 */
export interface ChatSummary {
  id: string;
  title: string;
  /** True when the title was set by the user; auto-titles never overwrite it. */
  renamed: boolean;
  pinned: boolean;
  createdAt: number;
  /** Last message / rename / settle time — drives recency labels + sort. */
  updatedAt: number;
  /** User + agent text messages exchanged in this chat. */
  messageCount: number;
  /** Snippet of the latest message, for the sidebar hover title. */
  preview: string;
  active: boolean;
  /** True while a run for this chat is in flight (always the active chat). */
  running: boolean;
  /** True when this chat has a live/recorded agent session. */
  hasSession: boolean;
}

/**
 * The one model this app is allowed to use — embedded, never configurable.
 * `providerID`/`id` are the wire identifiers the agent runtime understands;
 * `name` is the product-facing label shown in the UI.
 */
export const MODEL = {
  providerID: "opencode",
  id: "deepseek-v4.1-flash-free",
  name: "SOLO-1",
  variant: "max",
} as const;

/** Concrete model selection as sent to the agent runtime (providerID + id + variant). */
export interface ModelInfo {
  id: string;
  providerID: string;
  name: string;
  /** Reasoning variant passed to opencode; fixed to MODEL.variant ("max"). */
  variant: string;
}

/** Fresh copy of the hardcoded model for RoomState / AgentCore. */
export function soloModel(): ModelInfo {
  return { id: MODEL.id, providerID: MODEL.providerID, name: MODEL.name, variant: MODEL.variant };
}

/** Everything about the agent except its feed (the feed lives in RoomState.feed). */
export interface AgentCore {
  sessionID: string | null;
  model: ModelInfo;
  status: AgentStatus;
  /** USD spent in this session. */
  cost: number;
  tokens: TokenTotals;
  /** Delivery telemetry for the latest completed turn (live-measured; simulated in mock). */
  latency?: LatencyStats;
  /** Finished turns of this session with delivery telemetry, oldest → newest, capped at 24. */
  latencyHistory?: LatencySample[];
}

export type FeedItem = TextFeedItem | ToolFeedItem;

export interface TextFeedItem {
  id: string;
  /** Epoch ms. */
  at: number;
  /** `notice` = inline status line shown in the transcript (e.g. queued auto-resume). */
  kind: "text" | "reasoning" | "user" | "error" | "system" | "notice";
  text: string;
  /** True while the text is still being streamed; server sets false/omits when done. */
  streaming?: boolean;
  /** Files, snippets and notes that were attached to this user message when it was sent. */
  attachments?: FeedAttachment[];
}

export interface ToolRun {
  callID: string;
  name: string;
  status: "running" | "done" | "error";
  /** Raw or summarized tool input (string, not necessarily valid JSON). */
  input?: string;
  /** Short output preview. */
  output?: string;
  /** Workspace-relative paths this tool touched, when known. */
  files?: string[];
  /**
   * Optional approval gate: when the runtime wants explicit consent before a
   * tool runs, it attaches this to the running tool. The UI renders Approve /
   * Decline cards and answers with the `approval` command.
   */
  approval?: {
    id: string;
    title: string;
    detail?: string;
    files?: string[];
  };
}

export interface ToolFeedItem {
  id: string;
  at: number;
  kind: "tool";
  tool: ToolRun;
}

export interface DiffFile {
  /** Workspace-relative path. */
  file: string;
  status: "added" | "modified" | "deleted";
  additions: number;
  deletions: number;
  /** Unified diff for this file. */
  patch: string;
}

/**
 * Lightweight change record carried in RoomState (`workspace.files`). Diff
 * hunks are deliberately NOT part of the live state: fetch them per file from
 * `GET /api/workspace/file?path=…&diff=1` (or the preview payload) so state
 * snapshots stay small even when many files changed.
 */
export interface WorkspaceChange {
  /** Workspace-relative path. */
  file: string;
  status: DiffFile["status"];
  additions: number;
  deletions: number;
}

export interface WorkspaceState {
  directory: string;
  branch: string | null;
  files: WorkspaceChange[];
}

/** One file in the workspace browser tree (GET /api/workspace/tree). */
export interface WorkspaceTreeEntry {
  /** POSIX-style path relative to the workspace root, e.g. `src/app.ts`. */
  path: string;
  /** Change status vs HEAD when the file is dirty; absent for clean tracked files. */
  status?: "added" | "modified" | "deleted";
  /** True when this file has an entry in WorkspaceState.files (a diff exists). */
  diff?: boolean;
  /** Byte size when the file exists on disk. */
  size?: number;
}

/** GET /api/workspace/tree — every non-ignored file in the workspace. */
export interface WorkspaceTreeResponse {
  ok: true;
  /** Absolute workspace root on the server. */
  root: string;
  branch: string | null;
  entries: WorkspaceTreeEntry[];
  /** True when the file cap was hit and later entries were omitted. */
  truncated: boolean;
  totalFiles: number;
}

/** GET /api/workspace/file?path=… — one file's text plus its diff vs HEAD, if any. */
export interface WorkspaceFileResponse {
  ok: true;
  /** Workspace-relative POSIX path. */
  path: string;
  /** UTF-8 text (empty when binary or deleted). */
  content: string;
  size: number;
  /** True when the file exceeds the read cap and content is only the first slice. */
  truncated: boolean;
  /** True when a NUL byte was found in the first bytes — content is not shown. */
  binary: boolean;
  diff: DiffFile | null;
  /** Last-modified epoch ms on disk (used as the save conflict token). */
  mtime?: number;
}

/** One entry returned by the workspace file manager (POST /api/workspace/list). */
export interface FsEntry {
  name: string;
  /** Workspace-relative POSIX path (e.g. `src/app.ts`). */
  path: string;
  dir: boolean;
  /** Byte size for files. */
  size?: number;
  /** Last-modified epoch ms. */
  mtime?: number;
}

/** POST /api/workspace/list — one directory listing. */
export interface FsListResponse {
  ok: true;
  /** Workspace-relative path of the listed folder ("" = workspace root). */
  path: string;
  /** Parent folder path, or null at the workspace root. */
  parent: string | null;
  entries: FsEntry[];
  /** True when the directory holds more entries than returned. */
  truncated: boolean;
}

/** POST /api/workspace/mkdir */
export interface FsMkdirResponse {
  ok: true;
  path: string;
}

/** POST /api/workspace/write | upload | download (meta). */
export interface FsWriteResponse {
  ok: true;
  path: string;
  size: number;
  mtime: number;
}

/** POST /api/workspace/delete | rename */
export interface FsActionResult {
  ok: true;
  /** For rename: the destination path; for delete: the removed path. */
  path?: string;
}

/** POST /api/workspace/download — a file's bytes as base64 (text, image, media, binary). */
export interface FsDataResponse {
  ok: true;
  path: string;
  size: number;
  mtime: number;
  mime: string;
  kind: "text" | "image" | "media" | "binary";
  dataBase64: string;
}

/** One match returned by workspace content search. */
export interface FsSearchHit {
  path: string;
  /** 1-based line number. */
  line: number;
  /** 1-based column of the first match on the line. */
  column: number;
  /** Trimmed line preview (max ~240 chars). */
  preview: string;
}

/** POST /api/workspace/search — content search across workspace files. */
export interface FsSearchResponse {
  ok: true;
  query: string;
  hits: FsSearchHit[];
  /** Number of files scanned. */
  files: number;
  /** True when the hit cap or file cap stopped the scan early. */
  truncated: boolean;
}

/** Error envelope shared by every workspace file-manager endpoint. */
export interface FsErrorResponse {
  ok: false;
  error: string;
  /** Present on HTTP 409 when the caller sent a stale expectedMtime. */
  conflict?: boolean;
}

export interface RoomState {
  running: boolean;
  mock: boolean;
  error: string | null;
  /** The task text last started with `start`, if any. */
  task: string | null;
  agent: AgentCore;
  feed: FeedItem[];
  workspace: WorkspaceState;
  /** Every stored chat, pinned first then most recently active (summaries only). */
  chats: ChatSummary[];
  /** Id of the chat currently loaded into the room (`feed` / `agent` / `task`). */
  activeChatId: string;
  /** Agent intelligence runtime: mode, permissions, tasks, timeline, approvals, usage, memory, attachments. */
  intelligence?: IntelligenceState;
}

export type ClientCommand =
  | { type: "prompt"; text: string }
  | { type: "start"; task: string }
  | { type: "stop" }
  | { type: "interrupt" }
  | { type: "reset" }
  /** Re-attach the live bridge after the local opencode service restarts, then replay the last prompt. */
  | { type: "reconnect" }
  /** Open a fresh empty chat (keeps the current one in the sidebar). */
  | { type: "chat-new" }
  /** Switch the room to another stored chat. */
  | { type: "chat-switch"; chatId: string }
  /** Delete a chat (the active one picks the next most recent, or a fresh chat). */
  | { type: "chat-delete"; chatId: string }
  /** Rename a chat; an empty title restores the automatic title. */
  | { type: "chat-rename"; chatId: string; title: string }
  /** Pin / unpin a chat (pinned chats sort first). */
  | { type: "chat-pin"; chatId: string; pinned: boolean }
  /** Answer an interactive approval request attached to a running tool. */
  | { type: "approval"; id: string; decision: "approve" | "decline" }
  /** Delete every stored chat and start fresh (Settings → Delete all chats). */
  | { type: "chats-clear" }
  // ── Intelligence runtime commands ──
  /** Switch execution mode (blocked while a task is running). */
  | { type: "mode"; mode: AgentMode }
  /** Update the permission policy for the current mode. */
  | { type: "permissions"; permissions: Partial<PermissionPolicy> }
  /** Pause the running task after the current step; resumable. */
  | { type: "task-pause" }
  /** Resume a paused task. */
  | { type: "task-resume" }
  /** Cancel the running task (a checkpoint stays available for rollback). */
  | { type: "task-cancel" }
  /** Retry a finished/interrupted task (defaults to the latest task). */
  | { type: "task-retry"; taskId?: string }
  /** Authorize a plan produced in Plan mode and start implementing it in Build mode. */
  | { type: "plan-implement"; taskId?: string }
  /** Roll the workspace back to a checkpoint (defaults to the task's / latest checkpoint). */
  | { type: "rollback"; checkpointId?: string; taskId?: string; files?: string[] }
  /** Attach a file, folder, image, selection, terminal output, error or reference to the active chat. */
  | { type: "attach"; attachment: AttachmentInput }
  /** Remove an attachment from the active chat. */
  | { type: "detach"; attachmentId: string }
  /** Remove every queued attachment from the active chat. */
  | { type: "clear-attachments" }
  /** Add a verified project-memory fact. */
  | { type: "memory-add"; kind?: string; text?: string; tags?: string[] }
  /** Edit a memory entry (optimistic concurrency via expectRev). */
  | { type: "memory-update"; id: string; patch: { kind?: string; text?: string; tags?: string[]; status?: MemoryStatus }; expectRev?: number; onConflict?: "report" | "replace" | "merge" }
  /** Delete a memory entry. */
  | { type: "memory-delete"; id: string }
  /** Promote a proposed memory entry to verified. */
  | { type: "memory-promote"; id: string }
  /** Replace memory from an edited markdown document. */
  | { type: "memory-doc"; markdown: string };

export type RoomPatch = Partial<Pick<RoomState, "running" | "error" | "task">>;

/**
 * Server-Sent Events sent on GET /api/stream.
 * Each SSE message is:  data: <JSON of ServerEvent>\n\n
 * (no custom event name; the browser listens with EventSource.onmessage)
 * and a heartbeat comment line `: ping` every ~15s. A fresh connection
 * always starts with `{ type: "snapshot" }`.
 *
 * `agent` carries the full AgentCore (replace).
 * `feed` upserts one item: same `id` replaces the existing item (streaming
 *   text grows in place); a new `id` appends.
 * `workspace` replaces the whole WorkspaceState.
 * `room` merges RoomPatch keys into the room.
 */
export type ServerEvent =
  | { type: "snapshot"; state: RoomState }
  | { type: "room"; patch: RoomPatch }
  | { type: "agent"; agent: AgentCore }
  | { type: "feed"; item: FeedItem }
  | { type: "workspace"; workspace: WorkspaceState }
  | { type: "chats"; chats: ChatSummary[]; activeChatId: string }
  | { type: "log"; level: Level; text: string }
  /** Full intelligence snapshot (coalesced): mode, tasks, timeline, approvals, usage, memory, attachments. */
  | { type: "intelligence"; intelligence: IntelligenceState }
  /** One new timeline event (in addition to the coalesced intelligence snapshot). */
  | { type: "timeline"; event: TimelineEvent };

/** Returned by POST /api/command. Malformed bodies also answer with { ok:false, error }. */
export interface CommandResult {
  ok: boolean;
  error?: string;
  /** Set by chat-creating commands (`chat-new`, `chat-switch`, `chat-delete`): resulting active chat id. */
  chatId?: string;
}

/** GET /api/health */
export interface HealthResponse {
  ok: boolean;
  mock: boolean;
  workspace: string;
  /** SOLO version (package.json). */
  version: string;
  /** Process uptime in seconds. */
  uptimeSec: number;
}

export const DEFAULTS: { port: number } = {
  port: 4310,
};
