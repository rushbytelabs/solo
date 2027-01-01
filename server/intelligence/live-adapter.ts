/**
 * SOLO — live intelligence adapter.
 *
 * Keeps the existing opencode runtime transport in `live.ts` untouched and
 * layers the intelligence runtime on top of it:
 *  - the pinned SOLO-1 model is registered as a RuntimeProvider (status,
 *    auth, capabilities — no secrets)
 *  - tasks, timeline, checkpoints, approvals, policy, usage, memory and
 *    attachments live in the IntelligenceEngine
 *  - the live bridge reports what actually happened (tool calls, file edits,
 *    verification-looking commands, final text) and the engine applies
 *    evidence gating before a task can complete
 *
 * All intelligence state persists under `<workspace>/.solo/intelligence/`.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  MODEL,
  type CommandResult,
} from "../../shared/protocol.ts";
import type {
  AgentMode,
  AgentTask,
  AttachmentInput,
  AttachmentSummary,
  CheckpointMeta,
  CheckpointRollbackResult,
  ContextPreview,
  IntelligenceState,
  MemoryEntry,
  MemoryKind,
  MemorySnapshot,
  PermissionClass,
  TimelineEvent,
} from "../../shared/intelligence.ts";
import { MODES, MEMORY_KINDS, policyForMode } from "../../shared/intelligence.ts";
import { AttachmentManager } from "./attachments.ts";
import {
  CheckpointCoordinator,
  type Agent2SnapshotService,
  type CheckpointHost,
} from "./checkpoints.ts";
import { handleIntelCommand, planToText, type IntelCommandHost } from "./commands.ts";
import { ContextEngine } from "./context.ts";
import { IntelligenceEngine } from "./engine.ts";
import { RealToolHost } from "./hosts.ts";
import { newId } from "./ids.ts";
import { MemoryStore } from "./memory.ts";
import { MODES as MODE_DESCRIPTORS } from "../../shared/intelligence.ts";
import { MODE_INSTRUCTIONS, PLAN_MARKER_OPEN, parseModelPlan, planModeSuffix } from "./prompts.ts";
import { ProviderRegistry, RuntimeProvider, capabilityCard, redactSecrets } from "./providers.ts";
import type { ToolHost } from "./tools.ts";
import { truncateChars } from "./text.ts";

export interface RuntimeHealthSnapshot {
  ok: boolean;
  latencyMs?: number | null;
  message?: string;
  endpoint?: string;
}

export interface LiveIntelHost {
  workspaceDir: string;
  /** Push a full intelligence snapshot (mode, tasks, timeline, approvals, usage, memory...). */
  publish: (state: IntelligenceState) => void;
  /** Push one timeline event synchronously. */
  publishTimeline?: (event: TimelineEvent) => void;
  /** Health probe for the opencode runtime. */
  runtimeHealth?: () => Promise<RuntimeHealthSnapshot>;
  /** Agent 2 workspace snapshot service when available. */
  agent2?: Agent2SnapshotService | null;
  /** Override tool host (tests). */
  host?: ToolHost;
  /** Tests only. */
  autoApprove?: boolean;
}

export interface LiveRunInfo {
  taskId: string | null;
  chatId: string;
  prompt: string;
  mode: AgentMode;
  startedAt: number;
  /** true when the prompt carries the full directive (first message of a session). */
  directive: boolean;
}

export interface PermissionClassification {
  permission: PermissionClass;
  tool: string;
  summary: string;
}

const PERMISSION_ACTION_RE: Array<{ re: RegExp; permission: PermissionClass; tool: string }> = [
  { re: /\bgit\s+(push|reset|rebase|merge|commit|checkout|clean|cherry-pick|tag)\b/i, permission: "git", tool: "git" },
  { re: /\b(rm|rmdir|del|delete|unlink|erase)\b|remove (file|folder|directory)/i, permission: "destructive", tool: "delete" },
  { re: /\b(write|edit|patch|create|mkdir|rename|move|overwrite|modify)\b|apply_patch|file.*edit/i, permission: "write", tool: "write_file" },
  { re: /\b(bash|shell|exec|command|terminal|run)\b/i, permission: "execute", tool: "run_command" },
  { re: /\b(read|list|glob|grep|search|view|open)\b/i, permission: "read", tool: "read_file" },
];

