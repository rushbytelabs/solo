/**
 * SOLO infra — per-workspace service bundle.
 *
 * One `WorkspaceRuntime` is created for the active workspace and contains the
 * full development infrastructure for it: index, search, documents, history,
 * git, terminals, processes, tasks, preview, project intelligence, backups
 * and the enhanced filesystem service. Nothing here is global — switching
 * workspaces disposes one runtime (after saving dirty documents and killing
 * every child process) and builds another.
 */
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import {
  DEFAULT_WORKSPACE_SETTINGS,
  type IntegrityReport,
  type InfraEvent,
  type WorkspaceRecord,
  type WorkspaceSettings,
} from "../../shared/infra.ts";
import { BackupService } from "./backups.ts";
import { DocumentService } from "./documents.ts";
import { FileSystemService } from "./fs-ex.ts";
import { GitService } from "./git-ex.ts";
import { HistoryService } from "./history.ts";
import { IgnoreMatcher } from "./ignore.ts";
import { WorkspaceIndex } from "./index-engine.ts";
import { ProjectInspector } from "./intelligence.ts";
import { PreviewService } from "./preview.ts";
import { ProcessManager } from "./processes.ts";
import { SearchService } from "./search.ts";
import { TerminalService } from "./terminal.ts";
import { TaskRunner } from "./tasks.ts";
import { atomicWriteFile, atomicWriteJson, clamp, errorText, isInside, newId, readJsonFile } from "./util.ts";

const INTERNAL_CRASH_DIR = ".solo/state";

export function mergeSettings(base: WorkspaceSettings, patch: Partial<WorkspaceSettings> | undefined): WorkspaceSettings {
  const p = patch ?? {};
  const next: WorkspaceSettings = {
    ...DEFAULT_WORKSPACE_SETTINGS,
    ...base,
    ...p,
  };
  next.exclude = Array.isArray(next.exclude)
    ? next.exclude.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean).slice(0, 200).map((x) => x.slice(0, 200))
    : [];
  next.autoSnapshot = next.autoSnapshot !== false;
  next.autoSnapshotIntervalMs = clamp(next.autoSnapshotIntervalMs ?? 20_000, 3000, 24 * 60 * 60_000);
  next.maxSnapshots = clamp(next.maxSnapshots ?? 50, 2, 500);
  next.indexMaxFiles = clamp(next.indexMaxFiles ?? 50_000, 100, 500_000);
  next.hiddenFiles = next.hiddenFiles === true;
  const vp = next.previewViewport ?? DEFAULT_WORKSPACE_SETTINGS.previewViewport;
  next.previewViewport = { width: clamp(vp.width, 240, 3840), height: clamp(vp.height, 240, 2160) };
  next.autoBackup = next.autoBackup === true;
  next.backupIntervalMs = clamp(next.backupIntervalMs ?? 30 * 60_000, 60_000, 30 * 24 * 60 * 60_000);
  next.maxScheduledBackups = clamp(next.maxScheduledBackups ?? 5, 1, 30);
  next.terminalShell = typeof next.terminalShell === "string" && next.terminalShell.trim() ? next.terminalShell.trim().slice(0, 500) : null;
  return next;
}

interface CrashFlag {
  pid: number;
  startedAt: number;
}

export interface WorkspaceRuntimeOptions {
  workspace: WorkspaceRecord;
  emit: (event: InfraEvent) => void;
  /** Persist settings + record changes made from inside services (preview viewport). */
  persist: (record: WorkspaceRecord) => Promise<void> | void;
}

export class WorkspaceRuntime {
  readonly record: WorkspaceRecord;
  readonly id: string;
  readonly root: string;

  readonly index: WorkspaceIndex;
  readonly documents: DocumentService;
  readonly history: HistoryService;
  readonly search: SearchService;
  readonly git: GitService;
  readonly terminal: TerminalService;
  readonly processes: ProcessManager;
  readonly tasks: TaskRunner;
  readonly preview: PreviewService;
  readonly inspector: ProjectInspector;
  readonly backups: BackupService;
  readonly fs: FileSystemService;

