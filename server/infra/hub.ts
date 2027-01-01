/**
 * SOLO infra — multi-workspace hub.
 *
 * Global (per-user) workspace registry + per-workspace service runtimes,
 * one active workspace at a time. The registry lives outside projects
 * (`~/.solo/infra/registry.json`) so opening, switching or removing a
 * workspace never touches the project's files; each project keeps its own
 * independent state in `<project>/.solo/` (chats, history, index, terminals,
 * backups) — `chatStorePath` on every WorkspaceInfo points at the shared
 * workspace-scoped conversation store.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { mkdir, readdir, realpath, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  InfraEvent,
  InfraFail,
  WorkspaceCreateRequest,
  WorkspaceInfo,
  WorkspaceListResponse,
  WorkspaceRecord,
  WorkspaceSettings,
} from "../../shared/infra.ts";
import { DEFAULT_WORKSPACE_SETTINGS } from "../../shared/infra.ts";
import { readBranch } from "../workspace.ts";
import { readJsonFile, sha256, toPosix } from "./util.ts";
import { atomicWriteJson, errorCode, errorText, fail, newId } from "./util.ts";
import { detectPackageManager } from "./tasks.ts";
import { directoryExists, mergeSettings, WorkspaceRuntime } from "./workspace-runtime.ts";
import { ptyAvailable } from "./terminal.ts";

interface RegistryFile {
  version: 1;
  activeId: string | null;
  recent: string[];
  workspaces: WorkspaceRecord[];
}

export interface InfraHubOptions {
  /** Directory holding the registry (`<soloHome>/infra`). */
  stateDir?: string;
  /** Fallback workspace created on first run (`SOLO_WORKSPACE` or `<cwd>/workspace`). */
  defaultWorkspaceDir?: string;
  /** Optional callback invoked after the active workspace changes (for room/live rebinding). */
  onActiveWorkspaceChange?: (info: WorkspaceInfo | null) => void | Promise<void>;
}

const WORKSPACE_NAME_MAX = 80;

function normalizePathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function workspaceIdFor(canonicalPath: string): string {
  return `ws_${sha256(normalizePathKey(canonicalPath)).slice(0, 12)}`;
}

