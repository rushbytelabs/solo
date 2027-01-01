/**
 * SOLO — offline mock mode.
 *
 * A deterministic, watchable scripted single-agent run: the agent plans, reads,
 * edits, runs the project checks, writes a test and closes with a summary.
 * Everything goes through the same Room state and ServerEvents as the live
 * bridge. No network, no model calls. The model shown is the same hardcoded
 * SOLO-1 (max) model the live bridge uses.
 */
import type {
  AgentCore,
  ClientCommand,
  CommandResult,
  DiffFile,
  FsActionResult,
  FsDataResponse,
  FsEntry,
  FsListResponse,
  FsMkdirResponse,
  FsSearchHit,
  FsSearchResponse,
  FsWriteResponse,
  WorkspaceTreeEntry,
  WorkspaceTreeResponse,
} from "../shared/protocol.ts";
import { soloModel } from "../shared/protocol.ts";
import { isBinary, type WorkspaceFileResult } from "./files.ts";
import {
  kindFor,
  MAX_TEXT_WRITE,
  MAX_UPLOAD_BYTES,
  mimeFor,
  SEARCH_LIMIT,
  type FsFail,
} from "./fsops.ts";
import {
  autoTitle,
  cleanRename,
  freshTokens,
  isFreshChat,
  newChat,
  sortChats,
  summarizeChat,
  type StoredChat,
} from "./chats.ts";
import type { RoomService, WorkspaceFsRequest, WorkspaceFsResult } from "./service.ts";
import { Room, createInitialState, uid } from "./state.ts";
import { makeDiffFile } from "./workspace.ts";
import type { AgentMode } from "../shared/intelligence.ts";
import { isIntelCommand, type IntelCommandHost } from "./intelligence/commands.ts";
import { toFeedAttachments } from "./intelligence/attachments.ts";
import type { CheckpointHost } from "./intelligence/checkpoints.ts";
import { MockIntelligence } from "./intelligence/mock-intel.ts";
import type { ToolHost } from "./intelligence/tools.ts";

export const MOCK_SESSION = "mock-session";
export const MOCK_BRANCH = "mock/demo";

/** Files the scripted run pretends to touch, with before/after content. */
const SCRIPT_FILES: Array<{ file: string; base: string; next: string }> = [
  {
    file: "src/greeting.ts",
    base: `export function greet(name: string): string {\n  return \`Hello, \${name}!\`;\n}\n`,
    next: `export function greet(name: string): string {\n  const who = name.trim() || "world";\n  return \`Hello, \${who}!\`;\n}\n`,
  },
  {
    file: "src/greeting.test.ts",
    base: null as unknown as string,
    next: `import { greet } from "./greeting";\n\ntest("greets by name", () => {\n  expect(greet("Ada")).toBe("Hello, Ada!");\n});\n\ntest("trims and falls back to world", () => {\n  expect(greet("  ")).toBe("Hello, world!");\n});\n`,
  },
];

/** Static project files that make the mock workspace tree look like a real repo. */
const MOCK_BASE_FILES: Array<{ file: string; content: string }> = [
  {
    file: "README.md",
    content:
      "# Mock project\n\nOffline demo workspace for SOLO — no real files are touched.\n\n- `src/main.ts` — entry point\n- `src/greeting.ts` — greeting helper\n- `src/greeting.test.ts` — tests\n",
  },
  {
    file: "package.json",
    content:
      '{\n  "name": "mock-project",\n  "private": true,\n  "type": "module",\n  "scripts": {\n    "test": "vitest run"\n  }\n}\n',
  },
  {
    file: "src/main.ts",
    content: 'import { greet } from "./greeting";\n\nconsole.log(greet("team"));\n',
  },
];

