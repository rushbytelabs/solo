/**
 * SOLO infra — incremental workspace index.
 *
 * Holds one compact entry per project file/folder, maintained by:
 *   - a full scan (init / recovery / ignore-rule change), cancellable, chunked
 *     and bounded by `indexMaxFiles`;
 *   - a single recursive `fs.watch` whose debounced batches apply per-path
 *     stat updates instead of rescanning the workspace;
 *   - persisted cache (`<ws>/.solo/index/cache.json`) so a restart is instant
 *     and the background scan only reconciles drift.
 *
 * Content search and filename search run entirely off this index (no walks).
 */
import { watch, type FSWatcher } from "node:fs";
import { lstat, mkdir, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type {
  IndexChangeEvent,
  IndexEntry,
  IndexStatus,
  SearchMatch,
  SearchRequest,
  SearchResponse,
  TextRange,
  WorkspaceSettings,
} from "../../shared/infra.ts";
import { IgnoreMatcher, isInternalPath, loadGitignoreForDir } from "./ignore.ts";
import {
  atomicWriteJson,
  clamp,
  errorCode,
  errorText,
  LruCache,
  readJsonFile,
  sha256,
  sleep,
  toPosix,
} from "./util.ts";

export const BINARY_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif", "tif", "tiff", "heic",
  "mp3", "wav", "ogg", "m4a", "flac", "aac", "opus", "wma",
  "mp4", "webm", "mov", "avi", "mkv", "m4v", "wmv", "flv", "mpg", "mpeg",
  "woff", "woff2", "ttf", "otf", "eot",
  "zip", "gz", "tar", "rar", "7z", "bz2", "xz", "jar", "war", "apk", "dmg", "iso", "wasm",
  "class", "pyc", "pyo", "o", "obj", "lib", "dll", "so", "dylib", "a", "pdb", "exe", "msi",
  "npy", "pkl", "pt", "onnx", "safetensors", "bin", "dat", "db", "sqlite", "sqlite3",
  "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "psd", "blend", "fbx", "glb",
]);

export function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  if (i <= 0) return "";
  return name.slice(i + 1).toLowerCase();
}

export function isBinaryExt(ext: string): boolean {
  return BINARY_EXTENSIONS.has(ext.toLowerCase());
}

export function looksBinary(buf: Buffer): boolean {
  const end = Math.min(buf.length, 8192);
  for (let i = 0; i < end; i++) if (buf[i] === 0) return true;
  return false;
}

interface CacheFile {
  version: 1;
  root: string;
  savedAt: number;
  entries: Array<{ p: string; d: 0 | 1; s: number; m: number; e: string; b: 0 | 1; h?: string }>;
}

export interface WorkspaceIndexOptions {
  workspaceId: string;
  root: string;
  cacheDir: string;
  getSettings: () => Pick<WorkspaceSettings, "exclude" | "indexMaxFiles">;
  onChange?: (event: IndexChangeEvent) => void;
}

const WATCH_DEBOUNCE_MS = 70;
const PERSIST_DEBOUNCE_MS = 500;

export class WorkspaceIndex {
  readonly workspaceId: string;
  readonly root: string;
  private readonly cacheDir: string;
  private readonly cacheFile: string;
  private readonly getSettings: WorkspaceIndexOptions["getSettings"];
  private readonly onChange: (event: IndexChangeEvent) => void;

  private entries = new Map<string, IndexEntry>();
  private fileCount = 0;
  private folderCount = 0;
  private totalBytes = 0;
  private truncated = false;
  private matcher: IgnoreMatcher = new IgnoreMatcher();
  private version = 1;
  private ready = false;
  /** True once a full scan completed in this process (cache loaded ≠ reconciled). */
  private reconciled = false;
  private scanning = false;
  private state: IndexStatus["state"] = "idle";
  private scannedAt: number | null = null;
  private durationMs: number | null = null;
  private error: string | null = null;
  private progress = { files: 0, dirs: 0, current: null as string | null };
  private watching = false;

  private watcher: FSWatcher | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private scanAbort: AbortController | null = null;
  private scanSeq = 0;
  private scanPromise: Promise<IndexStatus> | null = null;
  private pendingWatch = new Set<string>();
  private pendingNull = false;
  private watchTimer: ReturnType<typeof setTimeout> | null = null;
  private rescanTimer: ReturnType<typeof setTimeout> | null = null;
  private internalWriteDepth = 0;
  private watcherPaused = false;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private textCache = new LruCache<string, { mtimeMs: number; size: number; text: string }>(48 * 1024 * 1024, (v) => v.text.length * 2);

