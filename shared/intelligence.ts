/**
 * SOLO — shared intelligence contract.
 *
 * Everything the agent runtime exposes to the frontend besides the room feed:
 * execution modes, tasks and plans, timeline events, approvals, permissions,
 * usage metrics, provider cards, project memory, attachments and checkpoints.
 * Kept framework-free so both the server and the web bundle can import it.
 */

// ── Modes & permissions ────────────────────────────────────────────────────

export type AgentMode = "chat" | "plan" | "build" | "review";

export type PermissionClass = "read" | "write" | "execute" | "git" | "destructive";
export type PermissionDecision = "allow" | "ask" | "deny";
export type PermissionPolicy = Record<PermissionClass, PermissionDecision>;

export interface ModeDescriptor {
  id: AgentMode;
  name: string;
  tagline: string;
  description: string;
  /** Tools the mode is allowed to call (still filtered by the permission policy). */
  tools: string[];
  /** Whether this mode is allowed to modify the workspace at all. */
  canModify: boolean;
  /** Whether the mode may run without waiting for user authorization. */
  autonomous: boolean;
  /** Default policy assigned when the mode is selected. */
  policy: PermissionPolicy;
}

export const PERMISSION_CLASSES: PermissionClass[] = ["read", "write", "execute", "git", "destructive"];

export const MODES: Record<AgentMode, ModeDescriptor> = {
  chat: {
    id: "chat",
    name: "Chat",
    tagline: "Talk it through",
    description:
      "General discussion, explanations, brainstorming and project questions. Reads project context when useful; never edits files or runs commands.",
    tools: ["read_file", "list_files", "search_files", "inspect_project", "git_status", "git_diff"],
    canModify: false,
    autonomous: true,
    policy: { read: "allow", write: "deny", execute: "deny", git: "deny", destructive: "deny" },
  },
  plan: {
    id: "plan",
    name: "Plan",
    tagline: "Map it before touching it",
    description:
      "Inspects the project, identifies affected modules and dependencies, estimates complexity and returns an ordered plan. Waits for authorization before any implementation.",
    tools: ["read_file", "list_files", "search_files", "inspect_project", "git_status", "git_diff"],
    canModify: false,
    autonomous: true,
    policy: { read: "allow", write: "deny", execute: "deny", git: "deny", destructive: "deny" },
  },
  build: {
    id: "build",
    name: "Build",
    tagline: "Change files, verify the result",
    description:
      "Inspects the workspace, checkpoints it, edits files, runs tools and verifies with real build/test evidence before reporting success.",
    tools: [
      "read_file",
      "list_files",
      "search_files",
      "inspect_project",
      "write_file",
      "edit_file",
      "run_command",
      "verify_project",
      "git_status",
      "git_diff",
      "git_commit",
    ],
    canModify: true,
    autonomous: true,
    policy: { read: "allow", write: "allow", execute: "allow", git: "ask", destructive: "ask" },
  },
  review: {
    id: "review",
    name: "Review",
    tagline: "Find what breaks before the user does",
    description:
      "Reads code for bugs, architecture problems, performance risks, security issues and regressions. Produces actionable findings; write access is denied.",
    tools: ["read_file", "list_files", "search_files", "inspect_project", "run_command", "git_status", "git_diff"],
    canModify: false,
    autonomous: true,
    policy: { read: "allow", write: "deny", execute: "ask", git: "deny", destructive: "deny" },
  },
};

export const AGENT_MODES: AgentMode[] = ["chat", "plan", "build", "review"];

export function isAgentMode(value: unknown): value is AgentMode {
  return value === "chat" || value === "plan" || value === "build" || value === "review";
}

export function policyForMode(mode: AgentMode): PermissionPolicy {
  return { ...MODES[mode].policy };
}

// ── Timeline ───────────────────────────────────────────────────────────────

export type TimelineStatus = "started" | "running" | "done" | "failed" | "waiting" | "info";