  private readonly emit: (event: InfraEvent) => void;
  private readonly persistRecord: WorkspaceRuntimeOptions["persist"];
  private readonly crashDir: string;
  private readonly crashFile: string;
  private readonly soloDir: string;
  private crashFlagAtBoot: CrashFlag | null = null;
  private disposed = false;
  private backgroundStarted = false;

  constructor(opts: WorkspaceRuntimeOptions) {
    this.record = opts.workspace;
    this.id = opts.workspace.id;
    this.root = path.resolve(opts.workspace.path);
    this.emit = opts.emit;
    this.persistRecord = opts.persist;
    this.soloDir = path.join(this.root, ".solo");
    this.crashDir = path.join(this.root, INTERNAL_CRASH_DIR);
    this.crashFile = path.join(this.crashDir, "running.json");

    const settings = (): WorkspaceSettings => this.record.settings;

    this.index = new WorkspaceIndex({
      workspaceId: this.id,
      root: this.root,
      cacheDir: path.join(this.soloDir, "index"),
      getSettings: settings,
      onChange: (change) => this.onIndexChange(change),
    });

    this.documents = new DocumentService({
      workspaceId: this.id,
      root: this.root,
      onEvent: (event) => this.emit({ type: "document", at: event.at, workspaceId: this.id, event }),
      onSaved: (rel) => this.index.refreshPath(rel),
      isLocked: () => this.history.isLocked,
    });

    this.history = new HistoryService({
      workspaceId: this.id,
      root: this.root,
      historyDir: path.join(this.soloDir, "history"),
      trashDir: path.join(this.soloDir, "trash"),
      index: this.index,
      documents: this.documents,
      getSettings: settings,
      onEvent: (e) => this.emit({ type: "history", at: Date.now(), workspaceId: this.id, ...e }),
      afterRestore: async () => {
        await this.documents.resyncAll();
      },
    });

    this.search = new SearchService(this.index);
    this.git = new GitService(this.root);

    this.terminal = new TerminalService({
      workspaceId: this.id,
      root: this.root,
      stateDir: path.join(this.soloDir, "terminals"),
      shell: this.record.settings.terminalShell,
      emit: this.emit,
    });

    this.processes = new ProcessManager((event) => {
      // Feed dev-server output into the preview console/error tracker before
      // broadcasting it, so preview state is always current when clients react.
      if (event.type === "process.output" && this.preview) {
        try {
          this.preview.handleOutput(event.processId, event.chunk);
        } catch {
          /* console tracking must never break process streaming */
        }
      }
      this.emit(event);
    });

    this.tasks = new TaskRunner({
      workspaceId: this.id,
      root: this.root,
      index: this.index,
      processes: this.processes,
      emit: this.emit,
    });

    this.preview = new PreviewService({
      workspaceId: this.id,
      root: this.root,
      processes: this.processes,
      tasks: this.tasks,
      emit: this.emit,
      getSettings: settings,
      updateSettings: (patch) => this.updateSettings(patch),
    });

    this.inspector = new ProjectInspector({
      workspaceId: this.id,
      root: this.root,
      index: this.index,
      tasks: this.tasks,
    });

    this.backups = new BackupService({
      workspaceId: this.id,
      root: this.root,
      backupsDir: path.join(this.soloDir, "backups"),
      trashDir: path.join(this.soloDir, "trash"),
      index: this.index,
      getSettings: settings,
      preRestoreSnapshot: async (label) => (await this.history.takeSnapshot({ kind: "pre-restore", source: "system", label })).id,
      afterRestore: async () => {
        await this.index.scan();
        await this.documents.resyncAll();
      },
      onEvent: (action, backupId) => this.emit({ type: "backup", at: Date.now(), workspaceId: this.id, action, backupId }),
    });

    this.fs = new FileSystemService({
      workspaceId: this.id,
      root: this.root,
      trashDir: path.join(this.soloDir, "trash"),
      index: this.index,
      getSettings: settings,
      preSnapshot: async (label, paths) => {
        const info = await this.history.takeSnapshot({ kind: "pre-bulk", source: "system", label, paths });
        return info.id;
      },
      afterMutate: async (paths) => {
        for (const p of paths) this.index.refreshPath(p);
        await this.index.syncPending();
      },
    });
  }

