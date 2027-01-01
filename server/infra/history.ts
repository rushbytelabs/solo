/**
 * SOLO infra — local file history, snapshots and checkpoints.
 *
 * Content-addressed, incremental, crash-safe:
 *   - file bytes live once in `history/objects/<aa>/<sha256>` (ContentStore)
 *   - each snapshot is a manifest JSON referencing those hashes plus the
 *     mtime/size needed to skip re-reading unchanged files next time
 *   - manifests are written atomically; a snapshot only becomes visible once
 *     its manifest exists, so a crash mid-snapshot leaves at worst orphan
 *     objects, never a broken history
 *   - partial checkpoints (path-scoped) reference the last full snapshot as
 *     their base, so Agent 3 can checkpoint an AI-touched subset cheaply
 *   - restores always take a `pre-restore` snapshot first and move files that
 *     would be removed into `.solo/trash/` instead of deleting them
 */
import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import type {
  CheckpointService,
  CreateSnapshotRequest,
  FileHistoryEntry,
  HistoryListResponse,
  InfraFail,
  InfraResult,
  RestoreResult,
  SnapshotDiff,
  SnapshotDiffEntry,
  SnapshotFile,
  SnapshotInfo,
  SnapshotKind,
  SnapshotSource,
  WorkspaceSettings,
} from "../../shared/infra.ts";
import { countPatch, unifiedDiff } from "../workspace.ts";
import { ContentStore } from "./cas.ts";
import type { DocumentService } from "./documents.ts";
import { isInternalPath } from "./ignore.ts";
import { isBinaryExt, type WorkspaceIndex } from "./index-engine.ts";
import {
  atomicWriteFile,
  atomicWriteJson,
  errorCode,
  fail,
  isInside,
  LruCache,
  mapPool,
  Mutex,
  newId,
  normalizeRelPath,
  readJsonFile,
  sha256,
} from "./util.ts";

interface SnapshotRecord {
  v: 1;
  id: string;
  workspaceId: string;
  at: number;
  kind: SnapshotKind;
  label: string;
  source: SnapshotSource;
  parentId: string | null;
  scope: string[] | null;
  /** [path, hash, size, mtimeMs] */
  files: Array<[string, string, number, number]>;
  fileCount: number;
  totalBytes: number;
  filesChanged: number;
  newObjects: number;
  durationMs: number;
  complete: boolean;
}

/** Manifest header without the file list — what `list()` / pruning need. */
type SnapshotMeta = Omit<SnapshotRecord, "files">;

interface HistoryState {
  lastSnapshotId: string | null;
  lastFullId: string | null;
}

export interface HistoryServiceOptions {
  workspaceId: string;
  root: string;
  /** `<root>/.solo/history` */
  historyDir: string;
  trashDir: string;
  index: WorkspaceIndex;
  documents?: DocumentService;
  getSettings: () => Pick<WorkspaceSettings, "autoSnapshot" | "autoSnapshotIntervalMs" | "maxSnapshots">;
  onEvent?: (event: { action: "snapshot" | "restored"; snapshot: SnapshotInfo }) => void;
  /** Runtime hook that rebuilds indexes / resyncs docs after a restore. */
  afterRestore?: (restoredPaths: string[]) => Promise<void>;
}

const MAX_DIFF_BYTES = 400 * 1024;
const PATCH_FILE_LIMIT = 60;
const SNAPSHOT_MANIFEST_LIMIT = 80;

export class HistoryService implements CheckpointService {
  readonly workspaceId: string;
  readonly root: string;
  readonly dir: string;
  readonly store: ContentStore;
  private readonly snapDir: string;
  private readonly stateFile: string;
  private readonly index: WorkspaceIndex;
  private readonly documents: DocumentService | null;
  private readonly getSettings: HistoryServiceOptions["getSettings"];
  private readonly onEvent: NonNullable<HistoryServiceOptions["onEvent"]>;
  private readonly afterRestore: HistoryServiceOptions["afterRestore"];
  private readonly trashDir: string;
  private readonly mutex = new Mutex();
  private lastSnapshotId: string | null = null;
  private lastFullId: string | null = null;
  private autoTimer: ReturnType<typeof setTimeout> | null = null;
  private dirtySinceSnapshot = false;
  private locked = false;
  private disposed = false;
  private initPromise: Promise<void> | null = null;
  /** Sorted manifest metadata cache; full manifests are ~300 KB each at 2k files. */
  private metas: SnapshotMeta[] | null = null;
  private readonly recordCache = new LruCache<string, SnapshotRecord>(24, () => 1);