export type TimelineEventType =
  | "task_started"
  | "task_completed"
  | "task_failed"
  | "task_paused"
  | "task_resumed"
  | "task_cancelled"
  | "inspection_started"
  | "context_selected"
  | "file_read"
  | "plan_created"
  | "plan_updated"
  | "tool_started"
  | "tool_completed"
  | "tool_failed"
  | "file_modified"
  | "terminal_started"
  | "terminal_completed"
  | "verification_started"
  | "verification_completed"
  | "test_started"
  | "test_completed"
  | "approval_requested"
  | "approval_resolved"
  | "error"
  | "recovery_started"
  | "recovery_completed"
  | "recovery_failed"
  | "checkpoint_created"
  | "rollback"
  | "memory_updated"
  | "mode_changed"
  | "usage"
  | "status";

export interface TimelineEvent {
  id: string;
  taskId: string | null;
  ts: number;
  type: TimelineEventType;
  status: TimelineStatus;
  title: string;
  detail?: string;
  metadata?: Record<string, unknown>;
}

// ── Tasks & plans ──────────────────────────────────────────────────────────

export type TaskStatus =
  | "queued"
  | "running"
  | "paused"
  | "awaiting_approval"
  | "verifying"
  | "completed"
  | "unverified"
  | "failed"
  | "cancelled"
  | "interrupted";

export type PlanStepStatus = "pending" | "in_progress" | "completed" | "blocked" | "skipped";

export interface PlanStep {
  id: string;
  title: string;
  detail?: string;
  status: PlanStepStatus;
  dependsOn: string[];
  /** Real evidence (tool output excerpts, checks) that justifies completion. */
  evidence: string[];
  toolCalls: string[];
}

export interface AgentTask {
  id: string;
  title: string;
  prompt: string;
  mode: AgentMode;
  status: TaskStatus;
  createdAt: number;
  startedAt: number;
  updatedAt: number;
  completedAt?: number;
  plan: PlanStep[];
  modifiedFiles: string[];
  verification: string[];
  evidence: string[];
  checkpointId?: string;
  error?: string;
  summary?: string;
  recoveryAttempts: number;
  /** Chat the task belongs to. */
  chatId?: string;
}

export interface AgentTaskSummary {
  id: string;
  title: string;
  mode: AgentMode;
  status: TaskStatus;
  createdAt: number;
  startedAt: number;
  updatedAt: number;
  completedAt?: number;
  plan: PlanStep[];
  modifiedFiles: string[];
  verification: string[];
  checkpointId?: string;
  error?: string;
  summary?: string;
  recoveryAttempts: number;
  evidenceCount: number;
}

// ── Approvals ──────────────────────────────────────────────────────────────

export type ApprovalStatus = "pending" | "approved" | "denied" | "expired" | "cancelled";

export interface ApprovalRequest {
  id: string;
  taskId: string | null;
  tool: string;
  permission: PermissionClass;
  summary: string;
  inputPreview: string;
  createdAt: number;
  expiresAt: number;
  status: ApprovalStatus;
  resolvedAt?: number;
  resolvedBy?: "user" | "timeout" | "policy";
}

// ── Providers / models ─────────────────────────────────────────────────────

export interface ModelCapabilities {
  streaming: boolean;
  toolCalling: boolean;
  reasoning: boolean;
  vision: boolean;
  attachments: boolean;
}

export type CapabilitySource = "probed" | "declared" | "unknown";

export interface ModelCard {
  id: string;
  providerID: string;
  name: string;
  variant: string | null;
  contextWindow: number | null;
  maxOutputTokens: number | null;
  capabilities: ModelCapabilities;
  capabilitySource: CapabilitySource;
  available: boolean;
}

export interface ProviderAuthState {
  configured: boolean;
  source: "runtime" | "env" | "local" | "none";
}

export interface ProviderConnection {
  status: "connected" | "disconnected" | "checking";
  latencyMs: number | null;
  lastCheckedAt: number | null;
  message?: string;
  endpoint?: string;
}

