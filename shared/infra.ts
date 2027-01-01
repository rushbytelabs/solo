/**
 * SOLO — workspace & development infrastructure contracts (Agent 2).
 *
 * This file is the single typed boundary between:
 *   - the backend infrastructure (`server/infra/*`)
 *   - the frontend workspace surface (Agent 1)
 *   - the AI intelligence layer (Agent 3)
 *
 * Every HTTP route under `/api/infra/*` accepts/returns the types below.
 * Services never import UI code; consumers never reach into server internals.
 */

// ── shared envelopes ───────────────────────────────────────────────────────

/** Discriminated failure returned by every infra service / endpoint. */
export interface InfraFail {
  ok: false;
  status: number;
  error: string;
  /** True when a concurrent-modification guard tripped (HTTP 409). */
  conflict?: boolean;
  code?: string;
}

export type InfraResult<T> = (T & { ok: true }) | InfraFail;

// ── workspaces ─────────────────────────────────────────────────────────────

export interface PreviewViewport {
  width: number;
  height: number;
}

export interface WorkspaceSettings {
  /** Extra ignore globs applied on top of .gitignore and the built-in excludes. */
  exclude: string[];
  /** Auto-create incremental history snapshots after edits settle. */
  autoSnapshot: boolean;
  /** Quiet period before an auto snapshot is taken. */
  autoSnapshotIntervalMs: number;
  /** Maximum retained history snapshots per workspace. */
  maxSnapshots: number;
  /** Maximum entries the index will hold before truncating. */
  indexMaxFiles: number;
  /** Show dotfiles in enhanced folder listings. */
  hiddenFiles: boolean;
  /** Default preview viewport (the preview service owns the live value). */
  previewViewport: PreviewViewport;
  /** Enable scheduled backups for this workspace. */
  autoBackup: boolean;
  /** Backup schedule interval in milliseconds. */
  backupIntervalMs: number;
  /** How many scheduled backups to keep. */
  maxScheduledBackups: number;
  /** Explicit shell binary for terminals (null = auto-detect). */
  terminalShell: string | null;
}

export const DEFAULT_WORKSPACE_SETTINGS: WorkspaceSettings = {
  exclude: [],
  autoSnapshot: true,
  autoSnapshotIntervalMs: 20_000,
  maxSnapshots: 50,
  indexMaxFiles: 50_000,
  hiddenFiles: false,
  previewViewport: { width: 1280, height: 800 },
  autoBackup: false,
  backupIntervalMs: 30 * 60_000,
  maxScheduledBackups: 5,
  terminalShell: null,
};

export interface WorkspaceRecord {
  /** Stable, path-derived id (`ws_…`). Re-opening the same folder reuses it. */
  id: string;
  name: string;
  /** Absolute canonical folder path. */
  path: string;
  createdAt: number;
  lastOpenedAt: number;
  pinned: boolean;
  settings: WorkspaceSettings;
}

export interface WorkspaceInfo extends WorkspaceRecord {
  exists: boolean;
  active: boolean;
  isGit: boolean;
  branch: string | null;
  /** `<path>/.solo/chats.json` — workspace-scoped conversation store (owned by the live room). */
  chatStorePath: string;
  hasConversations: boolean;
  /** Present once the workspace runtime is loaded in this process. */
  index?: IndexStatus;
}

export interface WorkspaceListResponse {
  ok: true;
  workspaces: WorkspaceInfo[];
  activeId: string | null;
  recent: string[];
  home: string;
}

export interface WorkspaceCreateRequest {
  parentDir: string;
  name: string;
  template?: "empty" | "git" | "node" | "static" | "python";
}

export type WorkspaceTemplate = NonNullable<WorkspaceCreateRequest["template"]>;

// ── file index ─────────────────────────────────────────────────────────────

export interface IndexEntry {
  /** POSIX path relative to the workspace root. */
  path: string;
  dir: boolean;
  size: number;
  mtimeMs: number;
  /** Lowercase extension without the dot ("" when none / directory). */
  ext: string;
  /** Binary by extension guess (content sniffing still happens on search). */
  binary: boolean;
  symlink?: boolean;
  /** Lazily computed sha256 of the file content. */
  hash?: string | null;
}

export type IndexState = "idle" | "scanning" | "watching" | "error";

export interface IndexStatus {
  workspaceId: string;
  state: IndexState;
  ready: boolean;
  scanning: boolean;
  fileCount: number;
  folderCount: number;
  totalBytes: number;
  scannedAt: number | null;
  durationMs: number | null;
  truncated: boolean;
  watching: boolean;
  /** Monotonic counter bumped on every index mutation. */
  version: number;
  progress: { files: number; dirs: number; current: string | null };
  error: string | null;
}

