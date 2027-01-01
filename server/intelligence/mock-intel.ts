/**
 * SOLO — offline mock intelligence adapter.
 *
 * Gives the mock service the same intelligence surface as the live bridge:
 * four modes, permissions, approvals, checkpoint + rollback, memory, context
 * preview, attachments, usage, task timeline and provider status — all backed
 * by in-memory state and the virtual workspace, with no network and no disk
 * writes. Only the scripted run in `mock.ts` drives the task lifecycle; this
 * adapter records its evidence and applies the same completion gating.
 */
import { MODEL } from "../../shared/protocol.ts";
import type {
  AttachmentSummary,
  IntelligenceState,
  TimelineEvent,
} from "../../shared/intelligence.ts";
import type { AttachmentManager } from "./attachments.ts";
import { AttachmentManager as AttachmentManagerImpl } from "./attachments.ts";
import type { CheckpointCoordinator, CheckpointHost } from "./checkpoints.ts";
import { CheckpointCoordinator as CheckpointCoordinatorImpl } from "./checkpoints.ts";
import type { IntelCommandHost } from "./commands.ts";
import { handleIntelCommand } from "./commands.ts";
import { ContextEngine } from "./context.ts";
import type { IntelligenceEngine } from "./engine.ts";
import { IntelligenceEngine as IntelligenceEngineImpl } from "./engine.ts";
import { MemoryStore } from "./memory.ts";
import { handleIntelOp, type IntelOpHost, type IntelOpResult } from "./ops.ts";
import { MockProvider, ProviderRegistry, capabilityCard } from "./providers.ts";
import type { ToolHost } from "./tools.ts";

export interface MockIntelOptions {
  workspaceDir: string;
  host: ToolHost;
  checkpointHost: CheckpointHost;
  onChange?: () => void;
  onTimeline?: (event: TimelineEvent) => void;
}

export class MockIntelligence implements IntelOpHost {
  readonly engine: IntelligenceEngine;
  readonly registry: ProviderRegistry;
  readonly memory: MemoryStore;
  readonly checkpoints: CheckpointCoordinator;
  readonly attachments: AttachmentManager;
  readonly context: ContextEngine;

  private readonly onChange: () => void;
  private pushTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(opts: MockIntelOptions) {
    this.onChange = opts.onChange ?? (() => {});
    const registry = new ProviderRegistry();
    this.registry = registry;
    const model = capabilityCard({
      id: MODEL.id,
      providerID: MODEL.providerID,
      name: MODEL.name,
      variant: MODEL.variant,
      capabilities: { streaming: true, toolCalling: true, reasoning: true, vision: false, attachments: true },
      capabilitySource: "declared",
      available: true,
    });
    const mock = new MockProvider({ id: MODEL.providerID, name: "SOLO mock runtime", model });
    registry.register(mock);
    // Stamp the connection cache so the provider card reads "connected" immediately.
    void mock.connection();

    this.memory = new MemoryStore({ onChange: () => this.schedulePush() });

    this.checkpoints = new CheckpointCoordinatorImpl({
      host: opts.checkpointHost,
      virtual: true,
      onChange: () => this.schedulePush(),
    });

    const host = opts.host;
    const readText = async (rel: string, maxBytes?: number): Promise<{ text: string; truncated: boolean } | null> => {
      const res = await host.readFile(rel).catch(() => null);
      if (!res) return null;
      const limit = maxBytes ?? 128_000;
      const text = res.content ?? "";
      return { text: text.length > limit ? text.slice(0, limit) : text, truncated: text.length > limit };
    };

    this.context = new ContextEngine({
      fs: {
        walk: async () => (await host.listFiles({ max: 4000 })).files,
        read: async (rel) => readText(rel).then((r) => r?.text ?? null),
        stat: async (rel) => {
          const res = await host.readFile(rel).catch(() => null);
          if (!res) return null;
          return { mtimeMs: 0, size: Buffer.byteLength(res.content ?? "", "utf8") };
        },
        gitChanged: async () => [],
      },
      extraInstructions: ["AGENTS.md", "CLAUDE.md"],
    });

    this.attachments = new AttachmentManagerImpl({
      stat: async (rel) => {
        const res = await host.readFile(rel).catch(() => null);
        if (!res) return null;
        return { size: Buffer.byteLength(res.content ?? "", "utf8"), dir: false };
      },
      readText,
      listFiles: async (dir) => {
        const listed = await host.listFiles({ max: 1000, ...(dir ? { prefix: dir } : {}) });
        return dir ? listed.files.filter((f) => f.startsWith(`${dir.replace(/\/+$/, "")}/`)) : listed.files;
      },
    });

    this.engine = new IntelligenceEngineImpl({
      mode: "build",
      registry,
      host,
      context: this.context,
      memory: this.memory,
      attachments: this.attachments,
      checkpoints: this.checkpoints,
      workspaceOnly: true,
      approvalTimeoutMs: 180_000,
      callbacks: {
        onIntelChange: () => this.schedulePush(),
        onTimeline: (event) => {
          try {
            opts.onTimeline?.(event);
          } catch {
            /* subscriber errors never break the engine */
          }
        },
      },
    });
  }