  constructor(opts: HistoryServiceOptions) {
    this.workspaceId = opts.workspaceId;
    this.root = path.resolve(opts.root);
    this.dir = opts.historyDir;
    this.snapDir = path.join(this.dir, "snapshots");
    this.stateFile = path.join(this.dir, "state.json");
    this.store = new ContentStore(path.join(this.dir, "objects"));
    this.trashDir = opts.trashDir;
    this.index = opts.index;
    this.documents = opts.documents ?? null;
    this.getSettings = opts.getSettings;
    this.onEvent = opts.onEvent ?? (() => {});
    this.afterRestore = opts.afterRestore;
  }

  // ── lifecycle ────────────────────────────────────────────────────────────

  async init(): Promise<void> {
    if (!this.initPromise) this.initPromise = this.initInternal();
    return this.initPromise;
  }

  private async initInternal(): Promise<void> {
    await mkdir(this.snapDir, { recursive: true });
    await mkdir(this.trashDir, { recursive: true });
    await this.store.cleanupTemp();
    // Reconcile state with the manifests that actually exist (crash tolerant).
    const records = await this.listMetas();
    const state = await readJsonFile<HistoryState>(this.stateFile);
    const fulls = records.filter((r) => r.scope === null);
    const newest = records[records.length - 1] ?? null;
    const newestFull = fulls[fulls.length - 1] ?? null;
    if (newest && newest.id !== state?.lastSnapshotId) this.lastSnapshotId = newest.id;
    else this.lastSnapshotId = state?.lastSnapshotId ?? newest?.id ?? null;
    if (newestFull && newestFull.id !== state?.lastFullId) this.lastFullId = newestFull.id;
    else this.lastFullId = state?.lastFullId ?? newestFull?.id ?? null;
    // Drop references to manifests that no longer exist.
    if (this.lastSnapshotId && !records.some((r) => r.id === this.lastSnapshotId)) this.lastSnapshotId = newest?.id ?? null;
    if (this.lastFullId && !fulls.some((r) => r.id === this.lastFullId)) this.lastFullId = newestFull?.id ?? null;
    // Sweep leftover temp files in the manifest dir.
    try {
      for (const name of await readdir(this.snapDir)) {
        if (name.endsWith(".solo-tmp")) await rm(path.join(this.snapDir, name), { force: true }).catch(() => {});
      }
    } catch {
      /* ignore */
    }
    await this.writeState();
  }

  private async writeState(): Promise<void> {
    await atomicWriteJson(this.stateFile, { lastSnapshotId: this.lastSnapshotId, lastFullId: this.lastFullId } satisfies HistoryState, {
      compact: true,
      fsync: false,
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.autoTimer) {
      clearTimeout(this.autoTimer);
      this.autoTimer = null;
    }
    // Let an in-flight snapshot finish writing its manifest.
    await this.mutex.run(async () => {}).catch(() => {});
    await this.writeState().catch(() => {});
  }

  /** Block saves/restores during exclusive operations. */
  setLocked(locked: boolean): void {
    this.locked = locked;
  }

  get isLocked(): boolean {
    return this.locked;
  }

  // ── record IO ────────────────────────────────────────────────────────────

  private recordPath(id: string): string {
    return path.join(this.snapDir, `${id}.json`);
  }

  private async readRecord(id: string): Promise<SnapshotRecord | null> {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) return null;
    const cached = this.recordCache.get(id);
    if (cached) return cached;
    const rec = await readJsonFile<SnapshotRecord>(this.recordPath(id));
    if (!rec || rec.v !== 1 || !Array.isArray(rec.files)) return null;
    this.recordCache.set(id, rec);
    return rec;
  }

  /** Parse every manifest in parallel. Oldest → newest. */
  private async readAllRecords(): Promise<SnapshotRecord[]> {
    let names: string[];
    try {
      names = await readdir(this.snapDir);
    } catch {
      return [];
    }
    const files = names.filter((name) => name.endsWith(".json") && !name.endsWith(".solo-tmp"));
    const parsed = await mapPool(files, 8, (name) => readJsonFile<SnapshotRecord>(path.join(this.snapDir, name)));
    const out = parsed.filter((rec): rec is SnapshotRecord => !!rec && rec.v === 1 && Array.isArray(rec.files));
    out.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
    return out;
  }

  /** Oldest → newest, full records (file lists included). */
  private async listRecords(): Promise<SnapshotRecord[]> {
    return this.readAllRecords();
  }

  /** Sorted manifest headers; parsed once per process and kept in sync by snapshot/prune. */
  private async listMetas(): Promise<SnapshotMeta[]> {
    if (!this.metas) {
      const records = await this.readAllRecords();
      this.metas = records.map(({ files: _files, ...meta }) => meta);
    }
    return this.metas;
  }

