/**
 * SOLO — context attachment system.
 *
 * Attachments belong to one chat. Text is extracted once, content-addressed
 * (deduplicated by hash across the chat and against workspace files at context
 * build time) and budgeted by tokens so a chat can never smuggle unbounded
 * context into a model request.
 */
import type { Attachment, AttachmentInput, AttachmentKind, AttachmentSummary, FeedAttachment } from "../../shared/intelligence.ts";
import { newId } from "./ids.ts";
import { estimateTokens, hashText, truncateChars } from "./text.ts";

export interface AttachmentHost {
  stat(rel: string): Promise<{ size: number; dir: boolean } | null>;
  readText(rel: string, maxBytes?: number): Promise<{ text: string; truncated: boolean } | null>;
  /** Recursively list files under a workspace-relative directory. */
  listFiles(dir: string): Promise<string[]>;
}

export interface AttachmentLimits {
  maxAttachments?: number;
  maxFileBytes?: number;
  maxImageBytes?: number;
  maxInlineChars?: number;
  maxFolderFiles?: number;
  maxFolderChars?: number;
  maxChatTokens?: number;
  maxNameChars?: number;
}

const DEFAULTS: Required<AttachmentLimits> = {
  maxAttachments: 24,
  maxFileBytes: 1_000_000,
  maxImageBytes: 8_000_000,
  maxInlineChars: 60_000,
  maxFolderFiles: 40,
  maxFolderChars: 40_000,
  maxChatTokens: 14_000,
  maxNameChars: 120,
};

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|ico|avif|svg)$/i;
const VALID_KINDS: AttachmentKind[] = ["file", "folder", "image", "selection", "terminal", "error", "reference"];

export class AttachmentError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "AttachmentError";
    this.status = status;
  }
}

interface StoredAttachment extends Attachment {
  /** Content-addressing key: dedupe removes duplicate stored payloads. */
  contentKey: string;
}

export class AttachmentManager {
  private readonly limits: Required<AttachmentLimits>;
  private readonly host: AttachmentHost;
  private byChat = new Map<string, StoredAttachment[]>();
  /** Dedup payload store: hash -> text. */
  private payloads = new Map<string, string>();

  constructor(host: AttachmentHost, limits: AttachmentLimits = {}) {
    this.host = host;
    this.limits = { ...DEFAULTS, ...limits };
  }

  private chatList(chatId: string): StoredAttachment[] {
    let list = this.byChat.get(chatId);
    if (!list) {
      list = [];
      this.byChat.set(chatId, list);
    }
    return list;
  }

