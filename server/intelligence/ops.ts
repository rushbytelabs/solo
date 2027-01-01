/**
 * SOLO — shared intelligence operations for the HTTP layer.
 *
 * One implementation used by both the live bridge and the offline mock so
 * `/api/intelligence/*`, `/api/memory`, `/api/context/preview`, `/api/usage`,
 * `/api/tasks`, `/api/timeline`, `/api/providers` and `/api/checkpoints`
 * behave identically. Every handler validates its body and returns
 * `{ ok, status?, error?, ... }` — secrets are never included.
 */
import { MODEL } from "../../shared/protocol.ts";
import type { AttachmentInput, MemoryKind } from "../../shared/intelligence.ts";
import { MEMORY_KINDS } from "../../shared/intelligence.ts";
import type { AttachmentManager } from "./attachments.ts";
import type { CheckpointCoordinator } from "./checkpoints.ts";
import type { IntelligenceEngine } from "./engine.ts";
import type { MemoryStore } from "./memory.ts";
import type { ProviderRegistry } from "./providers.ts";

export interface IntelOpHost {
  engine: IntelligenceEngine;
  memory: MemoryStore;
  checkpoints: CheckpointCoordinator;
  registry: ProviderRegistry;
  attachments: AttachmentManager;
  pushNow(): void;
}

export interface IntelOpResult {
  ok: boolean;
  status?: number;
  error?: string;
  [key: string]: unknown;
}

const BODY_KEYS = new Set([
  "op",
  "action",
  "kind",
  "text",
  "tags",
  "id",
  "patch",
  "expectRev",
  "onConflict",
  "markdown",
  "query",
  "budgetTokens",
  "chatId",
  "checkpointId",
  "taskId",
  "files",
  "attachment",
  "attachmentId",
  "name",
  "path",
  "content",
  "type",
  "maxBytes",
  "startLine",
  "endLine",
]);

function cleanBody(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw ?? {})) if (BODY_KEYS.has(k) && v !== undefined) out[k] = v;
  return out;
}

function bad(error: string, status = 400): IntelOpResult {
  return { ok: false, status, error };
}

function attachmentFromBody(body: Record<string, unknown>): AttachmentInput | null {
  const att = body.attachment;
  if (att && typeof att === "object" && !Array.isArray(att)) return att as AttachmentInput;
  if (typeof body.kind === "string" || typeof body.type === "string" || typeof body.path === "string") {
    const kind = typeof body.kind === "string" ? body.kind : typeof body.type === "string" ? body.type : undefined;
    return {
      ...(kind ? { kind: kind as AttachmentInput["kind"] } : {}),
      ...(typeof body.name === "string" ? { name: body.name } : {}),
      ...(typeof body.path === "string" ? { path: body.path } : {}),
      ...(typeof body.content === "string"
        ? { content: body.content }
        : typeof body.text === "string"
          ? { content: body.text }
          : {}),
      ...(typeof body.startLine === "number" ? { startLine: body.startLine } : {}),
      ...(typeof body.endLine === "number" ? { endLine: body.endLine } : {}),
    } as AttachmentInput;
  }
  return null;
}