  private forgetMeta(id: string): void {
    this.recordCache.delete(id);
    if (this.metas) this.metas = this.metas.filter((m) => m.id !== id);
  }

  private toInfo(rec: SnapshotMeta, extra: Partial<SnapshotInfo> = {}): SnapshotInfo {
    return {
      id: rec.id,
      workspaceId: rec.workspaceId,
      at: rec.at,
      kind: rec.kind,
      label: rec.label,
      source: rec.source,
      parentId: rec.parentId,
      fileCount: rec.fileCount,
      totalBytes: rec.totalBytes,
      filesChanged: rec.filesChanged,
      newObjects: rec.newObjects,
      durationMs: rec.durationMs,
      complete: rec.complete,
      scope: rec.scope,
      ...extra,
    };
  }

  // ── snapshot creation ────────────────────────────────────────────────────

  takeSnapshot(req: CreateSnapshotRequest = {}): Promise<SnapshotInfo> {
    return this.mutex.run(() => this.snapshotInternal(req));
  }

  private async snapshotInternal(req: CreateSnapshotRequest): Promise<SnapshotInfo> {
    await this.init();
    const started = Date.now();
    let scope: string[] | null = null;
    if (req.paths && req.paths.length > 0) {
      const norm: string[] = [];
      for (const raw of req.paths) {
        const p = normalizeRelPath(raw);
        if (p === null) throw new Error(`Invalid snapshot path: ${raw}`);
        if (p === "") {
          scope = null;
          norm.length = 0;
          break;
        }
        if (!isInternalPath(p) && !norm.includes(p)) norm.push(p);
      }
      if (norm.length > 0) scope = norm;
    }

    await this.index.ensureReady();
    await this.index.syncPending();

    const parentId = scope === null ? this.lastFullId : this.lastFullId;
    const parent = parentId ? await this.readRecord(parentId) : null;
    const parentMap = parent ? mapEntries(parent.files) : new Map<string, [string, number, number]>();

    const inScope = (p: string): boolean => {
      if (scope === null) return true;
      return scope.some((s) => p === s || p.startsWith(`${s}/`));
    };

    const entries = this.index.entriesSnapshot().filter((e) => !e.dir && !isInternalPath(e.path) && inScope(e.path));
    entries.sort((a, b) => a.path.localeCompare(b.path));

    const files: Array<[string, string, number, number]> = [];
    let newObjects = 0;
    let totalBytes = 0;
    let filesChanged = 0;
    let complete = true;
    let changedCount = 0;

    type SnapOut =
      | { kind: "skip" }
      | { kind: "fail" }
      | { kind: "ok"; entry: [string, string, number, number]; isNew: boolean; changed: boolean };

    // Pause the recursive watcher while CAS objects are written under `.solo`:
    // on Windows every watched-root write pays filesystem notification latency.
    const results = await this.index.runInternalWrites(() =>
      mapPool(entries, 8, async (e): Promise<SnapOut> => {
      const abs = path.join(this.root, e.path);
      let st;
      try {
        st = await stat(abs);
      } catch {
        return { kind: "fail" };
      }
      if (!st.isFile()) return { kind: "skip" };
      const prev = parentMap.get(e.path);
      let hash: string | null = null;
      if (prev && prev[1] === st.size && prev[2] === st.mtimeMs) {
        // Unchanged stat: reuse the content hash without reading the file.
        hash = prev[0];
        if (!(await this.store.has(hash))) {
          // Object lost — fall through to re-read.
          hash = null;
        }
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
      return {
        kind: "ok",
        entry: [e.path, hash, st.size, st.mtimeMs],
        isNew,
        changed: !prev || prev[0] !== hash,
      };
      }),
    );

    for (const r of results) {
      if (r.kind === "skip") continue;
      if (r.kind === "fail") {
        complete = false;
        continue;
      }
      files.push(r.entry);
      totalBytes += r.entry[2];
      if (r.isNew) newObjects++;
      if (r.changed) {
        filesChanged++;
        changedCount++;
      }
    }

    // Deletions count toward filesChanged for full snapshots.
    if (scope === null && parent) {
      const present = new Set(files.map((f) => f[0]));
      for (const p of parentMap.keys()) if (!present.has(p)) filesChanged++;
    }

    const durationMs = Date.now() - started;
    const id = newId("snap");
    const record: SnapshotRecord = {
      v: 1,
      id,
      workspaceId: this.workspaceId,
      at: Date.now(),
      kind: req.kind ?? "manual",
      label: (req.label ?? "").trim().slice(0, 120) || defaultLabel(req.kind ?? "manual"),
      source: req.source ?? "manual",
      parentId,
      scope,
      files,
      fileCount: files.length,
      totalBytes,
      filesChanged,
      newObjects,
      durationMs,
      complete,
    };
    // Manifest last: a crash before this point leaves only unreferenced objects.
    // Compact + no fsync: the manifest is derived from content-addressed objects
    // that are re-hashed on read, and fsync-per-snapshot costs 300ms+ on Windows.
    await atomicWriteJson(this.recordPath(id), record, { compact: true, fsync: false });
    this.recordCache.set(id, record);
    if (this.metas) this.metas.push((({ files: _files, ...meta }) => meta)(record));
    this.lastSnapshotId = id;
    if (scope === null) this.lastFullId = id;
    await this.writeState();
    this.dirtySinceSnapshot = false;

    await this.prune();
    const info = this.toInfo(record);
    try {
      this.onEvent({ action: "snapshot", snapshot: info });
    } catch {
      /* listener errors must not fail the snapshot */
    }
    return info;
  }

  // ── listing / queries ────────────────────────────────────────────────────

  async list(limit = 50): Promise<HistoryListResponse> {
    await this.init();
    const records = await this.listMetas();
    const selected = records.slice(-Math.max(1, limit)).reverse();
    return { ok: true, workspaceId: this.workspaceId, snapshots: selected.map((r) => this.toInfo(r)) };
  }

  async listInfos(limit = 50): Promise<SnapshotInfo[]> {
    return (await this.list(limit)).snapshots;
  }

  async get(id: string, opts: { changes?: boolean; includeFiles?: boolean } = {}): Promise<SnapshotInfo | null> {
    await this.init();
    const rec = await this.readRecord(id);
    if (!rec) return null;
    const info = this.toInfo(rec);
    if (opts.changes) {
      const parentMap = rec.parentId ? await this.mapFor(rec.parentId) : null;
      const changes: SnapshotFile[] = [];
      const present = new Set<string>();
      for (const [p, h, s] of rec.files) {
        present.add(p);
        const prev = parentMap?.get(p);
        if (!prev || prev.hash !== h) changes.push({ path: p, hash: h, size: s });
      }
      if (rec.scope === null && parentMap) {
        for (const [p, prev] of parentMap) {
          if (!present.has(p)) changes.push({ path: p, hash: null, size: prev.size });
        }
      }
      info.changes = changes.slice(0, 500);
    }
    if (opts.includeFiles) {
      const full = await this.reconstruct(id);
      if (full) {
        info.files = [...full.values()].map((f) => ({ path: f.path, hash: f.hash!, size: f.size }));
      }
    }
    return info;
  }

  /** Per-file timeline, newest first. */
  async fileHistory(relRaw: string): Promise<{ ok: true; path: string; versions: FileHistoryEntry[] } | InfraFail> {
    const rel = normalizeRelPath(relRaw);
    if (!rel) return fail(400, "Invalid file path");
    await this.init();
    const records = await this.listRecords();
    const versions: FileHistoryEntry[] = [];
    for (let i = records.length - 1; i >= 0 && versions.length < 100; i--) {
      const rec = records[i];
      if (rec.scope !== null && !rec.scope.some((s) => rel === s || rel.startsWith(`${s}/`))) continue;
      const hit = rec.files.find((f) => f[0] === rel);
      if (hit) versions.push({ snapshotId: rec.id, at: rec.at, hash: hit[1], size: hit[2], kind: rec.kind, label: rec.label, source: rec.source });
    }
    return { ok: true, path: rel, versions };
  }

  /** Read a stored version's text (bounded). */
  async readVersion(hash: string, maxBytes = 512 * 1024): Promise<InfraResult<{ content: string; size: number; binary: boolean }>> {
    const buf = await this.store.get(hash);
    if (!buf) return fail(404, "Version content is no longer stored");
    if (buf.length > maxBytes) return fail(413, "Version is too large to display");
    let binary = false;
    const end = Math.min(buf.length, 8192);
    for (let i = 0; i < end; i++) if (buf[i] === 0) { binary = true; break; }
    return { ok: true, content: binary ? "" : buf.toString("utf8"), size: buf.length, binary };
  }

  // ── reconstruction ───────────────────────────────────────────────────────

  private async mapFor(id: string): Promise<Map<string, { path: string; hash: string | null; size: number }> | null> {
    const full = await this.reconstruct(id);
    if (!full) return null;
    const out = new Map<string, { path: string; hash: string | null; size: number }>();
    for (const [p, f] of full) out.set(p, { path: p, hash: f.hash, size: f.size });
    return out;
  }

  /**
   * Rebuild the complete workspace file map at snapshot `id`:
   * base full snapshot chain overlaid with partial snapshots up to `id`.
   * Returns null when an object required for the base chain is missing.
   */
  async reconstruct(id: string): Promise<Map<string, { path: string; hash: string | null; size: number; mtimeMs?: number }> | null> {
    await this.init();
    const target = await this.readRecord(id);
    if (!target) return null;
    const chain: SnapshotRecord[] = [target];
    let cur: SnapshotRecord | null = target;
    let guard = 0;
    while (cur && cur.scope !== null) {
      if (!cur.parentId) break;
      cur = await this.readRecord(cur.parentId);
      if (!cur) break;
      chain.push(cur);
      if (++guard > 500) return null;
    }
    chain.reverse();
    const map = new Map<string, { path: string; hash: string | null; size: number; mtimeMs?: number }>();
    for (const rec of chain) {
      for (const [p, h, s, m] of rec.files) map.set(p, { path: p, hash: h, size: s, mtimeMs: m });
    }
    // Verify referenced objects exist (presence-cached existence check, no reads).
    let missing = false;
    await mapPool([...map.values()], 16, async (f) => {
      if (missing || !f.hash) return;
      if (!(await this.store.has(f.hash))) missing = true;
    });
    if (missing) return null;
    return map;
  }

  // ── diff ─────────────────────────────────────────────────────────────────

  async diff(a: string | null, b: string, opts: { path?: string; patches?: boolean } = {}): Promise<InfraResult<SnapshotDiff>> {
    await this.init();
    const mapB = await this.reconstruct(b);
    if (!mapB) return fail(404, "Snapshot not found or its history chain is incomplete");
    const mapA = a ? await this.reconstruct(a) : new Map<string, { path: string; hash: string | null; size: number }>();
    if (!mapA) return fail(404, "Base snapshot not found or incomplete");
    const filter = opts.path ? normalizeRelPath(opts.path) : null;
    if (opts.path && !filter) return fail(400, "Invalid path filter");
    const paths = new Set<string>([...mapA.keys(), ...mapB.keys()]);
    const entries: SnapshotDiffEntry[] = [];
    let truncated = false;
    let additions = 0;
    let deletions = 0;
    let patched = 0;
    const sorted = [...paths].filter((p) => !filter || p === filter || p.startsWith(`${filter}/`)).sort();
    for (const p of sorted) {
      const fa = mapA.get(p);
      const fb = mapB.get(p);
      if ((fa?.hash ?? null) === (fb?.hash ?? null)) continue;
      if (entries.length >= 500) {
        truncated = true;
        break;
      }
      const entry: SnapshotDiffEntry = {
        path: p,
        status: fa ? (fb ? "modified" : "deleted") : "added",
        additions: 0,
        deletions: 0,
      };
      const wantPatch = opts.patches !== false && patched < PATCH_FILE_LIMIT && (fa?.size ?? 0) <= MAX_DIFF_BYTES && (fb?.size ?? 0) <= MAX_DIFF_BYTES;
      if (wantPatch && !isBinaryExt(path.posix.extname(p).slice(1))) {
        const aText = fa?.hash ? await this.store.getText(fa.hash) : "";
        const bText = fb?.hash ? await this.store.getText(fb.hash) : "";
        if (aText !== null && bText !== null && !aText.includes("\u0000") && !bText.includes("\u0000")) {
          const patch = unifiedDiff(p, fa ? aText : null, fb ? bText : null);
          const counts = countPatch(patch);
          entry.patch = patch;
          entry.additions = counts.additions;
          entry.deletions = counts.deletions;
          patched++;
        }
      }
      additions += entry.additions;
      deletions += entry.deletions;
      entries.push(entry);
    }
    return { ok: true, a, b, entries, truncated, additions, deletions };
  }

  /** Diff two stored content hashes for a single file (timeline compare). */
  async diffVersions(rel: string, aHash: string | null, bHash: string | null): Promise<InfraResult<{ patch: string; additions: number; deletions: number }>> {
    const aText = aHash ? await this.store.getText(aHash) : "";
    const bText = bHash ? await this.store.getText(bHash) : "";
    if (aText === null || bText === null) return fail(404, "Version content is no longer stored");
    if (aText.length > MAX_DIFF_BYTES || bText.length > MAX_DIFF_BYTES) return fail(413, "Version is too large to diff");
    if (aText.includes("\u0000") || bText.includes("\u0000")) return fail(415, "Binary versions cannot be diffed");
    const patch = unifiedDiff(rel, aHash ? aText : null, bHash ? bText : null);
    const counts = countPatch(patch);
    return { ok: true, patch, additions: counts.additions, deletions: counts.deletions };
  }

  // ── restore ──────────────────────────────────────────────────────────────

  restore(id: string, opts: { confirm: boolean; paths?: string[] }): Promise<InfraResult<RestoreResult>> {
    return this.mutex.run(() => this.restoreInternal(id, opts));
  }

  private async restoreInternal(id: string, opts: { confirm: boolean; paths?: string[] }): Promise<InfraResult<RestoreResult>> {
    if (opts.confirm !== true) return fail(400, "Restoring requires explicit confirmation (confirm: true)");
    await this.init();
    if (this.locked) return fail(409, "Another restore is already running");
    const rec = await this.readRecord(id);
    if (!rec) return fail(404, "Snapshot not found");
    const target = await this.reconstruct(id);
    if (!target) return fail(409, "Snapshot chain is incomplete; objects are missing");

    // Scope: explicit paths narrow the restore; otherwise the snapshot's own scope.
    let scope: string[] | null = rec.scope ? [...rec.scope] : null;
    if (opts.paths && opts.paths.length > 0) {
      const norm: string[] = [];
      for (const raw of opts.paths) {
        const p = normalizeRelPath(raw);
        if (p === null) return fail(400, `Invalid restore path: ${raw}`);
        if (p === "") {
          norm.length = 0;
          break;
        }
        if (rec.scope && !rec.scope.some((s) => p === s || p.startsWith(`${s}/`) || s.startsWith(`${p}/`))) {
          return fail(400, `Path is outside this checkpoint's scope: ${p}`);
        }
        norm.push(p);
      }
      if (norm.length > 0) scope = norm;
    }
    const inScope = (p: string): boolean => {
      if (scope === null) return true;
      return scope.some((s) => p === s || p.startsWith(`${s}/`));
    };
    const scopedTarget = new Map<string, { path: string; hash: string | null; size: number }>();
    for (const [p, f] of target) if (inScope(p)) scopedTarget.set(p, f);

    // Undo anchor first — if this fails, nothing is touched.
    let pre: SnapshotInfo;
    try {
      pre = await this.snapshotInternal({ kind: "pre-restore", source: "system", label: `Before restoring ${rec.label || rec.id}` });
    } catch (err) {
      return fail(500, `Could not create pre-restore safety snapshot: ${err instanceof Error ? err.message : String(err)}`);
    }

    const started = Date.now();
    this.locked = true;
    const restored: string[] = [];
    const deleted: string[] = [];
    const skipped: Array<{ path: string; reason: string }> = [];
    try {
      await this.index.ensureReady();
      await this.index.syncPending();

      // 1. Write target files whose disk state differs.
      for (const [p, f] of scopedTarget) {
        if (!f.hash) {
          skipped.push({ path: p, reason: "no content hash" });
          continue;
        }
        const abs = path.join(this.root, p);
        if (!isInside(this.root, abs)) {
          skipped.push({ path: p, reason: "path escapes workspace" });
          continue;
        }
        // Compare with disk content (not just mtime) so untouched files are never rewritten.
        let same = false;
        try {
          const st = await stat(abs);
          if (st.isFile() && st.size === f.size) {
            const buf = await readFile(abs);
            same = sha256(buf) === f.hash;
          }
        } catch {
          /* missing → write below */
        }
        if (same) continue;
        const buf = await this.store.get(f.hash);
        if (!buf) {
          skipped.push({ path: p, reason: "content object missing" });
          continue;
        }
        try {
          await atomicWriteFile(abs, buf, { mkdirs: true, fsync: false });
          restored.push(p);
        } catch (err) {
          skipped.push({ path: p, reason: err instanceof Error ? err.message : String(err) });
        }
      }

      // 2. Files present now (within scope) but absent from the snapshot: move
      //    each into the shared recoverable trash (same layout as the FS
      //    service, so it shows in the Trash UI and can be restored/purged).
      const present = this.index.entriesSnapshot().filter((e) => !e.dir && inScope(e.path));
      for (const e of present) {
        if (scopedTarget.has(e.path)) continue;
        const abs = path.join(this.root, e.path);
        if (!isInside(this.root, abs)) continue;
        const trashId = newId("trash");
        const entryDir = path.join(this.trashDir, trashId);
        const dest = path.join(entryDir, "content");
        try {
          await mkdir(entryDir, { recursive: true });
          const { rename } = await import("node:fs/promises");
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
            skipped.push({ path: e.path, reason: "could not move to trash" });
          }
        } catch (err) {
          await rm(entryDir, { recursive: true, force: true }).catch(() => {});
          skipped.push({ path: e.path, reason: err instanceof Error ? err.message : String(err) });
        }
      }

      // 3. Reconcile index and open documents.
      await this.index.scan();
      if (this.documents) await this.documents.resyncAll();
      if (this.afterRestore) await this.afterRestore([...restored, ...deleted]).catch(() => {});
    } finally {
      this.locked = false;
    }

    const result: RestoreResult = {
      ok: true,
      snapshotId: id,
      preRestoreSnapshotId: pre.id,
      restored,
      deleted,
      skipped,
      durationMs: Date.now() - started,
    };
    try {
      const info = this.toInfo(rec);
      this.onEvent({ action: "restored", snapshot: info });
    } catch {
      /* ignore listener errors */
    }
    return result;
  }