  // ── lifecycle ────────────────────────────────────────────────────────────

  async init(): Promise<void> {
    // Crash detection: the flag is written while the workspace is open and
    // removed on clean shutdown. Finding one at boot = previous run crashed.
    this.crashFlagAtBoot = await readJsonFile<CrashFlag>(this.crashFile);
    await mkdir(this.crashDir, { recursive: true });
    await atomicWriteJson(this.crashFile, { pid: process.pid, startedAt: Date.now() } satisfies CrashFlag);

    await mkdir(this.soloDir, { recursive: true });
    // Keep SOLO's internal state (history, index, terminals, trash, backups) out
    // of the user's own git history without touching their .gitignore. A nested
    // `.solo/.gitignore` with `*` hides the whole folder from git status/add.
    try {
      const gi = path.join(this.soloDir, ".gitignore");
      const existing = await readFile(gi, "utf8").catch(() => null);
      if (existing === null) await atomicWriteFile(gi, "*\n");
    } catch {
      /* best effort — never block opening a workspace */
    }
    await this.history.init();
    await this.backups.init();
    await this.terminal.restorePersisted();
    await this.index.init();
    this.backups.applySettings();
    // Index reconciliation runs in the background so opening a workspace is instant.
    this.startBackground();
  }

  /** Start the cache-validating scan once (after init). */
  startBackground(): void {
    if (this.backgroundStarted || this.disposed) return;
    this.backgroundStarted = true;
    const kick = (delay: number) => {
      const t = setTimeout(() => {
        if (this.disposed) return;
        void this.index.scan().catch((err) => console.error("[solo] index scan failed", err));
      }, delay);
      t.unref?.();
    };
    // A restored cache is trusted immediately; reconcile drift right away in the
    // background. Without a cache the scan starts almost immediately.
    kick(this.index.status().ready ? 50 : 0);
  }

  get recoveredFromCrash(): boolean {
    return this.crashFlagAtBoot !== null;
  }

  private onIndexChange(change: { type: "reset" | "add" | "change" | "unlink" | "dir-add" | "dir-unlink"; paths: string[]; at: number; version: number }): void {
    this.emit({ type: "index", at: change.at, workspaceId: this.id, change });
    void this.documents.handleIndexChange(change.type, change.paths).catch(() => {});
    if (change.type !== "reset" && change.paths.length > 0) {
      this.history.notifyChange();
      // Settings may point at a changed config file (tsconfig, etc.) — inspector revalidates by index version.
    }
  }

  async updateSettings(patch: Partial<WorkspaceSettings>): Promise<WorkspaceSettings> {
    const before = this.record.settings;
    const next = mergeSettings(before, patch);
    this.record.settings = next;
    await this.persistRecord(this.record);
    // Side effects.
    if (next.terminalShell !== before.terminalShell) this.terminal.setShellOverride(next.terminalShell);
    const indexAffecting =
      next.indexMaxFiles !== before.indexMaxFiles ||
      next.exclude.length !== before.exclude.length ||
      next.exclude.some((x, i) => x !== before.exclude[i]);
    if (indexAffecting && !this.disposed) void this.index.scan().catch(() => {});
    if (next.autoBackup !== before.autoBackup || next.backupIntervalMs !== before.backupIntervalMs || next.maxScheduledBackups !== before.maxScheduledBackups) {
      this.backups.applySettings();
    }
    this.emit({ type: "workspace", at: Date.now(), action: "updated", workspaceId: this.id });
    return next;
  }

  /** Mark the workspace idle state request: ensure the index cache reflects the disk. */
  async syncNow(): Promise<void> {
    await this.index.syncPending();
  }

  // ── integrity ────────────────────────────────────────────────────────────

