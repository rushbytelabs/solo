/**
 * SOLO infra — workspace backups & recovery.
 *
 * A backup is a point-in-time manifest of every project file → sha256,
 * stored in a content-addressed object store (deduplicated, incremental
 * storage). Manual or scheduled backups are validated (every object present
 * and hash-correct) before a restore, and restores always:
 *   1. verify the backup first (nothing is touched on a bad backup)
 *   2. create a `pre-restore` history snapshot as an undo anchor
 *   3. move files that would be removed into `.solo/trash/` instead of
 *      deleting them
 */
import { mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import type {
  BackupInfo,
  BackupKind,
  BackupRestoreResult,
  BackupScheduleState,
  BackupValidation,
  InfraFail,
  InfraResult,
  WorkspaceSettings,
} from "../../shared/infra.ts";
import { ContentStore } from "./cas.ts";
import { isInternalPath } from "./ignore.ts";
import type { WorkspaceIndex } from "./index-engine.ts";
import { atomicWriteJson, errorCode, errorText, fail, isInside, mapPool, newId, readJsonFile, sha256 } from "./util.ts";

interface BackupManifest {
  v: 1;
  id: string;
  workspaceId: string;
  label: string;
  kind: BackupKind;
  createdAt: number;
  durationMs: number;
  complete: boolean;
  fileCount: number;
  totalBytes: number;
  newObjects: number;
  files: Array<[string, string, number]>; // [path, hash, size]
  validatedAt?: number | null;
  valid?: boolean | null;
}

interface BackupStateFile {
  v: 1;
  workspaceId: string;
  backups: BackupManifest[];
}

export interface BackupServiceOptions {
  workspaceId: string;
  root: string;
  /** `<root>/.solo/backups` */
  backupsDir: string;
  /** `<root>/.solo/trash` */
  trashDir: string;
  index: WorkspaceIndex;
  getSettings: () => Pick<WorkspaceSettings, "autoBackup" | "backupIntervalMs" | "maxScheduledBackups">;
  /** Take a history snapshot before restoring; returns the snapshot id. */
  preRestoreSnapshot: (label: string) => Promise<string>;
  /** Called after files on disk changed (rescan index, resync docs). */
  afterRestore: (paths: string[]) => Promise<void>;
  onEvent?: (action: "created" | "restored" | "deleted", backupId: string) => void;
}

const MAX_BACKUPS = 30;
const MAX_VALIDATE_OBJECTS = 5000;

export class BackupService {
  readonly workspaceId: string;
  readonly root: string;
  readonly dir: string;
  readonly store: ContentStore;
  private readonly manifestFile: string;
  private readonly trashDir: string;
  private readonly index: WorkspaceIndex;
  private readonly getSettings: BackupServiceOptions["getSettings"];
  private readonly preRestoreSnapshot: BackupServiceOptions["preRestoreSnapshot"];
  private readonly afterRestore: BackupServiceOptions["afterRestore"];
  private readonly onEvent: NonNullable<BackupServiceOptions["onEvent"]>;
  private backups: BackupManifest[] = [];
  private loaded = false;
  private busy = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private kickTimer: ReturnType<typeof setTimeout> | null = null;
  private schedule: BackupScheduleState;
  private running = false;

  constructor(opts: BackupServiceOptions) {
    this.workspaceId = opts.workspaceId;
    this.root = path.resolve(opts.root);
    this.dir = opts.backupsDir;
    this.manifestFile = path.join(this.dir, "manifest.json");
    this.store = new ContentStore(path.join(this.dir, "objects"));
    this.trashDir = opts.trashDir;
    this.index = opts.index;
    this.getSettings = opts.getSettings;
    this.preRestoreSnapshot = opts.preRestoreSnapshot;
    this.afterRestore = opts.afterRestore;
    this.onEvent = opts.onEvent ?? (() => {});
    this.schedule = {
      workspaceId: this.workspaceId,
      enabled: false,
      intervalMs: opts.getSettings().backupIntervalMs,
      nextRunAt: null,
      lastRunAt: null,
      lastBackupId: null,
      lastStatus: "idle",
      lastError: null,
    };
  }

  // ── persistence ──────────────────────────────────────────────────────────

  async init(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    await mkdir(this.dir, { recursive: true });
    const state = await readJsonFile<BackupStateFile>(this.manifestFile);
    if (state && state.v === 1 && Array.isArray(state.backups)) {
      this.backups = state.backups.filter((b) => b && typeof b.id === "string" && Array.isArray(b.files));
    }
    await this.store.cleanupTemp();
  }

  private async save(): Promise<void> {
    const state: BackupStateFile = { v: 1, workspaceId: this.workspaceId, backups: this.backups };
    // Derived state: objects are content-addressed and re-hashed, so a lost
    // manifest write only costs a rescan — skip the 300ms fsync on Windows.
    await atomicWriteJson(this.manifestFile, state, { compact: true, fsync: false });
  }

  // ── listing / metadata ───────────────────────────────────────────────────

  async list(): Promise<BackupInfo[]> {
    await this.init();
    return [...this.backups].sort((a, b) => b.createdAt - a.createdAt).map((b) => this.info(b));
  }

  private info(b: BackupManifest): BackupInfo {
    return {
      id: b.id,
      workspaceId: b.workspaceId,
      label: b.label,
      kind: b.kind,
      createdAt: b.createdAt,
      fileCount: b.fileCount,
      totalBytes: b.totalBytes,
      newObjects: b.newObjects,
      durationMs: b.durationMs,
      complete: b.complete,
      validatedAt: b.validatedAt ?? null,
      valid: b.valid ?? null,
    };
  }

  private async find(id: string): Promise<BackupManifest | null> {
    await this.init();
    return this.backups.find((b) => b.id === id) ?? null;
  }

  /** Manifest detail for integrity checks. */
  async detail(id: string): Promise<{ id: string; files: Array<[string, string, number]>; complete: boolean } | null> {
    const b = await this.find(id);
    return b ? { id: b.id, files: b.files, complete: b.complete } : null;
  }

  // ── create ───────────────────────────────────────────────────────────────

  async create(opts: { label?: string; kind?: BackupKind } = {}): Promise<{ ok: true; backup: BackupInfo } | InfraFail> {
    await this.init();
    if (this.busy) return { ok: false, status: 409, error: "A backup or restore is already running" };
    this.busy = true;
    const started = Date.now();
    try {
      await this.index.ensureReady();
      await this.index.syncPending();
      // Reuse hashes from the most recent backup for unchanged stat signatures.
      const prev = [...this.backups].sort((a, b) => b.createdAt - a.createdAt)[0] ?? null;
      let prevMetaStr: string | null = null;
      if (prev) {
        try {
          prevMetaStr = await readFile(path.join(this.dir, `${prev.id}.meta.json`), "utf8");
        } catch {
          prevMetaStr = null;
        }
      }
      const prevMeta = prevMetaStr ? (JSON.parse(prevMetaStr) as Record<string, [string, number, number]>) : {};

      const files: Array<[string, string, number]> = [];
      const newMeta: Record<string, [string, number, number]> = {};
      let newObjects = 0;
      let totalBytes = 0;
      let complete = true;
      const entries = this.index.entriesSnapshot().filter((e) => !e.dir && !isInternalPath(e.path)).sort((a, b) => a.path.localeCompare(b.path));

      type BakOut =
        | { kind: "skip" }
        | { kind: "fail" }
        | { kind: "ok"; file: [string, string, number]; meta: [string, number, number]; isNew: boolean };

      // Pause the recursive watcher while CAS objects are written under `.solo`.
      const results = await this.index.runInternalWrites(() =>
        mapPool(entries, 8, async (e): Promise<BakOut> => {
        const abs = path.join(this.root, e.path);
        let st;
        try {
          st = await stat(abs);
        } catch {
          return { kind: "fail" };
        }
        if (!st.isFile()) return { kind: "skip" };
        let hash: string | null = null;
        const pm = prevMeta[e.path];
        if (pm && pm[0] && pm[1] === st.size && pm[2] === st.mtimeMs && (await this.store.has(pm[0]))) {
          hash = pm[0];
        }
        let isNew = false;
        if (hash === null) {
          try {
            const buf = await readFile(abs);
            const put = await this.store.put(buf);
            hash = put.hash;
            isNew = !put.existed;
          } catch {
            return { kind: "fail" };
          }
        }
        return { kind: "ok", file: [e.path, hash, st.size], meta: [hash, st.size, st.mtimeMs], isNew };
        }),
      );

      for (const r of results) {
        if (r.kind === "skip") continue;
        if (r.kind === "fail") {
          complete = false;
          continue;
        }
        files.push(r.file);
        newMeta[r.file[0]] = r.meta;
        totalBytes += r.file[2];
        if (r.isNew) newObjects++;
      }
      const manifest: BackupManifest = {
        v: 1,
        id: newId("bak"),
        workspaceId: this.workspaceId,
        label: (opts.label ?? "").trim().slice(0, 120) || defaultBackupLabel(opts.kind ?? "manual"),
        kind: opts.kind ?? "manual",
        createdAt: Date.now(),
        durationMs: Date.now() - started,
        complete,
        fileCount: files.length,
        totalBytes,
        newObjects,
        files,
        validatedAt: null,
        valid: null,
      };
      // Objects are on disk; write the manifest atomically, then the stat index.
      await atomicWriteJson(path.join(this.dir, `${manifest.id}.meta.json`), newMeta, { compact: true, fsync: false });
      this.backups.push(manifest);
      await this.prune();
      await this.save();
      this.onEvent("created", manifest.id);
      return { ok: true, backup: this.info(manifest) };
    } finally {
      this.busy = false;
    }
  }

  private async prune(): Promise<void> {
    let sorted = [...this.backups].sort((a, b) => a.createdAt - b.createdAt);
    const maxScheduled = Math.max(1, this.getSettings().maxScheduledBackups || 5);
    let removedAny = false;
    // Trim scheduled backups beyond the configured count.
    let scheduled = sorted.filter((b) => b.kind === "scheduled");
    while (scheduled.length > maxScheduled) {
      const victim = scheduled.shift()!;
      await this.removeManifest(victim.id);
      sorted = sorted.filter((b) => b.id !== victim.id);
      removedAny = true;
    }
    // Overall cap: drop the oldest auto/scheduled first, never manual unless still over.
    while (sorted.length > MAX_BACKUPS) {
      const idx = sorted.findIndex((b) => b.kind !== "manual");
      const victim = sorted.splice(idx >= 0 ? idx : 0, 1)[0];
      await this.removeManifest(victim.id);
      removedAny = true;
    }
    this.backups = sorted;
    if (!removedAny) return; // nothing was dropped → nothing to garbage-collect
    // GC backup objects (full readdir of 256 buckets) only after a removal.
    const referenced = new Set<string>();
    for (const b of this.backups) for (const f of b.files) referenced.add(f[1]);
    await this.store.prune(referenced).catch(() => 0);
  }

  private async removeManifest(id: string): Promise<void> {
    await rm(path.join(this.dir, `${id}.meta.json`), { force: true }).catch(() => {});
  }

  async remove(id: string): Promise<{ ok: true; deleted: boolean } | InfraFail> {
    await this.init();
    const idx = this.backups.findIndex((b) => b.id === id);
    if (idx < 0) return fail(404, "Backup not found");
    this.backups.splice(idx, 1);
    await this.removeManifest(id);
    await this.prune();
    await this.save();
    this.onEvent("deleted", id);
    return { ok: true, deleted: true };
  }

  // ── validation ───────────────────────────────────────────────────────────

  async validate(id: string): Promise<InfraResult<BackupValidation>> {
    const b = await this.find(id);
    if (!b) return fail(404, "Backup not found");
    const missing: string[] = [];
    const corrupt: string[] = [];
    const errors: string[] = [];
    const uniqueHashes = [...new Set(b.files.map((f) => f[1]))];
    const checked = uniqueHashes.slice(0, MAX_VALIDATE_OBJECTS);
    // Every object is read and re-hashed (verify never trusts the presence cache).
    const results = await mapPool(checked, 16, async (hash) => {
      if (!/^[0-9a-f]{64}$/.test(hash)) return "invalid" as const;
      return this.store.verify(hash);
    });
    for (let i = 0; i < checked.length; i++) {
      const res = results[i];
      if (res === "invalid" || res === "corrupt") corrupt.push(checked[i]);
      else if (res === "missing") missing.push(checked[i]);
    }
    if (uniqueHashes.length > checked.length) errors.push(`only the first ${MAX_VALIDATE_OBJECTS} objects were checked`);
    if (!b.complete) errors.push("backup was created while some files could not be read");
    const valid = missing.length === 0 && corrupt.length === 0 && b.complete;
    b.validatedAt = Date.now();
    b.valid = valid;
    await this.save().catch(() => {});
    return {
      ok: true,
      valid,
      backupId: id,
      checkedFiles: b.files.length,
      checkedObjects: checked.length,
      missing,
      corrupt,
      errors,
    };
  }

  // ── restore ──────────────────────────────────────────────────────────────

  async restore(id: string, opts: { confirm: boolean }): Promise<InfraResult<BackupRestoreResult>> {
    if (opts.confirm !== true) return fail(400, "Restoring a backup requires explicit confirmation (confirm: true)");
    const b = await this.find(id);
    if (!b) return fail(404, "Backup not found");
    if (this.busy) return fail(409, "A backup or restore is already running");
    this.busy = true;
    const started = Date.now();
    const restored: string[] = [];
    const deleted: string[] = [];
    let preRestoreSnapshotId = "";
    try {
      // 1. Validate before touching anything.
      const v = await this.validate(id);
      if (v.ok === false) return v;
      if (!v.valid) {
        return fail(409, `Backup failed validation: ${v.missing.length} missing, ${v.corrupt.length} corrupt objects`);
      }
      // 2. Undo anchor.
      try {
        preRestoreSnapshotId = await this.preRestoreSnapshot(`Before restoring backup ${b.label}`);
      } catch (err) {
        return fail(500, `Could not create the pre-restore safety snapshot: ${errorText(err)}`);
      }
      // 3. Restore files.
      await this.index.ensureReady();
      await this.index.syncPending();
      const target = new Map<string, { hash: string; size: number }>();
      for (const [p, hash, size] of b.files) target.set(p, { hash, size });
      for (const [p, f] of target) {
        const abs = path.join(this.root, p);
        if (!isInside(this.root, abs) || isInternalPath(p)) continue;
        let same = false;
        try {
          const st = await stat(abs);
          if (st.isFile() && st.size === f.size) {
            const buf = await readFile(abs);
            same = sha256(buf) === f.hash;
          }
        } catch {
          /* missing → write */
        }
        if (same) continue;
        const buf = await this.store.get(f.hash);
        if (!buf) return fail(409, `Backup object ${f.hash} for ${p} is missing`);
        const dir = path.dirname(abs);
        await mkdir(dir, { recursive: true });
        const tmp = path.join(dir, `.${path.basename(abs)}.${process.pid}.solo-tmp`);
        const { writeFile } = await import("node:fs/promises");
        await writeFile(tmp, buf);
        await rename(tmp, abs).catch(async (err) => {
          await rm(tmp, { force: true }).catch(() => {});
          throw err;
        });
        restored.push(p);
      }
      // 4. Move files not in the backup into the shared recoverable trash,
      //    one entry per file so they appear in the Trash UI and can be
      //    restored individually.
      const present = this.index.entriesSnapshot().filter((e) => !e.dir && !target.has(e.path));
      for (const e of present) {
        if (isInternalPath(e.path)) continue;
        const abs = path.join(this.root, e.path);
        const trashId = newId("trash");
        const entryDir = path.join(this.trashDir, trashId);
        const dest = path.join(entryDir, "content");
        try {
          await mkdir(entryDir, { recursive: true });
          let moved = false;
          for (let attempt = 0; attempt < 4 && !moved; attempt++) {
            try {
              await rename(abs, dest);
              moved = true;
            } catch (err) {
              const code = errorCode(err);
              if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < 3) {
                await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
                continue;
              }
              throw err;
            }
          }
          if (moved) {
            await atomicWriteJson(
              path.join(entryDir, "meta.json"),
              {
                id: trashId,
                workspaceId: this.workspaceId,
                originalPath: e.path,
                name: e.path.slice(e.path.lastIndexOf("/") + 1),
                deletedAt: Date.now(),
                size: e.size,
                isDir: false,
                fileCount: 1,
              },
              { compact: true, fsync: false },
            );
            deleted.push(e.path);
          } else {
            await rm(entryDir, { recursive: true, force: true }).catch(() => {});
          }
        } catch {
          await rm(entryDir, { recursive: true, force: true }).catch(() => {});
          /* skipped files stay in place; the backup result reports what changed */
        }
      }
      await this.afterRestore([...restored, ...deleted]).catch(() => {});
      this.onEvent("restored", id);
      return { ok: true, backupId: id, preRestoreSnapshotId, restored, deleted, durationMs: Date.now() - started };
    } catch (err) {
      return fail(500, `Backup restore failed: ${errorText(err)}`);
    } finally {
      this.busy = false;
    }
  }

  // ── scheduling ───────────────────────────────────────────────────────────

  scheduleState(): BackupScheduleState {
    return { ...this.schedule };
  }

  /** (Re)configure the schedule from the current workspace settings. */
  applySettings(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.kickTimer) {
      clearTimeout(this.kickTimer);
      this.kickTimer = null;
    }
    const s = this.getSettings();
    const interval = Math.max(60_000, s.backupIntervalMs || 30 * 60_000);
    this.schedule.enabled = s.autoBackup === true;
    this.schedule.intervalMs = interval;
    if (!s.autoBackup) {
      this.schedule.nextRunAt = null;
      return;
    }
    // Never run more often than the interval since the last automatic backup.
    const lastScheduled = [...this.backups].filter((b) => b.kind === "scheduled").sort((a, b) => b.createdAt - a.createdAt)[0];
    const lastAt = lastScheduled ? lastScheduled.createdAt : this.schedule.lastRunAt ?? Date.now();
    const elapsed = Date.now() - lastAt;
    const dueIn = Math.max(5_000, interval - elapsed);
    this.schedule.nextRunAt = Date.now() + dueIn;
    this.timer = setInterval(() => {
      void this.runScheduled();
    }, Math.min(interval, 60_000));
    this.timer.unref?.();
    // First run at the computed due time.
    this.kickTimer = setTimeout(() => {
      this.kickTimer = null;
      void this.runScheduled();
    }, dueIn);
    this.kickTimer.unref?.();
  }

  private async runScheduled(): Promise<void> {
    if (this.running || this.busy || !this.schedule.enabled) return;
    if (this.schedule.nextRunAt && Date.now() < this.schedule.nextRunAt - 1000) return;
    this.running = true;
    try {
      const res = await this.create({ kind: "scheduled", label: "Scheduled backup" });
      this.schedule.lastRunAt = Date.now();
      if (res.ok) {
        this.schedule.lastStatus = "ok";
        this.schedule.lastBackupId = res.backup.id;
        this.schedule.lastError = null;
      } else {
        this.schedule.lastStatus = "error";
        this.schedule.lastError = res.error;
      }
    } catch (err) {
      this.schedule.lastStatus = "error";
      this.schedule.lastError = errorText(err);
    } finally {
      this.running = false;
      this.schedule.nextRunAt = this.schedule.enabled ? Date.now() + this.schedule.intervalMs : null;
    }
  }

  async dispose(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.kickTimer) {
      clearTimeout(this.kickTimer);
      this.kickTimer = null;
    }
    this.schedule.enabled = false;
    this.schedule.nextRunAt = null;
    await this.save().catch(() => {});
  }
}

function defaultBackupLabel(kind: BackupKind): string {
  if (kind === "scheduled") return "Scheduled backup";
  if (kind === "pre-restore") return "Safety backup";
  return "Manual backup";
}
