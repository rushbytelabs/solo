/**
 * SOLO — project memory engine.
 *
 * Workspace-scoped, persistent, versioned. Distinguishes verified project facts
 * from speculative agent proposals: only verified entries are injected into
 * model context, and only a user (or an explicit user action) can promote a
 * proposal. The editable memory document round-trips through `applyDocument`.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  MEMORY_KINDS,
  type MemoryConflict,
  type MemoryEntry,
  type MemoryKind,
  type MemoryRevision,
  type MemorySnapshot,
  type MemorySource,
  type MemoryStats,
  type MemoryStatus,
} from "../../shared/intelligence.ts";
import { newId } from "./ids.ts";
import { estimateTokens, tokenizeQuery } from "./text.ts";

const TEXT_MAX = 2000;
const TAGS_MAX = 12;
const HISTORY_LIMIT = 250;
const DOC_MAX_ENTRIES = 400;

interface MemoryFile {
  version: 1;
  entries: MemoryEntry[];
  history: MemoryRevision[];
  updatedAt: number | null;
}

export interface MemoryAddInput {
  kind: MemoryKind;
  text: string;
  status?: MemoryStatus;
  source?: MemorySource;
  tags?: string[];
}

export interface MemoryUpdatePatch {
  kind?: MemoryKind;
  text?: string;
  tags?: string[];
  status?: MemoryStatus;
}

export interface MemoryUpdateOptions {
  /** Optimistic concurrency: the revision the caller last saw. */
  expectRev?: number;
  /** How to handle a revision mismatch: report a conflict (default) or overwrite. */
  onConflict?: "report" | "replace" | "merge";
  by?: string;
}

function normalizeText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function normalizeTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  const out: string[] = [];
  for (const tag of tags) {
    const t = String(tag).trim().toLowerCase().slice(0, 32);
    if (t && !out.includes(t)) out.push(t);
    if (out.length >= TAGS_MAX) break;
  }
  return out;
}

function isKind(v: unknown): v is MemoryKind {
  return typeof v === "string" && (MEMORY_KINDS as string[]).includes(v);
}

function cleanEntry(raw: unknown): MemoryEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const text = normalizeText(String(r.text ?? "")).slice(0, TEXT_MAX);
  if (!text) return null;
  const kind = isKind(r.kind) ? r.kind : "status";
  const status: MemoryStatus = r.status === "verified" ? "verified" : "proposed";
  const source: MemorySource =
    r.source === "user" || r.source === "agent" || r.source === "import" || r.source === "system" ? r.source : "agent";
  const createdAt = typeof r.createdAt === "number" && Number.isFinite(r.createdAt) ? r.createdAt : Date.now();
  const updatedAt = typeof r.updatedAt === "number" && Number.isFinite(r.updatedAt) ? r.updatedAt : createdAt;
  const rev = typeof r.rev === "number" && Number.isFinite(r.rev) && r.rev >= 1 ? Math.floor(r.rev) : 1;
  const entry: MemoryEntry = {
    id: typeof r.id === "string" && r.id ? r.id : newId("mem"),
    kind,
    text,
    status,
    source,
    tags: normalizeTags(r.tags),
    createdAt,
    updatedAt,
    rev,
  };
  if (status === "verified") {
    entry.verifiedAt = typeof r.verifiedAt === "number" ? r.verifiedAt : updatedAt;
    entry.verifiedBy = typeof r.verifiedBy === "string" ? r.verifiedBy : source === "user" ? "user" : "system";
  }
  return entry;
}

export class MemoryStore {
  private entries = new Map<string, MemoryEntry>();
  private historyLog: MemoryRevision[] = [];
  private updatedAt: number | null = null;
  private readonly file: string | null;
  private readonly onChange: () => void;
  private readonly now: () => number;

