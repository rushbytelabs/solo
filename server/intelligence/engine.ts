/**
 * SOLO — agent execution engine.
 *
 * Runs one task at a time through the provider engine with:
 *  - four modes with distinct prompts, tool allow-lists and permission defaults
 *  - project context selection + verified project memory
 *  - a typed tool loop (native tool calling when the model supports it, fenced
 *    `solo-tool` JSON when it does not — so SOLO-1 works either way)
 *  - approval gates, checkpoint-before-change, automatic verification
 *  - bounded verification recovery, pause / resume / cancel / retry
 *  - timeline, usage and feed events
 *
 * Success is never taken from model prose: build tasks complete only when a
 * real check or command after the last change backs them up, otherwise they
 * are reported as `unverified` or `failed`.
 */
import {
  MODES,
  isAgentMode,
  policyForMode,
  type AgentMode,
  type AgentTask,
  type ApprovalRequest,
  type AttachmentInput,
  type AttachmentSummary,
  type CheckpointMeta,
  type CheckpointRollbackResult,
  type ContextPreview,
  type IntelligenceState,
  type MemoryConflict,
  type MemoryEntry,
  type MemoryKind,
  type MemorySnapshot,
  type PermissionClass,
  type PermissionPolicy,
  type PlanStep,
  type TaskStatus,
  type TimelineStatus,
} from "../../shared/intelligence.ts";
import { MEMORY_KINDS } from "../../shared/intelligence.ts";
import type { ApprovalManager, ApprovalOutcome } from "./approvals.ts";
import { ApprovalManager as ApprovalManagerClass } from "./approvals.ts";
import type { AttachmentManager } from "./attachments.ts";
import type { CheckpointCoordinator } from "./checkpoints.ts";
import type { ContextEngine } from "./context.ts";
import { newId } from "./ids.ts";
import type { MemoryStore } from "./memory.ts";
import {
  MODE_INSTRUCTIONS,
  PLAN_MARKER_OPEN,
  buildRecoveryPrompt,
  buildSystemPrompt,
  parseModelPlan,
  planModeSuffix,
} from "./prompts.ts";
import {
  ProviderError,
  type ModelProvider,
  type ProviderMessage,
  type ProviderRegistry,
  type ToolSchema,
} from "./providers.ts";
import { StreamSession, type StreamResult } from "./streaming.ts";
import { TaskStore, type NewStepInput } from "./tasks.ts";
import { Timeline } from "./timeline.ts";
import type { ReadFileResult, SearchMatch, ToolHost, ToolExecution, VerificationReport } from "./tools.ts";
import { ToolRegistry } from "./tools.ts";
import { registerBuiltinTools } from "./tools-builtin.ts";
import { UsageTracker } from "./usage.ts";
import { estimateTokens, hashText, truncateChars } from "./text.ts";

// ── public event shapes ────────────────────────────────────────────────────

export type EngineFeedEvent =
  | { kind: "text-start"; id: string }
  | { kind: "text-delta"; id: string; text: string }
  | { kind: "text-end"; id: string; text: string }
  | { kind: "reasoning-start"; id: string }
  | { kind: "reasoning-delta"; id: string; text: string }
  | { kind: "reasoning-end"; id: string; text: string }
  | { kind: "tool-start"; id: string; name: string; input: string }
  | { kind: "tool-end"; id: string; name: string; output: string; ok: boolean; durationMs: number; files?: string[] };

export interface EngineRunResult {
  ok: boolean;
  taskId: string;
  status: TaskStatus;
  text: string;
  error?: string;
  /** null = not applicable, true/false = latest verification outcome. */
  verification: boolean | null;
}

export type EngineStartResult =
  | { ok: true; taskId: string; done: Promise<EngineRunResult> }
  | { ok: false; error: string };

/** Simple control-command outcome used by approval/pause/resume/cancel. */
export interface ControlResult {
  ok: boolean;
  error?: string;
}

export interface EngineCallbacks {
  onIntelChange?: () => void;
  onFeed?: (event: EngineFeedEvent) => void;
  /** Called synchronously for every timeline entry (before the coalesced snapshot). */
  onTimeline?: (event: import("../../shared/intelligence.ts").TimelineEvent) => void;
  onFinished?: (result: EngineRunResult) => void;
  onPersist?: () => void;
}

export interface IntelligenceEngineOptions {
  mode?: AgentMode;
  registry: ProviderRegistry;
  host: ToolHost;
  context: ContextEngine;
  memory: MemoryStore;
  attachments: AttachmentManager;
  checkpoints: CheckpointCoordinator;
  tasks?: TaskStore;
  timeline?: Timeline;
  usage?: UsageTracker;
  approvals?: ApprovalManager;
  callbacks?: EngineCallbacks;
  /** Tests only; production always routes approvals to the user. */
  autoApprove?: boolean;
  approvalTimeoutMs?: number;
  maxRecoveryAttempts?: number;
  maxToolIterations?: number;
  maxToolCalls?: number;
  contextBudgetTokens?: number;
  streamTimeoutMs?: number;
  streamMaxAttempts?: number;
  retryBaseDelayMs?: number;
  workspaceOnly?: boolean;
  now?: () => number;
}

export interface StartRunInput {
  text: string;
  chatId?: string;
  contextHints?: string;
}

export interface EnginePersistState {
  version: 1;
  mode: AgentMode;
  activeChatId: string;
  tasks: AgentTask[];
  activeTaskId: string | null;
  timeline: ReturnType<Timeline["list"]>;
  /** Per-chat pending attachment queues. */
  attachments?: ReturnType<AttachmentManager["persistState"]>;
}

interface ToolCallRequest {
  callId: string;
  name: string;
  arguments: unknown;
  rawArguments: string;
  parseError?: string;
}

interface RunContext {
  taskId: string;
  chatId: string;
  mode: AgentMode;
  prompt: string;
  controller: AbortController;
  session: StreamSession | null;
  conversation: ProviderMessage[];
  cancelRequested: boolean;
  pauseRequested: boolean;
  pausedPromise: Promise<void> | null;
  resumeGate: (() => void) | null;
  /** Sequence counter of successful non-read actions (writes, commands). */
  changeSeq: number;
  /** changeSeq at the most recent verification run. */
  verifiedSeq: number;
  lastVerification: VerificationReport | null;
  /** changeSeq at the last successful run_command (evidence when no checks exist). */
  lastCommandOkSeq: number;
  toolsExecuted: number;
  turns: number;
  toolCallsTotal: number;
  signatures: Map<string, number>;
  recoveryAttempts: number;
  checkpointId: string | null;
  fatal: string | null;
  partialText: string;
  iteration: number;
  toolsFailed: number;
  modelTurnsWithText: number;
}

const DEFAULT_MAX_RECOVERY = 2;
const DEFAULT_MAX_TOOL_ITERATIONS = 10;
const DEFAULT_MAX_TOOL_CALLS = 24;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function stableArgs(args: unknown): string {
  try {
    if (args === null || typeof args !== "object") return JSON.stringify(args) ?? "null";
    if (Array.isArray(args)) return `[${args.map(stableArgs).join(",")}]`;
    const obj = args as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableArgs(obj[k])}`)
      .join(",")}}`;
  } catch {
    return String(args);
  }
}

function toolInputPreview(args: unknown): string {
  let text: string;
  try {
    text = typeof args === "string" ? args : JSON.stringify(args ?? {});
  } catch {
    text = String(args);
  }
  return text.length > 300 ? `${text.slice(0, 299)}…` : text;
}

// ── text tool protocol ─────────────────────────────────────────────────────

const TOOL_FENCE_RE = /```solo-tool[^\n]*\n([\s\S]*?)```/g;

export interface ParsedToolText {
  prose: string;
  calls: ToolCallRequest[];
  /** Index in `text` where the first tool block begins (for stream hiding). */
  hiddenAt: number;
}

/** Extract fenced `solo-tool` JSON blocks from a text-protocol model reply. */
export function parseTextToolCalls(text: string): ParsedToolText {
  const calls: ToolCallRequest[] = [];
  let hiddenAt = -1;
  let out = "";
  let last = 0;
  TOOL_FENCE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  let index = 0;
  while ((match = TOOL_FENCE_RE.exec(text)) !== null) {
    if (hiddenAt < 0) hiddenAt = match.index;
    out += text.slice(last, match.index);
    last = match.index + match[0].length;
    const raw = match[1];
    const parsed = parseCallPayload(raw, `text-${++index}`);
    calls.push(...parsed);
  }
  out += text.slice(last);
  return { prose: out.replace(/\n{3,}/g, "\n\n").trim(), calls, hiddenAt };
}

function parseCallPayload(raw: string, fallbackId: string): ToolCallRequest[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const candidates: Array<{ text: string; label: string }> = [{ text: trimmed, label: fallbackId }];
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
    // JSON-lines: one call per line.
    const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    candidates.splice(0, 1, ...lines.map((line, i) => ({ text: line, label: `${fallbackId}.${i + 1}` })));
  }
  const out: ToolCallRequest[] = [];
  for (const cand of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(cand.text);
    } catch (err) {
      out.push({
        callId: `call_${cand.label}`,
        name: "invalid",
        arguments: null,
        rawArguments: cand.text,
        parseError: `Tool block is not valid JSON: ${errText(err).slice(0, 120)}`,
      });
      continue;
    }
    const items = Array.isArray(parsed) ? parsed : [parsed];
    items.forEach((item, i) => {
      if (!isRecord(item)) {
        out.push({ callId: `call_${cand.label}_${i}`, name: "invalid", arguments: null, rawArguments: cand.text, parseError: "Tool call must be a JSON object" });
        return;
      }
      const name = String(item.name ?? item.tool ?? "").trim();
      const args = "arguments" in item ? item.arguments : item.input;
      const rawArguments = JSON.stringify(args ?? null) ?? "null";
      if (!name) {
        out.push({ callId: `call_${cand.label}_${i}`, name: "invalid", arguments: args, rawArguments, parseError: "Tool call is missing a name" });
        return;
      }
      out.push({ callId: `call_${cand.label}_${i}`, name, arguments: args ?? {}, rawArguments });
    });
  }
  return out;
}

/** Hide a trailing/inline plan marker or tool block from streamed display text. */
function visibleStreamText(text: string): string {
  let cut = text.length;
  const planAt = text.indexOf(PLAN_MARKER_OPEN);
  if (planAt >= 0) cut = Math.min(cut, planAt);
  const toolAt = text.indexOf("```solo-tool");
  if (toolAt >= 0) cut = Math.min(cut, toolAt);
  return text.slice(0, cut);
}

/** Fallback plan extraction from numbered markdown lines ("1. ..."). */
export function extractNumberedPlan(text: string): NewStepInput[] {
  const steps: NewStepInput[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(\d+)[.)]\s+(.+)$/);
    if (!m) continue;
    const title = m[2].replace(/\*\*/g, "").replace(/^\[(S|M|L|XL|small|medium|large)\]\s*/i, "").trim();
    if (title.length < 3) continue;
    steps.push({ id: `s${steps.length + 1}`, title: title.slice(0, 160) });
    if (steps.length >= 15) break;
  }
  return steps;
}

/** Classify a shell command as a project check (verification) or a plain command. */
export function classifyVerificationCommand(command: string): "test" | "build" | "typecheck" | "lint" | "custom" | "command" {
  const cmd = command.trim().toLowerCase();
  if (!cmd) return "command";
  if (/(^|[;&|]\s*)(npm (run )?test|npm t|pnpm (run )?test|yarn test|vitest|jest|pytest|node --test|go test|cargo test|dotnet test|mocha|ava|tap)\b/.test(cmd)) return "test";
  if (/(^|[;&|]\s*)(tsc( --noemit)?|npm run typecheck|pnpm (run )?typecheck|yarn typecheck|mypy|pyright)\b/.test(cmd)) return "typecheck";
  if (/(^|[;&|]\s*)(npm run build|pnpm (run )?build|yarn build|vite build|cargo build|go build|make|dotnet build|webpack|rollup)\b/.test(cmd)) return "build";
  if (/(^|[;&|]\s*)(npm run lint|pnpm (run )?lint|yarn lint|eslint|biome|ruff|flake8|shellcheck)\b/.test(cmd)) return "lint";
  if (/(^|[;&|]\s*)(npm run verify|pnpm (run )?verify|yarn verify|verify|check)\b/.test(cmd)) return "custom";
  return "command";
}