  private cleanPath(raw: unknown): string {
    const rel = String(raw ?? "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "").trim();
    if (!rel || rel.includes("..") || rel.includes("\u0000") || /^[A-Za-z]:/.test(rel)) {
      throw new AttachmentError("Attachment path must be inside the workspace", 400);
    }
    return rel;
  }

  private normText(raw: unknown, field: string, required = true): string {
    const text = typeof raw === "string" ? raw.replace(/\r\n/g, "\n") : "";
    if (!text.trim()) {
      if (required) throw new AttachmentError(`${field} is required`, 400);
      return "";
    }
    return text;
  }

  private chatTokens(chatId: string): number {
    return this.chatList(chatId).reduce((sum, a) => sum + a.tokens, 0);
  }

  private dedupe(chatId: string, contentKey: string, kind: AttachmentKind, path?: string): StoredAttachment | null {
    for (const existing of this.chatList(chatId)) {
      if (existing.contentKey === contentKey && existing.kind === kind && (existing.path ?? "") === (path ?? "")) return existing;
    }
    return null;
  }

  private async build(chatId: string, input: AttachmentInput): Promise<{ kind: AttachmentKind; name: string; path?: string; size: number; content: string; binary?: boolean; truncated: boolean; contentKey: string }> {
    const kind = input.kind;
    if (!VALID_KINDS.includes(kind)) throw new AttachmentError(`Unsupported attachment kind: ${String(kind)}`, 400);
    const nameMax = this.limits.maxNameChars;
    switch (kind) {
      case "file":
      case "reference":
      case "image": {
        if ((kind === "file" || kind === "reference") && !input.path) {
          // Files uploaded from the browser and reference notes carry inline text.
          const text = this.normText(input.content, `${kind} content`);
          const capped = truncateChars(text, this.limits.maxInlineChars);
          return {
            kind,
            name: truncateChars(input.name || kind, nameMax),
            size: text.length,
            content: capped,
            truncated: capped.length < text.length,
            contentKey: hashText(`${kind}:${capped}`),
          };
        }
        if (kind === "image" && !input.path) throw new AttachmentError("Image attachments require a workspace path", 400);
        const rel = this.cleanPath(input.path);
        const st = await this.host.stat(rel);
        if (!st) throw new AttachmentError(`Attachment not found: ${rel}`, 404);
        if (st.dir) throw new AttachmentError(`${rel} is a folder — attach it as a folder`, 400);
        if (kind === "image" || IMAGE_EXT.test(rel)) {
          if (st.size > this.limits.maxImageBytes) throw new AttachmentError(`Image is too large (${st.size} bytes; limit ${this.limits.maxImageBytes})`, 413);
          // Images are kept as metadata-only attachments; no text extraction.
          return { kind: "image", name: truncateChars(input.name || rel.split("/").pop() || rel, nameMax), path: rel, size: st.size, content: "", binary: true, truncated: false, contentKey: hashText(`image:${rel}:${st.size}`) };
        }
        if (st.size > this.limits.maxFileBytes) throw new AttachmentError(`File is too large (${st.size} bytes; limit ${this.limits.maxFileBytes})`, 413);
        const read = await this.host.readText(rel, this.limits.maxFileBytes);
        if (!read) throw new AttachmentError(`Cannot read ${rel}`, 415);
        const text = truncateChars(read.text, this.limits.maxInlineChars);
        const contentKey = hashText(text);
        return {
          kind: kind === "reference" ? "reference" : kind,
          name: truncateChars(input.name || rel.split("/").pop() || rel, nameMax),
          path: rel,
          size: st.size,
          content: text,
          truncated: text.length < read.text.length || read.truncated,
          contentKey,
        };
      }
      case "folder": {
        const rel = this.cleanPath(input.path);
        const st = await this.host.stat(rel);
        if (!st) throw new AttachmentError(`Attachment not found: ${rel}`, 404);
        if (!st.dir) throw new AttachmentError(`${rel} is not a folder`, 400);
        const listed = await this.host.listFiles(rel);
        const all = listed.slice(0, this.limits.maxFolderFiles);
        const parts: string[] = [`Folder: ${rel} (${all.length} files shown${all.length >= this.limits.maxFolderFiles ? `, capped at ${this.limits.maxFolderFiles}` : ""})`];
        let used = 0;
        const seen = new Set<string>();
        for (const file of all) {
          if (IMAGE_EXT.test(file)) continue;
          const read = await this.host.readText(file, 200_000).catch(() => null);
          if (!read) continue;
          const h = hashText(read.text);
          if (seen.has(h)) continue; // duplicate content inside the folder
          seen.add(h);
          const budgetLeft = this.limits.maxFolderChars - used;
          if (budgetLeft <= 0) break;
          const piece = truncateChars(read.text, Math.min(budgetLeft, 8000));
          used += piece.length;
          parts.push(`\n--- ${file} ---\n${piece}`);
        }
        const content = parts.join("\n");
        return {
          kind: "folder",
          name: truncateChars(input.name || rel || "folder", nameMax),
          path: rel,
          size: content.length,
          content,
          truncated: listed.length > all.length || used >= this.limits.maxFolderChars,
          contentKey: hashText(`folder:${rel}:${hashText(content)}`),
        };
      }
      case "selection":
      case "terminal":
      case "error": {
        const text = this.normText(input.content, `${kind} content`);
        const capped = truncateChars(text, this.limits.maxInlineChars);
        const content = kind === "selection" ? this.shapeSelection(capped, input.startLine, input.endLine) : capped;
        return {
          kind,
          name: truncateChars(input.name || kind, nameMax),
          ...(input.path ? { path: truncateChars(this.cleanPath(input.path), 300) } : {}),
          size: text.length,
          content,
          truncated: capped.length < text.length,
          contentKey: hashText(`${kind}:${content}`),
        };
      }
      default:
        throw new AttachmentError(`Unsupported attachment kind: ${String(kind)}`, 400);
    }
  }

  private shapeSelection(text: string, startLine?: number, endLine?: number): string {
    const s = typeof startLine === "number" && Number.isFinite(startLine) ? Math.max(1, Math.floor(startLine)) : undefined;
    const e = typeof endLine === "number" && Number.isFinite(endLine) ? Math.max(s ?? 1, Math.floor(endLine)) : undefined;
    const lines = text.split("\n");
    if (s !== undefined) {
      const from = Math.max(0, s - 1);
      const to = e !== undefined ? Math.min(lines.length, e) : lines.length;
      return lines.slice(from, to).join("\n");
    }
    return text;
  }

  async add(chatId: string, input: AttachmentInput): Promise<AttachmentSummary> {
    const chat = typeof chatId === "string" ? chatId.trim() : "";
    if (!chat) throw new AttachmentError("A chat is required for attachments", 400);
    if (!input || typeof input !== "object") throw new AttachmentError("Attachment payload is required", 400);
    const list = this.chatList(chat);
    const built = await this.build(chat, input);
    const existing = this.dedupe(chat, built.contentKey, built.kind, built.path);
    if (existing) return toSummary(existing);
    if (list.length >= this.limits.maxAttachments) {
      throw new AttachmentError(`Attachment limit reached (${this.limits.maxAttachments} per chat)`, 409);
    }
    const tokens = built.binary ? 0 : estimateTokens(built.content);
    if (this.chatTokens(chat) + tokens > this.limits.maxChatTokens) {
      throw new AttachmentError(
        `Attachment budget exceeded: this chat already uses ${this.chatTokens(chat)} of ${this.limits.maxChatTokens} attachment tokens`,
        413,
      );
    }
    const payloadKey = built.contentKey;
    if (!this.payloads.has(payloadKey)) this.payloads.set(payloadKey, built.content);
    // Bound the shared payload store: drop oldest when it grows past 200 entries.
    if (this.payloads.size > 200) {
      const first = this.payloads.keys().next().value;
      if (first !== undefined) this.payloads.delete(first);
    }
    const preview = this.makePreview(built.content, built.binary);
    const stored: StoredAttachment = {
      id: newId("att"),
      chatId: chat,
      kind: built.kind,
      name: built.name,
      ...(built.path ? { path: built.path } : {}),
      size: built.size,
      tokens,
      hash: hashText(`${built.kind}:${built.path ?? ""}:${built.size}:${built.contentKey}`).slice(0, 12),
      preview,
      ...(built.binary ? { binary: true } : {}),
      truncated: built.truncated,
      createdAt: Date.now(),
      contentKey: payloadKey,
      content: built.binary ? undefined : built.content,
    };
    list.push(stored);
    return toSummary(stored);
  }

  private makePreview(content: string, binary?: boolean): string {
    if (binary) return "(binary image — metadata only)";
    return truncateChars(content.replace(/\s+/g, " ").trim(), 280);
  }

  list(chatId: string): AttachmentSummary[] {
    return this.chatList(chatId).map(toSummary);
  }

  get(chatId: string, id: string): StoredAttachment | null {
    return this.chatList(chatId).find((a) => a.id === id) ?? null;
  }

  remove(chatId: string, id: string): boolean {
    const list = this.chatList(chatId);
    const idx = list.findIndex((a) => a.id === id);
    if (idx < 0) return false;
    list.splice(idx, 1);
    this.gcPayloads();
    return true;
  }

  clear(chatId: string): number {
    const count = this.chatList(chatId).length;
    this.byChat.delete(chatId);
    this.gcPayloads();
    return count;
  }

  /** Drop stored payloads no attachment references anymore. */
  private gcPayloads(): void {
    const used = new Set<string>();
    for (const list of this.byChat.values()) for (const a of list) used.add(a.contentKey);
    for (const key of [...this.payloads.keys()]) if (!used.has(key)) this.payloads.delete(key);
  }

  /** Content for context building, deduped and ordered by relevance to the query. */
  forContext(chatId: string, query: string, maxTokens = 4000): AttachmentInput[] {
    return this.renderContext(this.chatList(chatId), query, maxTokens);
  }

  /**
   * Consume every queued attachment for one outgoing prompt. The queue is
   * cleared atomically, so an attachment is sent exactly once even if the
   * model call has to be retried or parked.
   */
  take(chatId: string, query: string, maxTokens = 3000): AttachmentInput[] {
    const list = this.chatList(chatId);
    if (list.length === 0) return [];
    const out = this.renderContext(list, query, maxTokens);
    this.byChat.delete(chatId);
    this.gcPayloads();
    return out;
  }

  private renderContext(list: StoredAttachment[], query: string, maxTokens: number): AttachmentInput[] {
    const usable = list.filter((a) => a.kind !== "image" && !a.binary);
    if (usable.length === 0) return [];
    const terms = query.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 3);
    const scored = usable.map((a) => {
      const hay = `${a.name} ${a.path ?? ""} ${a.preview}`.toLowerCase();
      let score = a.kind === "selection" || a.kind === "error" || a.kind === "terminal" ? 2 : 0;
      for (const t of terms) if (hay.includes(t)) score += 1;
      return { a, score };
    });
    scored.sort((x, y) => y.score - x.score || y.a.createdAt - x.a.createdAt);
    const out: AttachmentInput[] = [];
    let used = 0;
    for (const { a } of scored) {
      const content = a.content ?? this.payloads.get(a.contentKey) ?? "";
      if (!content) continue;
      const tokens = estimateTokens(content);
      if (used + tokens > maxTokens) {
        const left = maxTokens - used;
        if (left < 200) continue;
        out.push({ kind: a.kind, name: a.name, path: a.path, content: truncateChars(content, left * 4) });
        used = maxTokens;
        continue;
      }
      out.push({ kind: a.kind, name: a.name, path: a.path, content });
      used += tokens;
    }
    return out;
  }