  constructor(opts: { file?: string | null; onChange?: () => void; now?: () => number } = {}) {
    this.file = opts.file ?? null;
    this.onChange = opts.onChange ?? (() => {});
    this.now = opts.now ?? (() => Date.now());
    this.load();
  }

  private load(): void {
    if (!this.file || !existsSync(this.file)) return;
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as Partial<MemoryFile>;
      if (Array.isArray(raw.entries)) {
        for (const item of raw.entries) {
          const entry = cleanEntry(item);
          if (entry) this.entries.set(entry.id, entry);
          if (this.entries.size >= DOC_MAX_ENTRIES) break;
        }
      }
      if (Array.isArray(raw.history)) this.historyLog = raw.history.slice(0, HISTORY_LIMIT);
      this.updatedAt = typeof raw.updatedAt === "number" ? raw.updatedAt : null;
    } catch {
      /* corrupt file: start empty rather than crash the service */
    }
  }

  private persist(): void {
    if (!this.file) return;
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      const data: MemoryFile = {
        version: 1,
        entries: [...this.entries.values()],
        history: this.historyLog.slice(0, HISTORY_LIMIT),
        updatedAt: this.updatedAt,
      };
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
      renameSync(tmp, this.file);
    } catch {
      /* persistence failures must not break the agent loop */
    }
  }

  private commit(action: MemoryRevision["action"], before: MemoryEntry | null, after: MemoryEntry | null, by: string): void {
    const at = this.now();
    this.updatedAt = at;
    const afterStamped = after ? { ...after, updatedAt: at } : null;
    if (afterStamped && after) this.entries.set(after.id, afterStamped);
    if (!afterStamped && before) this.entries.delete(before.id);
    this.historyLog.unshift({
      id: newId("mrev"),
      entryId: afterStamped?.id ?? before?.id ?? "unknown",
      at,
      action,
      by,
      before: before ? { ...before } : null,
      after: afterStamped ? { ...afterStamped } : null,
    });
    if (this.historyLog.length > HISTORY_LIMIT) this.historyLog.length = HISTORY_LIMIT;
    this.persist();
    this.onChange();
  }

  private computeStats(): MemoryStats {
    let verified = 0;
    let proposed = 0;
    for (const e of this.entries.values()) {
      if (e.status === "verified") verified++;
      else proposed++;
    }
    return { verified, proposed, updatedAt: this.updatedAt };
  }

  stats(): MemoryStats {
    return this.computeStats();
  }

  /** Replace in-memory state from persisted `{ entries, history, updatedAt }`. */
  hydrate(data: unknown): void {
    if (!data || typeof data !== "object") return;
    const raw = data as Partial<MemoryFile> & { entries?: unknown };
    if (Array.isArray(raw.entries)) {
      this.entries.clear();
      for (const item of raw.entries) {
        const entry = cleanEntry(item);
        if (entry) this.entries.set(entry.id, entry);
        if (this.entries.size >= DOC_MAX_ENTRIES) break;
      }
    }
    if (Array.isArray(raw.history)) this.historyLog = raw.history.slice(0, HISTORY_LIMIT);
    this.updatedAt = typeof raw.updatedAt === "number" ? raw.updatedAt : null;
    this.persist();
    this.onChange();
  }

  list(filter: { status?: MemoryStatus; kind?: MemoryKind; query?: string } = {}): MemoryEntry[] {
    let list = [...this.entries.values()];
    if (filter.status) list = list.filter((e) => e.status === filter.status);
    if (filter.kind) list = list.filter((e) => e.kind === filter.kind);
    if (filter.query) list = this.rank(list, filter.query);
    else list.sort((a, b) => b.updatedAt - a.updatedAt || a.createdAt - b.createdAt);
    return list.map((e) => ({ ...e }));
  }

  get(id: string): MemoryEntry | null {
    const e = this.entries.get(id);
    return e ? { ...e } : null;
  }

  private rank(list: MemoryEntry[], query: string): MemoryEntry[] {
    const terms = tokenizeQuery(query);
    if (terms.length === 0) return list.sort((a, b) => b.updatedAt - a.updatedAt);
    const scored = list.map((e) => {
      const hay = `${e.kind} ${e.tags.join(" ")} ${e.text}`.toLowerCase();
      let score = 0;
      for (const t of terms) if (hay.includes(t)) score += t.length >= 4 ? 2 : 1;
      if (e.status === "verified") score += 0.5;
      return { e, score };
    });
    return scored
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score || b.e.updatedAt - a.e.updatedAt)
      .map((s) => s.e);
  }

  search(query: string, status?: MemoryStatus): MemoryEntry[] {
    return this.rank([...this.entries.values()], query).filter((e) => !status || e.status === status).map((e) => ({ ...e }));
  }

  /**
   * Add an entry. Identical text in the same kind is deduplicated (returns the
   * existing entry). Agent-sourced entries default to `proposed`.
   */
  add(input: MemoryAddInput, by?: string): MemoryEntry {
    const text = normalizeText(String(input.text ?? "")).slice(0, TEXT_MAX);
    if (!text) throw new Error("Memory text is required");
    const kind: MemoryKind = isKind(input.kind) ? input.kind : "status";
    const source: MemorySource = input.source ?? "user";
    const status: MemoryStatus = input.status ?? (source === "user" || source === "system" || source === "import" ? "verified" : "proposed");
    for (const existing of this.entries.values()) {
      if (existing.kind === kind && existing.text.toLowerCase() === text.toLowerCase()) return { ...existing };
    }
    if (this.entries.size >= DOC_MAX_ENTRIES) throw new Error("Project memory is full");
    const at = this.now();
    const entry: MemoryEntry = {
      id: newId("mem"),
      kind,
      text,
      status,
      source,
      tags: normalizeTags(input.tags),
      createdAt: at,
      updatedAt: at,
      rev: 1,
    };
    if (status === "verified") {
      entry.verifiedAt = at;
      entry.verifiedBy = by ?? (source === "agent" ? "user" : source);
    }
    this.commit("created", null, entry, by ?? source);
    return { ...(this.entries.get(entry.id) as MemoryEntry) };
  }

  /** Agent-proposed fact. Always `proposed` until a user promotes it. */
  propose(text: string, kind: MemoryKind = "status", tags: string[] = []): MemoryEntry {
    return this.add({ kind, text, status: "proposed", source: "agent", tags }, "agent");
  }

  update(id: string, patch: MemoryUpdatePatch, opts: MemoryUpdateOptions = {}): MemoryEntry | MemoryConflict | null {
    const current = this.entries.get(id);
    if (!current) return null;
    const by = opts.by ?? "user";
    const mode = opts.onConflict ?? "report";
    if (opts.expectRev !== undefined && opts.expectRev !== current.rev && mode === "report") {
      const incomingKind: MemoryKind = isKind(patch.kind) ? patch.kind : current.kind;
      const incomingText = patch.text !== undefined ? normalizeText(patch.text).slice(0, TEXT_MAX) : current.text;
      return {
        conflict: true,
        entryId: id,
        current: { ...current },
        incoming: { kind: incomingKind, text: incomingText, tags: patch.tags ? normalizeTags(patch.tags) : current.tags },
      };
    }
    const before = { ...current };
    let text = patch.text !== undefined ? normalizeText(patch.text).slice(0, TEXT_MAX) : current.text;
    if (!text) throw new Error("Memory text is required");
    if (mode === "merge" && opts.expectRev !== undefined && patch.text !== undefined && opts.expectRev !== current.rev) {
      // Stale writer: append only what the stale writer did not already see.
      if (!current.text.includes(normalizeText(patch.text))) text = `${current.text} ${normalizeText(patch.text)}`.slice(0, TEXT_MAX);
      else text = current.text;
    }
    const kind: MemoryKind = isKind(patch.kind) ? patch.kind : current.kind;
    const status: MemoryStatus = patch.status === "verified" || patch.status === "proposed" ? patch.status : current.status;
    for (const other of this.entries.values()) {
      if (other.id !== id && other.kind === kind && other.text.toLowerCase() === text.toLowerCase()) {
        throw new Error("An identical memory entry already exists");
      }
    }
    const after: MemoryEntry = {
      ...current,
      kind,
      text,
      tags: patch.tags !== undefined ? normalizeTags(patch.tags) : current.tags,
      status,
      rev: current.rev + 1,
    };
    if (status === "verified" && before.status !== "verified") {
      after.verifiedAt = this.now();
      after.verifiedBy = by;
    } else if (status === "verified") {
      after.verifiedAt = current.verifiedAt;
      after.verifiedBy = current.verifiedBy;
    } else {
      delete after.verifiedAt;
      delete after.verifiedBy;
    }
    const action: MemoryRevision["action"] = before.status === "proposed" && status === "verified" ? "promoted" : "updated";
    this.commit(action, before, after, by);
    return { ...(this.entries.get(id) as MemoryEntry) };
  }

  promote(id: string, by = "user"): MemoryEntry | null {
    const current = this.entries.get(id);
    if (!current) return null;
    if (current.status === "verified") return { ...current };
    const after: MemoryEntry = {
      ...current,
      status: "verified",
      verifiedAt: this.now(),
      verifiedBy: by,
      rev: current.rev + 1,
    };
    this.commit("promoted", { ...current }, after, by);
    return { ...(this.entries.get(id) as MemoryEntry) };
  }

  remove(id: string, by = "user"): boolean {
    const current = this.entries.get(id);
    if (!current) return false;
    this.commit("deleted", { ...current }, null, by);
    return true;
  }

  history(entryId?: string): MemoryRevision[] {
    return this.historyLog
      .filter((r) => !entryId || r.entryId === entryId)
      .map((r) => ({ ...r, before: r.before ? { ...r.before } : null, after: r.after ? { ...r.after } : null }));
  }

  /** Canonical markdown snapshot the UI and prompt builder share. */
  document(): string {
    const verified = [...this.entries.values()].filter((e) => e.status === "verified").sort((a, b) => a.kind.localeCompare(b.kind) || a.createdAt - b.createdAt);
    const proposed = [...this.entries.values()].filter((e) => e.status === "proposed").sort((a, b) => b.updatedAt - a.updatedAt);
    const line = (e: MemoryEntry) => `- [${e.kind}] ${e.text}${e.tags.length ? ` #${e.tags.join(" #")}` : ""}`;
    return [
      "# SOLO project memory",
      "",
      "<!-- Edit this document and save it to sync the project memory. -->",
      "<!-- Verified facts are used as context. Proposed items are unconfirmed agent notes. -->",
      "",
      "## Verified",
      ...(verified.length ? verified.map(line) : ["- (empty)"]),
      "",
      "## Proposed",
      ...(proposed.length ? proposed.map(line) : ["- (empty)"]),
      "",
    ].join("\n");
  }

  /** Parse an edited memory document and reconcile entries against it. */
  applyDocument(markdown: string, by = "user"): MemorySnapshot {
    const sections: Record<"verified" | "proposed", Array<{ kind: MemoryKind; text: string; tags: string[] }>> = { verified: [], proposed: [] };
    let current: MemoryStatus = "verified";
    for (const rawLine of String(markdown ?? "").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (/^##\s+verified/i.test(line)) {
        current = "verified";
        continue;
      }
      if (/^##\s+proposed/i.test(line)) {
        current = "proposed";
        continue;
      }
      if (line.startsWith("#")) continue;
      if (!/^[-*]\s+/.test(line)) continue;
      const body = line.replace(/^[-*]\s+/, "").trim();
      if (!body || /^\(empty\)$/i.test(body)) continue;
      const kindMatch = body.match(/^\[([a-z]+)\]\s*/i);
      const rawKind = kindMatch ? kindMatch[1].toLowerCase() : "status";
      const kind: MemoryKind = isKind(rawKind) ? rawKind : "status";
      const rest = kindMatch ? body.slice(kindMatch[0].length) : body;
      const tags: string[] = [];
      const text = rest
        .replace(/\s+#([A-Za-z0-9_-]+)/g, (_m, tag: string) => {
          tags.push(tag);
          return "";
        })
        .trim()
        .slice(0, TEXT_MAX);
      if (text) sections[current].push({ kind, text, tags });
    }

    const wanted = new Map<string, { kind: MemoryKind; text: string; tags: string[]; status: MemoryStatus }>();
    for (const status of ["verified", "proposed"] as const) {
      for (const item of sections[status]) {
        wanted.set(`${item.kind}|${item.text.toLowerCase()}`, { ...item, status });
      }
    }
    const kept = new Set<string>();
    for (const entry of [...this.entries.values()]) {
      const key = `${entry.kind}|${entry.text.toLowerCase()}`;
      const target = wanted.get(key);
      if (!target) {
        this.commit("deleted", { ...entry }, null, by);
        continue;
      }
      kept.add(key);
      if (target.status !== entry.status) {
        if (target.status === "verified") this.promote(entry.id, by);
        else {
          const after: MemoryEntry = { ...entry, status: "proposed", rev: entry.rev + 1 };
          delete after.verifiedAt;
          delete after.verifiedBy;
          this.commit("updated", { ...entry }, after, by);
        }
      }
    }
    for (const [key, target] of wanted) {
      if (kept.has(key)) continue;
      if (this.entries.size >= DOC_MAX_ENTRIES) break;
      // The document was saved by `by`; entries are attributed to that editor,
      // but an imported "proposed" line stays proposed.
      this.add(
        {
          kind: target.kind,
          text: target.text,
          tags: target.tags,
          status: target.status,
          source: target.status === "verified" ? (by === "agent" ? "agent" : "user") : "agent",
        },
        by,
      );
    }
    this.persist();
    this.onChange();
    return this.snapshot();
  }

  /** Verified facts only, budgeted by approximate tokens. */
  renderForPrompt(maxTokens = 500): string {
    const verified = [...this.entries.values()].filter((e) => e.status === "verified");
    if (verified.length === 0) return "";
    const lines: string[] = [];
    let used = 0;
    for (const e of verified) {
      const line = `- [${e.kind}] ${e.text}`;
      const cost = estimateTokens(line);
      if (used + cost > maxTokens) break;
      lines.push(line);
      used += cost;
    }
    if (lines.length === 0) return "";
    return ["Project memory (verified facts; may be stale — trust the code over memory if they disagree):", ...lines].join("\n");
  }

  snapshot(): MemorySnapshot {
    const entries = [...this.entries.values()].map((e) => ({ ...e })).sort((a, b) => b.updatedAt - a.updatedAt);
    return {
      entries,
      stats: this.computeStats(),
      document: this.document(),
      historyCount: this.historyLog.length,
    };
  }

  /** Replace everything from an exported snapshot (imports start as-is). */
  importSnapshot(entries: unknown[], history: unknown[] = []): MemorySnapshot {
    this.entries.clear();
    this.historyLog = [];
    for (const raw of entries) {
      const entry = cleanEntry(raw);
      if (entry && this.entries.size < DOC_MAX_ENTRIES) this.entries.set(entry.id, entry);
    }
    for (const raw of history) {
      if (this.historyLog.length >= HISTORY_LIMIT) break;
      if (raw && typeof raw === "object" && "action" in raw && "entryId" in raw) this.historyLog.push(raw as MemoryRevision);
    }
    this.updatedAt = this.now();
    this.persist();
    this.onChange();
    return this.snapshot();
  }
}