export interface ProviderStatus {
  id: string;
  name: string;
  kind: "runtime" | "mock" | "http";
  auth: ProviderAuthState;
  connection: ProviderConnection;
  models: ModelCard[];
}

// ── Usage ──────────────────────────────────────────────────────────────────

export interface ModelUsageRow {
  model: string;
  provider: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  durationMs: number;
}

export interface UsageSummary {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** USD reported by the provider; null when no reliable cost was reported. */
  costUsd: number | null;
  costReliable: boolean;
  totalDurationMs: number;
  avgDurationMs: number | null;
  avgTtftMs: number | null;
  lastTtftMs: number | null;
  toolCalls: number;
  toolDurationMs: number;
  toolErrors: number;
  providerErrors: number;
  retries: number;
  tasksCompleted: number;
  tasksFailed: number;
  byModel: ModelUsageRow[];
}

// ── Project memory ─────────────────────────────────────────────────────────

export type MemoryKind =
  | "architecture"
  | "stack"
  | "convention"
  | "decision"
  | "instruction"
  | "bug"
  | "constraint"
  | "status"
  | "preference";

export const MEMORY_KINDS: MemoryKind[] = [
  "architecture",
  "stack",
  "convention",
  "decision",
  "instruction",
  "bug",
  "constraint",
  "status",
  "preference",
];

export type MemoryStatus = "verified" | "proposed";
export type MemorySource = "user" | "agent" | "import" | "system";

export interface MemoryEntry {
  id: string;
  kind: MemoryKind;
  text: string;
  status: MemoryStatus;
  source: MemorySource;
  tags: string[];
  createdAt: number;
  updatedAt: number;
  rev: number;
  verifiedAt?: number;
  verifiedBy?: string;
}

export interface MemoryRevision {
  id: string;
  entryId: string;
  at: number;
  action: "created" | "updated" | "deleted" | "promoted" | "resolved" | "imported";
  by: string;
  before: MemoryEntry | null;
  after: MemoryEntry | null;
}

export interface MemoryStats {
  verified: number;
  proposed: number;
  updatedAt: number | null;
}

export interface MemorySnapshot {
  entries: MemoryEntry[];
  stats: MemoryStats;
  document: string;
  historyCount: number;
}

export interface MemoryConflict {
  conflict: true;
  entryId: string;
  current: MemoryEntry;
  incoming: { kind: MemoryKind; text: string; tags: string[] };
}

// ── Attachments ────────────────────────────────────────────────────────────

export type AttachmentKind = "file" | "folder" | "image" | "selection" | "terminal" | "error" | "reference";

export interface AttachmentInput {
  kind: AttachmentKind;
  /** Display name; defaults to the basename of `path` or the kind. */
  name?: string;
  /** Workspace-relative path for file/folder/image/reference attachments. */
  path?: string;
  /** Inline content for selection/terminal/error/reference attachments. */
  content?: string;
  startLine?: number;
  endLine?: number;
}

export interface Attachment {
  id: string;
  chatId: string;
  kind: AttachmentKind;
  name: string;
  path?: string;
  size: number;
  tokens: number;
  hash: string;
  preview: string;
  content?: string;
  truncated: boolean;
  missing?: boolean;
  binary?: boolean;
  createdAt: number;
}

export interface AttachmentSummary {
  id: string;
  kind: AttachmentKind;
  name: string;
  path?: string;
  size: number;
  tokens: number;
  preview: string;
  truncated: boolean;
  missing?: boolean;
  binary?: boolean;
}

/** Lean attachment descriptor stored on a sent user message and shown under its bubble. */
export type FeedAttachment = Pick<
  AttachmentSummary,
  "id" | "kind" | "name" | "path" | "size" | "tokens" | "truncated" | "missing" | "binary"
>;

// ── Checkpoints ────────────────────────────────────────────────────────────