  /** Serializable queue state so pending attachments survive a server restart. */
  persistState(): { version: 1; chats: Record<string, StoredAttachment[]> } {
    const chats: Record<string, StoredAttachment[]> = {};
    for (const [chatId, list] of this.byChat) {
      if (list.length > 0) chats[chatId] = list.map((a) => ({ ...a }));
    }
    return { version: 1, chats };
  }

  hydrateState(data: unknown): void {
    if (!data || typeof data !== "object") return;
    const raw = (data as { chats?: unknown }).chats;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    this.byChat.clear();
    this.payloads.clear();
    for (const [chatId, list] of Object.entries(raw as Record<string, unknown>)) {
      if (!chatId || !Array.isArray(list)) continue;
      const restored: StoredAttachment[] = [];
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const a = item as Partial<StoredAttachment>;
        if (typeof a.id !== "string" || typeof a.name !== "string" || !VALID_KINDS.includes(a.kind as AttachmentKind)) continue;
        const content = typeof a.content === "string" ? a.content : undefined;
        const contentKey = typeof a.contentKey === "string" ? a.contentKey : hashText(content ?? "");
        if (content !== undefined && !this.payloads.has(contentKey)) this.payloads.set(contentKey, content);
        restored.push({
          id: a.id,
          chatId,
          kind: a.kind as AttachmentKind,
          name: a.name,
          ...(typeof a.path === "string" ? { path: a.path } : {}),
          size: typeof a.size === "number" ? a.size : (content?.length ?? 0),
          tokens: typeof a.tokens === "number" ? a.tokens : estimateTokens(content ?? ""),
          hash: typeof a.hash === "string" ? a.hash : "",
          preview: typeof a.preview === "string" ? a.preview : "",
          ...(content !== undefined ? { content } : {}),
          truncated: Boolean(a.truncated),
          ...(a.missing ? { missing: true } : {}),
          ...(a.binary ? { binary: true } : {}),
          createdAt: typeof a.createdAt === "number" ? a.createdAt : Date.now(),
          contentKey,
        });
      }
      if (restored.length > 0) this.byChat.set(chatId, restored);
    }
  }
}

/** Lean descriptors stored on a sent user message. */
export function toFeedAttachments(list: AttachmentSummary[]): FeedAttachment[] {
  return list.map((a) => ({
    id: a.id,
    kind: a.kind,
    name: a.name,
    ...(a.path ? { path: a.path } : {}),
    size: a.size,
    tokens: a.tokens,
    truncated: a.truncated,
    ...(a.missing ? { missing: true } : {}),
    ...(a.binary ? { binary: true } : {}),
  }));
}

function toSummary(a: StoredAttachment): AttachmentSummary {
  return {
    id: a.id,
    kind: a.kind,
    name: a.name,
    ...(a.path ? { path: a.path } : {}),
    size: a.size,
    tokens: a.tokens,
    preview: a.preview,
    truncated: a.truncated,
    ...(a.missing ? { missing: true } : {}),
    ...(a.binary ? { binary: true } : {}),
  };
}