function validNewName(name: string): string | null {
  const n = String(name ?? "").trim();
  if (!n || n.length > WORKSPACE_NAME_MAX) return null;
  if (n === "." || n === "..") return null;
  // eslint-disable-next-line no-control-regex
  if (/[<>:"/\\|?*\u0000-\u001f]/.test(n)) return null;
  if (/[. ]$/.test(n)) return null;
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(n)) return null;
  return n;
}

function defaultStateDir(): string {
  const home = process.env.SOLO_HOME?.trim();
  const base = home ? path.resolve(home) : path.join(os.homedir(), ".solo");
  return path.join(base, "infra");
}

export class InfraHub {
  readonly stateDir: string;
  private readonly registryFile: string;
  private readonly defaultWorkspaceDir: string;
  private readonly onActiveChange: InfraHubOptions["onActiveWorkspaceChange"];

  private records = new Map<string, WorkspaceRecord>();
  private recent: string[] = [];
  private activeId: string | null = null;
  private runtime: WorkspaceRuntime | null = null;
  private listeners = new Set<(event: InfraEvent) => void>();
  private initPromise: Promise<void> | null = null;
  private switching: Promise<unknown> = Promise.resolve();
  private closed = false;
  private exitGuardInstalled = false;
  private lastSwitchError: string | null = null;

  constructor(opts: InfraHubOptions = {}) {
    this.stateDir = opts.stateDir ?? defaultStateDir();
    this.registryFile = path.join(this.stateDir, "registry.json");
    this.defaultWorkspaceDir = path.resolve(opts.defaultWorkspaceDir ?? process.env.SOLO_WORKSPACE ?? path.join(process.cwd(), "workspace"));
    this.onActiveChange = opts.onActiveWorkspaceChange;
  }

  // ── events ───────────────────────────────────────────────────────────────

  subscribe(listener: (event: InfraEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit = (event: InfraEvent): void => {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        console.error("[solo] infra event listener failed", err);
      }
    }
  };

  // ── registry persistence ────────────────────────────────────────────────

  private async saveRegistry(): Promise<void> {
    const file: RegistryFile = {
      version: 1,
      activeId: this.activeId,
      recent: this.recent,
      workspaces: [...this.records.values()],
    };
    await mkdir(this.stateDir, { recursive: true });
    await atomicWriteJson(this.registryFile, file);
  }

  /** Load the registry (idempotent). Active workspace is attached by `ensureStarted()`. */
  init(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.load().catch((err) => {
        this.initPromise = null;
        throw err;
      });
    }
    return this.initPromise;
  }

  private async load(): Promise<void> {
    const reg = await readJsonFile<RegistryFile>(this.registryFile);
    if (reg && reg.version === 1 && Array.isArray(reg.workspaces)) {
      for (const w of reg.workspaces) {
        if (!w || typeof w.id !== "string" || typeof w.path !== "string") continue;
        this.records.set(w.id, {
          id: w.id,
          name: typeof w.name === "string" && w.name ? w.name : path.basename(w.path),
          path: path.resolve(w.path),
          createdAt: typeof w.createdAt === "number" ? w.createdAt : Date.now(),
          lastOpenedAt: typeof w.lastOpenedAt === "number" ? w.lastOpenedAt : 0,
          pinned: w.pinned === true,
          settings: mergeSettings(DEFAULT_WORKSPACE_SETTINGS, w.settings),
        });
      }
      this.activeId = typeof reg.activeId === "string" && this.records.has(reg.activeId) ? reg.activeId : null;
      this.recent = Array.isArray(reg.recent) ? reg.recent.filter((id): id is string => typeof id === "string" && this.records.has(id)) : [];
    }
    // Reconcile: make sure every record id matches its path-derived id.
    for (const w of [...this.records.values()]) {
      const expected = workspaceIdFor(w.path);
      if (w.id !== expected) {
        this.records.delete(w.id);
        this.records.set(expected, { ...w, id: expected });
        if (this.activeId === w.id) this.activeId = expected;
        this.recent = this.recent.map((id) => (id === w.id ? expected : id));
      }
    }
    // First run: register the default workspace and open it; otherwise restore
    // the previously active workspace if its folder still exists.
    if (this.records.size === 0) {
      await mkdir(this.defaultWorkspaceDir, { recursive: true }).catch(() => {});
      const created = await this.registerPath(this.defaultWorkspaceDir);
      if (created.ok) {
        this.activeId = created.record.id;
        await this.saveRegistry();
      } else {
        this.lastSwitchError = created.error;
      }
    } else if (this.activeId) {
      const rec = this.records.get(this.activeId)!;
      if (!(await directoryExists(rec.path))) {
        this.lastSwitchError = `Workspace folder is missing: ${rec.path}`;
        // Try the most recent existing workspace.
        const fallback = this.sortedRecords().find((w) => w.id !== rec.id && existsSync(w.path));
        this.activeId = fallback?.id ?? null;
      }
    }
  }

  /** Make sure the active runtime is attached (called by the HTTP router). */
  async ensureStarted(): Promise<WorkspaceRuntime | null> {
    await this.init();
    if (this.runtime) return this.runtime;
    if (!this.activeId) return null;
    const rec = this.records.get(this.activeId);
    if (!rec) return null;
    if (!(await directoryExists(rec.path))) {
      this.lastSwitchError = `Workspace folder is missing: ${rec.path}`;
      return null;
    }
    try {
      this.runtime = await this.createRuntime(rec);
      return this.runtime;
    } catch (err) {
      this.lastSwitchError = `Could not open workspace: ${errorText(err)}`;
      this.runtime = null;
      return null;
    }
  }

  private async createRuntime(record: WorkspaceRecord): Promise<WorkspaceRuntime> {
    const runtime = new WorkspaceRuntime({
      workspace: record,
      emit: this.emit,
      persist: async (rec) => {
        this.records.set(rec.id, rec);
        await this.saveRegistry();
      },
    });
    try {
      await runtime.init();
    } catch (err) {
      await runtime.dispose({ saveDocuments: false, keepCrashFlag: false }).catch(() => {});
      throw err;
    }
    this.installExitGuard();
    return runtime;
  }

  private installExitGuard(): void {
    if (this.exitGuardInstalled) return;
    this.exitGuardInstalled = true;
    process.once("exit", () => {
      // Last-resort synchronous kill so abrupt exits never orphan children.
      const rt = this.runtime;
      if (!rt) return;
      const pids: number[] = [];
      for (const p of rt.processes.list()) {
        if (p.state === "running" || p.state === "starting" || p.state === "stopping") {
          if (p.pid) pids.push(p.pid);
        }
      }
      for (const t of rt.terminal.list()) {
        if (t.state === "running" && t.pid) pids.push(t.pid);
      }
      for (const pid of pids) {
        try {
          if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 3000 });
          else process.kill(-pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      }
    });
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  private sortedRecords(): WorkspaceRecord[] {
    return [...this.records.values()].sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.lastOpenedAt - a.lastOpenedAt || a.name.localeCompare(b.name);
    });
  }

  private async canonicalPath(dir: string): Promise<string> {
    const resolved = path.resolve(dir);
    try {
      return await realpath(resolved);
    } catch {
      return resolved;
    }
  }

  private async registerPath(dir: string, explicitName?: string): Promise<{ ok: true; record: WorkspaceRecord } | InfraFail> {
    const st = await stat(dir).catch(() => null);
    if (!st) return fail(404, `Folder does not exist: ${dir}`);
    if (!st.isDirectory()) return fail(400, `Not a folder: ${dir}`);
    const canonical = await this.canonicalPath(dir);
    const id = workspaceIdFor(canonical);
    const existing = this.records.get(id);
    if (existing) return { ok: true, record: existing };
    const record: WorkspaceRecord = {
      id,
      name: explicitName ?? (path.basename(canonical) || canonical),
      path: canonical,
      createdAt: Date.now(),
      lastOpenedAt: 0,
      pinned: false,
      settings: mergeSettings(DEFAULT_WORKSPACE_SETTINGS, {}),
    };
    this.records.set(id, record);
    return { ok: true, record };
  }

  private touchRecent(id: string): void {
    this.recent = [id, ...this.recent.filter((x) => x !== id)].slice(0, 20);
  }

  private broadcastWorkspace(action: "opened" | "created" | "switched" | "closed" | "removed" | "updated", id: string): void {
    this.emit({ type: "workspace", at: Date.now(), action, workspaceId: id });
  }

  private async notifyActiveChange(): Promise<void> {
    if (!this.onActiveChange) return;
    try {
      await this.onActiveChange(this.activeId ? await this.infoFor(this.records.get(this.activeId)!, true) : null);
    } catch (err) {
      console.error("[solo] active workspace listener failed", err);
    }
  }

  // ── workspace API ────────────────────────────────────────────────────────

  async list(): Promise<WorkspaceListResponse> {
    await this.init();
    const activeInfo = this.runtime?.id ?? this.activeId;
    const infos: WorkspaceInfo[] = [];
    for (const rec of this.sortedRecords()) {
      infos.push(await this.infoFor(rec, rec.id === activeInfo));
    }
    // Pinned first, then recent order, then lastOpenedAt.
    infos.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      const ra = this.recent.indexOf(a.id);
      const rb = this.recent.indexOf(b.id);
      if (ra !== -1 || rb !== -1) return (ra === -1 ? 999 : ra) - (rb === -1 ? 999 : rb);
      return b.lastOpenedAt - a.lastOpenedAt;
    });
    return { ok: true, workspaces: infos, activeId: this.activeId, recent: [...this.recent], home: os.homedir() };
  }

  private async infoFor(rec: WorkspaceRecord, active: boolean): Promise<WorkspaceInfo> {
    const exists = await directoryExists(rec.path);
    let isGit = false;
    let branch: string | null = null;
    if (exists) {
      isGit = existsSync(path.join(rec.path, ".git"));
      if (isGit) branch = await readBranch(rec.path).catch(() => null);
    }
    let hasConversations = false;
    const chatStorePath = path.join(rec.path, ".solo", "chats.json");
    try {
      const st = await stat(chatStorePath);
      hasConversations = st.isFile() && st.size > 2;
    } catch {
      hasConversations = false;
    }
    const runtime = this.runtime && this.runtime.id === rec.id ? this.runtime : null;
    return {
      ...rec,
      exists,
      active,
      isGit,
      branch,
      chatStorePath,
      hasConversations,
      ...(runtime ? { index: runtime.index.status() } : {}),
    };
  }

  async getInfo(id: string): Promise<WorkspaceInfo | null> {
    await this.init();
    const rec = this.records.get(id);
    if (!rec) return null;
    return this.infoFor(rec, id === (this.runtime?.id ?? this.activeId));
  }

  activeRuntime(): WorkspaceRuntime | null {
    return this.runtime;
  }

  activeIdOrNull(): string | null {
    return this.runtime?.id ?? this.activeId;
  }

  runtimeFor(id: string): WorkspaceRuntime | null {
    const rt = this.runtime;
    return rt && (rt.id === id || id === "active") ? rt : null;
  }

  lastError(): string | null {
    return this.lastSwitchError;
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.switching.then(fn, fn);
    this.switching = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** Open an existing folder as a workspace (adds it to the registry and switches to it). */
  open(dir: string, opts: { activate?: boolean } = {}): Promise<{ ok: true; workspace: WorkspaceInfo; switched: boolean } | InfraFail> {
    return this.serialize(async () => {
      await this.init();
      if (typeof dir !== "string" || !dir.trim()) return fail(400, "Folder path is required");
      const expanded = this.expandHome(dir.trim());
      const reg = await this.registerPath(expanded);
      if (reg.ok === false) return reg;
      const rec = reg.record;
      const alreadyActive = (this.runtime?.id ?? this.activeId) === rec.id;
      if (opts.activate !== false && !alreadyActive) {
        const res = await this.activate(rec.id, "opened");
        if (res.ok === false) return res;
      }
      await this.saveRegistry().catch(() => {});
      const info = await this.infoFor(rec, (this.runtime?.id ?? this.activeId) === rec.id);
      return { ok: true, workspace: info, switched: !alreadyActive };
    });
  }

  private expandHome(p: string): string {
    if (p === "~") return os.homedir();
    if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
    return p;
  }

  /** Create a new project folder (never overwriting an existing one) and open it. */
  createWorkspace(req: WorkspaceCreateRequest): Promise<{ ok: true; workspace: WorkspaceInfo; createdFiles: string[] } | InfraFail> {
    return this.serialize(async () => {
      await this.init();
      const name = validNewName(req?.name ?? "");
      if (!name) return fail(400, "Invalid workspace name (no path separators or reserved characters)");
      const parentRaw = typeof req.parentDir === "string" && req.parentDir.trim() ? this.expandHome(req.parentDir.trim()) : os.homedir();
      const parent = path.resolve(parentRaw);
      const pst = await stat(parent).catch(() => null);
      if (!pst || !pst.isDirectory()) return fail(404, `Parent folder does not exist: ${parent}`);
      const target = path.join(parent, name);
      if (existsSync(target)) return fail(409, "A folder with that name already exists here", { code: "exists" });
      try {
        await mkdir(target, { recursive: false });
      } catch (err) {
        return fail(500, `Could not create folder: ${errorText(err)}`);
      }
      let createdFiles: string[] = [];
      try {
        createdFiles = await applyTemplate(target, req.template ?? "empty", name);
      } catch (err) {
        // Roll back only the files we created; never delete unknown content.
        return fail(500, `Workspace folder created but template failed: ${errorText(err)}`);
      }
      const reg = await this.registerPath(target, name);
      if (reg.ok === false) return reg;
      const res = await this.activate(reg.record.id, "created");
      if (res.ok === false) return res;
      this.touchRecent(reg.record.id);
      await this.saveRegistry().catch(() => {});
      const info = await this.infoFor(reg.record, true);
      return { ok: true, workspace: info, createdFiles };
    });
  }

  /** Switch the active workspace. */
  switchTo(id: string): Promise<{ ok: true; workspace: WorkspaceInfo } | InfraFail> {
    return this.serialize(async () => {
      await this.init();
      if (!this.records.has(id)) return fail(404, "Workspace not found");
      if ((this.runtime?.id ?? this.activeId) === id && this.runtime) {
        return { ok: true, workspace: await this.infoFor(this.records.get(id)!, true) };
      }
      const res = await this.activate(id, "switched");
      if (res.ok === false) return res;
      await this.saveRegistry().catch(() => {});
      return { ok: true, workspace: await this.infoFor(this.records.get(id)!, true) };
    });
  }

  /**
   * Close the active folder without removing it from the registry: its runtime
   * is torn down (terminals, watchers, dirty documents saved) and the hub stays
   * with no active workspace. The folder stays in recents so it can be reopened.
   */
  closeWorkspace(): Promise<{ ok: true; closed: string } | InfraFail> {
    return this.serialize(async () => {
      await this.init();
      const id = this.runtime?.id ?? this.activeId;
      if (!id) return fail(404, "No folder is open");
      if (this.runtime) {
        try {
          await this.runtime.dispose({ saveDocuments: true });
        } catch (err) {
          console.error("[solo] workspace teardown failed", err);
        }
        this.runtime = null;
      }
      this.activeId = null;
      this.lastSwitchError = null;
      await this.saveRegistry().catch(() => {});
      this.broadcastWorkspace("closed", id);
      await this.notifyActiveChange();
      return { ok: true, closed: id };
    });
  }

  private async activate(id: string, action: "opened" | "created" | "switched"): Promise<{ ok: true } | InfraFail> {
    const rec = this.records.get(id);
    if (!rec) return fail(404, "Workspace not found");
    if (!(await directoryExists(rec.path))) {
      return fail(404, `Workspace folder is missing: ${rec.path}`, { code: "missing" });
    }
    // Detach the current runtime first: saves dirty docs, kills children.
    if (this.runtime) {
      try {
        await this.runtime.dispose({ saveDocuments: true });
      } catch (err) {
        console.error("[solo] previous workspace teardown failed", err);
      }
      this.runtime = null;
    }
    // Reload record from the registry map (settings may have been updated).
    const fresh = this.records.get(id)!;
    try {
      this.runtime = await this.createRuntime(fresh);
    } catch (err) {
      this.activeId = null;
      this.lastSwitchError = `Could not open workspace: ${errorText(err)}`;
      await this.saveRegistry().catch(() => {});
      return fail(500, this.lastSwitchError, { code: "open_failed" });
    }
    fresh.lastOpenedAt = Date.now();
    this.records.set(id, fresh);
    this.activeId = id;
    this.lastSwitchError = null;
    this.touchRecent(id);
    // Let the active runtime reconcile its cache in the background.
    this.runtime.startBackground();
    await this.saveRegistry().catch(() => {});
    this.broadcastWorkspace(action, id);
    await this.notifyActiveChange();
    return { ok: true };
  }

  /** Remove a workspace from the registry only — the project folder is never deleted. */
  removeWorkspace(id: string): Promise<{ ok: true; removed: string; folderKept: string } | InfraFail> {
    return this.serialize(async () => {
      await this.init();
      const rec = this.records.get(id);
      if (!rec) return fail(404, "Workspace not found");
      const wasActive = (this.runtime?.id ?? this.activeId) === id;
      if (wasActive) {
        if (this.runtime) {
          await this.runtime.dispose({ saveDocuments: true }).catch(() => {});
          this.runtime = null;
        }
        this.activeId = null;
      }
      this.records.delete(id);
      this.recent = this.recent.filter((x) => x !== id);
      // If nothing is active, fall back to the most recent existing workspace.
      if (!this.activeId && this.records.size > 0) {
        const next = this.sortedRecords().find((w) => existsSync(w.path));
        if (next) {
          const res = await this.activate(next.id, "switched").catch(() => null);
          void res;
        }
      }
      await this.saveRegistry();
      this.broadcastWorkspace("removed", id);
      if (wasActive) await this.notifyActiveChange();
      return { ok: true, removed: id, folderKept: rec.path };
    });
  }

  async updateSettings(id: string, patch: Partial<WorkspaceSettings>): Promise<{ ok: true; settings: WorkspaceSettings } | InfraFail> {
    await this.init();
    const rec = this.records.get(id);
    if (!rec) return fail(404, "Workspace not found");
    const rt = this.runtime && this.runtime.id === id ? this.runtime : null;
    const next = rt ? await rt.updateSettings(patch) : mergeSettings(rec.settings, patch);
    if (!rt) {
      rec.settings = next;
      await this.saveRegistry();
      this.broadcastWorkspace("updated", id);
    }
    return { ok: true, settings: next };
  }

  async setPinned(id: string, pinned: boolean): Promise<{ ok: true; pinned: boolean } | InfraFail> {
    await this.init();
    const rec = this.records.get(id);
    if (!rec) return fail(404, "Workspace not found");
    rec.pinned = pinned === true;
    await this.saveRegistry();
    this.broadcastWorkspace("updated", id);
    return { ok: true, pinned: rec.pinned };
  }

  /** Persist drift-proof state (index cache flushes etc.) — used by tests and shutdown. */
  async flush(): Promise<void> {
    await this.init();
    await this.runtime?.index.persistNow().catch(() => {});
    await this.saveRegistry().catch(() => {});
  }

  /** Dispose the active runtime and save the registry (server shutdown). */
  async shutdown(): Promise<{ saved: string[]; skipped: string[]; failed: Array<{ path: string; error: string }> }> {
    if (this.closed) return { saved: [], skipped: [], failed: [] };
    this.closed = true;
    await this.init().catch(() => {});
    const rt = this.runtime;
    let result = { saved: [] as string[], skipped: [] as string[], failed: [] as Array<{ path: string; error: string }> };
    // Keep activeId pointing at the workspace that was open so the next boot restores it.
    if (rt) {
      this.activeId = rt.id;
      result = await rt.dispose({ saveDocuments: true }).catch(() => result);
      this.runtime = null;
    }
    await this.saveRegistry().catch(() => {});
    this.listeners.clear();
    return result;
  }

  /** Extra environment info exposed to the UI. */
  system(): { platform: string; home: string; pty: { available: boolean; error: string }; defaultWorkspaceDir: string } {
    return { platform: process.platform, home: os.homedir(), pty: ptyAvailable(), defaultWorkspaceDir: this.defaultWorkspaceDir };
  }
}