// ── engine ─────────────────────────────────────────────────────────────────

export class IntelligenceEngine {
  readonly registry: ProviderRegistry;
  readonly host: ToolHost;
  readonly context: ContextEngine;
  readonly memory: MemoryStore;
  readonly attachments: AttachmentManager;
  readonly checkpoints: CheckpointCoordinator;
  readonly tasks: TaskStore;
  readonly timeline: Timeline;
  readonly usage: UsageTracker;
  readonly approvals: ApprovalManager;
  readonly tools: ToolRegistry;

  private readonly callbacks: EngineCallbacks;
  private readonly autoApprove: boolean;
  private readonly approvalTimeoutMs?: number;
  private readonly maxRecoveryAttempts: number;
  private readonly maxToolIterations: number;
  private readonly maxToolCalls: number;
  private readonly contextBudgetTokens: number;
  private readonly streamTimeoutMs: number;
  private readonly streamMaxAttempts: number;
  private readonly retryBaseDelayMs: number;
  private readonly workspaceOnly: boolean;

  private mode: AgentMode;
  private permissions: PermissionPolicy;
  private run: RunContext | null = null;
  private activeChatId: string;

  constructor(opts: IntelligenceEngineOptions) {
    this.registry = opts.registry;
    this.host = opts.host;
    this.context = opts.context;
    this.memory = opts.memory;
    this.attachments = opts.attachments;
    this.checkpoints = opts.checkpoints;
    this.callbacks = opts.callbacks ?? {};
    this.autoApprove = opts.autoApprove === true;
    this.approvalTimeoutMs = opts.approvalTimeoutMs;
    this.maxRecoveryAttempts = Math.max(0, opts.maxRecoveryAttempts ?? DEFAULT_MAX_RECOVERY);
    this.maxToolIterations = Math.max(1, opts.maxToolIterations ?? DEFAULT_MAX_TOOL_ITERATIONS);
    this.maxToolCalls = Math.max(1, opts.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS);
    this.contextBudgetTokens = Math.max(400, opts.contextBudgetTokens ?? 6000);
    this.streamTimeoutMs = opts.streamTimeoutMs ?? 120_000;
    this.streamMaxAttempts = opts.streamMaxAttempts ?? 3;
    this.retryBaseDelayMs = opts.retryBaseDelayMs ?? 250;
    this.workspaceOnly = opts.workspaceOnly ?? true;
    this.mode = opts.mode && isAgentMode(opts.mode) ? opts.mode : "build";
    this.permissions = policyForMode(this.mode);
    this.activeChatId = "";

    this.timeline =
      opts.timeline ??
      new Timeline({
        onChange: () => this.notify(),
        onEvent: (event) => {
          try {
            this.callbacks.onTimeline?.(event);
          } catch {
            /* ignore */
          }
        },
      });
    this.usage = opts.usage ?? new UsageTracker();
    this.tasks = opts.tasks ?? new TaskStore();
    this.approvals =
      opts.approvals ??
      new ApprovalManagerClass({
        timeoutMs: this.approvalTimeoutMs,
        onChange: () => this.notify(),
      });

    this.tasks.onChange(() => this.notify());
    this.tools = new ToolRegistry({ host: this.host });
    registerBuiltinTools(this.tools);
  }

  // ── state view ───────────────────────────────────────────────────────────

  currentMode(): AgentMode {
    return this.mode;
  }

  currentPermissions(): PermissionPolicy {
    return { ...this.permissions };
  }

  isRunning(): boolean {
    return this.run !== null;
  }

  activeTaskId(): string | null {
    return this.run?.taskId ?? this.tasks.activeIdValue();
  }

  setActiveChat(chatId: string): void {
    this.activeChatId = chatId || "";
    this.notify();
  }

  getActiveChat(): string {
    return this.activeChatId;
  }

  private notify(): void {
    try {
      this.callbacks.onIntelChange?.();
    } catch {
      /* UI callback must not break the engine */
    }
  }

  private emitFeed(event: EngineFeedEvent): void {
    try {
      this.callbacks.onFeed?.(event);
    } catch {
      /* ignore */
    }
  }

  private persist(): void {
    try {
      this.callbacks.onPersist?.();
    } catch {
      /* ignore */
    }
  }

  view(): IntelligenceState {
    const active = this.tasks.active();
    return {
      mode: this.mode,
      permissions: { ...this.permissions },
      activeTask: active ? this.tasks.summary(active) : null,
      tasks: this.tasks.summaries(10),
      timeline: this.timeline.recent(60),
      approvals: this.approvals.pendingList(),
      approvalHistory: this.approvals.history().slice(0, 12),
      usage: this.usage.summary(),
      memory: this.memory.stats(),
      attachments: this.attachments.list(this.activeChatId),
      providers: this.registry.statuses(),
      checkpoints: this.checkpoints.list(),
      workspaceOnly: this.workspaceOnly,
    };
  }

  // ── configuration ────────────────────────────────────────────────────────

  setMode(mode: unknown): { ok: boolean; error?: string; mode?: AgentMode } {
    if (!isAgentMode(mode)) return { ok: false, error: "Unknown mode" };
    if (this.run || this.activeExternalTaskId()) {
      return { ok: false, error: "Cannot change mode while a task is running — cancel or wait for it first" };
    }
    if (this.mode === mode) return { ok: true, mode };
    this.mode = mode;
    this.permissions = policyForMode(mode);
    this.approvals.cancelAll("policy");
    const desc = MODES[mode];
    this.timeline.push({ type: "mode_changed", status: "info", title: `Mode switched to ${desc.name}`, detail: desc.tagline });
    this.notify();
    this.persist();
    return { ok: true, mode };
  }

  setPermissions(patch: unknown): { ok: boolean; error?: string; permissions?: PermissionPolicy } {
    if (!isRecord(patch)) return { ok: false, error: "Permission patch must be an object" };
    const next: PermissionPolicy = { ...this.permissions };
    for (const key of Object.keys(patch)) {
      if (!["read", "write", "execute", "git", "destructive"].includes(key)) return { ok: false, error: `Unknown permission: ${key}` };
      const value = patch[key];
      if (value !== "allow" && value !== "ask" && value !== "deny") return { ok: false, error: `Invalid decision for ${key}` };
      next[key as PermissionClass] = value;
    }
    const desc = MODES[this.mode];
    // Modes that cannot modify the workspace can never be granted mutation rights.
    if (!desc.canModify) {
      for (const cls of ["write", "execute", "git", "destructive"] as PermissionClass[]) next[cls] = "deny";
    }
    this.permissions = next;
    this.timeline.push({
      type: "status",
      status: "info",
      title: "Permissions updated",
      detail: (Object.keys(next) as PermissionClass[]).map((k) => `${k}=${next[k]}`).join(", "),
    });
    this.notify();
    this.persist();
    return { ok: true, permissions: { ...next } };
  }

  // ── context / attachments helpers ────────────────────────────────────────

  async contextPreview(query: string, opts: { budgetTokens?: number; chatId?: string; force?: boolean } = {}): Promise<ContextPreview> {
    const chatId = opts.chatId ?? this.activeChatId;
    const preview = await this.context.build({
      query: String(query ?? ""),
      budgetTokens: opts.budgetTokens ?? this.contextBudgetTokens,
      attachments: chatId ? this.contextAttachments(chatId, String(query ?? "")) : [],
      force: opts.force,
    });
    this.notify();
    return preview;
  }

  /** Adapt chat attachments to the context engine's input shape. */
  private contextAttachments(chatId: string, query: string): Array<{ name: string; kind: string; path?: string; content?: string }> {
    return this.attachments.forContext(chatId, query).map((a) => ({
      name: a.name ?? "attachment",
      kind: a.kind,
      ...(a.path !== undefined ? { path: a.path } : {}),
      ...(a.content !== undefined ? { content: a.content } : {}),
    }));
  }

  async attachAsync(chatId: string, input: AttachmentInput): Promise<AttachmentSummary> {
    const summary = await this.attachments.add(chatId || this.activeChatId, input);
    this.notify();
    this.persist();
    return summary;
  }

  detach(chatId: string, id: string): boolean {
    const removed = this.attachments.remove(chatId || this.activeChatId, id);
    if (removed) {
      this.notify();
      this.persist();
    }
    return removed;
  }

  clearAttachments(chatId: string): number {
    const n = this.attachments.clear(chatId || this.activeChatId);
    this.notify();
    if (n > 0) this.persist();
    return n;
  }

  /**
   * Resolve and consume the attachment queue for one outgoing prompt.
   * `pending` is what was attached to the message; `sent` is the token-budgeted
   * text that was actually placed into the prompt (content may be shortened).
   */
  takeAttachments(chatId: string, prompt: string, maxTokens = 3000): { pending: AttachmentSummary[]; sent: AttachmentInput[] } {
    const chat = chatId || this.activeChatId;
    const pending = this.attachments.list(chat);
    if (pending.length === 0) return { pending: [], sent: [] };
    const sent = this.attachments.take(chat, prompt, maxTokens);
    this.notify();
    this.persist();
    return { pending, sent };
  }

  // ── memory helpers (user-facing writes are verified facts) ───────────────

  addMemory(input: { kind?: string; text?: string; tags?: string[] }): MemoryEntry {
    const kind = MEMORY_KINDS.includes(input.kind as MemoryKind) ? (input.kind as MemoryKind) : "status";
    const text = String(input.text ?? "").trim();
    if (!text) throw new Error("Memory text is required");
    const entry = this.memory.add({ kind, text, tags: input.tags, status: "verified", source: "user" }, "user");
    this.timeline.push({ type: "memory_updated", status: "done", title: "Project memory updated", detail: truncateChars(text, 120) });
    this.notify();
    this.persist();
    return entry;
  }

  updateMemory(id: string, patch: Record<string, unknown>, opts?: { expectRev?: number; onConflict?: "report" | "replace" | "merge" }): MemoryEntry | MemoryConflict | null {
    const clean: { kind?: MemoryKind; text?: string; tags?: string[]; status?: "verified" | "proposed" } = {};
    if (typeof patch.kind === "string" && MEMORY_KINDS.includes(patch.kind as MemoryKind)) clean.kind = patch.kind as MemoryKind;
    if (typeof patch.text === "string") clean.text = patch.text;
    if (Array.isArray(patch.tags)) clean.tags = patch.tags.map(String);
    if (patch.status === "verified" || patch.status === "proposed") clean.status = patch.status;
    const res = this.memory.update(id, clean, { expectRev: opts?.expectRev, onConflict: opts?.onConflict, by: "user" });
    if (res && !("conflict" in res)) {
      this.timeline.push({ type: "memory_updated", status: "done", title: "Project memory updated", detail: truncateChars(res.text, 120) });
      this.notify();
      this.persist();
    }
    return res;
  }

  deleteMemory(id: string): boolean {
    const ok = this.memory.remove(id, "user");
    if (ok) {
      this.timeline.push({ type: "memory_updated", status: "done", title: "Project memory entry removed" });
      this.notify();
      this.persist();
    }
    return ok;
  }

  promoteMemory(id: string): MemoryEntry | null {
    const entry = this.memory.promote(id, "user");
    if (entry) {
      this.timeline.push({ type: "memory_updated", status: "done", title: "Memory entry verified", detail: truncateChars(entry.text, 120) });
      this.notify();
      this.persist();
    }
    return entry;
  }

  applyMemoryDocument(markdown: string): MemorySnapshot {
    const snap = this.memory.applyDocument(String(markdown ?? ""), "user");
    this.timeline.push({ type: "memory_updated", status: "done", title: "Project memory document saved", detail: `${snap.stats.verified} verified, ${snap.stats.proposed} proposed` });
    this.notify();
    this.persist();
    return snap;
  }

  // ── approvals ────────────────────────────────────────────────────────────