  constructor(opts: WorkspaceIndexOptions) {
    this.workspaceId = opts.workspaceId;
    this.root = path.resolve(opts.root);
    this.cacheDir = opts.cacheDir;
    this.cacheFile = path.join(opts.cacheDir, "cache.json");
    this.getSettings = opts.getSettings;
    this.onChange = opts.onChange ?? (() => {});
  }

  // ── lifecycle ────────────────────────────────────────────────────────────

  /** Load the persisted cache (instant availability) and start watching. No scan yet. */
  async init(): Promise<void> {
    await this.loadCache();
    this.startWatching();
  }

  private buildMatcher(): IgnoreMatcher {
    const m = new IgnoreMatcher();
    for (const pattern of this.getSettings().exclude) m.addPattern(pattern, "", "settings");
    return m;
  }

  private async loadCache(): Promise<void> {
    const cached = await readJsonFile<CacheFile>(this.cacheFile);
    if (!cached || cached.version !== 1 || path.resolve(cached.root) !== this.root || !Array.isArray(cached.entries)) return;
    const next = new Map<string, IndexEntry>();
    let files = 0;
    let dirs = 0;
    let bytes = 0;
    for (const e of cached.entries) {
      if (!e || typeof e.p !== "string") continue;
      const entry: IndexEntry = {
        path: e.p,
        dir: e.d === 1,
        size: e.s || 0,
        mtimeMs: e.m || 0,
        ext: e.e || "",
        binary: e.b === 1,
      };
      if (e.h) entry.hash = e.h;
      next.set(entry.path, entry);
      if (entry.dir) dirs++;
      else {
        files++;
        bytes += entry.size;
      }
    }
    this.entries = next;
    this.fileCount = files;
    this.folderCount = dirs;
    this.totalBytes = bytes;
    this.ready = true;
    this.scannedAt = cached.savedAt || null;
    this.state = "watching";
  }