export interface CheckpointMeta {
  id: string;
  taskId: string | null;
  label: string;
  createdAt: number;
  files: string[];
  bytes: number;
  provider: "agent2" | "local-fallback" | "virtual";
  status: "ready" | "restored" | "partial";
  restoredAt?: number;
  restoredFiles?: string[];
  modifiedFiles?: string[];
}

export interface CheckpointRollbackResult {
  checkpointId: string;
  restored: string[];
  removed: string[];
  missing: string[];
}

// ── Context engine ─────────────────────────────────────────────────────────

export type ContextItemKind = "instruction" | "config" | "active" | "changed" | "memory" | "match" | "attachment";

export interface ContextItem {
  path: string;
  kind: ContextItemKind;
  score: number;
  tokens: number;
  content: string;
  lines?: [number, number];
  reason: string;
}

export interface ContextPreview {
  query: string;
  budgetTokens: number;
  totalTokens: number;
  items: ContextItem[];
  dropped: Array<{ path: string; reason: string; tokens: number }>;
  profile: {
    stack: string[];
    languages: string[];
    instructions: string[];
    entryPoints: string[];
    topDirs: string[];
    fileCount: number;
  };
  cacheHit: boolean;
  version: number;
  generatedAt: number;
}

// ── Conversation import/export ─────────────────────────────────────────────

export interface ConversationExport {
  format: "solo-conversation";
  version: 1;
  exportedAt: number;
  chat: {
    title: string;
    task: string;
    pinned: boolean;
    folder: string | null;
    archived: boolean;
    createdAt: number;
    updatedAt: number;
    feed?: unknown[];
  };
}

// ── Aggregate intelligence state (carried inside RoomState) ────────────────

export interface IntelligenceState {
  mode: AgentMode;
  permissions: PermissionPolicy;
  activeTask: AgentTaskSummary | null;
  tasks: AgentTaskSummary[];
  timeline: TimelineEvent[];
  approvals: ApprovalRequest[];
  approvalHistory: ApprovalRequest[];
  usage: UsageSummary;
  memory: MemoryStats;
  attachments: AttachmentSummary[];
  providers: ProviderStatus[];
  checkpoints: CheckpointMeta[];
  workspaceOnly: boolean;
}

export function emptyUsageSummary(): UsageSummary {
  return {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: null,
    costReliable: false,
    totalDurationMs: 0,
    avgDurationMs: null,
    avgTtftMs: null,
    lastTtftMs: null,
    toolCalls: 0,
    toolDurationMs: 0,
    toolErrors: 0,
    providerErrors: 0,
    retries: 0,
    tasksCompleted: 0,
    tasksFailed: 0,
    byModel: [],
  };
}

export function initialIntelligenceState(mode: AgentMode = "build"): IntelligenceState {
  return {
    mode,
    permissions: policyForMode(mode),
    activeTask: null,
    tasks: [],
    timeline: [],
    approvals: [],
    approvalHistory: [],
    usage: emptyUsageSummary(),
    memory: { verified: 0, proposed: 0, updatedAt: null },
    attachments: [],
    providers: [],
    checkpoints: [],
    workspaceOnly: true,
  };
}

/** Structural copy that never carries secrets — safe to send over SSE. */
export function sanitizeProviderStatus(p: ProviderStatus): ProviderStatus {
  return {
    id: p.id,
    name: p.name,
    kind: p.kind,
    auth: { configured: p.auth.configured, source: p.auth.source },
    connection: {
      status: p.connection.status,
      latencyMs: p.connection.latencyMs,
      lastCheckedAt: p.connection.lastCheckedAt,
      ...(p.connection.message ? { message: p.connection.message } : {}),
      ...(p.connection.endpoint ? { endpoint: p.connection.endpoint } : {}),
    },
    models: p.models.map((m) => ({
      id: m.id,
      providerID: m.providerID,
      name: m.name,
      variant: m.variant,
      contextWindow: m.contextWindow,
      maxOutputTokens: m.maxOutputTokens,
      capabilities: { ...m.capabilities },
      capabilitySource: m.capabilitySource,
      available: m.available,
    })),
  };
}