  // ── CheckpointService contract (Agent 3) ─────────────────────────────────

  createCheckpoint(input: { label: string; kind?: SnapshotKind; source?: SnapshotSource; paths?: string[] }): Promise<SnapshotInfo> {
    return this.takeSnapshot({
      label: input.label,
      kind: input.kind ?? "checkpoint",
      source: input.source ?? "agent",
      ...(input.paths && input.paths.length ? { paths: input.paths } : {}),
    });
  }

  listCheckpoints(limit = 50): Promise<SnapshotInfo[]> {
    return this.listInfos(limit);
  }

  restoreCheckpoint(id: string, opts: { confirm: boolean; paths?: string[] }): Promise<InfraResult<RestoreResult>> {
    return this.restore(id, { confirm: opts.confirm === true, paths: opts.paths });
  }

  diffCheckpoints(a: string, b: string, opts: { path?: string } = {}): Promise<InfraResult<SnapshotDiff>> {
    return this.diff(a, b, { path: opts.path, patches: true });
  }

  /** The shared checkpoint contract as a standalone object (handy for dependency injection). */
  get checkpoints(): CheckpointService {
    return {
      createCheckpoint: (input) => this.createCheckpoint(input),
      listCheckpoints: (limit) => this.listCheckpoints(limit),
      restoreCheckpoint: (id, opts) => this.restoreCheckpoint(id, opts),
      diffCheckpoints: (a, b, opts) => this.diffCheckpoints(a, b, opts),
    };
  }

