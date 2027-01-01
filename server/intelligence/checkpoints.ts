/**
 * SOLO — AI checkpoint orchestration.
 *
 * Snapshot storage belongs to Agent 2. This module only *requests* checkpoints
 * before significant AI modifications, associates them with tasks, tracks
 * which files changed, and asks for a restore when the user rolls back.
 *
 * Two adapters are provided:
 *  - Agent2CheckpointProvider — delegates to the workspace snapshot service.
 *  - LocalCheckpointProvider — a minimal file-copy fallback used only when no
 *    Agent 2 snapshot service is wired (virtual/in-memory in mock mode).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { CheckpointMeta, CheckpointRollbackResult } from "../../shared/intelligence.ts";
import { newId } from "./ids.ts";

export interface CheckpointHost {
  listFiles(): Promise<string[]>;
  readFile(rel: string): Promise<string | null>;
  writeFile(rel: string, content: string): Promise<void>;
  deleteFile(rel: string): Promise<void>;
}

export interface CheckpointProvider {
  readonly kind: CheckpointMeta["provider"];
  create(input: { label: string; taskId: string | null; files?: string[] }): Promise<CheckpointMeta>;
  restore(id: string, opts?: { files?: string[] }): Promise<CheckpointRollbackResult>;
  list(): CheckpointMeta[];
  markModified?(id: string, files: string[]): void;
}

/** Interface exposed by Agent 2's workspace snapshot service. */
export interface Agent2SnapshotService {
  createSnapshot(input: { label: string; files?: string[] }): Promise<{ id: string; files?: string[]; bytes?: number }>;
  restoreSnapshot(
    id: string,
    opts?: { files?: string[] },
  ): Promise<{ restored?: string[]; removed?: string[]; missing?: string[] } | void>;
  listSnapshots?(): Promise<Array<{ id: string; label: string; createdAt: number; files?: string[]; bytes?: number }>>;
}

export class Agent2CheckpointProvider implements CheckpointProvider {
  readonly kind = "agent2" as const;
  private readonly svc: Agent2SnapshotService;
  private metas: CheckpointMeta[] = [];

  constructor(svc: Agent2SnapshotService) {
    this.svc = svc;
  }

  async create(input: { label: string; taskId: string | null; files?: string[] }): Promise<CheckpointMeta> {
    const snap = await this.svc.createSnapshot({ label: input.label, ...(input.files ? { files: input.files } : {}) });
    const meta: CheckpointMeta = {
      id: snap.id,
      taskId: input.taskId,
      label: input.label,
      createdAt: Date.now(),
      files: snap.files ?? input.files ?? [],
      bytes: snap.bytes ?? 0,
      provider: "agent2",
      status: "ready",
    };
    this.metas.unshift(meta);
    return { ...meta };
  }

  async restore(id: string, opts?: { files?: string[] }): Promise<CheckpointRollbackResult> {
    const res = (await this.svc.restoreSnapshot(id, opts)) ?? {};
    const meta = this.metas.find((m) => m.id === id);
    if (meta) {
      meta.status = "restored";
      meta.restoredAt = Date.now();
      meta.restoredFiles = res.restored ?? [];
    }
    return {
      checkpointId: id,
      restored: res.restored ?? [],
      removed: res.removed ?? [],
      missing: res.missing ?? [],
    };
  }

  list(): CheckpointMeta[] {
    return this.metas.map((m) => ({ ...m, files: [...m.files], restoredFiles: m.restoredFiles ? [...m.restoredFiles] : undefined }));
  }

  markModified(id: string, files: string[]): void {
    const meta = this.metas.find((m) => m.id === id);
    if (meta) meta.modifiedFiles = [...new Set([...(meta.modifiedFiles ?? []), ...files])];
  }
}

export interface LocalCheckpointOptions {
  /** Directory for persisted snapshots; null keeps them in memory (mock mode). */
  dir: string | null;
  host: CheckpointHost;
  maxFiles?: number;
  maxFileBytes?: number;
  keep?: number;
}

interface StoredSnapshot {
  meta: CheckpointMeta;
  files: Record<string, string>;
}

/**
 * Minimal fallback snapshot provider: copies text files into a checkpoint
 * folder (or memory). Intended for tests and for running without Agent 2's
 * service; never a second snapshot engine when Agent 2 is present.
 */
export class LocalCheckpointProvider implements CheckpointProvider {
  readonly kind: CheckpointMeta["provider"];
  private readonly dir: string | null;
  private readonly host: CheckpointHost;
  private readonly maxFiles: number;
  private readonly maxFileBytes: number;
  private readonly keep: number;
  private index: Map<string, CheckpointMeta> = new Map();
  private memoryBlobs = new Map<string, StoredSnapshot>();