/** Best-effort classification of a runtime permission prompt action string. */
export function classifyRuntimeAction(action: string, resources: unknown = []): PermissionClassification {
  const text = `${action} ${Array.isArray(resources) ? resources.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join(" ") : String(resources ?? "")}`.trim();
  for (const entry of PERMISSION_ACTION_RE) {
    if (entry.re.test(text)) {
      return { permission: entry.permission, tool: entry.tool, summary: truncateChars(redactSecrets(text) || action || "restricted action", 200) };
    }
  }
  // Unknown external actions are treated as destructive so they always ask.
  return { permission: "destructive", tool: "external", summary: truncateChars(redactSecrets(text) || action || "restricted action", 200) };
}

function safeJoin(root: string, rel: string): string | null {
  const clean = rel.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!clean || clean.startsWith("/") || /^[A-Za-z]:/.test(clean)) return null;
  const abs = path.resolve(root, clean);
  const base = path.resolve(root);
  if (abs !== base && !abs.startsWith(base + path.sep)) return null;
  return abs;
}

export class LiveIntelligence {
  readonly engine: IntelligenceEngine;
  readonly registry: ProviderRegistry;
  readonly memory: MemoryStore;
  readonly checkpoints: CheckpointCoordinator;
  readonly attachments: AttachmentManager;
  readonly context: ContextEngine;
  readonly runtimeProvider: RuntimeProvider;

  private readonly workspaceDir: string;
  private readonly stateFile: string;
  private readonly host0: LiveIntelHost;
  private pushTimer: ReturnType<typeof setTimeout> | null = null;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private run: LiveRunInfo | null = null;
  private pendingBegin: Promise<string | null> | null = null;
  private finishQueue: Promise<unknown> = Promise.resolve();
  private currentSuffix = "";
  private disposed = false;

  constructor(host: LiveIntelHost) {
    this.host0 = host;
    this.workspaceDir = path.resolve(host.workspaceDir);
    const intelDir = path.join(this.workspaceDir, ".solo", "intelligence");
    try {
      mkdirSync(intelDir, { recursive: true });
    } catch {
      /* read-only workspace: state just stays in memory */
    }
    this.stateFile = path.join(intelDir, "state.json");

    const memory = new MemoryStore({
      file: path.join(intelDir, "memory.json"),
      onChange: () => this.schedulePush(),
    });
    this.memory = memory;

    const registry = new ProviderRegistry();
    this.registry = registry;
    const card = capabilityCard({
      id: MODEL.id,
      providerID: MODEL.providerID,
      name: MODEL.name,
      variant: MODEL.variant,
      capabilities: { streaming: true, toolCalling: true, reasoning: true, vision: false, attachments: true },
      capabilitySource: "declared",
      available: false,
    });
    const runtimeProvider = new RuntimeProvider({
      id: MODEL.providerID,
      name: "SOLO runtime",
      model: card,
      transport: {
        health: async () => {
          if (!this.host0.runtimeHealth) return { ok: false, latencyMs: null, message: "Runtime not connected" };
          try {
            const res = await this.host0.runtimeHealth();
            return {
              ok: res.ok,
              latencyMs: res.latencyMs ?? null,
              ...(res.message ? { message: redactSecrets(String(res.message)) } : {}),
              ...(res.endpoint ? { endpoint: redactSecrets(String(res.endpoint)) } : {}),
            };
          } catch (err) {
            return { ok: false, latencyMs: null, message: redactSecrets(err instanceof Error ? err.message : String(err)) };
          }
        },
      },
    });
    this.runtimeProvider = runtimeProvider;
    registry.register(runtimeProvider);

    const root = this.workspaceDir;
    const toolHost: ToolHost =
      host.host ??
      new RealToolHost({
        root,
        memory: () =>
          memory
            .snapshot()
            .entries.filter((e) => e.status === "verified")
            .map((e) => ({ kind: e.kind, text: e.text })),
      });

    const context = new ContextEngine({
      fs: {
        walk: async () => {
          const listed = await toolHost.listFiles({ max: 4000 });
          return listed.files;
        },
        read: async (rel) => {
          const abs = safeJoin(root, rel);
          if (!abs || !existsSync(abs)) return null;
          try {
            const st = statSync(abs);
            if (!st.isFile() || st.size > 512 * 1024) return null;
            const text = await readFile(abs, "utf8");
            return text.includes("\u0000") ? null : text;
          } catch {
            return null;
          }
        },
        stat: async (rel) => {
          const abs = safeJoin(root, rel);
          if (!abs) return null;
          try {
            const st = statSync(abs);
            return { mtimeMs: st.mtimeMs, size: st.size };
          } catch {
            return null;
          }
        },
      },
      extraInstructions: ["AGENTS.md", "CLAUDE.md"],
    });
    this.context = context;

    const attachments = new AttachmentManager({
      stat: async (rel) => {
        const abs = safeJoin(root, rel);
        if (!abs) return null;
        try {
          const st = statSync(abs);
          return { size: st.size, dir: st.isDirectory() };
        } catch {
          return null;
        }
      },
      readText: async (rel, maxBytes) => {
        const abs = safeJoin(root, rel);
        if (!abs) return null;
        try {
          const st = statSync(abs);
          if (!st.isFile()) return null;
          const limit = Math.min(maxBytes ?? 128_000, 512 * 1024);
          const buf = await readFile(abs);
          const slice = buf.length > limit ? buf.subarray(0, limit) : buf;
          if (slice.includes(0)) return null;
          return { text: slice.toString("utf8"), truncated: buf.length > limit };
        } catch {
          return null;
        }
      },
      listFiles: async (dir) => {
        const listed = await toolHost.listFiles({ max: 1000, ...(dir ? { prefix: dir } : {}) });
        return listed.files.filter((f) => !dir || f.startsWith(`${dir.replace(/\/+$/, "")}/`));
      },
    });
    this.attachments = attachments;

    // Snapshots belong to Agent 2: use its service when provided, otherwise a
    // local fallback under `.solo/checkpoints`.
    const checkpointHost: CheckpointHost = {
      listFiles: async () => (await toolHost.listFiles({ max: 2000 })).files,
      readFile: async (rel) => (await toolHost.readFile(rel))?.content ?? null,
      writeFile: async (rel, content) => {
        await toolHost.writeFile(rel, content);
      },
      deleteFile: async (rel) => {
        await toolHost.deleteFile(rel);
      },
    };
    const checkpoints = new CheckpointCoordinator({
      host: checkpointHost,
      virtual: false,
      ...(host.agent2
        ? { agent2: host.agent2 }
        : { fallbackDir: path.join(this.workspaceDir, ".solo", "checkpoints") }),
    });
    this.checkpoints = checkpoints;

    this.engine = new IntelligenceEngine({
      mode: "build",
      registry,
      host: toolHost,
      context,
      memory,
      attachments,
      checkpoints,
      workspaceOnly: true,
      ...(host.autoApprove !== undefined ? { autoApprove: host.autoApprove } : {}),
      callbacks: {
        onIntelChange: () => this.schedulePush(),
        onTimeline: (event) => {
          try {
            this.host0.publishTimeline?.(event);
          } catch {
            /* ignore */
          }
        },
        onPersist: () => this.schedulePersist(),
      },
    });
    this.loadPersisted();
  }