  // Adapter for Agent 3's `Agent2SnapshotService` shape (server/intelligence/checkpoints.ts).

  async createSnapshot(input: { label: string; files?: string[] }): Promise<{ id: string; files?: string[]; bytes?: number }> {
    const snap = await this.createCheckpoint({ label: input.label, kind: "checkpoint", source: "agent", paths: input.files });
    return {
      id: snap.id,
      ...(snap.scope ? { files: [...snap.scope] } : {}),
      bytes: snap.totalBytes,
    };
  }

  async restoreSnapshot(id: string, opts?: { files?: string[] }): Promise<{ restored: string[]; removed: string[]; missing: string[] }> {
    const res = await this.restore(id, { confirm: true, paths: opts?.files });
    if (res.ok === false) throw new Error(res.error);
    return {
      restored: res.restored,
      removed: res.deleted,
      missing: res.skipped.map((s) => s.path),
    };
  }

  async listSnapshots(): Promise<Array<{ id: string; label: string; createdAt: number; bytes: number }>> {
    const snaps = await this.listInfos(200);
    return snaps.map((s) => ({ id: s.id, label: s.label, createdAt: s.at, bytes: s.totalBytes }));
  }

  // ── pruning ──────────────────────────────────────────────────────────────

  async prune(opts: { gc?: boolean } = {}): Promise<{ removed: number; gc: number }> {
    const max = Math.max(2, this.getSettings().maxSnapshots || 50);
    // Retention only needs manifest headers — avoids re-parsing every 300 KB
    // file list just to count snapshots on each save.
    const list = [...(await this.listMetas())];
    let removed = 0;
    while (list.length > max) {
      const oldest = list[0];
      // Never delete a full snapshot that still serves as the base of a kept partial snapshot.
      if (oldest.scope === null && list.some((r) => r.scope !== null && r.parentId === oldest.id)) {
        // Drop orphaned partials beyond this base instead of breaking the chain.
        const nextPartial = list.find((r) => r.scope !== null && r.parentId === oldest.id);
        if (nextPartial) {
          await rm(this.recordPath(nextPartial.id), { force: true }).catch(() => {});
          list.splice(list.indexOf(nextPartial), 1);
          this.recordCache.delete(nextPartial.id);
          removed++;
          continue;
        }
        break;
      }
      await rm(this.recordPath(oldest.id), { force: true }).catch(() => {});
      list.shift();
      this.recordCache.delete(oldest.id);
      removed++;
    }
    if (removed > 0) this.metas = list;
    // Reconcile state pointers.
    const remaining = list;
    if (this.lastFullId && !remaining.some((r) => r.id === this.lastFullId)) {
      const fulls = remaining.filter((r) => r.scope === null);
      this.lastFullId = fulls[fulls.length - 1]?.id ?? null;
    }
    if (this.lastSnapshotId && !remaining.some((r) => r.id === this.lastSnapshotId)) {
      this.lastSnapshotId = remaining[remaining.length - 1]?.id ?? null;
    }
    await this.writeState().catch(() => {});
    // GC walks every object bucket (hundreds of readdirs) and needs file lists.
    // Snapshots call prune() to enforce retention on every save, so only pay
    // for GC when something was actually removed or a caller explicitly asks.
    if (removed === 0 && opts.gc !== true) return { removed, gc: 0 };
    const records = await this.readAllRecords();
    const referenced = new Set<string>();
    for (const r of records) for (const f of r.files) referenced.add(f[1]);
    const gc = await this.store.prune(referenced).catch(() => 0);
    return { removed, gc };
  }