  resolveApproval(id: string, approved: boolean): ControlResult {
    const req = this.approvals.find(String(id ?? ""));
    if (!req) return { ok: false, error: "Approval request not found" };
    if (req.status !== "pending") return { ok: false, error: `Approval already ${req.status}` };
    const ok = this.approvals.resolve(req.id, approved === true, "user");
    return ok ? { ok: true } : { ok: false, error: "Approval already resolved" };
  }

  private requestApproval(ctx: RunContext, input: { tool: string; permission: PermissionClass; summary: string; inputPreview: string }): Promise<ApprovalOutcome> {
    if (this.autoApprove) {
      const now = Date.now();
      const fake: ApprovalRequest = {
        id: newId("apr"),
        taskId: ctx.taskId,
        tool: input.tool,
        permission: input.permission,
        summary: input.summary,
        inputPreview: input.inputPreview,
        createdAt: now,
        expiresAt: now,
        status: "approved",
        resolvedAt: now,
        resolvedBy: "policy",
      };
      return Promise.resolve({ approved: true, by: "policy", request: fake });
    }
    const task = this.tasks.get(ctx.taskId);
    if (task && task.status === "running") this.tasks.setStatus(ctx.taskId, "awaiting_approval");
    this.timeline.push({
      taskId: ctx.taskId,
      type: "approval_requested",
      status: "waiting",
      title: `Approval required: ${input.tool}`,
      detail: input.summary,
      metadata: { tool: input.tool, permission: input.permission, inputPreview: input.inputPreview },
    });
    const pending = this.approvals.request({
      taskId: ctx.taskId,
      tool: input.tool,
      permission: input.permission,
      summary: input.summary,
      inputPreview: input.inputPreview,
      ...(this.approvalTimeoutMs ? { timeoutMs: this.approvalTimeoutMs } : {}),
    });
    return pending.then((outcome) => {
      this.timeline.push({
        taskId: ctx.taskId,
        type: "approval_resolved",
        status: outcome.approved ? "done" : "failed",
        title: outcome.approved ? `Approved: ${input.tool}` : `Not approved: ${input.tool}`,
        detail: outcome.by === "timeout" ? "Request expired without a response" : outcome.by,
        metadata: { approvalId: outcome.request.id, approved: outcome.approved, by: outcome.by },
      });
      const current = this.tasks.get(ctx.taskId);
      if (current && current.status === "awaiting_approval" && !ctx.pauseRequested) this.tasks.setStatus(ctx.taskId, "running");
      this.notify();
      return outcome;
    });
  }

  // ── run control ──────────────────────────────────────────────────────────

  start(input: StartRunInput): EngineStartResult {
    const text = typeof input?.text === "string" ? input.text.trim() : "";
    if (!text) return { ok: false, error: "Prompt is empty" };
    if (this.run) return { ok: false, error: "A task is already running — wait for it, pause it or cancel it first" };
    const selection = this.registry.activeSelection();
    if (!selection) return { ok: false, error: "No model provider is connected" };
    if (!selection.model.available) return { ok: false, error: "The selected model is not available right now" };

    const chatId = input.chatId ?? this.activeChatId ?? "";
    const task = this.tasks.create({ prompt: text, mode: this.mode, ...(chatId ? { chatId } : {}) });
    const ctx: RunContext = {
      taskId: task.id,
      chatId,
      mode: this.mode,
      prompt: text,
      controller: new AbortController(),
      session: null,
      conversation: [],
      cancelRequested: false,
      pauseRequested: false,
      pausedPromise: null,
      resumeGate: null,
      changeSeq: 0,
      verifiedSeq: 0,
      lastVerification: null,
      lastCommandOkSeq: 0,
      toolsExecuted: 0,
      turns: 0,
      toolCallsTotal: 0,
      signatures: new Map(),
      recoveryAttempts: 0,
      checkpointId: null,
      fatal: null,
      partialText: "",
      iteration: 0,
      toolsFailed: 0,
      modelTurnsWithText: 0,
    };
    this.run = ctx;
    const done = this.execute(ctx, input.contextHints ?? "").finally(() => {
      if (this.run === ctx) this.run = null;
      this.notify();
    });
    this.notify();
    return { ok: true, taskId: task.id, done };
  }

  pause(): ControlResult {
    const ctx = this.run;
    if (!ctx) return { ok: false, error: "No running task to pause" };
    if (ctx.cancelRequested) return { ok: false, error: "Task is being cancelled" };
    if (ctx.pauseRequested) return { ok: true };
    ctx.pauseRequested = true;
    this.approvals.cancelAll("policy");
    ctx.session?.cancel("Paused by user");
    this.notify();
    return { ok: true };
  }

  resume(): ControlResult {
    const ctx = this.run;
    if (!ctx) return { ok: false, error: "No paused task to resume" };
    if (!ctx.pauseRequested && !ctx.pausedPromise) return { ok: false, error: "Task is not paused" };
    ctx.pauseRequested = false;
    const gate = ctx.resumeGate;
    ctx.resumeGate = null;
    ctx.pausedPromise = null;
    gate?.();
    const task = this.tasks.get(ctx.taskId);
    if (task && task.status === "paused") {
      this.tasks.setStatus(ctx.taskId, "running");
      this.timeline.push({ taskId: ctx.taskId, type: "task_resumed", status: "running", title: "Task resumed" });
    }
    this.notify();
    return { ok: true };
  }

  cancelTask(): ControlResult {
    const ctx = this.run;
    if (!ctx) return { ok: false, error: "No running task to cancel" };
    if (ctx.cancelRequested) return { ok: true };
    ctx.cancelRequested = true;
    ctx.pauseRequested = false;
    this.approvals.cancelAll("cancelled");
    ctx.session?.cancel("Cancelled by user");
    ctx.controller.abort();
    const gate = ctx.resumeGate;
    ctx.resumeGate = null;
    ctx.pausedPromise = null;
    gate?.();
    this.notify();
    return { ok: true };
  }

  retryTask(taskId?: string): EngineStartResult {
    if (this.run) return { ok: false, error: "A task is already running" };
    const id = taskId ?? this.tasks.activeIdValue() ?? this.lastFinishedTaskId();
    const task = this.tasks.get(id);
    if (!task) return { ok: false, error: "No task to retry" };
    if (["running", "paused", "awaiting_approval", "verifying"].includes(task.status)) return { ok: false, error: "Task is still active" };
    return this.start({ text: task.prompt, ...(task.chatId ? { chatId: task.chatId } : {}) });
  }

  private lastFinishedTaskId(): string | null {
    const list = this.tasks.listAll();
    return list.find((t) => t.status !== "running")?.id ?? null;
  }

  private async waitIfPaused(ctx: RunContext): Promise<void> {
    while (ctx.pauseRequested && !ctx.cancelRequested) {
      if (!ctx.pausedPromise) {
        this.tasks.setStatus(ctx.taskId, "paused");
        this.timeline.push({ taskId: ctx.taskId, type: "task_paused", status: "info", title: "Task paused", detail: "Waiting for resume" });
        ctx.pausedPromise = new Promise<void>((resolve) => {
          ctx.resumeGate = resolve;
        });
        this.notify();
      }
      await ctx.pausedPromise;
    }
  }

  // ── rollback ─────────────────────────────────────────────────────────────

  async rollback(input: { checkpointId?: string; taskId?: string; files?: string[] } = {}): Promise<{ ok: boolean; error?: string; result?: CheckpointRollbackResult; checkpointId?: string }> {
    if (this.run) return { ok: false, error: "Cannot roll back while a task is running" };
    let checkpointId = typeof input.checkpointId === "string" && input.checkpointId ? input.checkpointId : "";
    if (!checkpointId && input.taskId) {
      const task = this.tasks.get(input.taskId);
      checkpointId = task?.checkpointId ?? "";
    }
    if (!checkpointId) {
      const latest = this.checkpoints.list()[0];
      checkpointId = latest?.id ?? "";
    }
    if (!checkpointId) return { ok: false, error: "No checkpoint is available to roll back to" };
    try {
      const result = await this.checkpoints.rollback(checkpointId, input.files && input.files.length ? { files: input.files.map(String) } : undefined);
      this.timeline.push({
        type: "rollback",
        status: "done",
        title: "Workspace rolled back",
        detail: `${result.restored.length} restored, ${result.removed.length} removed${result.missing.length ? `, ${result.missing.length} missing` : ""}`,
        metadata: { checkpointId, restored: result.restored, removed: result.removed, missing: result.missing },
      });
      this.context.invalidate();
      this.persist();
      this.notify();
      return { ok: true, result, checkpointId };
    } catch (err) {
      this.timeline.push({ type: "error", status: "failed", title: "Rollback failed", detail: truncateChars(errText(err), 300), metadata: { checkpointId } });
      this.notify();
      return { ok: false, error: truncateChars(errText(err), 300) };
    }
  }

  // ── external (live-bridge) task control ──────────────────────────────────
  //
  // In live mode the opencode runtime owns the model/tool loop. The engine
  // still owns tasks, timeline, checkpoints, approvals, usage and policy; the
  // live bridge reports what actually happened through these methods.

  private externalState = new Map<
    string,
    { changeSeq: number; verifiedSeq: number; lastCommandOkSeq: number; lastVerification: { ok: boolean; ran: boolean; summary: string } | null }
  >();

  private extState(taskId: string) {
    let st = this.externalState.get(taskId);
    if (!st) {
      st = { changeSeq: 0, verifiedSeq: 0, lastCommandOkSeq: 0, lastVerification: null };
      this.externalState.set(taskId, st);
    }
    return st;
  }

  /** Policy decision for a permission class in the current mode/permissions. */
  permissionDecision(permission: PermissionClass): "allow" | "ask" | "deny" {
    return this.permissions[permission] ?? "deny";
  }

  /** Create and start a task driven by an external runtime (live bridge). */
  async beginExternalTask(input: { prompt: string; chatId?: string; title?: string }): Promise<{ taskId: string; checkpointId: string | null } | null> {
    const text = String(input.prompt ?? "").trim();
    if (!text) return null;
    const task = this.tasks.create({ prompt: text, mode: this.mode, ...(input.chatId ? { chatId: input.chatId } : {}), ...(input.title ? { title: input.title } : {}) });
    this.extState(task.id);
    this.timeline.push({
      taskId: task.id,
      type: "task_started",
      status: "started",
      title: "Task started",
      detail: task.title,
      metadata: { mode: this.mode, chatId: input.chatId || undefined },
    });
    let checkpointId: string | null = null;
    if (this.mode === "build") {
      const plan = this.tasks.setPlan(task.id, [
        { id: "s1", title: "Inspect the project and select relevant context" },
        { id: "s2", title: "Implement the requested changes" },
        { id: "s3", title: "Verify the result with real checks" },
      ]);
      this.timeline.push({
        taskId: task.id,
        type: "plan_created",
        status: "done",
        title: "Runtime plan created",
        detail: plan.map((s) => s.title).join(" → "),
        metadata: { steps: plan.length },
      });
      this.tasks.updateStep(task.id, "s2", { status: "in_progress" });
      try {
        const meta = await this.checkpoints.createCheckpoint({ taskId: task.id, label: `Before task: ${task.title}` });
        checkpointId = meta.id;
        this.tasks.linkCheckpoint(task.id, meta.id);
        this.timeline.push({
          taskId: task.id,
          type: "checkpoint_created",
          status: "done",
          title: "Workspace checkpoint created",
          detail: `${meta.files.length} file(s), ${meta.bytes} bytes (${meta.provider})`,
          metadata: { checkpointId: meta.id, files: meta.files.length, bytes: meta.bytes, provider: meta.provider },
        });
        this.tasks.updateStep(task.id, "s1", { status: "completed", evidence: `Checkpoint ${meta.id} captured ${meta.files.length} files` });
      } catch (err) {
        this.timeline.push({
          taskId: task.id,
          type: "error",
          status: "failed",
          title: "Checkpoint failed",
          detail: truncateChars(errText(err), 240),
        });
        this.tasks.updateStep(task.id, "s1", { status: "completed", evidence: "Workspace inspection started (checkpoint unavailable)" });
      }
    }
    this.notify();
    this.persist();
    return { taskId: task.id, checkpointId };
  }