  // ── persistence ──────────────────────────────────────────────────────────

  private loadPersisted(): void {
    if (!existsSync(this.stateFile)) return;
    try {
      const raw = JSON.parse(readFileSync(this.stateFile, "utf8")) as { engine?: unknown; memory?: unknown };
      if (raw.memory) this.memory.hydrate(raw.memory);
      if (raw.engine) this.engine.hydrate(raw.engine);
    } catch {
      /* corrupt file → start fresh; next write replaces it */
    }
  }

  schedulePersist(): void {
    if (this.disposed || this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.persistNow();
    }, 250);
  }

  persistNow(): void {
    if (this.disposed) return;
    try {
      mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const payload = {
        version: 1,
        savedAt: Date.now(),
        engine: this.engine.persistState(),
        memory: this.memory.snapshot(),
      };
      const tmp = `${this.stateFile}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(payload), "utf8");
      renameSync(tmp, this.stateFile);
    } catch {
      /* persistence is best-effort and must never break a run */
    }
  }

  dispose(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (this.pushTimer) {
      clearTimeout(this.pushTimer);
      this.pushTimer = null;
    }
    this.persistNow();
    this.disposed = true;
  }

  // ── publishing ───────────────────────────────────────────────────────────

  schedulePush(): void {
    if (this.disposed || this.pushTimer) return;
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null;
      this.pushNow();
    }, 25);
  }

  pushNow(): void {
    if (this.disposed) return;
    try {
      this.host0.publish(this.engine.view());
    } catch {
      /* ignore subscriber errors */
    }
  }

  view(): IntelligenceState {
    return this.engine.view();
  }

  // ── providers ────────────────────────────────────────────────────────────

  async refreshProviders(): Promise<void> {
    try {
      await this.registry.refresh(MODEL.providerID);
    } catch {
      /* provider stays unavailable */
    }
    this.schedulePush();
  }

  /** Mark the runtime unreachable without probing. */
  markRuntimeOffline(reason?: string): void {
    const msg = reason ? redactSecrets(reason) : "Runtime unavailable";
    this.runtimeProvider.setStatus(false, msg);
    this.schedulePush();
  }

  // ── runs ─────────────────────────────────────────────────────────────────

  activeRun(): LiveRunInfo | null {
    return this.run;
  }

  activeTaskId(): string | null {
    return this.run?.taskId ?? this.engine.activeExternalTaskId();
  }

  currentMode(): AgentMode {
    return this.engine.currentMode();
  }

  /** Mode + verified-memory directive block (without chat attachments). */
  private buildBaseDirective(mode: AgentMode, includeMode = true): string {
    const lines: string[] = [];
    const name = MODES[mode].name;
    if (includeMode) {
      lines.push(`[SOLO MODE: ${name.toUpperCase()}]`);
      lines.push(MODE_INSTRUCTIONS[mode]);
      if (mode === "plan") lines.push(planModeSuffix());
    }
    const memoryText = this.memory.renderForPrompt(500);
    if (memoryText) {
      lines.push("", "[SOLO project memory — verified facts]", memoryText);
    }
    return lines.join("\n");
  }

  private renderAttachmentBlock(activeChat: string, prompt: string): string {
    const atts = this.attachments.forContext(activeChat, prompt, 3000);
    if (atts.length === 0) return "";
    const lines: string[] = ["[SOLO attached context]"];
    for (const a of atts) {
      const body = truncateChars(String(a.content ?? ""), 2500);
      const origin = a.path && a.path !== a.name ? ` · ${a.path}` : "";
      lines.push(`--- attachment: ${a.name ?? a.kind} (${a.kind}${origin}) ---`, body);
    }
    return lines.join("\n");
  }

  /** Snapshot of the mode's directive block for embedding in a live prompt. */
  buildDirective(prompt: string, mode: AgentMode = this.engine.currentMode(), opts: { includeMode?: boolean } = {}): string {
    const parts = [this.buildBaseDirective(mode, opts.includeMode !== false)];
    const activeChat = this.engine.getActiveChat();
    if (activeChat) parts.push(this.renderAttachmentBlock(activeChat, prompt));
    return parts.filter(Boolean).join("\n\n");
  }

  /**
   * Directive for one outgoing prompt: mode + memory + whatever is still
   * queued in the active chat's attachment tray. Non-destructive — the queue
   * is only cleared by commitDelivered() after the runtime accepts the prompt,
   * so failed/parked/replayed sends still carry their files.
   */
  composeDirective(prompt: string): string {
    const activeChat = this.engine.getActiveChat();
    const attach = activeChat ? this.renderAttachmentBlock(activeChat, prompt) : "";
    return [this.currentSuffix, attach].filter(Boolean).join("\n\n");
  }

  /** Queued attachments for a chat (defaults to the active chat). */
  pendingAttachments(chatId?: string): AttachmentSummary[] {
    const id = chatId ?? this.engine.getActiveChat();
    return id ? this.attachments.list(id) : [];
  }

  /** Consume the attachment queue once a prompt has been accepted by the runtime. */
  commitDelivered(chatId: string, prompt: string): void {
    const id = chatId || this.engine.getActiveChat();
    if (!id) return;
    const { sent } = this.engine.takeAttachments(id, prompt, 3000);
    if (sent.length > 0) this.pushNow();
  }

  /** Wrap a user prompt for the runtime with the current mode directive + verified memory. */
  wrapPrompt(text: string, followup: boolean): string {
    const directive = this.composeDirective(text);
    if (!directive) return text;
    return followup ? `${directive}\n\n${text}` : `${directive}\n\n[SOLO user request]\n${text}`;
  }

  /**
   * Mark the start of an external run. Creates the task and (build mode) a
   * workspace checkpoint before any modification happens. Safe to call only
   * once per run; awaited through `ready()`.
   */
  /** Serialize task begin/finish so a fast stop→start can never finish the wrong task. */
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.finishQueue.then(fn, fn);
    this.finishQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  beginRun(input: { prompt: string; chatId: string; includeMode?: boolean; directive?: boolean }): void {
    const mode = this.engine.currentMode();
    this.currentSuffix = this.buildBaseDirective(mode, input.includeMode !== false);
    const run: LiveRunInfo = {
      taskId: null,
      chatId: input.chatId,
      prompt: input.prompt,
      mode,
      startedAt: Date.now(),
      directive: input.directive !== false,
    };
    this.run = run;
    const started = this.serialize(async () => {
      const res = await this.engine.beginExternalTask({ prompt: input.prompt, chatId: input.chatId });
      run.taskId = res?.taskId ?? null;
      return run.taskId;
    });
    this.pendingBegin = started.catch(() => null);
    void started.catch(() => null);
  }

  async ready(): Promise<void> {
    if (this.pendingBegin) {
      try {
        await this.pendingBegin;
      } catch {
        /* ignore */
      }
    }
  }

  /** Called when the live bridge knows the chat id (e.g. after switch). */
  syncActiveChat(chatId: string): void {
    this.engine.setActiveChat(chatId);
  }

  isBusyExternal(): boolean {
    const active = this.engine.activeExternalTaskId();
    return active !== null;
  }

  /** Record a tool call reported by the runtime event stream. */
  noteTool(input: { name: string; ok: boolean; inputPreview?: string; outputPreview?: string; files?: string[]; callId?: string; durationMs?: number }): void {
    const taskId = this.activeTaskId();
    this.engine.noteExternalTool(taskId, input);
    if (input.ok && input.files && input.files.length > 0) {
      this.engine.noteExternalFile(taskId, input.files, input.name);
    }
    this.schedulePush();
  }

  /** Record files the runtime changed (often discovered from workspace diffs). */
  noteFiles(files: string[], toolName = "edit"): void {
    const taskId = this.activeTaskId();
    const changed = this.engine.noteExternalFile(taskId, files, toolName);
    if (changed.length > 0) this.schedulePush();
  }

  /** Record a terminal command executed by the runtime. */
  noteCommand(input: { command: string; ok: boolean; exitCode?: number | null; output?: string; durationMs?: number }): void {
    const taskId = this.activeTaskId();
    this.engine.noteExternalCommand(taskId, input);
    this.schedulePush();
  }

  /** Record the assistant's final text for the run (used for plans). */
  noteFinalText(text: string): void {
    if (!this.run) return;
    if (this.run.mode === "plan") {
      const parsed = parseModelPlan(text);
      if (parsed.cleanText && !text.includes(PLAN_MARKER_OPEN)) {
        // Keep the raw text too; noteExternalPlan handles numbered fallback.
      }
      const taskId = this.run.taskId;
      if (taskId) this.engine.noteExternalPlan(taskId, text);
    }
  }

  /** Record a usage delta measured from the runtime's cumulative counters. */
  noteUsage(input: { inputTokens: number; outputTokens: number; reasoningTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; durationMs?: number; ttftMs?: number | null; costUsd?: number }): void {
    this.engine.recordExternalUsage(input);
    this.schedulePush();
  }

  /**
   * Finish the current external run and apply evidence gating. `status`
   * defaults to "completed" (what the runtime's completion message implies);
   * the engine downgrades it to `unverified`/`failed` when the evidence does
   * not back it up.
   */
  async completeRun(input: {
    status?: "completed" | "failed" | "cancelled" | "interrupted";
    summary?: string;
    error?: string;
    text?: string;
  } = {}): Promise<{ status: string; verification: boolean | null; reason: string }> {
    // Capture the run synchronously; a new run may begin before this finishes.
    const run = this.run;
    const begin = this.pendingBegin;
    if (run) {
      this.run = null;
      this.currentSuffix = "";
    }
    return this.serialize(async () => {
      try {
        await begin;
      } catch {
        /* ignore */
      }
      const text = input.text ?? "";
      const payload = {
        status: input.status ?? "completed",
        ...(input.summary ? { summary: input.summary } : {}),
        ...(input.error ? { error: input.error } : {}),
        ...(text ? { text } : {}),
      } as const;
      if (!run) {
        // A task might exist without a run (e.g. interrupted boot state).
        const orphan = this.engine.activeExternalTaskId();
        if (!orphan) return { status: input.status ?? "failed", verification: null, reason: "no active run" };
        const res = this.engine.finishExternalTask(orphan, { ...payload, status: input.status ?? "failed" });
        this.schedulePush();
        return res;
      }
      const taskId = run.taskId ?? (await begin) ?? null;
      const res = this.engine.finishExternalTask(taskId, payload);
      this.schedulePush();
      return res;
    });
  }

  // ── policy / approvals ───────────────────────────────────────────────────

  /** Decide how to answer a runtime permission request under the current policy. */
  permissionDecision(action: string, resources?: unknown): { decision: "allow" | "ask" | "deny"; permission: PermissionClass; tool: string; summary: string } {
    const cls = classifyRuntimeAction(action, resources);
    const mode = this.engine.currentMode();
    const modeDesc = MODE_DESCRIPTORS[mode];
    let decision = this.engine.permissionDecision(cls.permission);
    // Modes that may not modify the workspace can never be granted mutation rights.
    if (!modeDesc.canModify && cls.permission !== "read") decision = "deny";
    return { decision, ...cls };
  }

  /** Raise an approval request and wait for the user's answer (bounded by the engine's timeout). */
  async askPermission(input: { tool: string; permission: PermissionClass; summary: string; inputPreview?: string }): Promise<boolean> {
    const outcome = await this.engine.askExternalApproval({
      taskId: this.activeTaskId(),
      tool: input.tool,
      permission: input.permission,
      summary: input.summary,
      inputPreview: input.inputPreview ?? "",
    });
    return outcome.approved;
  }

  // ── commands ─────────────────────────────────────────────────────────────

  commandHost(overrides: Partial<IntelCommandHost> = {}): IntelCommandHost {
    return {
      engine: this.engine,
      activeChatId: () => this.engine.getActiveChat(),
      pushState: () => this.pushNow(),
      ...overrides,
    };
  }

  async handleCommand(cmd: Parameters<typeof handleIntelCommand>[0], overrides: Partial<IntelCommandHost> = {}): Promise<CommandResult | null> {
    return handleIntelCommand(cmd, this.commandHost(overrides));
  }

  // ── direct helpers for HTTP endpoints ────────────────────────────────────

  memorySnapshot(): MemorySnapshot {
    return this.memory.snapshot();
  }

  addMemory(input: { kind?: string; text?: string; tags?: string[] }): MemoryEntry {
    const kind = MEMORY_KINDS.includes(input.kind as MemoryKind) ? (input.kind as MemoryKind) : "status";
    const entry = this.memory.add({ kind, text: String(input.text ?? ""), ...(input.tags ? { tags: input.tags } : {}) }, "user");
    this.pushNow();
    return entry;
  }

  async contextPreview(query: string, opts: { budgetTokens?: number; chatId?: string } = {}): Promise<ContextPreview> {
    const chatId = opts.chatId ?? this.engine.getActiveChat();
    return this.engine.contextPreview(query, {
      ...(opts.budgetTokens !== undefined ? { budgetTokens: opts.budgetTokens } : {}),
      ...(chatId ? { chatId } : {}),
    });
  }

  async attach(chatId: string, input: AttachmentInput): Promise<AttachmentSummary> {
    const summary = await this.attachments.add(chatId, input);
    this.pushNow();
    return summary;
  }

  async rollback(input: { checkpointId?: string; taskId?: string; files?: string[] }): Promise<{ ok: boolean; error?: string; result?: CheckpointRollbackResult; checkpointId?: string }> {
    const res = await this.engine.rollback(input);
    this.pushNow();
    return res;
  }

  checkpointsList(): CheckpointMeta[] {
    return this.checkpoints.list();
  }

  /** Start implementing an approved plan in build mode (if nothing else runs). */
  async implementPlan(task: AgentTask): Promise<CommandResult> {
    if (this.run) return { ok: false, error: "A task is already running — wait for it or cancel it first" };
    if (!task || task.mode !== "plan" || task.plan.length === 0) return { ok: false, error: "No completed plan is available to implement" };
    const switched = this.engine.setMode("build");
    if (!switched.ok) return { ok: false, error: switched.error };
    const prompt = planToText(task);
    this.engine.tasks.addEvidence(task.id, "Plan authorized for implementation");
    this.engine.timeline.push({
      taskId: task.id,
      type: "status",
      status: "info",
      title: "Plan authorized for implementation",
      detail: "Switched to Build mode",
    });
    this.pushNow();
    return { ok: true, __implementPrompt: prompt } as CommandResult & { __implementPrompt?: string };
  }
}

/** Read back the synthetic implementation prompt attached by `implementPlan`. */
export function takeImplementPrompt(res: CommandResult): string | null {
  const p = (res as CommandResult & { __implementPrompt?: string }).__implementPrompt;
  return typeof p === "string" ? p : null;
}

export { policyForMode, newId };