export interface IndexChangeEvent {
  type: "reset" | "add" | "change" | "unlink" | "dir-add" | "dir-unlink";
  /** Workspace-relative POSIX paths affected. */
  paths: string[];
  at: number;
  version: number;
}

// ── search ─────────────────────────────────────────────────────────────────

export interface TextRange {
  start: number;
  end: number;
}

export interface SearchRequest {
  query: string;
  /** Default "all": filename + folder + content. */
  kind?: "content" | "filename" | "folder" | "all";
  caseSensitive?: boolean;
  regex?: boolean;
  /** Restrict to these extensions (with or without a leading dot). */
  extensions?: string[];
  /** Restrict by substring / glob against the relative path. */
  include?: string;
  exclude?: string;
  /** Default 200 (max 1000). */
  limit?: number;
  /** Content search skips files above this size (default 512 KiB). */
  maxFileSize?: number;
  /** Caller-chosen id for cancellation; generated when omitted. */
  searchId?: string;
}

export interface SearchMatch {
  path: string;
  kind: "content" | "filename" | "folder";
  line?: number;
  column?: number;
  preview?: string;
  /** Highlight ranges inside `preview` (content) or inside the basename/path (filename). */
  ranges?: TextRange[];
  size?: number;
  mtimeMs?: number;
}

export interface SearchResponse {
  ok: true;
  searchId: string;
  query: string;
  kind: NonNullable<SearchRequest["kind"]>;
  matches: SearchMatch[];
  filesScanned: number;
  filesTotal: number;
  truncated: boolean;
  cancelled: boolean;
  durationMs: number;
}

// ── documents ──────────────────────────────────────────────────────────────

export type TextEncoding = "utf8" | "utf8-bom" | "utf16le" | "utf16be" | "latin1";

export interface DocumentState {
  /** Stable id: `<workspaceId>:<path>`. */
  id: string;
  workspaceId: string;
  path: string;
  /** Bumps on every buffer change (edits, reloads, saves). */
  version: number;
  /** Bumps on every disk write / external reload. */
  revision: number;
  content: string;
  /** True when the buffer differs from the last known disk content. */
  dirty: boolean;
  /** Byte size on disk. */
  size: number;
  mtimeMs: number;
  /** sha256 of the buffer (utf-8 bytes). */
  contentHash: string;
  encoding: TextEncoding;
  eol: "lf" | "crlf";
  binary: boolean;
  /** File exceeds the full-read limit; content is a read-only head slice. */
  large: boolean;
  truncated: boolean;
  readonly: boolean;
  /** Disk changed underneath an open buffer. */
  externalChange: boolean;
  /** Disk changed while the buffer had unsaved edits. */
  conflict: boolean;
  openAt: number;
  changedAt: number;
}

export interface OpenDocumentRequest {
  path: string;
}

export interface SaveDocumentRequest {
  docId: string;
  /** When omitted, the current buffer is saved. */
  content?: string;
  expectedVersion?: number;
  /** Save even when the buffer has no changes (touches the file). */
  force?: boolean;
}

export interface DocumentSaveResult {
  ok: true;
  document: DocumentState;
  savedAt: number;
  bytesWritten: number;
  /** Set when a pre-save history snapshot was created. */
  snapshotId?: string | null;
}

export interface DocumentOpenResult {
  ok: true;
  document: DocumentState;
  created: boolean;
}

export interface DocumentChangeResult {
  ok: true;
  document: DocumentState;
}

export type DocumentEventType =
  | "opened"
  | "changed"
  | "saved"
  | "closed"
  | "external"
  | "conflict"
  | "reloaded";

export interface DocumentEvent {
  type: DocumentEventType;
  at: number;
  document: DocumentState;
}

// ── history / checkpoints ──────────────────────────────────────────────────

export type SnapshotKind =
  | "auto"
  | "manual"
  | "pre-ai"
  | "post-ai"
  | "checkpoint"
  | "pre-restore"
  | "pre-edit"
  | "pre-bulk";

export type SnapshotSource = "fs" | "agent" | "editor" | "manual" | "system";

export interface SnapshotFile {
  path: string;
  /** sha256 content hash; null marks a deletion relative to the parent snapshot. */
  hash: string | null;
  size: number;
  mtimeMs?: number;
}