  /** Record a plan produced by the model in an external runtime (plan mode). */
  noteExternalPlan(taskId: string, text: string): PlanStep[] {
    const task = this.tasks.get(taskId);
    if (!task) return [];
    const parsed = parseModelPlan(text);
    let steps: NewStepInput[] = parsed.steps.map((s, i) => ({
      id: s.id || `s${i + 1}`,
      title: s.title,
      ...(s.detail ? { detail: s.detail } : {}),
      dependsOn: s.dependsOn ?? [],
    }));
    if (steps.length === 0) steps = extractNumberedPlan(parsed.cleanText || text);
    if (steps.length === 0) return [];
    const plan = this.tasks.setPlan(taskId, steps);
    this.timeline.push({
      taskId,
      type: "plan_created",
      status: "done",
      title: `Plan created with ${plan.length} step${plan.length === 1 ? "" : "s"}`,
      detail: plan.map((s) => s.title).slice(0, 8).join(" → "),
      metadata: { steps: plan.map((s) => ({ id: s.id, title: s.title, dependsOn: s.dependsOn })) },
    });
    this.tasks.addEvidence(taskId, `Plan produced with ${plan.length} steps`);
    this.notify();
    return plan;
  }

  /** Record an external tool call (live runtime) on the timeline and task evidence. */
  noteExternalTool(
    taskId: string | null,
    input: { name: string; ok: boolean; inputPreview?: string; outputPreview?: string; durationMs?: number; files?: string[]; callId?: string },
  ): void {
    const name = input.name || "tool";
    const preview = truncateChars(input.inputPreview ?? "", 220);
    this.timeline.push({
      taskId: taskId ?? undefined,
      type: "tool_completed",
      status: input.ok ? "done" : "failed",
      title: `${input.ok ? "Completed" : "Failed"}: ${name}`,
      detail: `${input.durationMs !== undefined ? `${input.durationMs}ms` : "runtime"}${preview ? ` · ${preview}` : ""}`,
      metadata: { tool: name, ok: input.ok, files: input.files ?? [], source: "runtime", callId: input.callId },
    });
    if (taskId) {
      this.tasks.attachEvidence(taskId, name, `${name} ${input.ok ? "ok" : "failed"}${input.files && input.files.length ? ` (${input.files.join(", ")})` : ""}`);
      if (input.ok && input.files && input.files.length) this.noteExternalFile(taskId, input.files, name);
    }
    this.notify();
  }