function scriptDiff(upTo = SCRIPT_FILES.length): DiffFile[] {
  return SCRIPT_FILES.slice(0, upTo).map((f) => makeDiffFile(f.file, f.base, f.next));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class MockService implements RoomService {
  readonly room: Room;
  readonly mock = true;

  private runId = 0;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private promptGen = 0;
  private chats = new Map<string, StoredChat>();
  private activeChatId = "";

  // Intelligence runtime (modes, tasks, timeline, checkpoints, memory, approvals).
  private intel!: MockIntelligence;
  private intelTask: { taskId: string | null; mode: AgentMode; prompt: string; ready: Promise<string | null> } | null = null;
  private paused = false;
  private pausedQueue: Array<() => void> = [];

  constructor() {
    this.room = new Room(
      createInitialState({
        mock: true,
        workspaceDir: "(mock workspace)",
        branch: MOCK_BRANCH,
      }),
    );
    const chat = newChat();
    this.chats.set(chat.id, chat);
    this.activeChatId = chat.id;
    this.room.addText("system", "Mock mode — no model calls. Start a task to watch a scripted SOLO run.");
    this.publishChats();
    this.initIntelligence();
  }

  // ── intelligence runtime (offline) ──────────────────────────────────────

  private initIntelligence(): void {
    const host: ToolHost = {
      workspaceDir: () => "(mock workspace)",
      readOnly: false,
      listFiles: async (input) => {
        let files = this.vfsAllFiles();
        const prefix = input?.prefix ? input.prefix.replace(/\/+$/, "") : "";
        if (prefix) files = files.filter((f) => f === prefix || f.startsWith(`${prefix}/`));
        const max = input?.max ?? 200;
        return { files: files.slice(0, max), truncated: files.length > max };
      },
      readFile: async (rel) => {
        const clean = this.vfsClean(rel);
        if (!clean) return null;
        const text = this.mockText(clean);
        return text === null ? null : { content: text, size: Buffer.byteLength(text, "utf8") };
      },
      searchFiles: async (input) => {
        const limit = input.limit ?? 50;
        const matches: Array<{ file: string; line: number; text: string }> = [];
        let re: RegExp | null = null;
        if (input.regex) {
          try {
            re = new RegExp(input.query, input.caseSensitive ? "" : "i");
          } catch {
            return { matches: [], truncated: false };
          }
        }
        const needle = input.query.toLowerCase();
        let files = this.vfsAllFiles();
        if (input.path) {
          const prefix = input.path.replace(/\/+$/, "");
          files = files.filter((f) => f === prefix || f.startsWith(`${prefix}/`));
        }
        outer: for (const file of files) {
          const text = this.mockText(file) ?? "";
          const lines = text.split("\n");
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const hit = re
              ? re.test(line)
              : input.caseSensitive
                ? line.includes(input.query)
                : line.toLowerCase().includes(needle);
            if (!hit) continue;
            matches.push({ file, line: i + 1, text: line.slice(0, 240) });
            if (matches.length >= limit) break outer;
          }
        }
        return { matches, truncated: matches.length >= limit };
      },
      writeFile: async (rel, content, opts) => {
        const clean = this.vfsClean(rel);
        if (!clean) throw new Error(`Invalid path in mock workspace: ${rel}`);
        const existed = this.mockText(clean) !== null;
        if (opts?.createOnly && existed) throw new Error(`File already exists: ${clean}`);
        this.vfsHiddenFiles.delete(clean);
        this.vfsFiles.set(clean, { base64: Buffer.from(content, "utf8").toString("base64"), mtime: Date.now() });
        return { bytes: Buffer.byteLength(content, "utf8"), created: !existed };
      },
      deleteFile: async (rel) => {
        const clean = this.vfsClean(rel);
        if (!clean || this.mockText(clean) === null) return false;
        this.vfsFiles.delete(clean);
        this.vfsHiddenFiles.add(clean);
        return true;
      },
      runCommand: async (input) => ({
        ok: true,
        exitCode: 0,
        stdout: `(mock) ran: ${input.command}`,
        stderr: "",
        durationMs: 42,
        timedOut: false,
      }),
      verify: async () => ({
        ok: true,
        ran: true,
        summary: "mock verification passed: 2 tests",
        checks: [
          {
            name: "tests",
            kind: "test",
            command: "npm test",
            status: "passed",
            exitCode: 0,
            durationMs: 120,
            output: "2 passed",
          },
        ],
      }),
      gitStatus: async () => ({
        branch: MOCK_BRANCH,
        files: this.room.state.workspace.files.map((f) => ({
          file: f.file,
          status: f.status === "added" ? "A" : "M",
        })),
      }),
      inspectProject: async () => ({
        workspaceDir: "(mock workspace)",
        profile: {
          stack: ["typescript"],
          languages: ["TypeScript"],
          instructions: [],
          entryPoints: ["src/main.ts"],
          topDirs: ["src"],
          fileCount: this.vfsAllFiles().length,
          packageName: "mock-project",
          scripts: { test: "vitest run" },
        },
        git: null,
        memory: [],
      }),
    };

    const checkpointHost: CheckpointHost = {
      listFiles: async () => this.vfsAllFiles(),
      readFile: async (rel) => this.mockText(rel),
      writeFile: async (rel, content) => this.restoreMockFile(rel, content),
      deleteFile: async (rel) => {
        this.vfsFiles.delete(rel);
        this.vfsHiddenFiles.add(rel);
      },
    };

    this.intel = new MockIntelligence({
      workspaceDir: "(mock workspace)",
      host,
      checkpointHost,
      onChange: () => this.room.setIntelligence(this.intel.view()),
      onTimeline: (event) => this.room.pushTimeline(event),
    });
    this.intel.setActiveChat(this.activeChatId);
    this.room.setIntelligence(this.intel.view());
  }

  /** Write a restored file during rollback: scripted files go back to their base state. */
  private restoreMockFile(rel: string, content: string): void {
    const clean = this.vfsClean(rel) ?? rel;
    this.vfsHiddenFiles.delete(clean);
    const scripted = SCRIPT_FILES.find((f) => f.file === clean);
    if (scripted) {
      if (scripted.base === null || content === scripted.base) {
        // Back to the pristine state: drop the override so the scripted base shows again.
        this.vfsFiles.delete(clean);
        if (scripted.base === null) this.vfsHiddenFiles.add(clean);
        return;
      }
    }
    this.vfsFiles.set(clean, { base64: Buffer.from(content, "utf8").toString("base64"), mtime: Date.now() });
  }

  /** Recompute the mock workspace diff after a rollback so the Changes pane matches reality. */
  private syncWorkspaceAfterRollback(): void {
    const files: DiffFile[] = [];
    for (const f of SCRIPT_FILES) {
      const base = f.base ?? null;
      // Read the vfs directly: scriptedText() consults the stale diff state we
      // are about to replace, which would keep a restored file looking dirty.
      const ov = this.vfsFiles.get(f.file);
      const cur = this.isVfsHidden(f.file)
        ? null
        : ov
          ? Buffer.from(ov.base64, "base64").toString("utf8")
          : base;
      if (cur === base) continue;
      files.push(makeDiffFile(f.file, base, cur ?? ""));
    }
    const st = this.room.state;
    this.room.setWorkspace({ directory: st.workspace.directory, branch: MOCK_BRANCH, files });
  }

  private async intelCommand(cmd: ClientCommand): Promise<CommandResult> {
    const overrides: Partial<IntelCommandHost> = {};
    switch (cmd.type) {
      case "task-pause":
        overrides.pause = () => this.pauseRun();
        break;
      case "task-resume":
        overrides.resume = () => this.resumeRun();
        break;
      case "task-cancel":
        overrides.cancel = () => this.cancelRun();
        break;
      case "task-retry":
        overrides.retry = (taskId) => this.retryTask(taskId);
        break;
      case "plan-implement":
        overrides.implementPlan = (task) => this.implementPlan(task);
        break;
      case "rollback": {
        const res = await this.intel.handleCommand(cmd, overrides);
        if (res?.ok) this.syncWorkspaceAfterRollback();
        return res ?? { ok: false, error: "Unknown command" };
      }
      default:
        break;
    }
    const res = await this.intel.handleCommand(cmd, overrides);
    return res ?? { ok: false, error: "Unknown command" };
  }

  private pauseRun(): CommandResult {
    if (!this.room.state.running || !this.intelTask) return { ok: false, error: "No running task to pause" };
    if (this.paused) return { ok: true };
    this.paused = true;
    this.intel.markTask(this.intelTask.taskId, "paused");
    this.addText("system", "Task paused. Resume when you are ready.");
    return { ok: true };
  }

  private resumeRun(): CommandResult {
    if (!this.paused) return { ok: false, error: "No paused task to resume" };
    this.paused = false;
    const queue = this.pausedQueue.splice(0);
    if (this.intelTask) this.intel.markTask(this.intelTask.taskId, "running");
    this.addText("system", "Task resumed.");
    for (const fn of queue) this.later(20, fn);
    return { ok: true };
  }

  private cancelRun(): CommandResult {
    if (!this.room.state.running && !this.paused) return { ok: false, error: "No running task to cancel" };
    const taskId = this.intelTask?.taskId ?? null;
    const wasPaused = this.paused;
    this.clearTimers();
    this.paused = false;
    this.pausedQueue = [];
    this.runId++;
    this.promptGen++;
    this.sealStreaming();
    this.intel.markTask(taskId, "cancelled", wasPaused ? "Cancelled while paused" : "Cancelled by the user");
    this.intelTask = null;
    this.room.setAgent({ status: "idle" });
    this.room.patchRoom({ running: false });
    this.addText("system", "Run cancelled.");
    this.touchActiveChat();
    this.publishChats();
    return { ok: true };
  }

  private async retryTask(taskId?: string): Promise<CommandResult> {
    if (this.room.state.running) return { ok: false, error: "A task is already running — cancel it first" };
    const task = taskId ? this.intel.engine.tasks.get(taskId) : this.intel.engine.tasks.listAll()[0];
    if (!task) return { ok: false, error: "No task to retry" };
    if (task.mode !== this.intel.engine.currentMode()) {
      const switched = this.intel.engine.setMode(task.mode);
      if (!switched.ok) return { ok: false, error: switched.error };
    }
    this.startRun(task.prompt);
    return { ok: true };
  }

  private async implementPlan(task: import("../shared/intelligence.ts").AgentTask): Promise<CommandResult> {
    if (this.room.state.running) return { ok: false, error: "A task is already running — wait for it or cancel it first" };
    const res = await this.intel.handleCommand(
      { type: "plan-implement", taskId: task.id },
      {
        implementPlan: (t) => {
          const switched = this.intel.engine.setMode("build");
          if (!switched.ok) return { ok: false, error: switched.error };
          return { ok: true };
        },
      },
    );
    if (!res?.ok) return res ?? { ok: false, error: "Could not implement the plan" };
    const lines = task.plan.map((s, i) => `${i + 1}. ${s.title}${s.detail ? ` — ${s.detail}` : ""}`);
    this.startRun(`Implement the approved plan: ${task.title}\n${lines.join("\n")}`);
    return { ok: true };
  }

  // ── virtual filesystem (offline demo — nothing touches disk) ─────────────
  private vfsFiles = new Map<string, { base64: string; mtime: number }>();
  private vfsDirs = new Set<string>();
  private vfsHiddenFiles = new Set<string>();
  private vfsHiddenDirs = new Set<string>();

  /** The scripted/base text before any user filesystem edits. */
  private scriptedText(file: string): string | null {
    const dirty = this.room.state.workspace.files.some((f) => f.file === file);
    const base = MOCK_BASE_FILES.find((f) => f.file === file);
    if (base) return base.content;
    const scripted = SCRIPT_FILES.find((f) => f.file === file);
    if (!scripted) return null;
    if (scripted.base === null) return dirty ? scripted.next : null;
    return dirty ? scripted.next : scripted.base;
  }

  private isVfsHidden(rel: string): boolean {
    if (this.vfsHiddenFiles.has(rel)) return true;
    for (const d of this.vfsHiddenDirs) if (rel === d || rel.startsWith(`${d}/`)) return true;
    return false;
  }

  /** Current virtual text for a mock-workspace file (user edits win over scripted edits). */
  private mockText(file: string): string | null {
    if (this.isVfsHidden(file)) return null;
    const ov = this.vfsFiles.get(file);
    if (ov) return Buffer.from(ov.base64, "base64").toString("utf8");
    return this.scriptedText(file);
  }

  private vfsAllFiles(): string[] {
    const out = new Set<string>();
    for (const f of MOCK_BASE_FILES) out.add(f.file);
    for (const f of SCRIPT_FILES) if (this.scriptedText(f.file) !== null) out.add(f.file);
    for (const f of this.vfsFiles.keys()) out.add(f);
    return [...out].filter((f) => !this.isVfsHidden(f)).sort((a, b) => a.localeCompare(b));
  }

  private vfsAllDirs(): Set<string> {
    const dirs = new Set<string>();
    const addParents = (p: string) => {
      let i = p.lastIndexOf("/");
      while (i > 0) {
        const d = p.slice(0, i);
        dirs.add(d);
        i = d.lastIndexOf("/");
      }
    };
    for (const f of this.vfsAllFiles()) addParents(f);
    for (const d of this.vfsDirs) {
      if (this.isVfsHidden(d)) continue;
      dirs.add(d);
      addParents(d);
    }
    return dirs;
  }

  /** Validate a mock-workspace path; returns the clean POSIX path or null. */
  private vfsClean(rel: unknown, allowRoot = false): string | null {
    if (typeof rel !== "string") return null;
    const clean = rel.replace(/\\/g, "/").replace(/^\.\//, "").trim();
    if (clean === "") return allowRoot ? "" : null;
    if (clean.startsWith("/") || /^[A-Za-z]:/.test(clean)) return null;
    const segs = clean.split("/");
    if (segs.some((s) => s === "" || s === "." || s === "..")) return null;
    if (segs.some((s) => s === ".git" || s === ".solo" || s === ".opencode" || s === "node_modules")) return null;
    return segs.join("/");
  }

  private vfsFail(status: number, error: string, conflict = false): FsFail {
    return conflict ? { ok: false, status, error, conflict: true } : { ok: false, status, error };
  }

  /** True when any ancestor folder of `rel` is actually a file in the mock workspace. */
  private vfsAncestorIsFile(rel: string): boolean {
    let i = rel.lastIndexOf("/");
    if (i <= 0) return false;
    const files = new Set(this.vfsAllFiles());
    while (i > 0) {
      if (files.has(rel.slice(0, i))) return true;
      i = rel.lastIndexOf("/", i - 1);
    }
    return false;
  }

  private vfsEntryInfo(rel: string, dir: boolean): FsEntry {
    const entry: FsEntry = { name: rel.slice(rel.lastIndexOf("/") + 1), path: rel, dir };
    if (!dir) {
      const ov = this.vfsFiles.get(rel);
      if (ov) {
        entry.size = Buffer.from(ov.base64, "base64").length;
        entry.mtime = ov.mtime;
      } else {
        const text = this.mockText(rel) ?? "";
        entry.size = Buffer.byteLength(text, "utf8");
        entry.mtime = 0;
      }
    }
    return entry;
  }

  /** Virtual filesystem operations for the offline demo. */
  async workspaceFs(req: WorkspaceFsRequest): Promise<WorkspaceFsResult> {
    const fail = (status: number, error: string, conflict = false) => this.vfsFail(status, error, conflict);
    switch (req.op) {
      case "list": {
        const rel = this.vfsClean(req.path, true);
        if (rel === null) return fail(403, "Path is outside the workspace");
        const files = this.vfsAllFiles();
        const dirs = this.vfsAllDirs();
        if (rel !== "" && !dirs.has(rel)) {
          return files.includes(rel) ? fail(400, "Not a folder") : fail(404, "Folder not found");
        }
        const prefix = rel ? `${rel}/` : "";
        const entries: FsEntry[] = [];
        for (const d of dirs) {
          if (!d.startsWith(prefix)) continue;
          const rest = d.slice(prefix.length);
          if (rest && !rest.includes("/")) entries.push({ name: rest, path: d, dir: true });
        }
        for (const f of files) {
          if (!f.startsWith(prefix)) continue;
          const rest = f.slice(prefix.length);
          if (rest && !rest.includes("/")) entries.push(this.vfsEntryInfo(f, false));
        }
        entries.sort((a, b) => (a.dir !== b.dir ? (a.dir ? -1 : 1) : a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" })));
        const i = rel.lastIndexOf("/");
        const out: FsListResponse = {
          ok: true,
          path: rel,
          parent: rel === "" ? null : i <= 0 ? "" : rel.slice(0, i),
          entries,
          truncated: false,
        };
        return out;
      }
      case "search": {
        const q = typeof req.query === "string" ? req.query.trim() : "";
        if (!q) return fail(400, "Search text is required");
        let test: (line: string) => number;
        if (req.regex) {
          let re: RegExp;
          try {
            re = new RegExp(q, req.caseSensitive ? "" : "i");
          } catch {
            return fail(400, "Invalid regular expression");
          }
          test = (line) => {
            const m = re.exec(line);
            return m ? m.index : -1;
          };
        } else {
          const needle = req.caseSensitive ? q : q.toLowerCase();
          test = (line) => (req.caseSensitive ? line.indexOf(needle) : line.toLowerCase().indexOf(needle));
        }
        const limit = Math.max(1, Math.min(req.limit ?? SEARCH_LIMIT, SEARCH_LIMIT));
        const hits: FsSearchHit[] = [];
        const files = this.vfsAllFiles();
        let scanned = 0;
        let truncated = false;
        for (const rel of files) {
          const text = this.mockText(rel);
          if (text === null) continue;
          scanned++;
          const lines = text.split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            const at = test(lines[i]);
            if (at < 0) continue;
            hits.push({ path: rel, line: i + 1, column: at + 1, preview: lines[i].trim().slice(0, 240) });
            if (hits.length >= limit) {
              truncated = true;
              break;
            }
          }
          if (truncated) break;
        }
        const out: FsSearchResponse = { ok: true, query: q, hits, files: scanned, truncated };
        return out;
      }
      case "mkdir": {
        const rel = this.vfsClean(req.path);
        if (rel === null) return fail(403, "Path is outside the workspace");
        if (this.vfsAllFiles().includes(rel) || this.vfsAncestorIsFile(rel)) {
          return fail(409, "A file with that name already exists");
        }
        if (this.vfsAllDirs().has(rel)) {
          const out: FsMkdirResponse = { ok: true, path: rel };
          return out;
        }
        this.vfsDirs.add(rel);
        this.vfsHiddenDirs.delete(rel);
        const out: FsMkdirResponse = { ok: true, path: rel };
        return out;
      }
      case "write": {
        const rel = this.vfsClean(req.path);
        if (rel === null) return fail(403, "Path is outside the workspace");
        const files = this.vfsAllFiles();
        if (this.vfsAllDirs().has(rel)) return fail(400, "That path is a folder");
        if (this.vfsAncestorIsFile(rel)) return fail(409, "A parent of that path is a file, not a folder");
        const exists = files.includes(rel);
        if (exists && req.createOnly) return fail(409, "A file with that name already exists");
        const cur = this.vfsFiles.get(rel);
        const curMtime = cur ? cur.mtime : exists ? 0 : null;
        if (typeof req.expectedMtime === "number" && Number.isFinite(req.expectedMtime) && curMtime !== null && Math.abs(curMtime - req.expectedMtime) > 2) {
          return fail(409, "The file changed on disk since it was loaded. Reload it before saving.", true);
        }
        let bytes: Buffer;
        if (typeof req.base64 === "string" && req.base64.length > 0) {
          const clean = req.base64.replace(/\s+/g, "");
          if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 === 1) return fail(400, "Invalid base64 payload");
          bytes = Buffer.from(clean, "base64");
        } else {
          bytes = Buffer.from(req.upload ? "" : (req.content ?? ""), "utf8");
        }
        const cap = req.upload ? MAX_UPLOAD_BYTES : MAX_TEXT_WRITE;
        if (bytes.length > cap) {
          return fail(413, `File is too large (${(bytes.length / 1024).toFixed(0)} KB). Limit is ${(cap / 1024 / 1024).toFixed(0)} MB.`);
        }
        const mtime = Date.now();
        this.vfsFiles.set(rel, { base64: bytes.toString("base64"), mtime });
        this.vfsHiddenFiles.delete(rel);
        const out: FsWriteResponse = { ok: true, path: rel, size: bytes.length, mtime };
        return out;
      }
      case "download": {
        const rel = this.vfsClean(req.path);
        if (rel === null) return fail(403, "Path is outside the workspace");
        if (this.vfsAllDirs().has(rel)) return fail(400, "Cannot download a folder");
        const text = this.mockText(rel);
        if (text === null) return fail(404, "File not found");
        const buf = this.vfsFiles.has(rel) ? Buffer.from(this.vfsFiles.get(rel)!.base64, "base64") : Buffer.from(text, "utf8");
        if (buf.length > 10 * 1024 * 1024) return fail(413, "File is too large to transfer through the workspace API.");
        const mime = mimeFor(rel);
        const out: FsDataResponse = {
          ok: true,
          path: rel,
          size: buf.length,
          mtime: this.vfsFiles.get(rel)?.mtime ?? 0,
          mime,
          kind: kindFor(buf, mime),
          dataBase64: buf.toString("base64"),
        };
        return out;
      }
      case "rename": {
        const from = this.vfsClean(req.path);
        const to = this.vfsClean(req.to);
        if (from === null || to === null) return fail(403, "Path is outside the workspace");
        if (from === to) return { ok: true, path: to } satisfies FsActionResult;
        const files = this.vfsAllFiles();
        const dirs = this.vfsAllDirs();
        const isDir = dirs.has(from);
        if (!isDir && !files.includes(from)) return fail(404, "File or folder not found");
        if (isDir && to.startsWith(`${from}/`)) return fail(409, "Cannot move a folder into itself");
        if (this.vfsAncestorIsFile(to)) return fail(409, "A parent of that path is a file, not a folder");
        const dstTaken = dirs.has(to) || files.includes(to);
        if (dstTaken && from.toLowerCase() !== to.toLowerCase()) return fail(409, "A file or folder with that name already exists");
        if (isDir) {
          const prefix = `${from}/`;
          for (const f of files) {
            if (!f.startsWith(prefix)) continue;
            const text = this.mockText(f) ?? "";
            const cur = this.vfsFiles.get(f);
            this.vfsFiles.set(to + f.slice(from.length), { base64: cur?.base64 ?? Buffer.from(text, "utf8").toString("base64"), mtime: cur?.mtime ?? Date.now() });
            this.vfsFiles.delete(f);
          }
          for (const d of [...this.vfsDirs]) {
            if (d === from || d.startsWith(prefix)) {
              this.vfsDirs.add(to + d.slice(from.length));
              this.vfsDirs.delete(d);
            }
          }
          this.vfsHiddenDirs.add(from);
          this.vfsHiddenDirs.delete(to);
          for (const h of [...this.vfsHiddenDirs]) if (h.startsWith(prefix)) this.vfsHiddenDirs.delete(h);
          return { ok: true, path: to } satisfies FsActionResult;
        }
        const text = this.mockText(from) ?? "";
        const cur = this.vfsFiles.get(from);
        this.vfsFiles.set(to, { base64: cur?.base64 ?? Buffer.from(text, "utf8").toString("base64"), mtime: cur?.mtime ?? Date.now() });
        this.vfsFiles.delete(from);
        this.vfsHiddenFiles.add(from);
        this.vfsHiddenFiles.delete(to);
        this.vfsHiddenDirs.delete(to);
        return { ok: true, path: to } satisfies FsActionResult;
      }
      case "delete": {
        const rel = this.vfsClean(req.path);
        if (rel === null) return fail(403, "Path is outside the workspace");
        const files = this.vfsAllFiles();
        const dirs = this.vfsAllDirs();
        const isDir = dirs.has(rel);
        if (!isDir && !files.includes(rel)) return fail(404, "File or folder not found");
        if (isDir) {
          const prefix = `${rel}/`;
          for (const f of [...this.vfsFiles.keys()]) if (f.startsWith(prefix)) this.vfsFiles.delete(f);
          for (const d of [...this.vfsDirs]) if (d === rel || d.startsWith(prefix)) this.vfsDirs.delete(d);
          this.vfsHiddenDirs.add(rel);
        } else {
          this.vfsFiles.delete(rel);
          this.vfsHiddenFiles.add(rel);
        }
        return { ok: true, path: rel } satisfies FsActionResult;
      }
    }
  }

  /** Workspace browser tree for the offline demo. */
  async workspaceTree(): Promise<WorkspaceTreeResponse> {
    const dirty = new Map(this.room.state.workspace.files.map((f) => [f.file, f.status]));
    const entries: WorkspaceTreeEntry[] = [];
    for (const file of this.vfsAllFiles()) {
      const text = this.mockText(file);
      if (text === null) continue;
      const edited = this.vfsFiles.has(file);
      const status = edited ? (dirty.get(file) ?? "modified") : dirty.get(file);
      const size = edited ? Buffer.from(this.vfsFiles.get(file)!.base64, "base64").length : Buffer.byteLength(text, "utf8");
      entries.push({
        path: file,
        ...(status ? { status, diff: true } : {}),
        size,
      });
    }
    entries.sort((a, b) => a.path.localeCompare(b.path));
    return { ok: true, root: "(mock workspace)", branch: MOCK_BRANCH, entries, truncated: false, totalFiles: entries.length };
  }

  /** Workspace browser file read for the offline demo. */
  async workspaceFile(relPath: string): Promise<WorkspaceFileResult> {
    const clean = this.vfsClean(relPath);
    if (clean === null) {
      const segs = relPath.replace(/\\/g, "/").split("/");
      const excluded = segs.some((seg) => seg === ".git" || seg === ".solo" || seg === ".opencode" || seg === "node_modules");
      return { ok: false, status: excluded ? 403 : 403, error: excluded ? "That path is excluded from the workspace" : "Path is outside the workspace" };
    }
    const text = this.mockText(clean);
    if (text === null) return { ok: false, status: 404, error: "File not found" };
    const ov = this.vfsFiles.get(clean);
    let bytes = Buffer.from(text, "utf8");
    if (ov) bytes = Buffer.from(ov.base64, "base64");
    const binary = isBinary(bytes);
    // RoomState carries change summaries only; rebuild the full patch for previews.
    let diff: DiffFile | null = null;
    if (ov) {
      const base = this.scriptedText(clean);
      if (!binary) diff = base !== null ? makeDiffFile(clean, base, text) : makeDiffFile(clean, null, text);
    } else {
      const change = this.room.state.workspace.files.find((f) => f.file === clean);
      const scripted = SCRIPT_FILES.find((s) => s.file === clean);
      diff = change && scripted ? makeDiffFile(clean, scripted.base, scripted.next) : change ? { ...change, patch: "" } : null;
    }
    return {
      ok: true,
      path: clean,
      content: binary ? "" : text,
      size: bytes.length,
      truncated: false,
      binary,
      diff,
      mtime: ov?.mtime ?? 0,
    };
  }

  async command(cmd: ClientCommand): Promise<CommandResult> {
    if (!cmd || typeof cmd !== "object" || typeof cmd.type !== "string") {
      return { ok: false, error: "Malformed command" };
    }
    if (isIntelCommand(cmd)) return this.intelCommand(cmd);
    switch (cmd.type) {
      case "chat-new":
        return this.newChatCommand();
      case "chat-switch":
        return this.switchChat(typeof cmd.chatId === "string" ? cmd.chatId : "");
      case "chat-delete":
        return this.deleteChat(typeof cmd.chatId === "string" ? cmd.chatId : "");
      case "chat-rename":
        return this.renameChat(typeof cmd.chatId === "string" ? cmd.chatId : "", typeof cmd.title === "string" ? cmd.title : "");
      case "chat-pin":
        return this.pinChat(typeof cmd.chatId === "string" ? cmd.chatId : "", cmd.pinned === true);
      case "chats-clear":
        return this.clearChats();
      case "start": {
        const task = typeof cmd.task === "string" ? cmd.task.trim() : "";
        if (!task) return { ok: false, error: "A task is required" };
        this.startRun(task);
        return { ok: true };
      }
      case "stop":
        this.stopRun("Run stopped.");
        return { ok: true };
      case "interrupt":
        this.stopRun("Agent interrupted — run stopped.");
        return { ok: true };
      case "reset":
        this.resetRoom();
        return { ok: true };
      case "reconnect":
        this.reconnect();
        return { ok: true };
      case "prompt": {
        const text = typeof cmd.text === "string" ? cmd.text.trim() : "";
        if (!text) return { ok: false, error: "Message is empty" };
        this.userPrompt(text);
        return { ok: true };
      }
      default:
        return { ok: false, error: "Unknown command" };
    }
  }

  dispose(): void {
    this.clearTimers();
    this.intel?.dispose();
  }

  // ── scripted run ────────────────────────────────────────────────────────

  private later(ms: number, fn: () => void): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      if (this.paused) {
        this.pausedQueue.push(fn);
        return;
      }
      fn();
    }, ms);
    this.timers.add(t);
  }

  private clearTimers(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  private addText(kind: "text" | "reasoning" | "user" | "error" | "system", text: string, streaming = false): string {
    return this.room.addText(kind, text, streaming).id;
  }

  private streamText(kind: "text" | "reasoning", text: string, id: string, stepMs = 28): void {
    const tokens = text.match(/\S+\s*/g) ?? [];
    let acc = "";
    tokens.forEach((tok, i) => {
      this.later(i * stepMs, () => {
        acc += tok;
        this.room.upsertText(id, kind, acc, i < tokens.length - 1);
      });
    });
  }

  private tool(name: string, input: string, output: string, at: number, files?: string[]): void {
    const id = uid("tool");
    this.later(at, () => {
      this.room.upsertTool(id, { callID: id, name, status: "running", input, ...(files ? { files } : {}) });
    });
    this.later(at + 420, () => {
      this.room.upsertTool(id, { callID: id, name, status: "done", input, output, ...(files ? { files } : {}) });
    });
  }

  private startRun(task: string): void {
    this.clearTimers();
    this.paused = false;
    this.pausedQueue = [];
    const gen = ++this.runId;
    this.promptGen++;
    const mode = this.intel.engine.currentMode();
    const attached = toFeedAttachments(this.intel.takeAttachments(this.activeChatId, task));
    const st = this.room.state;
    // `start` runs in the active (blank) chat: reset its conversation in place.
    const chat = this.chats.get(this.activeChatId) ?? newChat();
    if (!this.chats.has(chat.id)) this.chats.set(chat.id, chat);
    chat.feed = [];
    chat.sessionID = MOCK_SESSION;
    chat.latency = null;
    chat.latencyHistory = [];
    chat.tokens = freshTokens();
    chat.cost = 0;
    chat.renamed = false;
    chat.title = autoTitle(task);
    chat.updatedAt = Date.now();
    st.task = task;
    st.error = null;
    st.running = true;
    this.room.clearFeed();
    st.workspace = { directory: st.workspace.directory, branch: MOCK_BRANCH, files: [] };
    this.room.addText("user", task, false, attached.length > 0 ? attached : undefined);
    this.room.setAgent({
      sessionID: MOCK_SESSION,
      status: "thinking",
      cost: 0,
      tokens: { input: 0, output: 0 },
      latency: undefined,
      latencyHistory: [],
    });
    this.room.patchRoom({ running: true, error: null, task });
    this.publishChats();
    this.room.broadcastSnapshot();

    const alive = () => gen === this.runId;
    const began = this.intel.beginTask({ prompt: task, chatId: this.activeChatId });
    this.intelTask = { taskId: began.taskId, mode, prompt: task, ready: began.ready };
    this.later(120, () => alive() && this.addText("system", "Task sent. Working…"));

    if (mode !== "build") {
      this.runReadOnlyScript(task, mode, alive);
      return;
    }

    // 1. Plan
    const plan = "Read the task, inspect the relevant source, make the smallest correct change, then verify with the project checks.";
    const rId = uid("rson");
    this.later(350, () => alive() && this.streamText("reasoning", plan, rId));

    // 2. Inspect
    this.later(700, () => alive() && this.streamText("text", "I'll inspect the workspace and find the code behind the greeting.", "t1"));
    this.tool("read", '{"path":"src/greeting.ts"}', SCRIPT_FILES[0].base, 1500, ["src/greeting.ts"]);
    this.later(1930, () => {
      if (!alive()) return;
      this.intel.noteTool({ name: "read", ok: true, inputPreview: '{"path":"src/greeting.ts"}', outputPreview: "read src/greeting.ts" });
      this.room.setAgent({
        status: "acting",
        cost: 0.0042,
        tokens: { input: 1840, output: 210 },
      });
    });
    this.tool("grep", '{"pattern":"greet("}', "src/greeting.ts:1: export function greet(name: string)", 2450);
    this.later(2880, () => {
      if (!alive()) return;
      this.intel.noteTool({ name: "grep", ok: true, inputPreview: '{"pattern":"greet("}', outputPreview: "src/greeting.ts:1" });
    });

    // 3. Edit
    this.later(3050, () => alive() && this.streamText("text", "The greeting doesn't handle blank names. I'll trim the input and fall back to \"world\", then add tests.", "t2"));
    this.tool("edit", '{"filePath":"src/greeting.ts"}', "Updated src/greeting.ts (+2 −1)", 3750, ["src/greeting.ts"]);
    this.later(4180, () => {
      if (!alive()) return;
      this.intel.noteTool({
        name: "edit",
        ok: true,
        inputPreview: '{"filePath":"src/greeting.ts"}',
        outputPreview: "Updated src/greeting.ts (+2 −1)",
        files: ["src/greeting.ts"],
      });
    });
    this.later(4250, () => {
      if (!alive()) return;
      this.room.setWorkspace({ directory: this.room.state.workspace.directory, branch: MOCK_BRANCH, files: scriptDiff(1) });
      this.room.setAgent({ status: "thinking", cost: 0.0091, tokens: { input: 3120, output: 388 } });
    });

    // 4. Add test
    this.tool("write", '{"filePath":"src/greeting.test.ts"}', "Created src/greeting.test.ts (+11)", 4900, ["src/greeting.test.ts"]);
    this.later(5330, () => {
      if (!alive()) return;
      this.intel.noteTool({
        name: "write",
        ok: true,
        inputPreview: '{"filePath":"src/greeting.test.ts"}',
        outputPreview: "Created src/greeting.test.ts (+11)",
        files: ["src/greeting.test.ts"],
      });
    });
    this.later(5400, () => {
      if (!alive()) return;
      this.room.setWorkspace({ directory: this.room.state.workspace.directory, branch: MOCK_BRANCH, files: scriptDiff(2) });
    });

    // 5. Verify
    this.tool("bash", '{"command":"npm test -- greeting"}', "PASS src/greeting.test.ts\n  ✓ greets by name\n  ✓ trims and falls back to world\n\n2 passed", 5950);
    this.later(6380, () => {
      if (!alive()) return;
      this.intel.noteTool({
        name: "bash",
        ok: true,
        inputPreview: '{"command":"npm test -- greeting"}',
        outputPreview: "2 passed",
      });
      this.intel.noteCommand({
        command: "npm test -- greeting",
        ok: true,
        exitCode: 0,
        output: "PASS src/greeting.test.ts — 2 passed",
        durationMs: 420,
      });
      this.intel.noteUsage({ inputTokens: 4780, outputTokens: 596, durationMs: 7900, ttftMs: 700, costUsd: 0.0134 });
    });
    this.later(6600, () => {
      if (!alive()) return;
      this.room.setAgent({ status: "acting", cost: 0.0134, tokens: { input: 4780, output: 596 } });
    });

    // 6. Summarize
    const summary =
      "Done. `greet()` now trims whitespace and falls back to \"world\" for empty names, and `src/greeting.test.ts` covers both cases. All checks pass.";
    this.later(7050, () => alive() && this.streamText("text", summary, "t3", 24));
    this.later(7900, () => {
      if (!alive()) return;
      this.finishRun("Run complete — 1 agent, 2 files changed, checks passing.");
    });
  }

  /** Read-only scripted run for chat / plan / review: reads, answers, never edits. */
  private runReadOnlyScript(task: string, mode: AgentMode, alive: () => boolean): void {
    const started = Date.now();
    this.later(300, () => {
      if (!alive()) return;
      const reason =
        mode === "plan"
          ? "Plan mode is read-only: inspect the relevant files, then draft an ordered plan with no edits."
          : mode === "review"
            ? "Review mode is read-only: inspect for bugs and risks, then report findings with evidence."
            : "Chat mode is read-only: answer from the workspace without changing anything.";
      this.streamText("reasoning", reason, uid("rson"), 14);
    });

    this.tool("read", '{"path":"src/greeting.ts"}', SCRIPT_FILES[0].base, 550, ["src/greeting.ts"]);
    this.later(1000, () => {
      if (!alive()) return;
      this.intel.noteTool({
        name: "read",
        ok: true,
        inputPreview: '{"path":"src/greeting.ts"}',
        outputPreview: "read src/greeting.ts",
      });
      this.room.setAgent({ status: "acting", cost: 0.0021, tokens: { input: 920, output: 96 } });
    });

    const answer =
      mode === "plan"
        ? "Plan (proposed — nothing was changed):\n1. Harden `greet()` in `src/greeting.ts`: trim the name and fall back to \"world\" when it is blank.\n2. Add `src/greeting.test.ts` covering a normal name, a blank name and padded whitespace.\n3. Run `npm test -- greeting` and confirm both cases pass.\n\nAuthorize the plan or switch to Build mode to implement it."
        : mode === "review"
          ? "Review findings (read-only — nothing was changed or executed):\n1. `src/greeting.ts` — `greet()` interpolates `name` unchecked, so empty or whitespace-only names produce \"Hello, !\". Trim and default to \"world\".\n2. No tests cover `greet()`; add cases for blank, padded and normal input.\n\nVerdict: request changes."
          : "In `src/greeting.ts`, `greet(name)` returns a greeting string built directly from its argument. Chat mode only reads the workspace — switch to Build mode to make edits.";

    this.later(1350, () => {
      if (!alive()) return;
      this.streamText("text", answer, "t1", 14);
    });
    this.later(2300, () => {
      if (!alive()) return;
      this.intel.noteUsage({
        inputTokens: 1120,
        outputTokens: 180,
        durationMs: Date.now() - started,
        ttftMs: 520,
        costUsd: 0.0031,
      });
      if (mode === "plan" && this.intelTask) this.intel.notePlan(this.intelTask.taskId, answer);
      this.room.setAgent({ status: "acting", cost: 0.0031, tokens: { input: 1120, output: 180 } });
    });
    this.later(mode === "plan" ? 3100 : 2800, () => {
      if (!alive()) return;
      this.finishRun(
        mode === "plan"
          ? "Run complete — 1 agent, 0 files changed, plan ready for review."
          : mode === "review"
            ? "Run complete — 1 agent, 0 files changed, review findings ready."
            : "Run complete — 1 agent, 0 files changed.",
      );
    });
  }

  private userPrompt(text: string): void {
    const gen = ++this.promptGen;
    const attached = toFeedAttachments(this.intel.takeAttachments(this.activeChatId, text));
    this.room.addText("user", text, false, attached.length > 0 ? attached : undefined);
    const chat = this.chats.get(this.activeChatId);
    if (chat) {
      if (!chat.renamed && !chat.title) chat.title = autoTitle(text);
      chat.updatedAt = Date.now();
    }
    const running = this.room.state.running;
    if (running) {
      this.addText("system", "Queued — the agent will read this after the current step.");
      this.publishChats();
      return;
    }
    // Mirror the live bridge: an idle follow-up prompt is a real running turn.
    this.room.setAgent({ status: "thinking" });
    this.room.patchRoom({ running: true, task: text, error: null });
    this.publishChats();
    const begun = this.intel.beginTask({ prompt: text, chatId: this.activeChatId });
    this.intelTask = { taskId: begun.taskId, mode: this.intel.engine.currentMode(), prompt: text, ready: begun.ready };
    const id = uid("txt");
    // Scripted follow-up telemetry: faster than a full run so the latency trend
    // (latest vs prior, ↓ delta) and history popover are exercised offline too.
    const reply = `Noted: "${text}". In mock mode I only replay the scripted run — hit Reset and start a task to watch it again.`;
    const sample = { ttftMs: 520, tokensPerSec: 44, totalMs: 1400, input: 612, output: 38 };
    this.later(sample.ttftMs, () => {
      if (gen !== this.promptGen) return;
      this.streamText("text", reply, id);
    });
    this.later(850, () => {
      if (gen !== this.promptGen) return;
      this.room.setAgent({ status: "acting" });
    });
    this.later(sample.totalMs, () => {
      if (gen !== this.promptGen) return;
      const task = this.intelTask;
      this.intelTask = null;
      if (task) {
        this.intel.noteUsage({ inputTokens: sample.input, outputTokens: sample.output, durationMs: sample.totalMs, ttftMs: sample.ttftMs });
        this.intel.finishTask(task.taskId, { status: "completed", summary: "Answered follow-up", text: reply });
      }
      this.recordLatency(sample);
      this.room.setAgent({ status: "idle" });
      this.room.patchRoom({ running: false });
      this.addText(
        "system",
        `Run complete — 1 agent, 0 files changed (${(sample.totalMs / 1000).toFixed(1)}s · first token ${(sample.ttftMs / 1000).toFixed(1)}s · ${sample.tokensPerSec} tok/s).`,
      );
      this.touchActiveChat();
      this.publishChats();
    });
  }

  private stopRun(note: string): void {
    this.clearTimers();
    this.runId++;
    this.promptGen++;
    this.sealStreaming();
    this.abandonIntelTask(note);
    this.room.setAgent({ status: "idle" });
    this.room.patchRoom({ running: false });
    this.addText("system", note);
    this.touchActiveChat();
    this.publishChats();
  }

  private finishRun(note: string): void {
    this.clearTimers();
    this.runId++;
    this.promptGen++;
    this.sealStreaming();
    const task = this.intelTask;
    this.intelTask = null;
    this.paused = false;
    this.pausedQueue = [];
    const mode = task?.mode ?? "build";
    let finalNote = note;
    if (task) {
      const lastText = [...this.room.state.feed].reverse().find((it) => it.kind === "text");
      const text = lastText && lastText.kind === "text" ? lastText.text : undefined;
      const res = this.intel.finishTask(task.taskId, {
        status: "completed",
        summary:
          mode === "build"
            ? "Updated greet() and added tests — checks passing."
            : mode === "plan"
              ? "Plan drafted — awaiting authorization"
              : mode === "review"
                ? "Review findings delivered"
                : "Answered in chat",
        ...(text ? { text } : {}),
      });
      // Evidence gating: never claim success the engine could not verify.
      if (res.status === "unverified") finalNote = `${note} — unverified (${res.reason || "no verification evidence"})`;
      else if (res.status === "failed") finalNote = `Run finished — task marked failed (${res.reason || "verification failed"})`;
      else if (mode !== "build") finalNote = `${note} (${mode} mode — no files changed)`;
    }
    if (mode === "build") {
      this.recordLatency({ ttftMs: 700, tokensPerSec: 33.9, totalMs: 7900, input: 4780, output: 596 });
      this.room.setAgent({
        status: "idle",
        cost: 0.0134,
        tokens: { input: 4780, output: 596 },
        latencyHistory: this.room.state.agent.latencyHistory ?? [],
      });
    } else {
      this.room.setAgent({ status: "idle" });
    }
    this.room.patchRoom({ running: false });
    this.addText("system", finalNote);
    this.touchActiveChat();
    this.publishChats();
  }

  /** Mark the current scripted task cancelled/interrupted and drop pause state. */
  private abandonIntelTask(reason: string): void {
    const task = this.intelTask;
    this.intelTask = null;
    this.paused = false;
    this.pausedQueue = [];
    if (task) this.intel.finishTask(task.taskId, { status: "cancelled", error: reason });
  }

  /** Scripted telemetry: same shape the live bridge publishes, so the UI trend is exercised offline. */
  private recordLatency(sample: { ttftMs: number; tokensPerSec: number; totalMs: number; input: number; output: number }): void {
    const prev = this.room.state.agent.latencyHistory ?? [];
    const history = [...prev, { at: Date.now(), ...sample }].slice(-24);
    this.room.setAgent({
      latency: { ttftMs: sample.ttftMs, tokensPerSec: sample.tokensPerSec, totalMs: sample.totalMs },
      latencyHistory: history,
    });
  }

  private sealStreaming(): void {
    for (const item of this.room.state.feed) {
      if (item.kind === "tool") {
        if (item.tool.status === "running") {
          this.room.upsertTool(item.id, { ...item.tool, status: "error", output: item.tool.output ?? "Stopped" });
        }
      } else if (item.streaming) {
        this.room.upsertText(item.id, item.kind, item.text, false);
      }
    }
  }

  private resetRoom(): void {
    // `reset` clears the active conversation; other chats stay in the sidebar.
    this.clearTimers();
    this.runId++;
    this.promptGen++;
    this.abandonIntelTask("Room reset");
    for (const [id, c] of [...this.chats]) if (id === this.activeChatId || isFreshChat(c)) this.chats.delete(id);
    const fresh = newChat();
    this.chats.set(fresh.id, fresh);
    this.loadChatIntoRoom(fresh);
    this.room.broadcastSnapshot();
    this.addText("system", "Room reset. Start a task to watch the scripted SOLO run.");
    this.publishChats();
  }

  // ── chat store (mirrors the live bridge's behaviour offline) ────────────

  private touchActiveChat(at = Date.now()): void {
    const chat = this.chats.get(this.activeChatId);
    if (chat) chat.updatedAt = at;
  }

  private captureActiveChat(): void {
    const chat = this.chats.get(this.activeChatId);
    if (!chat) return;
    const st = this.room.state;
    chat.task = st.task;
    chat.sessionID = st.agent.sessionID;
    chat.feed = this.room.snapshotFeed();
    chat.cost = st.agent.cost;
    chat.tokens = { ...st.agent.tokens };
    chat.latency = st.agent.latency ? { ...st.agent.latency } : null;
    chat.latencyHistory = (st.agent.latencyHistory ?? []).slice();
    if (!chat.renamed) {
      const firstUser = chat.feed.find((it) => it.kind === "user");
      if (firstUser && firstUser.kind === "user") chat.title = autoTitle(firstUser.text);
    }
  }

  private publishChats(): void {
    this.captureActiveChat();
    const running = this.room.state.running;
    this.room.setChats(
      sortChats([...this.chats.values()]).map((c) => summarizeChat(c, this.activeChatId, running)),
      this.activeChatId,
    );
  }

  private loadChatIntoRoom(chat: StoredChat): void {
    this.clearTimers();
    this.runId++;
    this.promptGen++;
    this.abandonIntelTask("Chat changed");
    this.activeChatId = chat.id;
    this.intel.setActiveChat(chat.id);
    const st = this.room.state;
    st.task = chat.task;
    st.error = null;
    st.running = false;
    this.room.replaceFeed(chat.feed);
    const history = chat.latencyHistory.slice();
    const agent: AgentCore = {
      sessionID: chat.sessionID,
      model: soloModel(),
      status: "idle",
      cost: chat.cost,
      tokens: { ...chat.tokens },
      ...(chat.latency ? { latency: { ...chat.latency } } : {}),
      ...(history.length > 0 ? { latencyHistory: history } : {}),
    };
    st.agent = agent;
    const completed = chat.feed.some((it) => it.kind === "system" && it.text.startsWith("Run complete — 1 agent"));
    st.workspace = {
      directory: st.workspace.directory,
      branch: MOCK_BRANCH,
      files: completed ? scriptDiff(2) : [],
    };
  }

  private newChatCommand(): CommandResult {
    const current = this.chats.get(this.activeChatId);
    if (current && isFreshChat(current)) {
      this.publishChats();
      return { ok: true, chatId: current.id };
    }
    if (this.room.state.running) this.stopRun("Run stopped — new chat opened.");
    this.captureActiveChat();
    let target = sortChats([...this.chats.values()]).find((c) => c.id !== this.activeChatId && isFreshChat(c));
    if (!target) {
      target = newChat();
      this.chats.set(target.id, target);
    }
    this.loadChatIntoRoom(target);
    this.publishChats();
    this.room.broadcastSnapshot();
    return { ok: true, chatId: target.id };
  }

  private switchChat(chatId: string): CommandResult {
    const target = this.chats.get(chatId);
    if (!target) return { ok: false, error: "Chat not found" };
    if (chatId === this.activeChatId) return { ok: true, chatId };
    if (this.room.state.running) this.stopRun("Run stopped — switched chat.");
    this.captureActiveChat();
    this.loadChatIntoRoom(target);
    this.publishChats();
    this.room.broadcastSnapshot();
    return { ok: true, chatId };
  }

  private deleteChat(chatId: string): CommandResult {
    const chat = this.chats.get(chatId);
    if (!chat) return { ok: false, error: "Chat not found" };
    const wasActive = chatId === this.activeChatId;
    this.chats.delete(chatId);
    if (wasActive) {
      const next = sortChats([...this.chats.values()])[0];
      if (next) {
        this.loadChatIntoRoom(next);
      } else {
        const fresh = newChat();
        this.chats.set(fresh.id, fresh);
        this.loadChatIntoRoom(fresh);
      }
      this.room.broadcastSnapshot();
    }
    this.publishChats();
    return { ok: true, chatId: this.activeChatId };
  }

  private renameChat(chatId: string, rawTitle: string): CommandResult {
    const chat = this.chats.get(chatId);
    if (!chat) return { ok: false, error: "Chat not found" };
    if (chatId === this.activeChatId) this.captureActiveChat();
    const title = cleanRename(rawTitle);
    chat.title = title;
    chat.renamed = title.length > 0;
    if (!chat.renamed) {
      const firstUser = chat.feed.find((it) => it.kind === "user");
      chat.title = firstUser && firstUser.kind === "user" ? autoTitle(firstUser.text) : "";
    }
    chat.updatedAt = Date.now();
    this.publishChats();
    return { ok: true };
  }

  private pinChat(chatId: string, pinned: boolean): CommandResult {
    const chat = this.chats.get(chatId);
    if (!chat) return { ok: false, error: "Chat not found" };
    chat.pinned = pinned;
    this.publishChats();
    return { ok: true };
  }

  /** Delete every stored chat and start from a fresh one (Settings → Delete all chats). */
  private clearChats(): CommandResult {
    this.clearTimers();
    this.runId++;
    this.promptGen++;
    this.abandonIntelTask("Chats cleared");
    this.chats.clear();
    const fresh = newChat();
    this.chats.set(fresh.id, fresh);
    this.loadChatIntoRoom(fresh);
    this.publishChats();
    this.room.broadcastSnapshot();
    return { ok: true, chatId: fresh.id };
  }

  /** Intelligence operations for the HTTP layer (same contract as the live bridge). */
  async intelOp(op: string, body: Record<string, unknown>): Promise<{ ok: boolean; status?: number; error?: string; [key: string]: unknown }> {
    const res = await this.intel.op(op, body);
    if (res.ok && op === "rollback") this.syncWorkspaceAfterRollback();
    return res;
  }

  /** Reconnect in mock mode: nothing to dial, answer immediately. */
  reconnect(): void {
    if (this.room.state.error) this.room.patchRoom({ error: null });
    this.addText("system", "Reconnected — mock mode is always online.");
  }
}

export { delay };