// ── workspace templates ─────────────────────────────────────────────────────

const TEMPLATE_FILES: Record<string, Array<{ path: string; content: string }>> = {
  empty: [],
  git: [{ path: ".gitignore", content: ".solo/\nnode_modules/\n" }],
  node: [
    {
      path: "package.json",
      content: JSON.stringify(
        {
          name: "__NAME__",
          version: "0.1.0",
          private: true,
          type: "module",
          scripts: { start: "node index.js" },
        },
        null,
        2,
      ) + "\n",
    },
    { path: "index.js", content: "console.log(\"Hello from SOLO workspace\");\n" },
    { path: "README.md", content: "# __NAME__\n\nCreated with SOLO.\n" },
    { path: ".gitignore", content: ".solo/\nnode_modules/\n" },
  ],
  static: [
    {
      path: "index.html",
      content: `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>__NAME__</title>
    <link rel="stylesheet" href="style.css" />
  </head>
  <body>
    <main>
      <h1>__NAME__</h1>
      <p>Built in SOLO.</p>
      <button id="count">Clicked 0 times</button>
    </main>
    <script src="app.js"></script>
  </body>
</html>
`,
    },
    {
      path: "style.css",
      content: `:root { color-scheme: dark; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: system-ui, sans-serif; background: #0b0d10; color: #e8eaed; }
main { text-align: center; }
button { padding: 0.6rem 1.1rem; border-radius: 8px; border: 1px solid #333; background: #171a1f; color: inherit; cursor: pointer; }
`,
    },
    {
      path: "app.js",
      content: `let count = 0;
const button = document.getElementById("count");
button.addEventListener("click", () => {
  count += 1;
  button.textContent = \`Clicked \${count} times\`;
});
`,
    },
    { path: "README.md", content: "# __NAME__\n\nStatic site workspace created with SOLO.\n" },
  ],
  python: [
    {
      path: "main.py",
      content: `def main() -> None:\n    print("Hello from __NAME__")\n\n\nif __name__ == "__main__":\n    main()\n`,
    },
    { path: "requirements.txt", content: "# Project dependencies\n" },
    { path: "README.md", content: "# __NAME__\n\nPython workspace created with SOLO.\n" },
    { path: ".gitignore", content: ".solo/\n__pycache__/\n.venv/\n" },
  ],
};

async function applyTemplate(target: string, template: NonNullable<WorkspaceCreateRequest["template"]>, name: string): Promise<string[]> {
  const files = TEMPLATE_FILES[template] ?? [];
  const created: string[] = [];
  for (const f of files) {
    const abs = path.join(target, f.path);
    if (existsSync(abs)) continue;
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, f.content.replace(/__NAME__/g, name), "utf8");
    created.push(toPosix(f.path));
  }
  if (template === "git") {
    // Initialize a real repository with an initial commit when git is present.
    const { runGit } = await import("./git-ex.ts");
    let r = await runGit(target, ["init", "-q"]);
    if (r.code === 0) {
      await runGit(target, ["add", "-A"]);
      r = await runGit(target, ["-c", "user.name=SOLO", "-c", "user.email=solo@localhost", "commit", "-q", "-m", "Initial commit"]);
      void r;
    }
    created.push(".git/");
  }
  return created;
}

/** Exposed for tests. */
export { TEMPLATE_FILES, workspaceIdFor, validNewName, defaultStateDir };