  constructor(opts: LocalCheckpointOptions) {
    this.dir = opts.dir;
    this.host = opts.host;
    this.kind = opts.dir === null ? "virtual" : "local-fallback";
    this.maxFiles = opts.maxFiles ?? 500;
    this.maxFileBytes = opts.maxFileBytes ?? 256 * 1024;
    this.keep = opts.keep ?? 20;
    this.loadIndex();
  }

  private indexFile(): string | null {
    return this.dir ? path.join(this.dir, "index.json") : null;
  }

  private loadIndex(): void {
    const file = this.indexFile();
    if (!file || !existsSync(file)) return;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { snapshots?: CheckpointMeta[] };
      for (const meta of parsed.snapshots ?? []) {
        if (meta && typeof meta.id === "string") this.index.set(meta.id, meta);
      }
    } catch {
      /* ignore corrupt index */
    }
  }

  private saveIndex(): void {
    const file = this.indexFile();
    if (!file) return;
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify({ snapshots: [...this.index.values()] }, null, 2), "utf8");
      renameSync(tmp, file);
    } catch {
      /* best effort */
    }
  }

  private blobFile(id: string): string | null {
    return this.dir ? path.join(this.dir, `${id}.json`) : null;
  }

  async create(input: { label: string; taskId: string | null; files?: string[] }): Promise<CheckpointMeta> {
    const id = newId("ckpt");
    const candidates = input.files && input.files.length > 0 ? input.files : await this.host.listFiles();
    const files: Record<string, string> = {};
    let bytes = 0;
    let count = 0;
    for (const rel of candidates.slice(0, this.maxFiles)) {
      const content = await this.host.readFile(rel);
      if (content === null) continue;
      if (Buffer.byteLength(content, "utf8") > this.maxFileBytes) continue;
      files[rel] = content;
      bytes += Buffer.byteLength(content, "utf8");
      count++;
    }
    const meta: CheckpointMeta = {
      id,
      taskId: input.taskId,
      label: input.label,
      createdAt: Date.now(),
      files: Object.keys(files),
      bytes,
      provider: this.kind,
      status: "ready",
    };
    if (this.dir) {
      mkdirSync(this.dir, { recursive: true });
      const blob = this.blobFile(id)!;
      writeFileSync(blob, JSON.stringify({ meta, files }), "utf8");
    } else {
      this.memoryBlobs.set(id, { meta, files });
    }
    this.index.set(id, meta);
    this.trim();
    this.saveIndex();
    return { ...meta, files: [...meta.files] };
  }

  private loadBlob(id: string): StoredSnapshot | null {
    if (!this.dir) return this.memoryBlobs.get(id) ?? null;
    const blob = this.blobFile(id);
    if (!blob || !existsSync(blob)) return null;
    try {
      return JSON.parse(readFileSync(blob, "utf8")) as StoredSnapshot;
    } catch {
      return null;
    }
  }

  async restore(id: string, opts?: { files?: string[] }): Promise<CheckpointRollbackResult> {
    const stored = this.loadBlob(id);
    if (!stored) throw new Error(`Checkpoint not found: ${id}`);
    const wanted = opts?.files && opts.files.length > 0 ? new Set(opts.files.filter((f) => f in stored.files)) : null;
    const restored: string[] = [];
    const missing: string[] = [];
    if (opts?.files && opts.files.length > 0) {
      for (const rel of opts.files) {
        if (!(rel in stored.files)) missing.push(rel);
      }
    }
    for (const [rel, content] of Object.entries(stored.files)) {
      if (wanted && !wanted.has(rel)) continue;
      await this.host.writeFile(rel, content);
      restored.push(rel);
    }
    const removed: string[] = [];
    if (!wanted) {
      // Full restore: remove files that appeared after the checkpoint.
      const current = await this.host.listFiles();
      for (const rel of current) {
        if (!(rel in stored.files)) {
          await this.host.deleteFile(rel);
          removed.push(rel);
        }
      }
    }
    const meta = this.index.get(id);
    if (meta) {
      meta.status = "restored";
      meta.restoredAt = Date.now();
      meta.restoredFiles = restored;
      this.saveIndex();
    }
    return { checkpointId: id, restored, removed, missing };
  }

  list(): CheckpointMeta[] {
    return [...this.index.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((m) => ({ ...m, files: [...m.files], restoredFiles: m.restoredFiles ? [...m.restoredFiles] : undefined }));
  }

  markModified(id: string, files: string[]): void {
    const meta = this.index.get(id);
    if (!meta) return;
    meta.modifiedFiles = [...new Set([...(meta.modifiedFiles ?? []), ...files])];
    this.saveIndex();
  }

  private trim(): void {
    const sorted = [...this.index.values()].sort((a, b) => b.createdAt - a.createdAt);
    for (const old of sorted.slice(this.keep)) {
      this.index.delete(old.id);
      this.memoryBlobs.delete(old.id);
      const blob = this.blobFile(old.id);
      if (blob && existsSync(blob)) {
        try {
          unlinkSync(blob);
        } catch {
          /* ignore */
        }
      }
    }
  }
}

