/**
 * SOLO — shared intelligence command dispatch.
 *
 * Maps the intelligence-related ClientCommand variants onto one
 * IntelligenceEngine. Both the offline mock and the live bridge call this so
 * validation and error text stay identical.
 */
import type { ClientCommand, CommandResult } from "../../shared/protocol.ts";
import type { AgentTask } from "../../shared/intelligence.ts";
import { MODES } from "../../shared/intelligence.ts";
import type { IntelligenceEngine } from "./engine.ts";

export interface IntelCommandHost {
  engine: IntelligenceEngine;
  /** Chat that attachments belong to. */
  activeChatId: () => string;
  /** Push the current engine view to subscribers. */
  pushState: () => void;
  /** External task control overrides (live bridge owns the runtime task). */
  pause?: () => CommandResult | Promise<CommandResult>;
  resume?: () => CommandResult | Promise<CommandResult>;
  cancel?: () => CommandResult | Promise<CommandResult>;
  retry?: (taskId?: string) => Promise<CommandResult> | CommandResult;
  /** Start implementing an approved plan. */
  implementPlan?: (task: AgentTask) => Promise<CommandResult> | CommandResult;
}

const INTEL_COMMANDS = new Set<string>([
  "mode",
  "permissions",
  "approval",
  "task-pause",
  "task-resume",
  "task-cancel",
  "task-retry",
  "plan-implement",
  "rollback",
  "attach",
  "detach",
  "clear-attachments",
  "memory-add",
  "memory-update",
  "memory-delete",
  "memory-promote",
  "memory-doc",
]);

export function isIntelCommand(cmd: ClientCommand): boolean {
  return Boolean(cmd && typeof cmd === "object" && INTEL_COMMANDS.has((cmd as { type?: string }).type ?? ""));
}

export function planToText(task: AgentTask): string {
  const lines = [`# Approved plan: ${task.title}`, ""];
  let i = 0;
  for (const step of task.plan) {
    i++;
    lines.push(`${i}. ${step.title}${step.detail ? ` — ${step.detail}` : ""}`);
    if (step.dependsOn.length) lines.push(`   (depends on ${step.dependsOn.join(", ")})`);
  }
  return lines.join("\n");
}

export async function handleIntelCommand(cmd: ClientCommand, host: IntelCommandHost): Promise<CommandResult | null> {
  if (!isIntelCommand(cmd)) return null;
  const { engine } = host;
  switch (cmd.type) {
    case "mode": {
      const res = engine.setMode(cmd.mode);
      if (!res.ok) return { ok: false, error: res.error };
      host.pushState();
      return { ok: true };
    }
    case "permissions": {
      const res = engine.setPermissions(cmd.permissions);
      if (!res.ok) return { ok: false, error: res.error };
      host.pushState();
      return { ok: true };
    }
    case "approval": {
      const approve = cmd.decision === "approve";
      const res = engine.resolveApproval(cmd.id, approve);
      host.pushState();
      return res.ok ? { ok: true } : { ok: false, error: res.error };
    }
    case "task-pause": {
      if (host.pause) return host.pause();
      const res = engine.pause();
      host.pushState();
      return res.ok ? { ok: true } : { ok: false, error: res.error };
    }
    case "task-resume": {
      if (host.resume) return host.resume();
      const res = engine.resume();
      host.pushState();
      return res.ok ? { ok: true } : { ok: false, error: res.error };
    }
    case "task-cancel": {
      if (host.cancel) return host.cancel();
      const res = engine.cancelTask();
      host.pushState();
      return res.ok ? { ok: true } : { ok: false, error: res.error };
    }
    case "task-retry": {
      if (host.retry) return host.retry(typeof cmd.taskId === "string" ? cmd.taskId : undefined);
      const started = engine.retryTask(typeof cmd.taskId === "string" ? cmd.taskId : undefined);
      host.pushState();
      return started.ok ? { ok: true } : { ok: false, error: started.error };
    }
    case "plan-implement": {
      const tasks = engine.tasks.listAll();
      const task = (cmd.taskId ? engine.tasks.get(cmd.taskId) : tasks.find((t) => t.mode === "plan" && t.status === "completed")) ?? null;
      if (!task) return { ok: false, error: "No completed plan is available to implement" };
      if (task.mode !== "plan") return { ok: false, error: "Only a plan task can be implemented" };
      if (task.plan.length === 0) return { ok: false, error: "The plan has no steps to implement" };
      if (engine.isRunning()) return { ok: false, error: "A task is already running — wait for it or cancel it first" };
      if (!host.implementPlan) return { ok: false, error: "Implementing plans is not available in this runtime" };
      return host.implementPlan(task);
    }
    case "rollback": {
      const res = await engine.rollback({
        ...(typeof cmd.checkpointId === "string" ? { checkpointId: cmd.checkpointId } : {}),
        ...(typeof cmd.taskId === "string" ? { taskId: cmd.taskId } : {}),
        ...(Array.isArray(cmd.files) ? { files: cmd.files.map(String) } : {}),
      });
      host.pushState();
      return res.ok ? { ok: true } : { ok: false, error: res.error };
    }
    case "attach": {
      try {
        await engine.attachAsync(host.activeChatId(), cmd.attachment);
        host.pushState();
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
    case "detach": {
      const ok = engine.detach(host.activeChatId(), cmd.attachmentId);
      host.pushState();
      return ok ? { ok: true } : { ok: false, error: "Attachment not found" };
    }
    case "clear-attachments": {
      engine.clearAttachments(host.activeChatId());
      host.pushState();
      return { ok: true };
    }
    case "memory-add": {
      try {
        engine.addMemory({ ...(cmd.kind !== undefined ? { kind: cmd.kind } : {}), ...(cmd.text !== undefined ? { text: cmd.text } : {}), ...(cmd.tags !== undefined ? { tags: cmd.tags } : {}) });
        host.pushState();
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
    case "memory-update": {
      try {
        const res = engine.updateMemory(
          cmd.id,
          cmd.patch as Record<string, unknown>,
          {
            ...(cmd.expectRev !== undefined ? { expectRev: cmd.expectRev } : {}),
            ...(cmd.onConflict !== undefined ? { onConflict: cmd.onConflict } : {}),
          },
        );
        host.pushState();
        if (res === null) return { ok: false, error: "Memory entry not found" };
        if ("conflict" in res) {
          return { ok: false, error: `Memory entry changed since revision ${cmd.expectRev ?? "?"} (current revision ${res.current.rev})` };
        }
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
    case "memory-delete": {
      const ok = engine.deleteMemory(cmd.id);
      host.pushState();
      return ok ? { ok: true } : { ok: false, error: "Memory entry not found" };
    }
    case "memory-promote": {
      const entry = engine.promoteMemory(cmd.id);
      host.pushState();
      return entry ? { ok: true } : { ok: false, error: "Proposed memory entry not found" };
    }
    case "memory-doc": {
      try {
        engine.applyMemoryDocument(typeof cmd.markdown === "string" ? cmd.markdown : "");
        host.pushState();
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
    default:
      return null;
  }
}

/** Mode summary for logs / UI copy. */
export function modeLabel(mode: keyof typeof MODES): string {
  return MODES[mode].name;
}