  private schedulePersist(): void {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.persistNow();
    }, PERSIST_DEBOUNCE_MS);
    this.persistTimer.unref?.();
  }

  async persistNow(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    const cache: CacheFile = {
      version: 1,
      root: this.root,
      savedAt: this.scannedAt ?? Date.now(),
      entries: [...this.entries.values()].map((e) => ({
        p: e.path,
        d: e.dir ? 1 : 0,
        s: e.size,
        m: e.mtimeMs,
        e: e.ext,
        b: e.binary ? 1 : 0,
        ...(e.hash ? { h: e.hash } : {}),
      })),
    };
    try {
      await mkdir(this.cacheDir, { recursive: true });
      // Derived cache: compact JSON, no fsync (rebuilt by the next scan).
      await atomicWriteJson(this.cacheFile, cache, { compact: true, fsync: false });
    } catch {
      /* cache is best-effort */
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.scanAbort?.abort();
    this.stopWatching();
    if (this.watchTimer) clearTimeout(this.watchTimer);
    if (this.rescanTimer) clearTimeout(this.rescanTimer);
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = null;
    await this.persistNow().catch(() => {});
  }

  // ── status ───────────────────────────────────────────────────────────────

  status(): IndexStatus {
    return {
      workspaceId: this.workspaceId,
      state: this.scanning ? "scanning" : this.state,
      ready: this.ready,
      scanning: this.scanning,
      fileCount: this.fileCount,
      folderCount: this.folderCount,
      totalBytes: this.totalBytes,
      scannedAt: this.scannedAt,
      durationMs: this.durationMs,
      truncated: this.truncated,
      watching: this.watching,
      version: this.version,
      progress: { ...this.progress },
      error: this.error,
    };
  }

  get entryCount(): number {
    return this.entries.size;
  }

  entriesSnapshot(): IndexEntry[] {
    return [...this.entries.values()];
  }

  getEntry(rel: string): IndexEntry | undefined {
    return this.entries.get(rel);
  }

  setHash(rel: string, mtimeMs: number, size: number, hash: string): void {
    const e = this.entries.get(rel);
    if (!e || e.dir || e.mtimeMs !== mtimeMs || e.size !== size) return;
    e.hash = hash;
  }

  /** Small text files the index knows are safe to read as text. */
  textEntries(maxBytes = 512 * 1024): IndexEntry[] {
    const out: IndexEntry[] = [];
    for (const e of this.entries.values()) {
      if (e.dir || e.binary || e.size === 0 || e.size > maxBytes) continue;
      out.push(e);
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  /**
   * Wait until the index reflects the disk: a scan must have completed in
   * this process. A warm cache is used for instant UI availability, but
   * mutation-sensitive callers (snapshots, backups, restores) reconcile first.
   */
  async ensureReady(): Promise<void> {
    if (this.reconciled && !this.scanning) return;
    if (this.scanPromise) {
      await this.scanPromise;
      if (this.reconciled) return;
    }
    await this.scan();
  }

  // ── full scan ────────────────────────────────────────────────────────────

  /**
   * Full (re)scan. Cancels an in-flight scan; the superseded scan never swaps
   * partial data into the index. Returns the final status.
   */
  async scan(opts: { quietIfUnchanged?: boolean } = {}): Promise<IndexStatus> {
    this.scanAbort?.abort();
    const seq = ++this.scanSeq;
    const abort = new AbortController();
    this.scanAbort = abort;
    this.scanning = true;
    this.state = "scanning";
    this.progress = { files: 0, dirs: 0, current: null };
    const run = this.runScan(seq, abort.signal, opts.quietIfUnchanged === true).finally(() => {
      if (this.scanSeq === seq) {
        this.scanning = false;
        this.scanPromise = null;
        if (!this.disposed) this.state = this.watching ? "watching" : "idle";
        // Edits that landed while scanning are picked up now.
        if (this.pendingWatch.size > 0 || this.pendingNull) this.scheduleWatchFlush(30);
      }
    });
    this.scanPromise = run;
    await run;
    // If a newer scan() superseded ours while we ran, wait for that one too so
    // callers always observe a settled index (never a stale "scanning" status).
    let p: Promise<IndexStatus> | null = this.scanPromise;
    while (p && p !== run) {
      const waitingOn: Promise<IndexStatus> = p;
      try {
        await waitingOn;
      } catch {
        /* surfaced by the caller that started it */
      }
      if (this.scanPromise === waitingOn) break;
      p = this.scanPromise;
    }
    return this.status();
  }

  private async runScan(seq: number, signal: AbortSignal, quietIfUnchanged = false): Promise<IndexStatus> {
    const started = Date.now();
    const maxFiles = Math.max(100, this.getSettings().indexMaxFiles || 50_000);
    const matcher = this.buildMatcher();
    const next = new Map<string, IndexEntry>();
    let files = 0;
    let dirs = 0;
    let bytes = 0;
    let truncated = false;
    const queue: string[] = [""];
    let qi = 0;

    // Root git exclude is honoured once, like git does.
    try {
      const exclude = await readFile(path.join(this.root, ".git", "info", "exclude"), "utf8");
      matcher.addGitignore(exclude, "");
    } catch {
      /* not a repo */
    }

    while (qi < queue.length) {
      if (signal.aborted || seq !== this.scanSeq || this.disposed) return this.status();
      const relDir = queue[qi++];
      const absDir = relDir ? path.join(this.root, relDir) : this.root;
      let dirents;
      try {
        dirents = await readdir(absDir, { withFileTypes: true });
      } catch {
        continue;
      }
      // Only hit the filesystem for `.gitignore` when the listing actually has
      // one — a failed open per folder is a measurable cost on Windows.
      if (dirents.some((d) => d.name === ".gitignore")) {
        const gi = await loadGitignoreForDir(this.root, relDir);
        if (gi) matcher.addGitignore(gi, relDir);
      }
      this.progress.current = relDir || ".";
      const fileTasks: Array<Promise<void>> = [];
      for (const d of dirents) {
        if (signal.aborted || seq !== this.scanSeq) break;
        const childRel = relDir ? `${relDir}/${d.name}` : d.name;
        if (isInternalPath(childRel)) continue;
        const isDir = d.isDirectory();
        if (!isDir && !d.isFile()) continue; // symlinks / sockets are skipped
        if (matcher.isIgnored(childRel, isDir)) continue;
        if (isDir) {
          if (next.size >= maxFiles) {
            truncated = true;
            continue;
          }
          next.set(childRel, { path: childRel, dir: true, size: 0, mtimeMs: 0, ext: "", binary: false });
          dirs++;
          queue.push(childRel);
        } else {
          if (files >= maxFiles) {
            truncated = true;
            continue;
          }
          const abs = path.join(absDir, d.name);
          fileTasks.push(
            lstat(abs).then(
              (st) => {
                if (!st.isFile()) return;
                const ext = extOf(d.name);
                next.set(childRel, {
                  path: childRel,
                  dir: false,
                  size: st.size,
                  mtimeMs: st.mtimeMs,
                  ext,
                  binary: isBinaryExt(ext),
                });
                files++;
                bytes += st.size;
                this.progress.files = files;
              },
              () => {},
            ),
          );
        }
      }
      if (fileTasks.length) {
        // Chunk so very wide folders never allocate one giant promise array burst.
        for (let i = 0; i < fileTasks.length; i += 128) await Promise.all(fileTasks.slice(i, i + 128));
      }
      this.progress.dirs = dirs;
    }

    if (signal.aborted || seq !== this.scanSeq || this.disposed) return this.status();

    if (quietIfUnchanged && files === this.fileCount && dirs === this.folderCount && bytes === this.totalBytes) {
      let same = next.size === this.entries.size;
      if (same) {
        for (const [k, v] of next) {
          const old = this.entries.get(k);
          if (!old || old.dir !== v.dir || old.size !== v.size || old.mtimeMs !== v.mtimeMs) {
            same = false;
            break;
          }
        }
      }
      if (same) {
        // Reconciliation found nothing new: keep version, events and text cache intact.
        this.matcher = matcher;
        this.ready = true;
        this.reconciled = true;
        this.scannedAt = Date.now();
        this.durationMs = Date.now() - started;
        this.truncated = truncated;
        this.error = null;
        this.progress = { files, dirs, current: null };
        return this.status();
      }
    }

    this.entries = next;
    this.fileCount = files;
    this.folderCount = dirs;
    this.totalBytes = bytes;
    this.truncated = truncated;
    this.matcher = matcher;
    this.ready = true;
    this.reconciled = true;
    this.scannedAt = Date.now();
    this.durationMs = Date.now() - started;
    this.error = null;
    this.version++;
    this.textCache.clear();
    this.progress = { files, dirs, current: null };
    this.schedulePersist();
    this.emit({ type: "reset", paths: [], at: Date.now(), version: this.version });
    return this.status();
  }

  // ── watcher & incremental updates ────────────────────────────────────────

  private startWatching(): void {
    if (this.watcher || this.disposed) return;
    try {
      this.watcher = watch(this.root, { recursive: true, persistent: true }, (_event, filename) => {
        const raw = filename ? String(filename) : "";
        if (!raw) {
          this.pendingNull = true;
          this.scheduleWatchFlush();
          return;
        }
        const rel = toPosix(raw);
        if (isInternalPath(rel)) return;
        if (rel.endsWith(".solo-tmp")) return;
        this.pendingWatch.add(rel);
        this.scheduleWatchFlush();
      });
      this.watcher.on("error", (err) => {
        this.error = `watcher: ${errorText(err)}`;
        this.stopWatching();
        this.startPollFallback();
      });
      this.watcher.unref?.();
      this.watching = true;
      this.state = this.scanning ? "scanning" : "watching";
    } catch (err) {
      this.error = `watcher unavailable: ${errorText(err)}`;
      this.watching = false;
      this.startPollFallback();
    }
  }

  private stopWatching(): void {
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        /* already closed */
      }
      this.watcher = null;
    }
    this.watching = false;
  }

  /**
   * Run a batch of internal `.solo/*` writes with the recursive watcher paused.
   * On Windows every change under a watched recursive root adds measurable
   * filesystem latency (a CAS write is tmp+rename → two events per object),
   * which makes snapshot/backup object writes ~6x slower. Internal writes never
   * change the user-visible file set, so pausing is safe; on resume a
   * debounced reconcile scan picks up any external edit made during the window.
   */
  async runInternalWrites<T>(fn: () => Promise<T>): Promise<T> {
    this.internalWriteDepth++;
    if (this.internalWriteDepth === 1 && this.watcher && !this.disposed) {
      this.watcherPaused = true;
      try {
        this.watcher.close();
      } catch {
        /* already closed */
      }
      this.watcher = null;
      if (this.watchTimer) {
        clearTimeout(this.watchTimer);
        this.watchTimer = null;
      }
    }
    try {
      return await fn();
    } finally {
      this.internalWriteDepth--;
      if (this.internalWriteDepth === 0 && this.watcherPaused) {
        this.watcherPaused = false;
        if (!this.disposed) {
          this.startWatching();
          if (this.reconciled && !this.scanning && !this.rescanTimer) {
            this.rescanTimer = setTimeout(() => {
              this.rescanTimer = null;
              if (!this.scanning && !this.disposed) void this.scan({ quietIfUnchanged: true }).catch(() => {});
            }, 120);
            this.rescanTimer.unref?.();
          }
        }
      }
    }
  }

  /** Platforms/configurations without recursive watch fall back to a slow rescan backstop. */
  private startPollFallback(): void {
    if (this.pollTimer || this.disposed) return;
    this.pollTimer = setInterval(() => {
      if (!this.scanning) void this.scan().catch(() => {});
    }, 30_000);
    this.pollTimer.unref?.();
  }

  private scheduleWatchFlush(delay = WATCH_DEBOUNCE_MS): void {
    if (this.watchTimer || this.disposed) return;
    this.watchTimer = setTimeout(() => {
      this.watchTimer = null;
      void this.flushWatch();
    }, delay);
    this.watchTimer.unref?.();
  }

  private async flushWatch(): Promise<void> {
    if (this.disposed) return;
    if (this.scanning) {
      this.scheduleWatchFlush(80);
      return;
    }
    const paths = this.pendingWatch;
    this.pendingWatch = new Set();
    const needRescan = this.pendingNull || [...paths].some((p) => path.posix.basename(p) === ".gitignore");
    this.pendingNull = false;
    if (needRescan) {
      if (!this.rescanTimer) {
        this.rescanTimer = setTimeout(() => {
          this.rescanTimer = null;
          if (!this.scanning) void this.scan().catch(() => {});
        }, 150);
        this.rescanTimer.unref?.();
      }
      return;
    }
    if (paths.size === 0) return;

    const events = new Map<IndexChangeEvent["type"], Set<string>>();
    const add = (type: IndexChangeEvent["type"], p: string) => {
      let s = events.get(type);
      if (!s) events.set(type, (s = new Set()));
      s.add(p);
    };
    for (const rel of paths) {
      if (rel === "" || isInternalPath(rel)) continue;
      await this.applyPath(rel, add);
    }
    if (events.size === 0) return;
    this.version++;
    this.schedulePersist();
    const at = Date.now();
    for (const [type, set] of events) {
      this.emit({ type, paths: [...set], at, version: this.version });
    }
  }

  /**
   * Apply any queued watcher paths immediately. Snapshot/restore call this so
   * they never operate on an index that is one debounce behind the disk.
   */
  async syncPending(): Promise<void> {
    if (this.scanning || this.disposed) return;
    if (this.watchTimer) {
      clearTimeout(this.watchTimer);
      this.watchTimer = null;
    }
    await this.flushWatch();
  }

  /** Queue a targeted re-check for one path (used after our own writes). */
  refreshPath(rel: string): void {
    if (isInternalPath(rel) || this.scanning) {
      if (this.scanning) {
        // The post-scan flush picks up queued watcher paths; nothing else needed.
      }
      return;
    }
    this.pendingWatch.add(rel);
    this.scheduleWatchFlush(20);
  }

  private async applyPath(
    rel: string,
    record: (type: IndexChangeEvent["type"], p: string) => void,
  ): Promise<void> {
    const abs = path.join(this.root, rel);
    let st;
    try {
      st = await lstat(abs);
    } catch {
      st = null;
    }
    if (!st || st.isSymbolicLink()) {
      const removed = this.removeSubtree(rel);
      if (removed.length) record("unlink", rel);
      return;
    }
    if (st.isDirectory()) {
      if (this.matcher.isIgnored(rel, true)) return;
      const prev = this.entries.get(rel);
      if (!prev || !prev.dir) {
        this.setEntry({ path: rel, dir: true, size: 0, mtimeMs: st.mtimeMs, ext: "", binary: false });
        record("dir-add", rel);
      }
      await this.addSubtree(rel, record);
      return;
    }
    if (!st.isFile()) return;
    if (this.matcher.isIgnored(rel, false)) {
      if (this.entries.has(rel)) this.removeSubtree(rel);
      return;
    }
    const prev = this.entries.get(rel);
    const ext = extOf(path.posix.basename(rel));
    if (!prev || prev.dir) {
      this.setEntry({ path: rel, dir: false, size: st.size, mtimeMs: st.mtimeMs, ext, binary: isBinaryExt(ext) });
      record("add", rel);
    } else if (prev.size !== st.size || prev.mtimeMs !== st.mtimeMs) {
      this.setEntry({ path: rel, dir: false, size: st.size, mtimeMs: st.mtimeMs, ext, binary: isBinaryExt(ext) });
      record("change", rel);
    }
  }

  private async addSubtree(
    relDir: string,
    record: (type: IndexChangeEvent["type"], p: string) => void,
  ): Promise<void> {
    const maxFiles = Math.max(100, this.getSettings().indexMaxFiles || 50_000);
    let dirents;
    try {
      dirents = await readdir(relDir ? path.join(this.root, relDir) : this.root, { withFileTypes: true });
    } catch {
      return;
    }
    if (dirents.some((d) => d.name === ".gitignore")) {
      const gi = await loadGitignoreForDir(this.root, relDir);
      if (gi) this.matcher.addGitignore(gi, relDir);
    }
    for (const d of dirents) {
      const childRel = relDir ? `${relDir}/${d.name}` : d.name;
      if (isInternalPath(childRel)) continue;
      const isDir = d.isDirectory();
      if (!isDir && !d.isFile()) continue;
      if (this.matcher.isIgnored(childRel, isDir)) {
        if (this.entries.has(childRel)) this.removeSubtree(childRel);
        continue;
      }
      if (isDir) {
        const prev = this.entries.get(childRel);
        let st;
        try {
          st = await lstat(path.join(this.root, childRel));
        } catch {
          continue;
        }
        if (!prev || !prev.dir) {
          if (this.entries.size >= maxFiles) {
            this.truncated = true;
            continue;
          }
          this.setEntry({ path: childRel, dir: true, size: 0, mtimeMs: st.mtimeMs, ext: "", binary: false });
          record("dir-add", childRel);
        }
        await this.addSubtree(childRel, record);
      } else {
        await this.applyPath(childRel, record);
      }
    }
  }

  private setEntry(entry: IndexEntry): void {
    const prev = this.entries.get(entry.path);
    if (prev) {
      if (prev.dir) this.folderCount = Math.max(0, this.folderCount - 1);
      else {
        this.fileCount = Math.max(0, this.fileCount - 1);
        this.totalBytes = Math.max(0, this.totalBytes - prev.size);
      }
    }
    this.entries.set(entry.path, entry);
    if (entry.dir) this.folderCount++;
    else {
      this.fileCount++;
      this.totalBytes += entry.size;
    }
    this.textCache.delete(entry.path);
  }

  /** Remove an entry and everything below it; returns removed paths. */
  private removeSubtree(rel: string): string[] {
    const removed: string[] = [];
    const prefix = `${rel}/`;
    const direct = this.entries.get(rel);
    if (direct) {
      this.dropEntry(rel, direct);
      removed.push(rel);
    }
    for (const [p, e] of this.entries) {
      if (p.startsWith(prefix)) {
        this.dropEntry(p, e);
        removed.push(p);
      }
    }
    return removed;
  }

  private dropEntry(p: string, e: IndexEntry): void {
    this.entries.delete(p);
    this.textCache.delete(p);
    if (e.dir) this.folderCount = Math.max(0, this.folderCount - 1);
    else {
      this.fileCount = Math.max(0, this.fileCount - 1);
      this.totalBytes = Math.max(0, this.totalBytes - e.size);
    }
  }

  private emit(event: IndexChangeEvent): void {
    try {
      this.onChange(event);
    } catch (err) {
      console.error("[solo] index change handler failed", err);
    }
  }

  // ── content read cache (shared by search; prevents duplicate reads) ────

  /**
   * Read a text file through the cache, keyed on the index entry's mtime+size.
   * The index is kept current by the watcher; the file bytes are read once
   * (no second stat syscall per file — Windows pays ~1ms per metadata op).
   */
  async readText(rel: string, maxBytes = 512 * 1024, signal?: AbortSignal): Promise<string | null> {
    const entry = this.entries.get(rel);
    if (entry && (entry.dir || entry.binary || entry.size > maxBytes)) return null;
    const cached = this.textCache.get(rel);
    if (cached && entry && cached.mtimeMs === entry.mtimeMs && cached.size === entry.size) return cached.text;
    if (signal?.aborted) return null;
    let buf: Buffer;
    try {
      buf = await readFile(path.join(this.root, rel));
    } catch {
      return null;
    }
    if (buf.length > maxBytes || looksBinary(buf)) {
      if (entry && !entry.binary) entry.binary = true;
      return null;
    }
    const text = buf.toString("utf8");
    // Keyed on the index signature the candidate was selected with; if the
    // entry changes, the key changes and the next search re-reads.
    if (entry) this.textCache.set(rel, { mtimeMs: entry.mtimeMs, size: entry.size, text });
    return text;
  }

  // ── search ───────────────────────────────────────────────────────────────

  async search(req: SearchRequest, signal: AbortSignal, searchId: string): Promise<SearchResponse> {
    const started = Date.now();
    const query = (req.query ?? "").trim();
    const kind = req.kind ?? "all";
    const limit = clamp(req.limit ?? 200, 1, 1000);
    const caseSensitive = req.caseSensitive === true;
    const maxFileSize = req.maxFileSize ?? 512 * 1024;
    const exts = new Set((req.extensions ?? []).map((e) => e.replace(/^\./, "").toLowerCase()).filter(Boolean));

    const matcher = makeQueryMatcher(query, caseSensitive, req.regex === true);
    if (!matcher) return this.emptySearch(searchId, query, kind, Date.now() - started, 0);
    const includes = (rel: string): boolean => {
      if (exts.size > 0) {
        const e = extOf(rel);
        if (!exts.has(e)) return false;
      }
      if (req.include && !globLikeMatch(req.include, rel)) return false;
      if (req.exclude && globLikeMatch(req.exclude, rel)) return false;
      return true;
    };

    const matches: SearchMatch[] = [];
    let truncated = false;

    // 1. Filename / folder matches (ranked, cheap).
    if (kind === "filename" || kind === "folder" || kind === "all") {
      const nameHits: Array<{ m: SearchMatch; score: number }> = [];
      const wantFiles = kind === "filename" || kind === "all";
      const wantDirs = kind === "folder" || kind === "all";
      for (const e of this.entries.values()) {
        if (e.dir ? !wantDirs : !wantFiles) continue;
        if (!includes(e.path)) continue;
        const base = e.path.slice(e.path.lastIndexOf("/") + 1);
        const at = matcher.first(base);
        let score = 0;
        if (at >= 0) {
          score = at === 0 ? 1 : 2;
          const offset = e.path.length - base.length;
          const ranges = matcher.ranges(base).map((r) => ({ start: r.start + offset, end: r.end + offset }));
          nameHits.push({
            m: {
              path: e.path,
              kind: e.dir ? "folder" : "filename",
              preview: e.path,
              ranges,
              ...(e.dir ? {} : { size: e.size, mtimeMs: e.mtimeMs }),
            },
            score,
          });
        } else if (matcher.first(e.path) >= 0) {
          score = 3;
          nameHits.push({
            m: {
              path: e.path,
              kind: e.dir ? "folder" : "filename",
              preview: e.path,
              ranges: matcher.ranges(e.path),
              ...(e.dir ? {} : { size: e.size, mtimeMs: e.mtimeMs }),
            },
            score,
          });
        }
      }
      nameHits.sort((a, b) => a.score - b.score || a.m.path.localeCompare(b.m.path));
      for (const h of nameHits) {
        if (matches.length >= limit) {
          truncated = true;
          break;
        }
        matches.push(h.m);
      }
    }

    // 2. Content matches over the index (never a directory walk).
    let filesScanned = 0;
    let filesTotal = 0;
    let cancelled = false;
    if (kind === "content" || kind === "all") {
      const candidates: IndexEntry[] = [];
      for (const e of this.entries.values()) {
        if (e.dir || e.binary || e.size === 0 || e.size > maxFileSize) continue;
        if (!includes(e.path)) continue;
        candidates.push(e);
      }
      candidates.sort((a, b) => a.path.localeCompare(b.path));
      filesTotal = candidates.length;
      const CONCURRENCY = 16;
      let cursor = 0;
      let stop = false;
      const worker = async (): Promise<void> => {
        while (!stop) {
          if (signal.aborted) {
            cancelled = true;
            stop = true;
            return;
          }
          const idx = cursor++;
          if (idx >= candidates.length) return;
          const entry = candidates[idx];
          const text = await this.readText(entry.path, maxFileSize, signal);
          filesScanned++;
          if (text === null) continue;
          // Whole-file prefilter: one pass rejects files whose match is absent
          // before splitting into lines / allocating per-line arrays.
          if (!matcher.has(text)) continue;
          const lines = text.split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const at = matcher.first(line);
            if (at < 0) continue;
            if (matches.length >= limit) {
              truncated = true;
              stop = true;
              return;
            }
            const preview = previewForLine(line, matcher);
            matches.push({
              path: entry.path,
              kind: "content",
              line: i + 1,
              column: at + 1,
              preview: preview.text,
              ranges: preview.ranges,
            });
            if (kind === "content" && matches.length >= limit) {
              truncated = true;
              stop = true;
              return;
            }
          }
        }
      };
      await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
      if (stop && !cancelled && matches.length >= limit) truncated = true;
    }

    return {
      ok: true,
      searchId,
      query,
      kind,
      matches,
      filesScanned,
      filesTotal,
      truncated,
      cancelled,
      durationMs: Date.now() - started,
    };
  }

  private emptySearch(searchId: string, query: string, kind: NonNullable<SearchRequest["kind"]>, durationMs: number, filesTotal: number): SearchResponse {
    return { ok: true, searchId, query, kind, matches: [], filesScanned: 0, filesTotal, truncated: false, cancelled: false, durationMs };
  }
}