  async deleteSnapshot(id: string): Promise<InfraResult<{ deleted: boolean }>> {
    await this.init();
    const rec = await this.readRecord(id);
    if (!rec) return fail(404, "Snapshot not found");
    if (rec.scope === null) {
      const records = await this.listMetas();
      if (records.some((r) => r.scope !== null && r.parentId === id)) {
        return fail(409, "Snapshot is the base of newer partial checkpoints; delete those first");
      }
    }
    await rm(this.recordPath(id), { force: true });
    this.forgetMeta(id);
    await this.prune({ gc: true });
    return { ok: true, deleted: true };
  }

  // ── auto snapshots ───────────────────────────────────────────────────────

  /** Signal that workspace files changed; schedules an auto snapshot if enabled. */
  notifyChange(): void {
    this.dirtySinceSnapshot = true;
    if (this.disposed || this.locked) return;
    const settings = this.getSettings();
    if (!settings.autoSnapshot) return;
    if (this.autoTimer) clearTimeout(this.autoTimer);
    const interval = Math.max(1000, settings.autoSnapshotIntervalMs || 20_000);
    this.autoTimer = setTimeout(() => {
      this.autoTimer = null;
      void this.flushAuto();
    }, interval);
    this.autoTimer.unref?.();
  }

  private async flushAuto(): Promise<void> {
    if (this.disposed || this.locked || !this.dirtySinceSnapshot) return;
    if (!this.getSettings().autoSnapshot) return;
    const snapshot = await this.mutex.run(async () => {
      if (this.disposed || this.locked || !this.dirtySinceSnapshot) return null;
      if (this.index.status().scanning) return null;
      this.dirtySinceSnapshot = false;
      return this.snapshotInternal({ kind: "auto", source: "system", label: "Auto snapshot" });
    });
    if (snapshot === null && this.dirtySinceSnapshot && !this.disposed && !this.locked) {
      // Index is scanning — try again shortly.
      this.notifyChange();
    }
  }

