/**
 * SOLO — approval and permission gate.
 *
 * Permission checks are enforced here and in ToolRegistry, never in prompts.
 * A pending approval resolves exactly once: by the user, by timeout (denied),
 * or by cancellation (denied). Model output cannot approve anything.
 */
import type { ApprovalRequest, PermissionClass } from "../../shared/intelligence.ts";
import { newId } from "./ids.ts";

export type ApprovalResolvedBy = "user" | "timeout" | "policy" | "cancelled";

export interface ApprovalOutcome {
  approved: boolean;
  by: ApprovalResolvedBy;
  request: ApprovalRequest;
}

export interface ApprovalInput {
  taskId: string | null;
  tool: string;
  permission: PermissionClass;
  summary: string;
  inputPreview: string;
  timeoutMs?: number;
}

export interface ApprovalManagerOptions {
  timeoutMs?: number;
  onChange?: () => void;
  onEvent?: (phase: "requested" | "resolved", request: ApprovalRequest) => void;
}

interface PendingEntry {
  request: ApprovalRequest;
  resolve: (outcome: ApprovalOutcome) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const HISTORY_LIMIT = 60;

export class ApprovalManager {
  private pending = new Map<string, PendingEntry>();
  private historyLog: ApprovalRequest[] = [];
  private readonly defaultTimeoutMs: number;
  private readonly onChange: () => void;
  private readonly onEvent?: (phase: "requested" | "resolved", request: ApprovalRequest) => void;

  constructor(opts: ApprovalManagerOptions = {}) {
    this.defaultTimeoutMs = Math.max(100, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.onChange = opts.onChange ?? (() => {});
    this.onEvent = opts.onEvent;
  }

  /** Register a pending approval. The timer starts immediately. */
  request(input: ApprovalInput): Promise<ApprovalOutcome> {
    const now = Date.now();
    const timeoutMs = Math.max(1, input.timeoutMs ?? this.defaultTimeoutMs);
    const request: ApprovalRequest = {
      id: newId("apr"),
      taskId: input.taskId,
      tool: input.tool,
      permission: input.permission,
      summary: input.summary,
      inputPreview: input.inputPreview.slice(0, 600),
      createdAt: now,
      expiresAt: now + timeoutMs,
      status: "pending",
    };
    return new Promise<ApprovalOutcome>((resolve) => {
      const entry: PendingEntry = { request, resolve, timer: null };
      entry.timer = setTimeout(() => this.settle(request.id, false, "timeout"), timeoutMs);
      entry.timer.unref?.();
      this.pending.set(request.id, entry);
      this.onChange();
      this.onEvent?.("requested", request);
    });
  }

  /** User (or policy) decision. Returns false when the request is unknown or already settled. */
  resolve(id: string, approved: boolean, by: ApprovalResolvedBy = "user"): boolean {
    return this.settle(id, approved, by);
  }

  private settle(id: string, approved: boolean, by: ApprovalResolvedBy): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    const resolved: ApprovalRequest = {
      ...entry.request,
      status: by === "timeout" ? "expired" : approved ? "approved" : "denied",
      resolvedAt: Date.now(),
      resolvedBy: by === "user" ? "user" : by === "policy" ? "policy" : "timeout",
    };
    entry.request = resolved;
    this.historyLog.unshift(resolved);
    if (this.historyLog.length > HISTORY_LIMIT) this.historyLog.length = HISTORY_LIMIT;
    entry.resolve({ approved: approved && by !== "timeout", by, request: resolved });
    this.onChange();
    this.onEvent?.("resolved", resolved);
    return true;
  }

  /** Deny everything pending (used on task cancel, mode switch, service dispose). */
  cancelAll(by: Extract<ApprovalResolvedBy, "cancelled" | "policy"> = "cancelled"): number {
    let count = 0;
    for (const id of [...this.pending.keys()]) {
      if (this.settle(id, false, by)) count++;
    }
    return count;
  }

  pendingList(): ApprovalRequest[] {
    return [...this.pending.values()].map((e) => ({ ...e.request }));
  }

  history(): ApprovalRequest[] {
    return this.historyLog.map((r) => ({ ...r }));
  }

  find(id: string): ApprovalRequest | null {
    const p = this.pending.get(id);
    if (p) return { ...p.request };
    const h = this.historyLog.find((r) => r.id === id);
    return h ? { ...h } : null;
  }

  get pendingCount(): number {
    return this.pending.size;
  }
}