  /** Record workspace files changed by the external runtime. */
  noteExternalFile(taskId: string | null, files: string[], toolName = "edit"): string[] {
    const clean = [...new Set(files.map((f) => String(f).replace(/\\/g, "/").replace(/^\.\//, "")).filter(Boolean))];
    if (clean.length === 0) return [];
    let all: string[] = [];
    if (taskId) {
      all = this.tasks.recordModifiedFiles(taskId, clean);
      const st = this.extState(taskId);
      st.changeSeq++;
      const task = this.tasks.get(taskId);
      if (task?.checkpointId) this.checkpoints.markModified(task.checkpointId, clean);
      const s2 = task?.plan.find((p) => p.id === "s2");
      if (s2 && s2.status !== "completed") {
        this.tasks.updateStep(taskId, "s2", { status: "completed", evidence: `Modified: ${all.slice(0, 8).join(", ")}` });
        const s3 = task?.plan.find((p) => p.id === "s3");
        if (s3 && s3.status === "pending") this.tasks.updateStep(taskId, "s3", { status: "in_progress" });
      }
    }
    for (const file of clean) {
      this.timeline.push({
        taskId: taskId ?? undefined,
        type: "file_modified",
        status: "done",
        title: `File modified: ${file}`,
        detail: `via ${toolName}`,
        metadata: { path: file, tool: toolName, source: "runtime" },
      });
      this.context.recordTouched(file);
    }
    this.context.invalidate(clean, true);
    this.notify();
    return all;
  }

  /**
   * Record an external command/check result. Verification-looking commands
   * become real verification evidence; everything else only counts as command
   * evidence.
   */
  noteExternalCommand(
    taskId: string | null,
    input: { command: string; ok: boolean; exitCode?: number | null; output?: string; durationMs?: number },
  ): { verification: boolean; kind: "test" | "build" | "typecheck" | "lint" | "custom" | "command" } {
    const command = String(input.command ?? "").trim();
    const kind = classifyVerificationCommand(command);
    const output = truncateChars(String(input.output ?? "").replace(/\s+/g, " ").trim(), 300);
    this.timeline.push({
      taskId: taskId ?? undefined,
      type: "terminal_completed",
      status: input.ok ? "done" : "failed",
      title: `Terminal exit ${input.exitCode ?? (input.ok ? 0 : 1)}`,
      detail: truncateChars(`${command}${output ? ` — ${output}` : ""}`, 240),
      metadata: { command, kind, exitCode: input.exitCode ?? null, durationMs: input.durationMs, source: "runtime" },
    });
    if (taskId) {
      this.tasks.attachEvidence(taskId, kind === "command" ? "run_command" : "verify_project", `${command} → exit ${input.exitCode ?? (input.ok ? 0 : 1)}`);
    }
    if (kind === "command") {
      if (taskId && input.ok) {
        const st = this.extState(taskId);
        st.lastCommandOkSeq = st.changeSeq;
      }
      this.notify();
      return { verification: false, kind };
    }
    const st = taskId ? this.extState(taskId) : null;
    const report = { ok: input.ok, ran: true, summary: `${kind} ${input.ok ? "passed" : "failed"}: ${command}${output ? ` — ${output}` : ""}` };
    if (st) {
      st.lastVerification = report;
      st.verifiedSeq = st.changeSeq;
    }
    if (taskId) {
      this.tasks.addVerification(taskId, `${input.ok ? "PASS" : "FAIL"}: ${report.summary}`);
      if (kind === "test") {
        this.timeline.push({
          taskId,
          type: "test_completed",
          status: input.ok ? "done" : "failed",
          title: `Tests ${input.ok ? "passed" : "failed"}`,
          detail: truncateChars(command + (output ? ` — ${output}` : ""), 240),
          metadata: { kind, exitCode: input.exitCode ?? null, source: "runtime" },
        });
      }
      this.timeline.push({
        taskId,
        type: "verification_completed",
        status: input.ok ? "done" : "failed",
        title: input.ok ? "Verification passed" : "Verification failed",
        detail: truncateChars(report.summary, 240),
        metadata: { ran: true, checks: [{ name: kind, status: input.ok ? "passed" : "failed", exitCode: input.exitCode ?? null }], source: "runtime" },
      });
      const s3 = this.tasks.get(taskId)?.plan.find((p) => p.id === "s3");
      if (s3) {
        if (input.ok) this.tasks.updateStep(taskId, "s3", { status: "completed", evidence: `${command} exited 0` });
        else this.tasks.updateStep(taskId, "s3", { status: "blocked", evidence: `${command} failed` });
      }
    }
    this.notify();
    return { verification: true, kind };
  }

  /** Finish a task driven by the external runtime, applying evidence gating. */
  finishExternalTask(
    taskId: string | null,
    input: { status: "completed" | "failed" | "cancelled" | "interrupted" | "unverified"; summary?: string; error?: string; text?: string },
  ): { status: TaskStatus; verification: boolean | null; reason: string } {
    if (!taskId) return { status: input.status === "completed" ? "completed" : "failed", verification: null, reason: "no task" };
    const task = this.tasks.get(taskId);
    if (!task) return { status: input.status === "completed" ? "completed" : "failed", verification: null, reason: "task missing" };
    const st = this.extState(taskId);
    let status: TaskStatus = input.status;
    let reason = "";
    let verification: boolean | null = st.lastVerification?.ok ?? null;
    let summary = input.summary ?? task.summary ?? "";
    let error = input.error;

    if (status === "completed" && task.mode === "build" && task.modifiedFiles.length > 0) {
      // Success requires real evidence covering the last change.
      if (st.lastVerification && st.verifiedSeq >= st.changeSeq) {
        if (st.lastVerification.ok) {
          verification = true;
          summary = `Changes verified (${task.modifiedFiles.length} file${task.modifiedFiles.length === 1 ? "" : "s"}: ${truncateChars(st.lastVerification.summary, 120)})`;
        } else {
          status = "failed";
          verification = false;
          error = `Verification failed after the last change: ${truncateChars(st.lastVerification.summary, 200)}`;
          summary = "Changes made but the final verification failed";
        }
      } else if (!st.lastVerification) {
        // No verification-looking command ran at all: not verified.
        status = "unverified";
        verification = false;
        summary = `Changes made to ${task.modifiedFiles.length} file${task.modifiedFiles.length === 1 ? "" : "s"} but no verification check ran after the last change`;
        reason = "no verification after last change";
      } else {
        // Verification ran before a later change: stale evidence.
        status = "unverified";
        verification = false;
        summary = "A verification ran earlier but files changed again afterwards — the final state is not verified";
        reason = "stale verification";
      }
    } else if (status === "completed" && task.mode === "build" && task.modifiedFiles.length === 0) {
      verification = st.lastVerification?.ok ?? null;
      summary = summary || "Task completed without modifying workspace files";
    } else if (status === "completed") {
      if (task.mode === "plan" && task.plan.length === 0 && input.text) this.noteExternalPlan(taskId, input.text);
      summary = summary || (task.mode === "plan" && task.plan.length > 0 ? `Plan with ${task.plan.length} steps — awaiting authorization before implementation` : `${MODES[task.mode].name} task completed`);
    }

    const completedAt = Date.now();
    this.tasks.setStatus(taskId, status, {
      ...(summary ? { summary } : {}),
      ...(error ? { error } : {}),
      completedAt,
    });
    if (status === "completed") {
      this.usage.recordTask("completed");
      this.timeline.push({
        taskId,
        type: "task_completed",
        status: verification === false && task.mode === "build" && task.modifiedFiles.length === 0 ? "info" : "done",
        title: "Task completed",
        detail: summary,
        metadata: { modifiedFiles: task.modifiedFiles, verification, checkpointId: task.checkpointId },
      });
    } else if (status === "failed") {
      this.usage.recordTask("failed");
      this.timeline.push({
        taskId,
        type: "task_failed",
        status: "failed",
        title: "Task failed",
        detail: truncateChars(error ?? summary ?? "Run failed", 260),
        metadata: { modifiedFiles: task.modifiedFiles, verification, checkpointId: task.checkpointId },
      });
    } else if (status === "unverified") {
      this.timeline.push({
        taskId,
        type: "task_completed",
        status: "info",
        title: "Task finished unverified",
        detail: summary,
        metadata: { verified: false, modifiedFiles: task.modifiedFiles, checkpointId: task.checkpointId },
      });
    } else if (status === "cancelled") {
      this.timeline.push({
        taskId,
        type: "task_cancelled",
        status: "info",
        title: "Task cancelled",
        detail: task.checkpointId ? "A checkpoint is available for rollback" : (input.summary ?? "Cancelled before completion"),
        metadata: { checkpointId: task.checkpointId, modifiedFiles: task.modifiedFiles },
      });
    } else if (status === "interrupted") {
      this.timeline.push({
        taskId,
        type: "error",
        status: "failed",
        title: "Task interrupted",
        detail: input.error ?? "The run ended before the task completed",
        metadata: { resumable: true, modifiedFiles: task.modifiedFiles, checkpointId: task.checkpointId },
      });
    }
    this.notify();
    this.persist();
    return { status, verification, reason };
  }

  /** Add an approval request raised by the external runtime (permission.asked). */
  askExternalApproval(input: {
    taskId?: string | null;
    tool: string;
    permission: PermissionClass;
    summary: string;
    inputPreview?: string;
  }): Promise<ApprovalOutcome> {
    const taskId = input.taskId ?? null;
    let timelineTaskId = taskId ?? undefined;
    if (!timelineTaskId) {
      const active = this.tasks.active();
      if (active && ["running", "paused", "awaiting_approval", "verifying"].includes(active.status)) timelineTaskId = active.id;
    }
    if (timelineTaskId) {
      const task = this.tasks.get(timelineTaskId);
      if (task && task.status === "running") this.tasks.setStatus(timelineTaskId, "awaiting_approval");
    }
    this.timeline.push({
      taskId: timelineTaskId,
      type: "approval_requested",
      status: "waiting",
      title: `Approval required: ${input.tool}`,
      detail: input.summary,
      metadata: { tool: input.tool, permission: input.permission, inputPreview: input.inputPreview ?? "" },
    });
    const pending = this.approvals.request({
      taskId: timelineTaskId ?? null,
      tool: input.tool,
      permission: input.permission,
      summary: input.summary,
      inputPreview: input.inputPreview ?? "",
      ...(this.approvalTimeoutMs ? { timeoutMs: this.approvalTimeoutMs } : {}),
    });
    return pending.then((outcome) => {
      this.timeline.push({
        taskId: timelineTaskId,
        type: "approval_resolved",
        status: outcome.approved ? "done" : "failed",
        title: outcome.approved ? `Approved: ${input.tool}` : `Not approved: ${input.tool}`,
        detail: outcome.by,
        metadata: { approvalId: outcome.request.id, approved: outcome.approved, by: outcome.by },
      });
      if (timelineTaskId) {
        const task = this.tasks.get(timelineTaskId);
        if (task && task.status === "awaiting_approval") this.tasks.setStatus(timelineTaskId, "running");
      }
      this.notify();
      return outcome;
    });
  }

  /** Record cumulative usage deltas reported by the live runtime. */
  recordExternalUsage(input: {
    inputTokens: number;
    outputTokens: number;
    reasoningTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    durationMs?: number;
    ttftMs?: number | null;
    costUsd?: number;
  }): void {
    const selection = this.registry.activeSelection();
    this.usage.recordTurn({
      model: selection?.model.id ?? "runtime",
      provider: selection?.provider.id ?? "runtime",
      inputTokens: Math.max(0, input.inputTokens),
      outputTokens: Math.max(0, input.outputTokens),
      reasoningTokens: Math.max(0, input.reasoningTokens ?? 0),
      cacheReadTokens: Math.max(0, input.cacheReadTokens ?? 0),
      cacheWriteTokens: Math.max(0, input.cacheWriteTokens ?? 0),
      durationMs: Math.max(0, input.durationMs ?? 0),
      ttftMs: input.ttftMs ?? null,
      ...(input.costUsd !== undefined ? { costUsd: Math.max(0, input.costUsd) } : {}),
    });
    this.notify();
  }

  /** The task currently being executed by the external runtime, if any. */
  activeExternalTaskId(): string | null {
    const active = this.tasks.active();
    if (active && ["running", "paused", "awaiting_approval", "verifying"].includes(active.status)) return active.id;
    return null;
  }

  // ── persistence ──────────────────────────────────────────────────────────

  persistState(): EnginePersistState {
    return {
      version: 1,
      mode: this.mode,
      activeChatId: this.activeChatId,
      tasks: this.tasks.listAll(),
      activeTaskId: this.tasks.activeIdValue(),
      timeline: this.timeline.list(),
      attachments: this.attachments.persistState(),
    };
  }

  hydrate(data: unknown): void {
    if (!isRecord(data)) return;
    if (isAgentMode(data.mode)) {
      this.mode = data.mode;
      this.permissions = policyForMode(data.mode);
    }
    if (typeof data.activeChatId === "string") this.activeChatId = data.activeChatId;
    if (Array.isArray(data.tasks)) this.tasks.hydrate(data.tasks as AgentTask[], typeof data.activeTaskId === "string" ? data.activeTaskId : null);
    if (Array.isArray(data.timeline)) this.timeline.hydrate(data.timeline as ReturnType<Timeline["list"]>);
    if (isRecord(data.attachments)) this.attachments.hydrateState(data.attachments);
    const interrupted = this.tasks.markInterrupted();
    for (const task of interrupted) {
      this.timeline.push({ taskId: task.id, type: "error", status: "failed", title: "Task interrupted by restart", detail: task.title, metadata: { resumable: true } });
    }
    this.notify();
  }

  // ── execution ────────────────────────────────────────────────────────────

  private async ensureCheckpoint(ctx: RunContext, label: string): Promise<string | null> {
    if (ctx.checkpointId) return ctx.checkpointId;
    const task = this.tasks.get(ctx.taskId);
    try {
      const meta: CheckpointMeta = await this.checkpoints.createCheckpoint({
        taskId: ctx.taskId,
        label: `${label}: ${task?.title ?? ctx.prompt.slice(0, 60)}`,
      });
      ctx.checkpointId = meta.id;
      this.tasks.linkCheckpoint(ctx.taskId, meta.id);
      this.timeline.push({
        taskId: ctx.taskId,
        type: "checkpoint_created",
        status: "done",
        title: "Workspace checkpoint created",
        detail: `${meta.files.length} file(s), ${meta.bytes} bytes (${meta.provider})`,
        metadata: { checkpointId: meta.id, files: meta.files.length, bytes: meta.bytes, provider: meta.provider },
      });
      this.notify();
      return meta.id;
    } catch (err) {
      this.timeline.push({
        taskId: ctx.taskId,
        type: "error",
        status: "failed",
        title: "Checkpoint failed",
        detail: truncateChars(errText(err), 240),
      });
      this.notify();
      return null;
    }
  }

  private async execute(ctx: RunContext, contextHints: string): Promise<EngineRunResult> {
    const task = this.tasks.get(ctx.taskId);
    if (!task) return { ok: false, taskId: ctx.taskId, status: "failed", text: "", error: "Task disappeared", verification: null };
    const mode = ctx.mode;
    this.timeline.push({
      taskId: ctx.taskId,
      type: "task_started",
      status: "started",
      title: "Task started",
      detail: task.title,
      metadata: { mode, chatId: ctx.chatId || undefined },
    });
    this.notify();

    try {
      // 1. Inspection + context selection.
      const inspect = mode !== "chat";
      if (inspect) {
        this.timeline.push({ taskId: ctx.taskId, type: "inspection_started", status: "running", title: "Inspecting project", detail: "Selecting relevant project context" });
      }
      const query = contextHints ? `${ctx.prompt}\n\n${contextHints}` : ctx.prompt;
      const preview = await this.context.build({
        query,
        attachments: ctx.chatId ? this.contextAttachments(ctx.chatId, ctx.prompt) : [],
        budgetTokens: this.contextBudgetTokens,
      });
      for (const item of preview.items) {
        if (item.path.startsWith("(")) continue;
        if (item.kind === "match" || item.kind === "active" || item.kind === "changed") {
          this.timeline.push({
            taskId: ctx.taskId,
            type: "file_read",
            status: "done",
            title: `Read ${item.path}`,
            detail: `${item.reason} · ~${item.tokens} tokens`,
            metadata: { path: item.path, kind: item.kind, score: item.score, tokens: item.tokens, lines: item.lines },
          });
        }
      }
      this.timeline.push({
        taskId: ctx.taskId,
        type: "context_selected",
        status: "done",
        title: `Selected ${preview.items.length} context item${preview.items.length === 1 ? "" : "s"} (~${preview.totalTokens} tokens)`,
        detail: `Budget ${preview.budgetTokens} tokens · ${preview.profile.fileCount} workspace files${preview.dropped.length ? ` · ${preview.dropped.length} dropped` : ""}${preview.cacheHit ? " · cache hit" : ""}`,
        metadata: {
          items: preview.items.map((i) => ({ path: i.path, kind: i.kind, tokens: i.tokens, score: i.score })),
          totalTokens: preview.totalTokens,
          budgetTokens: preview.budgetTokens,
          dropped: preview.dropped.length,
          cacheHit: preview.cacheHit,
        },
      });
      if (inspect) {
        this.timeline.push({
          taskId: ctx.taskId,
          type: "inspection_started",
          status: "done",
          title: "Project inspected",
          detail: `${preview.profile.stack.join(", ") || "unknown stack"} · ${preview.profile.fileCount} files · ${preview.profile.instructions.length} instruction file(s)`,
          metadata: { profile: preview.profile },
        });
      }

      // 2. Build: runtime plan + checkpoint before any modification.
      if (mode === "build") {
        const plan = this.tasks.setPlan(ctx.taskId, [
          { id: "s1", title: "Inspect the project and select relevant context" },
          { id: "s2", title: "Implement the requested changes" },
          { id: "s3", title: "Verify the result with real checks" },
        ]);
        this.timeline.push({
          taskId: ctx.taskId,
          type: "plan_created",
          status: "done",
          title: "Runtime plan created",
          detail: plan.map((s) => s.title).join(" → "),
          metadata: { steps: plan.length },
        });
        this.tasks.updateStep(ctx.taskId, "s1", {
          status: "completed",
          evidence: `Context: ${preview.items.length} items (~${preview.totalTokens} tokens) from ${preview.profile.fileCount} workspace files`,
        });
        this.tasks.updateStep(ctx.taskId, "s2", { status: "in_progress" });
        await this.ensureCheckpoint(ctx, "Before task");
      }

      // 3. Tool-capable conversation loop.
      let finalText = "";
      let hadFinal = false;
      const maxTurns = this.maxToolIterations + this.maxRecoveryAttempts * 4 + 2;

      for (let turn = 0; turn < maxTurns; turn++) {
        ctx.turns++;
        await this.waitIfPaused(ctx);
        if (ctx.cancelRequested) return await this.finishCancelled(ctx);
        if (ctx.fatal) return await this.finish(ctx, "failed", { error: ctx.fatal, verification: this.verificationFlag(ctx) });

        const outcome = await this.modelTurn(ctx, preview, mode);
        if (outcome.kind === "cancelled") {
          if (ctx.cancelRequested) return await this.finishCancelled(ctx);
          if (ctx.pauseRequested) {
            // Paused mid-stream: keep what we have as context and resume on the gate.
            ctx.conversation.push({ role: "assistant", content: outcome.text });
            await this.waitIfPaused(ctx);
            if (ctx.cancelRequested) return await this.finishCancelled(ctx);
            ctx.conversation.push({
              role: "user",
              content: "Your previous response was paused by the user. Continue from where you left off without repeating what you already wrote.",
            });
            continue;
          }
          return await this.finishCancelled(ctx);
        }
        if (outcome.kind === "error") {
          return await this.finish(ctx, "failed", {
            error: outcome.error ?? "Model request failed",
            summary: truncateChars(outcome.error ?? "Model request failed", 300),
            verification: this.verificationFlag(ctx),
          });
        }

        if (outcome.kind === "final") {
          finalText = outcome.text;
          hadFinal = true;
          // Mode-specific evaluation of the final answer.
          if (mode === "plan") {
            return await this.finishPlan(ctx, finalText);
          }
          if (mode === "chat") {
            return await this.finishChat(ctx, finalText);
          }
          if (mode === "review") {
            return await this.finishReview(ctx, finalText);
          }
          // build → verification gate below
          const buildResult = await this.evaluateBuild(ctx, finalText, preview, () => ctx.turns < maxTurns - 1);
          if (buildResult.kind === "continue") {
            hadFinal = false;
            continue;
          }
          return buildResult.result;
        }

        // outcome.kind === "tools": tools were executed; loop continues.
        if (ctx.fatal) return await this.finish(ctx, "failed", { error: ctx.fatal, verification: this.verificationFlag(ctx) });
        if (ctx.cancelRequested) return await this.finishCancelled(ctx);
        hadFinal = false;
        // Loop guard: too many tool calls without reaching a final answer.
        if (ctx.toolCallsTotal >= this.maxToolCalls) {
          return await this.finish(ctx, "failed", {
            error: `Tool call limit reached (${this.maxToolCalls}) without completing the task — stopping to prevent an uncontrolled loop`,
            verification: this.verificationFlag(ctx),
          });
        }
      }

      if (ctx.fatal) return await this.finish(ctx, "failed", { error: ctx.fatal, verification: this.verificationFlag(ctx) });
      if (ctx.cancelRequested) return await this.finishCancelled(ctx);
      return await this.finish(ctx, "failed", {
        error: hadFinal ? "Task did not reach a conclusive result" : `Turn limit reached (${maxTurns}) without completing the task`,
        verification: this.verificationFlag(ctx),
      });
    } catch (err) {
      return await this.finish(ctx, "failed", {
        error: truncateChars(errText(err), 400),
        summary: "Internal agent error",
        verification: this.verificationFlag(ctx),
      });
    }
  }

  private verificationFlag(ctx: RunContext): boolean | null {
    if (!ctx.lastVerification) return null;
    if (!ctx.lastVerification.ran) return ctx.changeSeq > 0 ? false : null;
    return ctx.lastVerification.ok;
  }

  private buildSystem(ctx: RunContext, preview: ContextPreview): string {
    const selection = this.registry.activeSelection();
    const caps = this.registry.capabilities(selection?.model.id).capabilities;
    const available = this.tools.availability(ctx.mode, this.permissions);
    const task = this.tasks.get(ctx.taskId);
    const planText = task && task.plan.length > 0 && ctx.mode === "build"
      ? task.plan.map((s) => `- [${s.status}] ${s.id} ${s.title}${s.dependsOn.length ? ` (depends on ${s.dependsOn.join(", ")})` : ""}`).join("\n")
      : "";
    let prompt = buildSystemPrompt({
      mode: ctx.mode,
      modelName: selection?.model.name ?? "SOLO-1",
      modelVariant: selection?.model.variant ?? null,
      permissions: this.permissions,
      workspaceDir: this.host.workspaceDir(),
      contextText: this.context.format(preview),
      memoryText: this.memory.renderForPrompt(600),
      ...(planText ? { planText } : {}),
      tools: available.map((t) => t.name),
      workspaceOnly: this.workspaceOnly,
    });
    if (!caps.toolCalling) prompt += "\n\n" + this.textToolGuide(available);
    if (ctx.mode === "plan") prompt += planModeSuffix();
    return prompt;
  }

  private textToolGuide(available: Array<{ name: string; description: string; permission: string; decision: string; parameters: Record<string, unknown> }>): string {
    const lines = [
      "## Tool calling (text protocol)",
      "This model has no native tool API. To call a tool, end your message with one or more fenced blocks in EXACTLY this format:",
      "```solo-tool",
      '{"name": "<tool name>", "arguments": { ... }}',
      "```",
      "Rules: one JSON object per block; `arguments` must match the tool schema below; you may emit several blocks in one message. The runtime validates arguments, enforces permissions and returns each result in the next message. Never emit a solo-tool block unless you want it executed, and never invent tools.",
      "",
      "Available tools:",
    ];
    if (available.length === 0) {
      lines.push("- (none in this mode)");
      return lines.join("\n");
    }
    for (const t of available) {
      lines.push(`### ${t.name} — ${t.permission} (${t.decision})`);
      lines.push(t.description);
      lines.push(`Schema: ${JSON.stringify(t.parameters)}`);
    }
    return lines.join("\n");
  }

  private recordPlanFromText(ctx: RunContext, text: string): { cleanText: string; steps: PlanStep[] } {
    const parsed = parseModelPlan(text);
    let steps: NewStepInput[] = parsed.steps.map((s, i) => ({
      id: s.id || `s${i + 1}`,
      title: s.title,
      ...(s.detail ? { detail: s.detail } : {}),
      dependsOn: s.dependsOn ?? [],
    }));
    if (steps.length === 0) steps = extractNumberedPlan(parsed.cleanText);
    let plan: PlanStep[] = [];
    if (steps.length > 0) {
      plan = this.tasks.setPlan(ctx.taskId, steps);
      this.timeline.push({
        taskId: ctx.taskId,
        type: "plan_created",
        status: "done",
        title: `Plan created with ${plan.length} step${plan.length === 1 ? "" : "s"}`,
        detail: plan.map((s) => s.title).slice(0, 8).join(" → "),
        metadata: { steps: plan.map((s) => ({ id: s.id, title: s.title, dependsOn: s.dependsOn })) },
      });
      this.tasks.addEvidence(ctx.taskId, `Plan produced with ${plan.length} steps`);
    }
    return { cleanText: parsed.cleanText || text.trim(), steps: plan };
  }

  private async finishPlan(ctx: RunContext, rawText: string): Promise<EngineRunResult> {
    const { cleanText, steps } = this.recordPlanFromText(ctx, rawText);
    const task = this.tasks.get(ctx.taskId);
    if (!cleanText && steps.length === 0) {
      return await this.finish(ctx, "failed", { error: "Model returned an empty plan", verification: null });
    }
    return await this.finish(ctx, "completed", {
      summary: steps.length > 0 ? `Plan with ${steps.length} steps — awaiting authorization before implementation` : "Plan produced",
      text: cleanText,
      verification: null,
    });
  }

  private async finishChat(ctx: RunContext, text: string): Promise<EngineRunResult> {
    if (!text.trim()) return await this.finish(ctx, "failed", { error: "Model returned an empty response", verification: null });
    return await this.finish(ctx, "completed", { summary: "Reply produced", text: text.trim(), verification: null });
  }

  private async finishReview(ctx: RunContext, text: string): Promise<EngineRunResult> {
    if (!text.trim()) {
      if (ctx.toolsExecuted > 0) return await this.finish(ctx, "unverified", { summary: "Review finished without a written verdict", text: "", verification: this.verificationFlag(ctx) });
      return await this.finish(ctx, "failed", { error: "Model returned an empty review", verification: null });
    }
    return await this.finish(ctx, "completed", { summary: `Review produced (${ctx.toolsExecuted} tool call${ctx.toolsExecuted === 1 ? "" : "s"})`, text: text.trim(), verification: this.verificationFlag(ctx) });
  }

  /**
   * Decide whether the build task is really done. Returns `{kind:"continue"}`
   * when a verification failure triggered a recovery turn; otherwise a final
   * result. Nothing here trusts the model's prose.
   */
  private async evaluateBuild(
    ctx: RunContext,
    finalText: string,
    preview: ContextPreview,
    canContinue: () => boolean,
  ): Promise<{ kind: "continue" } | { kind: "result"; result: EngineRunResult }> {
    const text = finalText.trim();
    // Run verification when changes happened after the last verification.
    if (ctx.changeSeq > ctx.verifiedSeq) {
      if (this.permissions.execute === "allow") {
        await this.autoVerify(ctx);
      }
    }
    if (ctx.lastVerification && !ctx.lastVerification.ok) {
      // Recovery gate.
      const report = ctx.lastVerification;
      const failedChecks = report.checks.filter((c) => c.status === "failed");
      const msg = failedChecks.map((c) => `${c.name}: ${c.output || `exit ${c.exitCode}`}`).join("\n\n") || report.summary;
      const timelineStatus: TimelineStatus = "failed";
      this.timeline.push({
        taskId: ctx.taskId,
        type: "error",
        status: timelineStatus,
        title: "Verification failed",
        detail: truncateChars(report.summary, 240),
        metadata: { checks: report.checks.map((c) => ({ name: c.name, status: c.status, exitCode: c.exitCode })) },
      });
      if (ctx.recoveryAttempts < this.maxRecoveryAttempts && canContinue() && !ctx.cancelRequested) {
        ctx.recoveryAttempts = this.tasks.bumpRecovery(ctx.taskId);
        this.timeline.push({
          taskId: ctx.taskId,
          type: "recovery_started",
          status: "running",
          title: `Recovery attempt ${ctx.recoveryAttempts}/${this.maxRecoveryAttempts}`,
          detail: "Captured verification failure and asked the model to correct it",
          metadata: { source: "verification", failed: failedChecks.map((c) => c.name) },
        });
        ctx.conversation.push({
          role: "user",
          content: buildRecoveryPrompt({
            attempt: ctx.recoveryAttempts,
            maxAttempts: this.maxRecoveryAttempts,
            source: "project verification",
            message: msg,
            contextExcerpt: report.summary,
          }),
        });
        // A fresh recovery turn starts; the model sees the failure and the tools.
        return { kind: "continue" };
      }
      this.timeline.push({
        taskId: ctx.taskId,
        type: "recovery_failed",
        status: "failed",
        title: "Recovery limit reached",
        detail: `Verification still failing after ${ctx.recoveryAttempts} recovery attempt(s)`,
      });
      this.tasks.addVerification(ctx.taskId, `FAILED after ${ctx.recoveryAttempts} recovery attempt(s): ${report.summary}`);
      await this.finish(ctx, "failed", {
        error: `Verification failed: ${report.summary}`,
        summary: `Changes made but verification still fails (${report.summary})`,
        text,
        verification: false,
      });
      return { kind: "result", result: await this.finishResult(ctx) };
    }

    // Evidence-based completion.
    if (ctx.changeSeq > 0) {
      if (ctx.lastVerification?.ok && ctx.lastVerification.ran && ctx.verifiedSeq === ctx.changeSeq) {
        this.tasks.completeCurrentStep(ctx.taskId, `Verification passed: ${ctx.lastVerification.summary}`);
        const res = await this.finish(ctx, "completed", { summary: `Changes verified (${ctx.lastVerification.summary})`, text, verification: true });
        return { kind: "result", result: res };
      }
      if (ctx.lastVerification?.noChecksConfigured && ctx.lastCommandOkSeq === ctx.changeSeq) {
        this.tasks.completeCurrentStep(ctx.taskId, "Last command after changes exited 0 (no project checks configured)");
        const res = await this.finish(ctx, "completed", {
          summary: "Changes made; no project checks exist — last command after changes exited 0",
          text,
          verification: true,
        });
        return { kind: "result", result: res };
      }
      const reason = this.permissions.execute !== "allow"
        ? "verification commands are not allowed by the current permission policy"
        : ctx.lastVerification?.noChecksConfigured
          ? "no project checks were detected and no successful command followed the last change"
          : "no verification result covers the final state";
      ctx.lastVerification = ctx.lastVerification ?? null;
      const res = await this.finish(ctx, "unverified", {
        summary: `Changes made but not verified: ${reason}`,
        text,
        verification: ctx.lastVerification?.ran ? ctx.lastVerification.ok : false,
      });
      return { kind: "result", result: res };
    }

    // No files/commands changed anything.
    if (ctx.toolsExecuted > 0 || ctx.toolCallsTotal > 0) {
      const okTools = ctx.toolsExecuted - ctx.toolsFailed;
      if (okTools > 0 || ctx.toolsFailed > 0) {
        if (!text && ctx.toolsFailed > 0) {
          const res = await this.finish(ctx, "failed", { error: "All tool calls failed and no answer was produced", verification: null });
          return { kind: "result", result: res };
        }
        const res = await this.finish(ctx, "completed", {
          summary: `Answered using ${ctx.toolsExecuted} tool result${ctx.toolsExecuted === 1 ? "" : "s"}; no workspace changes were made`,
          text,
          verification: null,
        });
        return { kind: "result", result: res };
      }
    }
    if (!text) {
      const res = await this.finish(ctx, "failed", { error: "Model returned an empty response and made no tool calls", verification: null });
      return { kind: "result", result: res };
    }
    const res = await this.finish(ctx, "unverified", {
      summary: "The model replied without executing any tool or verifying anything — no changes were confirmed",
      text,
      verification: null,
    });
    return { kind: "result", result: res };
  }

  private async finishResult(ctx: RunContext): Promise<EngineRunResult> {
    const task = this.tasks.get(ctx.taskId);
    const status = task?.status ?? "failed";
    return {
      ok: status === "completed",
      taskId: ctx.taskId,
      status,
      text: ctx.partialText,
      ...(task?.error ? { error: task.error } : {}),
      verification: this.verificationFlag(ctx),
    };
  }

  private async autoVerify(ctx: RunContext): Promise<void> {
    const started = Date.now();
    this.timeline.push({ taskId: ctx.taskId, type: "verification_started", status: "running", title: "Verifying the project", detail: "Running detected project checks" });
    this.timeline.push({ taskId: ctx.taskId, type: "test_started", status: "running", title: "Running project checks" });
    let report: VerificationReport;
    try {
      report = await this.host.verify({ signal: ctx.controller.signal });
    } catch (err) {
      report = {
        ok: false,
        ran: false,
        checks: [],
        summary: `Verification could not run: ${truncateChars(errText(err), 200)}`,
      };
    }
    const durationMs = Date.now() - started;
    ctx.verifiedSeq = ctx.changeSeq;
    ctx.lastVerification = report;
    this.usage.recordTool(durationMs, report.ok);
    this.tasks.addVerification(ctx.taskId, `${report.ok ? "PASS" : report.noChecksConfigured ? "NO CHECKS" : "FAIL"}: ${report.summary}`);
    this.timeline.push({
      taskId: ctx.taskId,
      type: "test_completed",
      status: report.ok ? "done" : "failed",
      title: report.ran ? "Project checks finished" : "No project checks configured",
      detail: report.summary,
      metadata: { checks: report.checks.map((c) => ({ name: c.name, status: c.status, exitCode: c.exitCode, durationMs: c.durationMs })) },
    });
    this.timeline.push({
      taskId: ctx.taskId,
      type: "verification_completed",
      status: report.ok ? "done" : "failed",
      title: report.ok ? (report.ran ? "Verification passed" : "No project checks configured") : "Verification failed",
      detail: report.summary,
      metadata: { ran: report.ran, checks: report.checks.map((c) => ({ name: c.name, status: c.status, exitCode: c.exitCode })) },
    });
    if (report.ok && report.ran) {
      const step = this.tasks.get(ctx.taskId)?.plan.find((s) => s.id === "s3" && s.status !== "completed");
      if (step) this.tasks.updateStep(ctx.taskId, "s3", { status: "completed", evidence: report.summary });
    } else if (!report.ok) {
      const step = this.tasks.get(ctx.taskId)?.plan.find((s) => s.id === "s3");
      if (step) this.tasks.updateStep(ctx.taskId, "s3", { status: "blocked", toolCall: "verify_project" });
    }
    this.notify();
  }

  // ── model turn ───────────────────────────────────────────────────────────

  private async modelTurn(
    ctx: RunContext,
    preview: ContextPreview,
    mode: AgentMode,
  ): Promise<
    | { kind: "final"; text: string }
    | { kind: "tools"; text: string }
    | { kind: "cancelled"; text: string }
    | { kind: "error"; error: string }
  > {
    const selection = this.registry.activeSelection();
    if (!selection) return { kind: "error", error: "No model provider is connected" };
    const caps = this.registry.capabilities(selection.model.id).capabilities;
    const available = this.tools.availability(mode, this.permissions);
    const nativeTools: ToolSchema[] | undefined = caps.toolCalling
      ? available.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }))
      : undefined;
    const messages: ProviderMessage[] = [{ role: "system", content: this.buildSystem(ctx, preview) }, ...ctx.conversation];

    const textId = newId("txt");
    const reasoningId = newId("rsn");
    let textStarted = false;
    let reasoningStarted = false;
    let hidden = false;
    let lastVisible = "";
    let lastReasoning = "";

    const session = new StreamSession({
      timeoutMs: this.streamTimeoutMs,
      maxAttempts: this.streamMaxAttempts,
      retryBaseDelayMs: this.retryBaseDelayMs,
      coalesceMs: 16,
      persistEveryMs: 250,
      signal: ctx.controller.signal,
    });
    ctx.session = session;

    let result: StreamResult;
    try {
      result = await session.run(
        this.registry,
        {
          model: selection.model.id,
          messages,
          ...(nativeTools && nativeTools.length > 0 ? { tools: nativeTools } : {}),
          mode,
          signal: session.signal,
        },
        {
          onStatus: (status, detail) => {
            if (status === "retrying" && detail) {
              this.timeline.push({ taskId: ctx.taskId, type: "status", status: "info", title: "Retrying model request", detail: truncateChars(detail, 200) });
            }
          },
          onText: (fullText) => {
            // Hide plan markers / tool blocks from streamed display.
            const visible = hidden ? visibleStreamText(fullText) : fullText;
            if (visible.includes(PLAN_MARKER_OPEN) || visible.includes("```solo-tool")) hidden = true;
            const cropped = visibleStreamText(fullText);
            if (cropped === lastVisible) return;
            lastVisible = cropped;
            if (!textStarted) {
              textStarted = true;
              this.emitFeed({ kind: "text-start", id: textId });
            }
            this.emitFeed({ kind: "text-delta", id: textId, text: cropped });
            ctx.partialText = cropped;
          },
          onReasoning: (fullReasoning) => {
            if (fullReasoning === lastReasoning) return;
            lastReasoning = fullReasoning;
            if (!reasoningStarted) {
              reasoningStarted = true;
              this.emitFeed({ kind: "reasoning-start", id: reasoningId });
            }
            this.emitFeed({ kind: "reasoning-delta", id: reasoningId, text: fullReasoning });
          },
          onPartial: () => {
            /* partial text is already persisted through the feed observer above */
          },
        },
      );
    } finally {
      ctx.session = null;
    }

    // Usage accounting for this model request (even failed/cancelled ones).
    this.usage.recordTurn({
      model: selection.model.id,
      provider: selection.provider.id,
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      reasoningTokens: result.usage.reasoningTokens,
      cacheReadTokens: result.usage.cacheReadTokens,
      cacheWriteTokens: result.usage.cacheWriteTokens,
      durationMs: result.durationMs,
      ttftMs: result.ttftMs,
      costUsd: result.costUsd,
    });
    if (result.retries > 0) this.usage.recordRetry(result.retries);
    if (result.error && !result.cancelled) this.usage.recordProviderError();
    this.notify();

    if (result.cancelled) {
      if (textStarted) {
        const visible = visibleStreamText(result.text);
        this.emitFeed({ kind: "text-end", id: textId, text: visible });
        ctx.partialText = visible;
      }
      if (reasoningStarted) this.emitFeed({ kind: "reasoning-end", id: reasoningId, text: result.reasoning });
      return { kind: "cancelled", text: visibleStreamText(result.text) };
    }
    if (result.error) {
      if (reasoningStarted) this.emitFeed({ kind: "reasoning-end", id: reasoningId, text: result.reasoning });
      return { kind: "error", error: `${result.error.code}: ${result.error.message}` };
    }

    const rawText = result.text;
    const fenced = parseTextToolCalls(rawText);
    const nativeCalls: ToolCallRequest[] = result.toolCalls.map((tc, i) => {
      let args: unknown = {};
      let parseError: string | undefined;
      try {
        args = tc.arguments.trim() ? JSON.parse(tc.arguments) : {};
      } catch (err) {
        args = null;
        parseError = `Tool arguments are not valid JSON: ${errText(err).slice(0, 100)}`;
      }
      return {
        callId: tc.callId || `native-${i + 1}`,
        name: tc.name || "invalid",
        arguments: args,
        rawArguments: tc.arguments,
        ...(parseError ? { parseError } : {}),
      };
    });
    const calls = nativeCalls.length > 0 ? nativeCalls : fenced.calls;
    const cleanText = calls.length > 0 ? fenced.prose : rawText.trim();
    // Plan markers are machine-readable: hide them from the displayed reply.
    const displayClean = calls.length > 0 ? fenced.prose : mode === "plan" ? parseModelPlan(rawText).cleanText || rawText : rawText;

    // Close the streamed text item with the clean final text for this turn.
    const finalDisplay = displayClean;
    if (textStarted) {
      this.emitFeed({ kind: "text-end", id: textId, text: finalDisplay });
    } else if (finalDisplay.trim()) {
      this.emitFeed({ kind: "text-start", id: textId });
      this.emitFeed({ kind: "text-end", id: textId, text: finalDisplay });
    }
    if (reasoningStarted) this.emitFeed({ kind: "reasoning-end", id: reasoningId, text: result.reasoning });
    ctx.partialText = finalDisplay;
    if (finalDisplay.trim()) ctx.modelTurnsWithText++;

    if (calls.length === 0) {
      return { kind: "final", text: mode === "plan" ? rawText : cleanText };
    }

    // Append the assistant turn and execute tool calls sequentially.
    ctx.conversation.push({ role: "assistant", content: rawText });
    const resultBlocks: string[] = [];
    for (const call of calls) {
      if (ctx.cancelRequested) return { kind: "cancelled", text: cleanText };
      await this.waitIfPaused(ctx);
      if (ctx.cancelRequested) return { kind: "cancelled", text: cleanText };
      if (ctx.toolCallsTotal >= this.maxToolCalls) {
        ctx.fatal = `Tool call limit reached (${this.maxToolCalls}) without completing the task — stopping to prevent an uncontrolled loop`;
        return { kind: "tools", text: cleanText };
      }
      // Loop guard: identical tool call repeated more than twice.
      const sig = `${call.name}:${stableArgs(call.arguments)}`;
      const seen = ctx.signatures.get(sig) ?? 0;
      if (seen >= 2) {
        ctx.fatal = `Repeated identical tool call detected (${call.name}) — stopped to prevent an uncontrolled loop`;
        this.timeline.push({
          taskId: ctx.taskId,
          type: "error",
          status: "failed",
          title: "Tool loop stopped",
          detail: ctx.fatal,
          metadata: { tool: call.name, repeats: seen + 1 },
        });
        return { kind: "tools", text: cleanText };
      }
      ctx.signatures.set(sig, seen + 1);
      ctx.toolCallsTotal++;
      const exec = await this.execToolCall(ctx, call);
      const body = exec.ok
        ? exec.output
        : `ERROR [${exec.error?.code ?? "tool_error"}]: ${exec.error?.message ?? "failed"}\n${exec.output}`;
      resultBlocks.push(`### ${call.name} — ${exec.ok ? "OK" : "FAILED"}\n${truncateChars(body, 7000)}`);
      if (ctx.fatal) return { kind: "tools", text: cleanText };
    }
    ctx.conversation.push({
      role: "user",
      content: `Tool results (${resultBlocks.length}):\n\n${resultBlocks.join("\n\n")}\n\nUse these real results. Continue toward the goal, or give your final answer now if the work is done. Remember: only claim what these results (and earlier verified results) prove.`,
    });
    // Trim conversation if it grows too long for small context windows.
    this.trimConversation(ctx);
    return { kind: "tools", text: cleanText };
  }

  private trimConversation(ctx: RunContext): void {
    const maxMessages = 24;
    const maxTokens = 48_000;
    while (ctx.conversation.length > maxMessages) {
      // Drop the oldest assistant/user pair after the initial prompt.
      const removed = ctx.conversation.splice(1, 2);
      if (removed.length === 0) break;
    }
    let total = ctx.conversation.reduce((n, m) => n + estimateTokens(m.content), 0);
    while (total > maxTokens && ctx.conversation.length > 4) {
      const removed = ctx.conversation.splice(1, 2);
      if (removed.length === 0) break;
      total -= removed.reduce((n, m) => n + estimateTokens(m.content), 0);
    }
  }

  // ── tool execution ───────────────────────────────────────────────────────

  private async execToolCall(ctx: RunContext, call: ToolCallRequest): Promise<ToolExecution> {
    const started = Date.now();
    const toolId = newId("tool");
    const inputText = toolInputPreview(call.arguments);
    this.emitFeed({ kind: "tool-start", id: toolId, name: call.name, input: inputText });

    const quickFail = (code: string, message: string): ToolExecution => ({
      ok: false,
      tool: call.name,
      permission: null,
      decision: "unknown",
      output: "",
      error: { code, message },
      durationMs: Date.now() - started,
      changedFiles: [],
    });

    let exec: ToolExecution;
    if (call.parseError) {
      exec = quickFail("invalid_arguments", call.parseError);
    } else {
      const def = this.tools.get(call.name);
      // Checkpoint before the first state-changing action in build mode.
      const nonRead = def && def.permission !== "read";
      if (ctx.mode === "build" && nonRead && !ctx.checkpointId) {
        await this.ensureCheckpoint(ctx, "Before AI modifications");
      }
      const isTerminal = call.name === "run_command";
      const isVerify = call.name === "verify_project";
      this.timeline.push({
        taskId: ctx.taskId,
        type: "tool_started",
        status: "running",
        title: `Tool: ${call.name}`,
        detail: inputText,
        metadata: { tool: call.name, permission: def?.permission ?? null, inputPreview: inputText },
      });
      if (isTerminal) {
        this.timeline.push({
          taskId: ctx.taskId,
          type: "terminal_started",
          status: "running",
          title: `Terminal: ${String((call.arguments as Record<string, unknown> | null)?.command ?? "").slice(0, 140)}`,
          metadata: { tool: call.name, command: (call.arguments as Record<string, unknown> | null)?.command ?? null },
        });
      }
      if (isVerify) {
        this.timeline.push({ taskId: ctx.taskId, type: "verification_started", status: "running", title: "Verification requested by the agent" });
      }

      const outcome: ToolExecution = await this.tools.execute({
        name: call.name,
        args: call.arguments,
        mode: ctx.mode,
        policy: this.permissions,
        ctx: { taskId: ctx.taskId, chatId: ctx.chatId || undefined, signal: ctx.controller.signal, mode: ctx.mode },
        onApproval: (req) =>
          this.requestApproval(ctx, {
            tool: req.tool,
            permission: req.permission,
            summary: req.summary,
            inputPreview: req.inputPreview,
          }),
      });
      exec = outcome;
      await this.afterTool(ctx, call, outcome, isTerminal, isVerify);
    }

    if (!call.parseError) {
      // (afterTool handles timeline/usage for real executions; this runs for every executed call)
    } else {
      this.timeline.push({
        taskId: ctx.taskId,
        type: "tool_failed",
        status: "failed",
        title: `Tool rejected: ${call.name}`,
        detail: truncateChars(exec.error?.message ?? "", 200),
        metadata: { tool: call.name, code: "invalid_arguments" },
      });
      this.usage.recordTool(exec.durationMs, false);
    }

    const outPreview = truncateChars(
      exec.ok ? exec.output : (exec.output ? `${exec.output}\n${exec.error?.message ?? ""}` : (exec.error?.message ?? "Tool failed")),
      500,
    );
    this.emitFeed({
      kind: "tool-end",
      id: toolId,
      name: call.name,
      output: outPreview,
      ok: exec.ok,
      durationMs: exec.durationMs,
      ...(exec.changedFiles.length ? { files: exec.changedFiles } : {}),
    });
    this.notify();
    return exec;
  }

  private async afterTool(ctx: RunContext, call: ToolCallRequest, exec: ToolExecution, isTerminal: boolean, isVerify: boolean): Promise<void> {
    const def = this.tools.get(call.name);
    this.usage.recordTool(exec.durationMs, exec.ok);
    if (exec.ok) {
      ctx.toolsExecuted++;
    } else {
      ctx.toolsFailed++;
      this.timeline.push({
        taskId: ctx.taskId,
        type: "error",
        status: "failed",
        title: `Tool failed: ${call.name}`,
        detail: truncateChars(exec.error ? `${exec.error.code}: ${exec.error.message}` : exec.output, 240),
        metadata: { tool: call.name, code: exec.error?.code ?? "tool_failed" },
      });
    }
    this.timeline.push({
      taskId: ctx.taskId,
      type: exec.ok ? "tool_completed" : "tool_failed",
      status: exec.ok ? "done" : "failed",
      title: `${exec.ok ? "Completed" : "Failed"}: ${call.name}`,
      detail: `${exec.durationMs}ms${exec.error ? ` · ${exec.error.code}` : ""}`,
      metadata: { tool: call.name, durationMs: exec.durationMs, ok: exec.ok, changedFiles: exec.changedFiles, ...(exec.error ? { code: exec.error.code } : {}) },
    });

    // Evidence on the active plan step.
    if (exec.ok) {
      this.tasks.attachEvidence(ctx.taskId, call.name, `${call.name} ok${exec.changedFiles.length ? ` (${exec.changedFiles.join(", ")})` : ""}`);
    } else {
      this.tasks.attachEvidence(ctx.taskId, call.name, `${call.name} failed: ${exec.error?.code ?? "error"}`);
    }

    // File modifications.
    if (exec.changedFiles.length > 0) {
      this.tasks.recordModifiedFiles(ctx.taskId, exec.changedFiles);
      if (ctx.checkpointId) this.checkpoints.markModified(ctx.checkpointId, exec.changedFiles);
      for (const file of exec.changedFiles) {
        this.timeline.push({
          taskId: ctx.taskId,
          type: "file_modified",
          status: "done",
          title: `File ${call.name === "delete_file" ? "deleted" : "modified"}: ${file}`,
          detail: `via ${call.name}`,
          metadata: { path: file, tool: call.name, checkpointId: ctx.checkpointId ?? undefined },
        });
        this.context.recordTouched(file);
      }
      this.context.invalidate(exec.changedFiles, true);
    }

    // Terminal events.
    if (isTerminal && exec.command) {
      const cmd = exec.command;
      this.timeline.push({
        taskId: ctx.taskId,
        type: "terminal_completed",
        status: cmd.ok ? "done" : "failed",
        title: `Terminal exit ${cmd.exitCode ?? (cmd.timedOut ? "timeout" : "none")}`,
        detail: truncateChars(cmd.stderr.trim() || cmd.stdout.trim() || "(no output)", 240),
        metadata: { command: (exec.metadata?.command as string | undefined) ?? undefined, exitCode: cmd.exitCode, durationMs: cmd.durationMs, timedOut: cmd.timedOut },
      });
    }

    // Verification evidence.
    if (isVerify && exec.verification) {
      const report = exec.verification;
      ctx.verifiedSeq = ctx.changeSeq;
      ctx.lastVerification = report;
      this.tasks.addVerification(ctx.taskId, `${report.ok ? "PASS" : report.noChecksConfigured ? "NO CHECKS" : "FAIL"}: ${report.summary}`);
      this.timeline.push({
        taskId: ctx.taskId,
        type: "verification_completed",
        status: report.ok ? "done" : "failed",
        title: report.ok ? (report.ran ? "Verification passed" : "No project checks configured") : "Verification failed",
        detail: report.summary,
        metadata: { ran: report.ran, checks: report.checks.map((c) => ({ name: c.name, status: c.status, exitCode: c.exitCode })) },
      });
      for (const check of report.checks) {
        if (check.kind === "test") {
          this.timeline.push({
            taskId: ctx.taskId,
            type: "test_completed",
            status: check.status === "passed" ? "done" : "failed",
            title: `Tests ${check.status}`,
            detail: check.command ?? "",
            metadata: { kind: check.kind, exitCode: check.exitCode, durationMs: check.durationMs },
          });
        }
      }
    }

    // Sequence accounting for verification gating.
    if (def && def.permission !== "read" && call.name !== "verify_project") {
      const changedFiles = exec.changedFiles.length > 0;
      const commandOk = Boolean(exec.command && exec.command.ok);
      if (changedFiles || (commandOk && exec.ok)) {
        ctx.changeSeq++;
        if (commandOk && exec.ok) ctx.lastCommandOkSeq = ctx.changeSeq;
      }
    }
    if (call.name === "write_file" || call.name === "edit_file") {
      // A successful edit completes implementation step; s3 becomes in progress.
      const task = this.tasks.get(ctx.taskId);
      const s2 = task?.plan.find((p) => p.id === "s2");
      if (s2 && s2.status !== "completed" && ctx.changeSeq > 0) {
        this.tasks.updateStep(ctx.taskId, "s2", { status: "completed", evidence: `Modified: ${task?.modifiedFiles.slice(0, 6).join(", ")}` });
        this.tasks.updateStep(ctx.taskId, "s3", { status: "in_progress" });
      }
    }

    // Agent-proposed memory is stored as *proposed* until the user verifies it.
    if (exec.memoryProposal) {
      try {
        const kind = MEMORY_KINDS.includes(exec.memoryProposal.kind as MemoryKind) ? (exec.memoryProposal.kind as MemoryKind) : "status";
        this.memory.propose(exec.memoryProposal.text, kind, exec.memoryProposal.tags ?? []);
      } catch {
        /* memory full or invalid — non-fatal */
      }
    }
  }

  // ── finishing ────────────────────────────────────────────────────────────

  private async finishCancelled(ctx: RunContext): Promise<EngineRunResult> {
    this.tasks.setStatus(ctx.taskId, "cancelled", { summary: "Cancelled by user", completedAt: Date.now() });
    this.timeline.push({
      taskId: ctx.taskId,
      type: "task_cancelled",
      status: "info",
      title: "Task cancelled",
      detail: ctx.checkpointId ? "A checkpoint is available for rollback" : undefined,
      metadata: { checkpointId: ctx.checkpointId ?? undefined, modifiedFiles: this.tasks.get(ctx.taskId)?.modifiedFiles ?? [] },
    });
    return await this.completeFinish(ctx, "cancelled", { text: ctx.partialText, verification: this.verificationFlag(ctx) });
  }

  private async finish(
    ctx: RunContext,
    status: TaskStatus,
    opts: { summary?: string; error?: string; text?: string; verification: boolean | null },
  ): Promise<EngineRunResult> {
    const current = this.tasks.get(ctx.taskId);
    if (!current || current.status === "cancelled" || current.status === "completed" || current.status === "failed" || current.status === "unverified") {
      return {
        ok: current?.status === "completed",
        taskId: ctx.taskId,
        status: current?.status ?? status,
        text: opts.text ?? ctx.partialText,
        ...(current?.error ? { error: current.error } : opts.error ? { error: opts.error } : {}),
        verification: opts.verification,
      };
    }
    this.tasks.setStatus(ctx.taskId, status, {
      ...(opts.summary !== undefined ? { summary: opts.summary } : {}),
      ...(opts.error !== undefined ? { error: opts.error } : {}),
      ...(status === "completed" || status === "failed" || status === "unverified" || status === "cancelled" ? { completedAt: Date.now() } : {}),
    });
    const outcome = await this.completeFinish(ctx, status, opts);
    return outcome;
  }

  private async completeFinish(
    ctx: RunContext,
    status: TaskStatus,
    opts: { text?: string; error?: string; verification: boolean | null },
  ): Promise<EngineRunResult> {
    const task = this.tasks.get(ctx.taskId);
    if (status === "completed") this.usage.recordTask("completed");
    else if (status === "failed") this.usage.recordTask("failed");
    const ok = status === "completed";
    if (status === "completed") {
      this.timeline.push({
        taskId: ctx.taskId,
        type: "task_completed",
        status: "done",
        title: "Task completed",
        detail: task?.summary ?? "",
        metadata: { modifiedFiles: task?.modifiedFiles ?? [], verification: opts.verification, checkpointId: task?.checkpointId ?? undefined },
      });
    } else if (status === "failed") {
      this.timeline.push({
        taskId: ctx.taskId,
        type: "task_failed",
        status: "failed",
        title: "Task failed",
        detail: truncateChars(opts.error ?? task?.error ?? "Unknown failure", 260),
        metadata: { modifiedFiles: task?.modifiedFiles ?? [], verification: opts.verification, checkpointId: task?.checkpointId ?? undefined },
      });
    } else if (status === "unverified") {
      this.timeline.push({
        taskId: ctx.taskId,
        type: "task_completed",
        status: "info",
        title: "Task finished unverified",
        detail: task?.summary ?? "Changes were not verified",
        metadata: { verified: false, modifiedFiles: task?.modifiedFiles ?? [], checkpointId: task?.checkpointId ?? undefined },
      });
    }
    const result: EngineRunResult = {
      ok,
      taskId: ctx.taskId,
      status,
      text: opts.text ?? ctx.partialText,
      ...(opts.error ? { error: opts.error } : task?.error ? { error: task.error } : {}),
      verification: opts.verification,
    };
    this.notify();
    this.persist();
    try {
      this.callbacks.onFinished?.(result);
    } catch {
      /* ignore listener errors */
    }
    return result;
  }
}

export type { ModelProvider, ToolHost, ReadFileResult, SearchMatch };