  /** Force an auto snapshot now (tests / shutdown). */
  async flushAutoNow(): Promise<SnapshotInfo | null> {
    if (this.autoTimer) {
      clearTimeout(this.autoTimer);
      this.autoTimer = null;
    }
    if (this.disposed || this.locked || !this.dirtySinceSnapshot) return null;
    return this.mutex.run(async () => {
      if (this.disposed || this.locked || !this.dirtySinceSnapshot) return null;
      this.dirtySinceSnapshot = false;
      return this.snapshotInternal({ kind: "auto", source: "system", label: "Auto snapshot" });
    });
  }

  get dirty(): boolean {
    return this.dirtySinceSnapshot;
  }
}

function mapEntries(files: Array<[string, string, number, number]>): Map<string, [string, number, number]> {
  const m = new Map<string, [string, number, number]>();
  for (const [p, h, s, mt] of files) m.set(p, [h, s, mt]);
  return m;
}

function defaultLabel(kind: SnapshotKind): string {
  switch (kind) {
    case "auto":
      return "Auto snapshot";
    case "pre-ai":
      return "Before AI changes";
    case "post-ai":
      return "After AI changes";
    case "checkpoint":
      return "Checkpoint";
    case "pre-restore":
      return "Before restore";
    case "pre-edit":
      return "Before edit";
    case "pre-bulk":
      return "Before bulk operation";
    default:
      return "Snapshot";
  }
}

/** Convert letter case-insensitivity helper for tests. */
export const SNAPSHOT_MANIFEST_LIMIT_INTERNAL = SNAPSHOT_MANIFEST_LIMIT;