export interface SnapshotInfo {
  id: string;
  workspaceId: string;
  at: number;
  kind: SnapshotKind;
  label: string;
  source: SnapshotSource;
  parentId: string | null;
  /** Full file count in the workspace at this snapshot. */
  fileCount: number;
  totalBytes: number;
  /** Changes relative to the parent (or full file set for the first snapshot). */
  filesChanged: number;
  newObjects: number;
  durationMs: number;
  complete: boolean;
  /** Non-null for partial (path-scoped) checkpoints: the covered paths. */
  scope?: string[] | null;
  /** Present when the caller asked for the manifest detail. */
  changes?: SnapshotFile[];
  /** Present only with `includeFiles` — the fully reconstructed file set. */
  files?: Array<{ path: string; hash: string; size: number }>;
}

export interface FileHistoryEntry {
  snapshotId: string;
  at: number;
  hash: string;
  size: number;
  kind: SnapshotKind;
  label: string;
  source: SnapshotSource;
}

export interface SnapshotDiffEntry {
  path: string;
  status: "added" | "modified" | "deleted";
  additions: number;
  deletions: number;
  /** Unified diff (absent for binary files or when patches are not requested). */
  patch?: string;
}

export interface SnapshotDiff {
  ok: true;
  a: string | null;
  b: string;
  entries: SnapshotDiffEntry[];
  truncated: boolean;
  additions: number;
  deletions: number;
}

export interface RestoreResult {
  ok: true;
  snapshotId: string;
  /** Snapshot taken automatically before the restore (undo anchor). */
  preRestoreSnapshotId: string;
  restored: string[];
  deleted: string[];
  skipped: Array<{ path: string; reason: string }>;
  durationMs: number;
}

export interface CreateSnapshotRequest {
  label?: string;
  kind?: SnapshotKind;
  source?: SnapshotSource;
  /** Restrict to these workspace-relative paths (checkpoint of a subset). */
  paths?: string[];
}

/**
 * Shared checkpoint contract used by Agent 3's AI layer.
 * Implemented by `HistoryService` (`server/infra/history.ts`).
 */
export interface CheckpointService {
  createCheckpoint(input: {
    label: string;
    kind?: SnapshotKind;
    source?: SnapshotSource;
    paths?: string[];
  }): Promise<SnapshotInfo>;
  listCheckpoints(limit?: number): Promise<SnapshotInfo[]>;
  restoreCheckpoint(
    id: string,
    opts: { confirm: boolean; paths?: string[] },
  ): Promise<InfraResult<RestoreResult>>;
  diffCheckpoints(a: string, b: string, opts?: { path?: string }): Promise<InfraResult<SnapshotDiff>>;
}

export interface HistoryListResponse {
  ok: true;
  workspaceId: string;
  snapshots: SnapshotInfo[];
}

export interface FileHistoryResponse {
  ok: true;
  path: string;
  versions: FileHistoryEntry[];
}

// ── git ────────────────────────────────────────────────────────────────────

export interface GitFileStatus {
  path: string;
  originalPath?: string;
  /** Two-char porcelain index/worktree codes. */
  indexCode: string;
  worktreeCode: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  conflicted: boolean;
  state: "modified" | "added" | "deleted" | "renamed" | "untracked" | "conflicted" | "copied";
}

export interface GitStatus {
  ok: true;
  isRepo: boolean;
  branch: string | null;
  detached: boolean;
  ahead: number;
  behind: number;
  operation: string | null;
  clean: boolean;
  files: GitFileStatus[];
}

export interface GitBranch {
  name: string;
  current: boolean;
  remote: boolean;
  commit: string;
  subject: string;
}

export interface GitCommit {
  hash: string;
  shortHash: string;
  author: string;
  email: string;
  date: string;
  subject: string;
  refs: string[];
}

export interface GitDiffResult {
  ok: true;
  patch: string;
  staged: boolean;
  truncated: boolean;
  files: GitFileStatus[];
}

export interface GitLogResult {
  ok: true;
  commits: GitCommit[];
  hasMore: boolean;
}

export interface GitCommitResult {
  ok: true;
  hash: string;
  subject: string;
  files: number;
  status: GitStatus;
}

// ── terminals ──────────────────────────────────────────────────────────────

export interface TerminalSessionInfo {
  id: string;
  workspaceId: string | null;
  cwd: string;
  shell: string;
  cols: number;
  rows: number;
  state: "running" | "exited";
  /** True when backed by a real PTY (node-pty); false = pipe shell fallback. */
  pty: boolean;
  pid: number | null;
  createdAt: number;
  exitCode: number | null;
  title: string;
  /** Loaded from a persisted log after a server restart (read-only history). */
  restored?: boolean;
}

export interface TerminalChunk {
  seq: number;
  data: string;
  at: number;
}

