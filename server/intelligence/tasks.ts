/**
 * SOLO — task and plan management.
 * Structured tasks with ordered subtasks, dependencies, evidence, checkpoint
 * links and status. A plan step can only be marked completed with evidence —
 * the runtime records it from real tool results, never from model claims.
 */
import type {
  AgentMode,
  AgentTask,
  AgentTaskSummary,
  PlanStep,
  PlanStepStatus,
  TaskStatus,
} from "../../shared/intelligence.ts";
import { newId } from "./ids.ts";

export interface CreateTaskInput {
  prompt: string;
  mode: AgentMode;
  chatId?: string;
  title?: string;
}

export interface NewStepInput {
  id?: string;
  title: string;
  detail?: string;
  dependsOn?: string[];
  complexity?: string;
}

const TASK_LIMIT = 40;
const STEPS_LIMIT = 30;

export function deriveTitle(prompt: string): string {
  const first = prompt.replace(/\s+/g, " ").trim();
  if (!first) return "Untitled task";
  return first.length > 72 ? `${first.slice(0, 71)}…` : first;
}

export class TaskStore {
  private tasks = new Map<string, AgentTask>();
  private activeId: string | null = null;
  private listeners = new Set<() => void>();

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        /* ignore */
      }
    }
  }

  create(input: CreateTaskInput): AgentTask {
    const now = Date.now();
    const task: AgentTask = {
      id: newId("task"),
      title: (input.title?.trim() || deriveTitle(input.prompt)).slice(0, 90),
      prompt: input.prompt,
      mode: input.mode,
      status: "running",
      createdAt: now,
      startedAt: now,
      updatedAt: now,
      plan: [],
      modifiedFiles: [],
      verification: [],
      evidence: [],
      recoveryAttempts: 0,
      ...(input.chatId ? { chatId: input.chatId } : {}),
    };
    this.tasks.set(task.id, task);
    this.activeId = task.id;
    // Keep the store bounded: oldest finished tasks drop off first.
    if (this.tasks.size > TASK_LIMIT) {
      for (const old of this.listAll()) {
        if (this.tasks.size <= TASK_LIMIT) break;
        if (old.id !== task.id && !["running", "paused", "awaiting_approval", "verifying"].includes(old.status)) {
          this.tasks.delete(old.id);
        }
      }
    }
    this.emit();
    return this.snapshot(task);
  }

  private snapshot(task: AgentTask): AgentTask {
    return {
      ...task,
      plan: task.plan.map((s) => ({ ...s, dependsOn: [...s.dependsOn], evidence: [...s.evidence], toolCalls: [...s.toolCalls] })),
      modifiedFiles: [...task.modifiedFiles],
      verification: [...task.verification],
      evidence: [...task.evidence],
    };
  }

  private touch(task: AgentTask): void {
    task.updatedAt = Date.now();
    this.emit();
  }

  get(id: string | null | undefined): AgentTask | null {
    if (!id) return null;
    const t = this.tasks.get(id);
    return t ? this.snapshot(t) : null;
  }

  active(): AgentTask | null {
    return this.activeId ? this.get(this.activeId) : null;
  }

  activeIdValue(): string | null {
    return this.activeId;
  }

  setActive(id: string | null): void {
    this.activeId = id && this.tasks.has(id) ? id : null;
    this.emit();
  }

  listAll(): AgentTask[] {
    return [...this.tasks.values()].sort((a, b) => b.startedAt - a.startedAt);
  }

  list(limit = TASK_LIMIT): AgentTask[] {
    return this.listAll().slice(0, limit);
  }

  update(id: string, patch: Partial<Pick<AgentTask, "status" | "title" | "error" | "summary" | "completedAt" | "chatId" | "checkpointId" | "recoveryAttempts">>): AgentTask | null {
    const task = this.tasks.get(id);
    if (!task) return null;
    Object.assign(task, patch);
    this.touch(task);
    return this.snapshot(task);
  }

  setStatus(id: string, status: TaskStatus, patch: { error?: string; summary?: string; completedAt?: number } = {}): AgentTask | null {
    const task = this.tasks.get(id);
    if (!task) return null;
    task.status = status;
    if (patch.error !== undefined) task.error = patch.error;
    if (patch.summary !== undefined) task.summary = patch.summary;
    if (patch.completedAt !== undefined) task.completedAt = patch.completedAt;
    this.touch(task);
    return this.snapshot(task);
  }

  /** Replace the plan (from a model-authored plan or runtime default). */
  setPlan(id: string, steps: NewStepInput[]): PlanStep[] {
    const task = this.tasks.get(id);
    if (!task) return [];
    const seen = new Set<string>();
    const plan: PlanStep[] = [];
    for (const raw of steps.slice(0, STEPS_LIMIT)) {
      const title = String(raw.title ?? "").replace(/\s+/g, " ").trim().slice(0, 180);
      if (!title) continue;
      let stepId = String(raw.id ?? "").trim().replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24) || `s${plan.length + 1}`;
      while (seen.has(stepId)) stepId = `${stepId}_${plan.length + 1}`;
      seen.add(stepId);
      plan.push({
        id: stepId,
        title,
        ...(raw.detail ? { detail: String(raw.detail).slice(0, 600) } : {}),
        status: "pending",
        dependsOn: Array.isArray(raw.dependsOn) ? raw.dependsOn.map(String).filter((d) => d !== stepId) : [],
        evidence: [],
        toolCalls: [],
      });
    }
    task.plan = plan;
    this.touch(task);
    return plan.map((s) => ({ ...s, dependsOn: [...s.dependsOn], evidence: [...s.evidence], toolCalls: [...s.toolCalls] }));
  }

  /** Mark a step's status. `completed` requires non-empty evidence. */
  updateStep(
    taskId: string,
    stepId: string,
    patch: { status?: PlanStepStatus; evidence?: string; toolCall?: string; detail?: string },
  ): PlanStep | null {
    const task = this.tasks.get(taskId);
    const step = task?.plan.find((s) => s.id === stepId);
    if (!task || !step) return null;
    if (patch.status === "completed" && step.evidence.length === 0 && !patch.evidence) return null;
    if (patch.status) step.status = patch.status;
    if (patch.detail !== undefined) step.detail = patch.detail.slice(0, 600);
    if (patch.evidence && !step.evidence.includes(patch.evidence)) step.evidence.push(patch.evidence.slice(0, 300));
    if (patch.toolCall && !step.toolCalls.includes(patch.toolCall)) step.toolCalls.push(patch.toolCall.slice(0, 80));
    this.touch(task);
    return { ...step, dependsOn: [...step.dependsOn], evidence: [...step.evidence], toolCalls: [...step.toolCalls] };
  }

  /** Convenience: attach evidence to the first in-progress step (or the first pending one). */
  attachEvidence(taskId: string, toolCall: string, evidence: string): void {
    const task = this.tasks.get(taskId);
    if (!task) return;
    const step = task.plan.find((s) => s.status === "in_progress") ?? task.plan.find((s) => s.status === "pending");
    if (!step) return;
    if (step.status === "pending") step.status = "in_progress";
    if (!step.toolCalls.includes(toolCall)) step.toolCalls.push(toolCall.slice(0, 80));
    if (!step.evidence.includes(evidence)) step.evidence.push(evidence.slice(0, 300));
    this.touch(task);
  }

  completeCurrentStep(taskId: string, evidence: string): void {
    const task = this.tasks.get(taskId);
    if (!task) return;
    const step = task.plan.find((s) => s.status === "in_progress") ?? task.plan.find((s) => s.status === "pending");
    if (!step) return;
    if (evidence && !step.evidence.includes(evidence)) step.evidence.push(evidence.slice(0, 300));
    if (step.evidence.length > 0) {
      step.status = "completed";
      const next = task.plan.find((s) => s.status === "pending");
      if (next) next.status = "in_progress";
    }
    this.touch(task);
  }

  addEvidence(id: string, text: string): void {
    const task = this.tasks.get(id);
    if (!task || !text) return;
    task.evidence.push(text.slice(0, 400));
    if (task.evidence.length > 40) task.evidence.shift();
    this.touch(task);
  }

  addVerification(id: string, text: string): void {
    const task = this.tasks.get(id);
    if (!task || !text) return;
    if (!task.verification.includes(text)) task.verification.push(text.slice(0, 400));
    this.touch(task);
  }

  recordModifiedFiles(id: string, files: string[]): string[] {
    const task = this.tasks.get(id);
    if (!task) return [];
    let added = false;
    for (const f of files) {
      if (!task.modifiedFiles.includes(f)) {
        task.modifiedFiles.push(f);
        added = true;
      }
    }
    if (added) this.touch(task);
    return [...task.modifiedFiles];
  }

  linkCheckpoint(id: string, checkpointId: string): void {
    const task = this.tasks.get(id);
    if (!task) return;
    task.checkpointId = checkpointId;
    this.touch(task);
  }

  bumpRecovery(id: string): number {
    const task = this.tasks.get(id);
    if (!task) return 0;
    task.recoveryAttempts++;
    this.touch(task);
    return task.recoveryAttempts;
  }

  summary(task: AgentTask): AgentTaskSummary {
    const { id, title, mode, status, createdAt, startedAt, updatedAt, completedAt, plan, modifiedFiles, verification, checkpointId, error, summary, recoveryAttempts, evidence } = task;
    return {
      id,
      title,
      mode,
      status,
      createdAt,
      startedAt,
      updatedAt,
      ...(completedAt !== undefined ? { completedAt } : {}),
      plan: plan.map((s) => ({ ...s, dependsOn: [...s.dependsOn], evidence: [...s.evidence], toolCalls: [...s.toolCalls] })),
      modifiedFiles: [...modifiedFiles],
      verification: [...verification],
      ...(checkpointId ? { checkpointId } : {}),
      ...(error ? { error } : {}),
      ...(summary ? { summary } : {}),
      recoveryAttempts,
      evidenceCount: evidence.length,
    };
  }

  summaries(limit = 12): AgentTaskSummary[] {
    return this.listAll().slice(0, limit).map((t) => this.summary(t));
  }

  hydrate(tasks: AgentTask[], activeId: string | null): void {
    this.tasks.clear();
    for (const raw of Array.isArray(tasks) ? tasks : []) {
      if (!raw || typeof raw.id !== "string" || typeof raw.mode !== "string") continue;
      const task: AgentTask = {
        id: raw.id,
        title: String(raw.title ?? "Untitled task").slice(0, 90),
        prompt: String(raw.prompt ?? ""),
        mode: raw.mode,
        status: raw.status ?? "interrupted",
        createdAt: Number(raw.createdAt) || Date.now(),
        startedAt: Number(raw.startedAt) || Date.now(),
        updatedAt: Number(raw.updatedAt) || Date.now(),
        ...(raw.completedAt ? { completedAt: raw.completedAt } : {}),
        plan: Array.isArray(raw.plan) ? raw.plan.slice(0, STEPS_LIMIT).map((s) => ({ ...s, dependsOn: [...(s.dependsOn ?? [])], evidence: [...(s.evidence ?? [])], toolCalls: [...(s.toolCalls ?? [])] })) : [],
        modifiedFiles: [...(raw.modifiedFiles ?? [])],
        verification: [...(raw.verification ?? [])],
        evidence: [...(raw.evidence ?? [])],
        recoveryAttempts: Number(raw.recoveryAttempts) || 0,
        ...(raw.checkpointId ? { checkpointId: raw.checkpointId } : {}),
        ...(raw.error ? { error: raw.error } : {}),
        ...(raw.summary ? { summary: raw.summary } : {}),
        ...(raw.chatId ? { chatId: raw.chatId } : {}),
      };
      this.tasks.set(task.id, task);
      if (this.tasks.size >= TASK_LIMIT) break;
    }
    this.activeId = activeId && this.tasks.has(activeId) ? activeId : (this.listAll()[0]?.id ?? null);
    this.emit();
  }

  /** Restore interrupted tasks after a restart: running/paused/verifying become resumable. */
  markInterrupted(): AgentTask[] {
    const touched: AgentTask[] = [];
    for (const task of this.tasks.values()) {
      if (["running", "paused", "verifying", "awaiting_approval"].includes(task.status)) {
        task.status = "interrupted";
        task.error = task.error ?? "Interrupted by restart";
        task.updatedAt = Date.now();
        touched.push(this.snapshot(task));
      }
    }
    if (touched.length) this.emit();
    return touched;
  }

  clear(): void {
    this.tasks.clear();
    this.activeId = null;
    this.emit();
  }
}