  async integrity(): Promise<IntegrityReport> {
    const problems: string[] = [];
    let checkedManifests = 0;
    let checkedObjects = 0;

    // History: every referenced object must exist.
    const historyObjects = new Set<string>();
    try {
      await this.history.init();
      const list = await this.history.list(500);
      checkedManifests += list.snapshots.length;
      for (const s of list.snapshots) {
        const full = await this.history.get(s.id, { includeFiles: true });
        if (!full) {
          problems.push(`history snapshot ${s.id} is unreadable`);
          continue;
        }
        for (const f of full.files ?? []) historyObjects.add(f.hash);
      }
      const present = new Set(await this.history.store.list());
      checkedObjects += present.size;
      let missing = 0;
      for (const h of historyObjects) if (!present.has(h)) missing++;
      if (missing > 0) problems.push(`${missing} history object(s) referenced by snapshots are missing`);
    } catch (err) {
      problems.push(`history check failed: ${errorText(err)}`);
    }

    // Backups: manifests parse + object existence (full hash validation stays on demand).
    try {
      await this.backups.init();
      const backups = await this.backups.list();
      checkedManifests += backups.length;
      for (const b of backups) {
        const detail = await this.backups.detail(b.id);
        if (!detail) {
          problems.push(`backup ${b.id} manifest is unreadable`);
          continue;
        }
        const present = new Set(await this.backups.store.list());
        let missing = 0;
        for (const f of detail.files) if (!present.has(f[1])) missing++;
        if (missing > 0) problems.push(`backup ${b.id}: ${missing} object(s) missing`);
      }
    } catch (err) {
      problems.push(`backup check failed: ${errorText(err)}`);
    }

    const idx = this.index.status();
    if (idx.error) problems.push(`index watcher: ${idx.error}`);
    const cleanExit = this.crashFlagAtBoot === null;
    const report: IntegrityReport = {
      ok: problems.length === 0,
      workspaceId: this.id,
      checkedAt: Date.now(),
      cleanExit,
      recoveredFromCrash: this.recoveredFromCrash,
      problems,
      checkedManifests,
      checkedObjects,
    };
    // Persist the report so the UI can show the last recovery result after restart.
    try {
      await mkdir(this.crashDir, { recursive: true });
      await atomicWriteJson(path.join(this.crashDir, "last-integrity.json"), report);
    } catch {
      /* best effort */
    }
    return report;
  }

  async lastIntegrity(): Promise<IntegrityReport | null> {
    return readJsonFile<IntegrityReport>(path.join(this.crashDir, "last-integrity.json"));
  }

  // ── shutdown ─────────────────────────────────────────────────────────────

  /**
   * Graceful teardown: save dirty documents, stop preview/tasks/terminals,
   * flush a final auto snapshot, persist the index and clear the crash flag.
   */
  async dispose(opts: { saveDocuments?: boolean; keepCrashFlag?: boolean } = {}): Promise<{ saved: string[]; skipped: string[]; failed: Array<{ path: string; error: string }> }> {
    if (this.disposed) return { saved: [], skipped: [], failed: [] };
    this.disposed = true;
    const saveResult = opts.saveDocuments === false ? { saved: [], skipped: this.documents.list().filter((d) => d.dirty).map((d) => d.path), failed: [] } : await this.documents.saveAllSafe();

    await this.preview.dispose().catch(() => {});
    await this.tasks.dispose().catch(() => {});
    await this.search.dispose();
    await this.terminal.dispose().catch(() => {});
    await this.processes.dispose().catch(() => {});
    try {
      await this.history.flushAutoNow();
    } catch {
      /* ignore */
    }
    await this.history.dispose().catch(() => {});
    await this.backups.dispose().catch(() => {});
    await this.index.dispose().catch(() => {});
    this.documents.dispose();
    if (!opts.keepCrashFlag) await rm(this.crashFile, { force: true }).catch(() => {});
    return saveResult;
  }
}

/** Existence check for a workspace root that never throws. */
export async function directoryExists(dir: string): Promise<boolean> {
  try {
    const st = await stat(dir);
    return st.isDirectory();
  } catch {
    return false;
  }
}

export function trashPathFor(root: string): string {
  return path.join(root, ".solo", "trash");
}

export { IgnoreMatcher, isInside, newId };