export interface TerminalOutputResponse {
  ok: true;
  chunks: TerminalChunk[];
  nextSeq: number;
  state: TerminalSessionInfo["state"];
}

export interface TerminalCreateOptions {
  cwd?: string;
  cols?: number;
  rows?: number;
  shell?: string;
  workspaceId?: string;
}

// ── processes / tasks ──────────────────────────────────────────────────────

export type ManagedProcessKind = "task" | "preview";
export type ManagedProcessState = "starting" | "running" | "stopping" | "exited" | "failed" | "stopped";

export interface ProcessInfo {
  id: string;
  kind: ManagedProcessKind;
  workspaceId: string | null;
  taskId: string | null;
  label: string;
  /** Shell command line as launched. */
  command: string;
  cwd: string;
  pid: number | null;
  state: ManagedProcessState;
  exitCode: number | null;
  signal: string | null;
  startedAt: number;
  endedAt: number | null;
  lastSeq: number;
}

export interface ProcessOutputChunk {
  seq: number;
  stream: "stdout" | "stderr";
  data: string;
  at: number;
}

export interface ProcessOutputResponse {
  ok: true;
  processId: string;
  chunks: ProcessOutputChunk[];
  nextSeq: number;
  state: ManagedProcessState;
  exitCode: number | null;
}

export type TaskKind = "dev" | "build" | "test" | "script" | "run" | "install" | "lint" | "format";

export interface TaskDefinition {
  id: string;
  label: string;
  kind: TaskKind;
  /** Executable command line base, e.g. `npm` or `npm run build` pieces. */
  command: string;
  args: string[];
  /** Full shell command line used for execution. */
  line: string;
  cwd?: string;
  source: "package.json" | "cargo" | "python" | "cmake" | "make" | "go" | "dotnet" | "generic";
  script?: string;
  description?: string;
}

export type TaskRunState = "running" | "exited" | "failed" | "stopped";

export interface TaskRun {
  id: string;
  workspaceId: string;
  taskId: string;
  label: string;
  command: string;
  cwd: string;
  processId: string;
  state: TaskRunState;
  exitCode: number | null;
  startedAt: number;
  endedAt: number | null;
  outputTail: string;
}

export interface TasksResponse {
  ok: true;
  workspaceId: string;
  tasks: TaskDefinition[];
  runs: TaskRun[];
  activeRunId: string | null;
}

// ── preview ────────────────────────────────────────────────────────────────

export type PreviewStatus = "idle" | "starting" | "running" | "ready" | "failed" | "stopped";

export interface PreviewState {
  workspaceId: string;
  status: PreviewStatus;
  url: string | null;
  port: number | null;
  command: string | null;
  mode: "dev-server" | "static" | null;
  processId: string | null;
  startedAt: number | null;
  readyAt: number | null;
  exitCode: number | null;
  error: string | null;
  httpStatus: number | null;
  recentErrors: string[];
  viewport: PreviewViewport;
}

export interface PreviewConsoleLine {
  processId: string;
  stream: "stdout" | "stderr";
  level: "log" | "warn" | "error";
  text: string;
  at: number;
}

// ── project intelligence ───────────────────────────────────────────────────

export interface LanguageStat {
  name: string;
  files: number;
  bytes: number;
  percent: number;
}

export interface ProjectOverview {
  ok: true;
  workspaceId: string;
  root: string;
  name: string;
  generatedAt: number;
  cached: boolean;
  computeMs: number;
  indexVersion: number;
  languages: LanguageStat[];
  frameworks: string[];
  packageManagers: string[];
  buildSystems: string[];
  testFrameworks: string[];
  dependencies: { total: number; runtime: number; dev: number; names: string[] };
  scripts: Array<{ name: string; command: string }>;
  entryPoints: string[];
  configFiles: string[];
  structure: Array<{ path: string; files: number; dirs: number; bytes: number }>;
  summary: {
    files: number;
    folders: number;
    totalBytes: number;
    recentFiles: Array<{ path: string; mtimeMs: number; size: number }>;
  };
  description: string | null;
  version: string | null;
}

// ── backups & integrity ────────────────────────────────────────────────────

export type BackupKind = "manual" | "scheduled" | "pre-restore";

export interface BackupInfo {
  id: string;
  workspaceId: string;
  label: string;
  kind: BackupKind;
  createdAt: number;
  fileCount: number;
  totalBytes: number;
  newObjects: number;
  durationMs: number;
  complete: boolean;
  validatedAt?: number | null;
  valid?: boolean | null;
}