export async function handleIntelOp(host: IntelOpHost, opRaw: string, bodyRaw: Record<string, unknown>): Promise<IntelOpResult> {
  const op = String(opRaw ?? "").replace(/^\/+|\/+$/g, "").toLowerCase();
  const body = cleanBody(bodyRaw ?? {});
  const { engine } = host;
  try {
    switch (op) {
      case "state":
        return { ok: true, intelligence: engine.view() };

      case "memory":
        return { ok: true, memory: host.memory.snapshot() };

      case "memory/add": {
        const text = typeof body.text === "string" ? body.text.trim() : "";
        if (!text) return bad("Memory text is required");
        if (text.length > 4000) return bad("Memory text is too long (4000 characters max)");
        const kind = MEMORY_KINDS.includes(body.kind as MemoryKind) ? (body.kind as MemoryKind) : "status";
        const tags = Array.isArray(body.tags) ? body.tags.map(String).slice(0, 12) : undefined;
        const entry = engine.addMemory({ kind, text, ...(tags ? { tags } : {}) });
        host.pushNow();
        return { ok: true, entry, memory: host.memory.snapshot() };
      }

      case "memory/update": {
        const id = typeof body.id === "string" ? body.id : "";
        if (!id) return bad("Memory id is required");
        const patch = body.patch && typeof body.patch === "object" && !Array.isArray(body.patch)
          ? (body.patch as Record<string, unknown>)
          : { text: body.text, kind: body.kind, tags: body.tags };
        const cleanPatch: Record<string, unknown> = {};
        if (typeof patch.text === "string") cleanPatch.text = body.patch ? patch.text : body.text;
        if (typeof patch.kind === "string") cleanPatch.kind = body.patch ? patch.kind : body.kind;
        if (Array.isArray(patch.tags)) cleanPatch.tags = patch.tags;
        if (Object.keys(cleanPatch).length === 0) return bad("Nothing to update");
        const res = engine.updateMemory(id, cleanPatch, {
          ...(typeof body.expectRev === "number" ? { expectRev: body.expectRev } : {}),
          ...(body.onConflict === "replace" || body.onConflict === "merge" || body.onConflict === "report"
            ? { onConflict: body.onConflict }
            : {}),
        });
        if (res === null) return bad("Memory entry not found", 404);
        if ("conflict" in res) {
          return { ok: false, status: 409, error: "Memory entry changed since it was loaded", current: res.current };
        }
        host.pushNow();
        return { ok: true, entry: res, memory: host.memory.snapshot() };
      }

      case "memory/delete": {
        const id = typeof body.id === "string" ? body.id : "";
        if (!id) return bad("Memory id is required");
        if (!engine.deleteMemory(id)) return bad("Memory entry not found", 404);
        host.pushNow();
        return { ok: true, memory: host.memory.snapshot() };
      }

      case "memory/promote": {
        const id = typeof body.id === "string" ? body.id : "";
        if (!id) return bad("Memory id is required");
        const entry = engine.promoteMemory(id);
        if (!entry) return bad("Proposed memory entry not found", 404);
        host.pushNow();
        return { ok: true, entry, memory: host.memory.snapshot() };
      }

      case "memory/doc": {
        if (typeof body.markdown !== "string") return bad("Markdown document is required");
        if (body.markdown.length > 200_000) return bad("Memory document is too large");
        const snap = engine.applyMemoryDocument(body.markdown);
        host.pushNow();
        return { ok: true, memory: snap };
      }

      case "context/preview": {
        const query = typeof body.query === "string" ? body.query : "";
        const budgetTokens = typeof body.budgetTokens === "number" && Number.isFinite(body.budgetTokens)
          ? Math.max(400, Math.min(60_000, Math.round(body.budgetTokens)))
          : undefined;
        const chatId = typeof body.chatId === "string" && body.chatId ? body.chatId : engine.getActiveChat();
        const preview = await engine.contextPreview(query, {
          ...(budgetTokens !== undefined ? { budgetTokens } : {}),
          ...(chatId ? { chatId } : {}),
          force: true,
        });
        return { ok: true, preview };
      }

      case "rollback": {
        const res = await engine.rollback({
          ...(typeof body.checkpointId === "string" && body.checkpointId ? { checkpointId: body.checkpointId } : {}),
          ...(typeof body.taskId === "string" && body.taskId ? { taskId: body.taskId } : {}),
          ...(Array.isArray(body.files) ? { files: body.files.map(String).slice(0, 200) } : {}),
        });
        host.pushNow();
        if (!res.ok) return { ok: false, status: 400, error: res.error ?? "Rollback failed" };
        return { ok: true, checkpointId: res.checkpointId, result: res.result };
      }

      case "providers":
        return { ok: true, providers: host.registry.statuses() };

      case "providers/refresh": {
        try {
          await host.registry.refresh(MODEL.providerID);
        } catch {
          /* provider stays unavailable; status carries the reason */
        }
        host.pushNow();
        return { ok: true, providers: host.registry.statuses() };
      }

      case "checkpoints":
        return { ok: true, checkpoints: host.checkpoints.list() };

      case "tasks":
        return { ok: true, tasks: engine.tasks.listAll(), activeTask: engine.view().activeTask };

      case "task": {
        const id = typeof body.taskId === "string" ? body.taskId : "";
        if (!id) return bad("taskId is required");
        const task = engine.tasks.get(id);
        if (!task) return bad("Task not found", 404);
        return { ok: true, task };
      }

      case "usage":
        return { ok: true, usage: engine.view().usage };

      case "timeline":
        return { ok: true, timeline: engine.view().timeline };

      case "attach": {
        const input = attachmentFromBody(body);
        if (!input) return bad("Attachment details are required");
        const chatId = typeof body.chatId === "string" && body.chatId ? body.chatId : engine.getActiveChat();
        const summary = await engine.attachAsync(chatId, input);
        host.pushNow();
        return { ok: true, attachment: summary, attachments: host.attachments.list(chatId) };
      }

      case "detach": {
        const id = typeof body.attachmentId === "string" ? body.attachmentId : "";
        if (!id) return bad("attachmentId is required");
        const chatId = typeof body.chatId === "string" && body.chatId ? body.chatId : engine.getActiveChat();
        const ok = engine.detach(chatId, id);
        host.pushNow();
        return ok ? { ok: true, attachments: host.attachments.list(chatId) } : bad("Attachment not found", 404);
      }

      default:
        return bad(`Unknown intelligence operation: ${op || "(none)"}`, 404);
    }
  } catch (err) {
    return bad(err instanceof Error ? err.message : String(err), 400);
  }
}