interface QueryMatcher {
  first(s: string): number;
  /** Whether `s` contains any match at all (whole-file prefilter). */
  has(s: string): boolean;
  ranges(s: string, cap?: number): TextRange[];
}

function makeQueryMatcher(query: string, caseSensitive: boolean, regex: boolean): QueryMatcher | null {
  if (regex) {
    let re: RegExp;
    let pre: RegExp;
    try {
      re = new RegExp(query, caseSensitive ? "g" : "gi");
      // Multiline copy for the whole-file prefilter so ^ / $ anchors keep the
      // per-line semantics of the line scan below.
      pre = new RegExp(query, caseSensitive ? "gm" : "gim");
    } catch {
      return null;
    }
    return {
      first(s) {
        re.lastIndex = 0;
        const m = re.exec(s);
        return m ? m.index : -1;
      },
      has(s) {
        pre.lastIndex = 0;
        return pre.test(s);
      },
      ranges(s, cap = 12) {
        const out: TextRange[] = [];
        re.lastIndex = 0;
        let m: RegExpExecArray | null;
        while (out.length < cap && (m = re.exec(s)) !== null) {
          if (m[0].length === 0) {
            re.lastIndex++;
            if (re.lastIndex > s.length) break;
            continue;
          }
          out.push({ start: m.index, end: m.index + m[0].length });
        }
        re.lastIndex = 0;
        return out;
      },
    };
  }
  const needle = caseSensitive ? query : query.toLowerCase();
  const fold = (s: string): string => (caseSensitive ? s : s.toLowerCase());
  return {
    first(s) {
      return fold(s).indexOf(needle);
    },
    has(s) {
      return fold(s).includes(needle);
    },
    ranges(s, cap = 12) {
      const hay = fold(s);
      const out: TextRange[] = [];
      let from = 0;
      while (out.length < cap) {
        const at = hay.indexOf(needle, from);
        if (at < 0) break;
        out.push({ start: at, end: at + needle.length });
        from = at + Math.max(1, needle.length);
      }
      return out;
    },
  };
}