  // ── publishing ───────────────────────────────────────────────────────────

  private schedulePush(): void {
    if (this.disposed || this.pushTimer) return;
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null;
      this.pushNow();
    }, 25);
  }

  pushNow(): void {
    if (this.disposed) return;
    try {
      this.onChange();
    } catch {
      /* ignore subscriber errors */
    }
  }

  view(): IntelligenceState {
    return this.engine.view();
  }

  dispose(): void {
    if (this.pushTimer) {
      clearTimeout(this.pushTimer);
      this.pushTimer = null;
    }
    this.disposed = true;
  }

  setActiveChat(chatId: string): void {
    this.engine.setActiveChat(chatId);
  }

  handleCommand(cmd: Parameters<typeof handleIntelCommand>[0], overrides: Partial<IntelCommandHost> = {}) {
    return handleIntelCommand(cmd, {
      engine: this.engine,
      activeChatId: () => this.engine.getActiveChat(),
      pushState: () => this.pushNow(),
      ...overrides,
    });
  }

  op(op: string, body: Record<string, unknown>): Promise<IntelOpResult> {
    return handleIntelOp(this, op, body);
  }

  /** Add an attachment on behalf of a chat (used by tests / HTTP). */
  async attach(chatId: string, input: Parameters<AttachmentManager["add"]>[1]): Promise<AttachmentSummary> {
    const summary = await this.engine.attachAsync(chatId, input);
    this.pushNow();
    return summary;
  }

  /** Attachments queued for a chat's next message. */
  pendingAttachments(chatId?: string): AttachmentSummary[] {
    const id = chatId ?? this.engine.getActiveChat();
    return id ? this.attachments.list(id) : [];
  }

  /** Consume the queue once the scripted run accepts its first prompt. */
  takeAttachments(chatId: string, prompt: string): AttachmentSummary[] {
    const { pending } = this.engine.takeAttachments(chatId, prompt, 3000);
    this.pushNow();
    return pending;
  }

  // ── external-task helpers for the scripted mock run ──────────────────────

  /** Start a task for the scripted run; returns its id synchronously. */
  beginTask(input: { prompt: string; chatId: string }): { taskId: string | null; ready: Promise<string | null> } {
    const known = new Set(this.engine.tasks.listAll().map((t) => t.id));
    const pending = this.engine.beginExternalTask(input);
    const created = this.engine.tasks.listAll().find((t) => !known.has(t.id));
    const taskId = created?.id ?? null;
    const ready = pending.then((res) => {
      this.pushNow();
      return res?.taskId ?? null;
    });
    void ready.catch(() => null);
    return { taskId, ready };
  }

  markTask(taskId: string | null, status: "paused" | "running" | "cancelled", detail?: string): void {
    if (!taskId) return;
    const task = this.engine.tasks.get(taskId);
    if (!task) return;
    this.engine.tasks.setStatus(taskId, status, status === "cancelled" ? { completedAt: Date.now() } : {});
    this.engine.timeline.push({
      taskId,
      type: "status",
      status: "info",
      title: status === "paused" ? "Task paused" : status === "running" ? "Task resumed" : "Task cancelled",
      detail: detail ?? task.title,
    });
    this.pushNow();
  }

  noteTool(input: { name: string; ok: boolean; inputPreview?: string; outputPreview?: string; files?: string[] }): void {
    const taskId = this.engine.activeExternalTaskId();
    this.engine.noteExternalTool(taskId, input);
    this.pushNow();
  }

  noteCommand(input: { command: string; ok: boolean; exitCode?: number | null; output?: string; durationMs?: number }): void {
    const taskId = this.engine.activeExternalTaskId();
    this.engine.noteExternalCommand(taskId, input);
    this.pushNow();
  }

  notePlan(taskId: string | null, text: string): void {
    if (!taskId) return;
    this.engine.noteExternalPlan(taskId, text);
    this.pushNow();
  }

  noteUsage(input: { inputTokens: number; outputTokens: number; durationMs?: number; ttftMs?: number | null; costUsd?: number }): void {
    this.engine.recordExternalUsage(input);
    this.pushNow();
  }

  finishTask(taskId: string | null, input: { status: "completed" | "failed" | "cancelled" | "interrupted"; summary?: string; error?: string; text?: string }): { status: string; verification: boolean | null; reason: string } {
    const res = this.engine.finishExternalTask(taskId, input);
    this.pushNow();
    return res;
  }
}