export interface CheckpointCoordinatorOptions {
  host: CheckpointHost;
  /** Agent 2 snapshot service when available. */
  agent2?: Agent2SnapshotService | null;
  /** Directory for the local fallback when Agent 2 is absent. Null = memory. */
  fallbackDir?: string | null;
  /** Force the in-memory provider (mock mode). */
  virtual?: boolean;
  keep?: number;
  onChange?: () => void;
  onEvent?: (event: { type: "checkpoint_created" | "rollback"; meta: CheckpointMeta; result?: CheckpointRollbackResult; taskId: string | null }) => void;
}

export class CheckpointCoordinator {
  readonly provider: CheckpointProvider;
  private readonly onChange: () => void;
  private readonly onEvent: CheckpointCoordinatorOptions["onEvent"];
  private metas: CheckpointMeta[] = [];

  constructor(opts: CheckpointCoordinatorOptions) {
    this.onChange = opts.onChange ?? (() => {});
    this.onEvent = opts.onEvent;
    if (!opts.virtual && opts.agent2) {
      this.provider = new Agent2CheckpointProvider(opts.agent2);
    } else {
      this.provider = new LocalCheckpointProvider({
        dir: opts.virtual ? null : (opts.fallbackDir ?? null),
        host: opts.host,
        keep: opts.keep,
      });
    }
  }

  get kind(): CheckpointMeta["provider"] {
    return this.provider.kind;
  }

  async createCheckpoint(input: { taskId: string | null; label?: string; files?: string[] }): Promise<CheckpointMeta> {
    const meta = await this.provider.create({
      label: input.label ?? "Before AI changes",
      taskId: input.taskId,
      ...(input.files ? { files: input.files } : {}),
    });
    this.metas.unshift(meta);
    if (this.metas.length > 30) this.metas.length = 30;
    this.onEvent?.({ type: "checkpoint_created", meta, taskId: input.taskId });
    this.onChange();
    return meta;
  }

  markModified(checkpointId: string, files: string[]): void {
    this.provider.markModified?.(checkpointId, files);
    const meta = this.metas.find((m) => m.id === checkpointId);
    if (meta) meta.modifiedFiles = [...new Set([...(meta.modifiedFiles ?? []), ...files])];
    this.onChange();
  }

  async rollback(checkpointId: string, opts?: { files?: string[] }): Promise<CheckpointRollbackResult> {
    const meta = this.metas.find((m) => m.id === checkpointId) ?? this.list().find((m) => m.id === checkpointId);
    const result = await this.provider.restore(checkpointId, opts);
    if (meta) {
      meta.status = "restored";
      meta.restoredAt = Date.now();
      meta.restoredFiles = result.restored;
    }
    this.onEvent?.({ type: "rollback", meta: meta ?? { id: checkpointId, taskId: null, label: "Checkpoint", createdAt: Date.now(), files: [], bytes: 0, provider: this.provider.kind, status: "restored" }, result, taskId: meta?.taskId ?? null });
    this.onChange();
    return result;
  }

  /** Roll back the latest checkpoint associated with a task. */
  async rollbackTask(taskId: string): Promise<CheckpointRollbackResult | null> {
    const meta = this.metas.find((m) => m.taskId === taskId) ?? this.list().find((m) => m.taskId === taskId);
    if (!meta) return null;
    return this.rollback(meta.id, { files: meta.modifiedFiles && meta.modifiedFiles.length > 0 ? meta.modifiedFiles : undefined });
  }

  list(): CheckpointMeta[] {
    const fromProvider = this.provider.list();
    const byId = new Map<string, CheckpointMeta>();
    for (const m of fromProvider) byId.set(m.id, m);
    for (const m of this.metas) if (!byId.has(m.id)) byId.set(m.id, m);
    return [...byId.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, 30);
  }

  get(id: string): CheckpointMeta | null {
    return this.list().find((m) => m.id === id) ?? null;
  }
}