function previewForLine(line: string, matcher: QueryMatcher): { text: string; ranges: TextRange[] } {
  const trimmed = line.trim();
  const max = 240;
  const text = trimmed.length > max ? trimmed.slice(0, max) : trimmed;
  const ranges = matcher.ranges(text).filter((r) => r.end <= text.length);
  return { text, ranges };
}

/** Path filter supporting globs and plain substrings. */
function globLikeMatch(pattern: string, rel: string): boolean {
  const pat = pattern.trim().replace(/\\/g, "/");
  if (!pat) return true;
  if (!/[*?[\]]/.test(pat)) return rel.toLowerCase().includes(pat.toLowerCase());
  // Lazy import would be overkill; delegate to the same builder used by ignore.
  const anchor = pat.startsWith("/");
  const p = pat.replace(/^\/+/, "");
  const hasSlash = p.includes("/");
  const body = globBody(p);
  const re = hasSlash || anchor ? new RegExp(`^${body}$`) : new RegExp(`(?:^|/)${body}$`);
  return re.test(rel);
}

function globBody(glob: string): string {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        let j = i;
        while (glob[j + 1] === "*") j++;
        if (glob[j + 1] === "/" && (i === 0 || glob[i - 1] === "/")) {
          out += "(?:.*/)?";
          i = j + 1;
        } else {
          out += ".*";
          i = j;
        }
      } else out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else out += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return out;
}

/** Hash helper shared with history/documents (kept here to avoid duplicate imports). */
export function hashBuffer(buf: Buffer): string {
  return sha256(buf);
}

/** Re-exported for tests. */
export { sleep, errorCode };