export interface BackupValidation {
  valid: boolean;
  backupId: string;
  checkedFiles: number;
  checkedObjects: number;
  missing: string[];
  corrupt: string[];
  errors: string[];
}

export interface BackupRestoreResult {
  ok: true;
  backupId: string;
  preRestoreSnapshotId: string;
  restored: string[];
  deleted: string[];
  durationMs: number;
}

export interface BackupScheduleState {
  workspaceId: string;
  enabled: boolean;
  intervalMs: number;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastBackupId: string | null;
  lastStatus: "idle" | "ok" | "error";
  lastError: string | null;
}

export interface IntegrityReport {
  ok: boolean;
  workspaceId: string;
  checkedAt: number;
  cleanExit: boolean;
  recoveredFromCrash: boolean;
  problems: string[];
  checkedManifests: number;
  checkedObjects: number;
}

// ── filesystem engine ──────────────────────────────────────────────────────

export interface TrashEntry {
  id: string;
  workspaceId: string;
  originalPath: string;
  name: string;
  deletedAt: number;
  size: number;
  isDir: boolean;
  fileCount: number;
}

export interface TrashListResponse {
  ok: true;
  entries: TrashEntry[];
}

export type FsBulkOp = "delete" | "move" | "copy" | "duplicate";

export interface FsBulkRequest {
  op: FsBulkOp;
  paths: string[];
  /** Destination folder (move / copy). */
  destination?: string;
  overwrite?: boolean;
  /** Required for permanent deletion. */
  confirm?: boolean;
  /** Permanently delete instead of moving to trash (still needs confirm). */
  permanent?: boolean;
}

export interface FsBulkItemResult {
  from: string;
  to?: string;
  trashId?: string;
  action: "trashed" | "deleted" | "moved" | "copied" | "duplicated";
}

export interface FsBulkResult {
  ok: true;
  op: FsBulkOp;
  succeeded: FsBulkItemResult[];
  failed: Array<{ path: string; error: string }>;
  preSnapshotId?: string | null;
}

export interface FsMetadata {
  ok: true;
  path: string;
  name: string;
  dir: boolean;
  size: number;
  mtimeMs: number;
  birthtimeMs: number;
  mode: number;
  ext: string;
  isSymlink: boolean;
  hidden: boolean;
  ignored: boolean;
  mime: string;
  previewKind: "text" | "image" | "audio" | "video" | "pdf" | "binary" | "directory";
  language: string | null;
}

export interface FsEnhancedEntry {
  name: string;
  path: string;
  dir: boolean;
  size?: number;
  mtimeMs?: number;
  ext: string;
  hidden: boolean;
  ignored: boolean;
}

export interface FsListEnhancedResponse {
  ok: true;
  path: string;
  parent: string | null;
  entries: FsEnhancedEntry[];
  truncated: boolean;
}

// ── event stream (`GET /api/infra/stream`) ─────────────────────────────────

export interface TerminalDataEvent {
  type: "terminal.data";
  at: number;
  workspaceId: string | null;
  sessionId: string;
  seq: number;
  data: string;
}

export interface TerminalExitEvent {
  type: "terminal.exit";
  at: number;
  workspaceId: string | null;
  sessionId: string;
  exitCode: number | null;
}

export interface TerminalLifecycleEvent {
  type: "terminal.created" | "terminal.closed" | "terminal.resized";
  at: number;
  workspaceId: string | null;
  session: TerminalSessionInfo;
}

export type InfraEvent =
  | { type: "workspace"; at: number; action: "opened" | "created" | "switched" | "closed" | "removed" | "updated"; workspaceId: string }
  | { type: "index"; at: number; workspaceId: string; change: IndexChangeEvent }
  | { type: "document"; at: number; workspaceId: string; event: DocumentEvent }
  | { type: "history"; at: number; workspaceId: string; action: "snapshot" | "restored"; snapshot: SnapshotInfo }
  | TerminalDataEvent
  | TerminalExitEvent
  | TerminalLifecycleEvent
  | { type: "process"; at: number; info: ProcessInfo }
  | { type: "process.output"; at: number; workspaceId: string | null; processId: string; chunk: ProcessOutputChunk }
  | { type: "task"; at: number; workspaceId: string; run: TaskRun }
  | { type: "preview.state"; at: number; workspaceId: string; state: PreviewState }
  | { type: "preview.console"; at: number; workspaceId: string; line: PreviewConsoleLine }
  | { type: "preview.error"; at: number; workspaceId: string; message: string }
  | { type: "backup"; at: number; workspaceId: string; action: "created" | "restored" | "deleted"; backupId: string };

export type InfraEventType = InfraEvent["type"];
