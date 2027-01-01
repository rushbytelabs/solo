/**
 * SOLO infra — project task runner.
 *
 * Detects real tasks from the project's own configuration (package.json
 * scripts via the project's package manager, Cargo.toml, Python entry
 * points/pytest/ruff, CMake, Makefile, Go, .NET, bare C/C++), then runs them
 * as managed background processes with streamed output, stop/restart, exit
 * codes and history.
 */
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type {
  InfraEvent,
  InfraFail,
  ProcessInfo,
  ProcessOutputChunk,
  TaskDefinition,
  TaskKind,
  TaskRun,
  TaskRunState,
  TasksResponse,
} from "../../shared/infra.ts";
import type { WorkspaceIndex } from "./index-engine.ts";
import { isInternalPath } from "./ignore.ts";
import type { ProcessManager } from "./processes.ts";
import { newId, readJsonFile, stripAnsi } from "./util.ts";

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

interface PackageJson {
  name?: string;
  version?: string;
  description?: string;
  packageManager?: string;
  scripts?: Record<string, unknown>;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
  main?: string;
  module?: string;
  bin?: string | Record<string, string>;
  workspaces?: unknown;
}

const LIFECYCLE_ONLY = new Set([
  "preinstall",
  "install",
  "postinstall",
  "prepare",
  "prepublish",
  "prepublishOnly",
  "prepack",
  "postpack",
  "preversion",
  "version",
  "postversion",
  "prepare",
]);

const MAX_RUNS = 40;
const OUTPUT_TAIL_CHARS = 4000;

function quoteArg(a: string): string {
  if (/^[A-Za-z0-9_./:=@%+-]+$/.test(a)) return a;
  return `"${a.replace(/"/g, '\\"')}"`;
}

function fileExists(root: string, rel: string): boolean {
  return existsSync(path.join(root, rel));
}

async function readText(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch {
    return null;
  }
}

/** Package manager from lockfiles / package.json packageManager field. */
export async function detectPackageManager(root: string, pkg?: PackageJson | null): Promise<PackageManager | null> {
  const declared = typeof pkg?.packageManager === "string" ? pkg.packageManager.split("@")[0] : "";
  if (declared === "pnpm" || declared === "yarn" || declared === "bun" || declared === "npm") return declared;
  if (fileExists(root, "pnpm-lock.yaml") || fileExists(root, "pnpm-workspace.yaml")) return "pnpm";
  if (fileExists(root, "yarn.lock")) return "yarn";
  if (fileExists(root, "bun.lock") || fileExists(root, "bun.lockb")) return "bun";
  if (fileExists(root, "package-lock.json") || fileExists(root, "npm-shrinkwrap.json")) return "npm";
  if (pkg) return "npm";
  return null;
}

function classifyScript(name: string, command: string): TaskKind {
  const n = name.toLowerCase();
  if (/^(dev|start|serve|preview|watch)(:|$)/.test(n)) return "dev";
  if (n.includes("build") || n === "compile" || n === "bundle") return "build";
  if (n.includes("test") || n === "e2e" || n.includes("vitest") || n.includes("jest")) return "test";
  if (n.includes("lint") || n === "check" || n.includes("typecheck") || n === "tsc") return "lint";
  if (n.includes("format") || n.includes("prettier")) return "format";
  return "script";
}

function scriptCommand(pm: PackageManager, name: string): { command: string; args: string[]; line: string } {
  // `npm test` is a dedicated alias; every other script goes through `run`.
  if (pm === "npm" && name === "test") return { command: pm, args: ["test"], line: `${pm} test` };
  return { command: pm, args: ["run", name], line: `${pm} run ${name}` };
}

function packageJsonTasks(pkg: PackageJson, pm: PackageManager): TaskDefinition[] {
  const out: TaskDefinition[] = [];
  const scripts = pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
  const names = Object.keys(scripts).filter((n) => typeof scripts[n] === "string");
  const nameSet = new Set(names);
  for (const name of names) {
    if (LIFECYCLE_ONLY.has(name)) continue;
    // Lifecycle hooks that npm runs automatically before/after another script.
    if (/^(pre|post).+/.test(name) && nameSet.has(name.replace(/^(pre|post)/, ""))) continue;
    const command = scripts[name] as string;
    const c = scriptCommand(pm, name);
    const kind = classifyScript(name, command);
    out.push({
      id: `pkg:${name}`,
      label: name,
      kind,
      command: c.command,
      args: c.args,
      line: c.line,
      source: "package.json",
      script: name,
      description: command.length > 140 ? command.slice(0, 140) + "…" : command,
    });
  }
  // Workspace-wide commands using the detected package manager.
  if (pkg.workspaces !== undefined || pm === "pnpm" || pm === "yarn" || pm === "bun") {
    if (!out.some((t) => t.id === "pkg:install")) {
      const line = pm === "npm" ? "npm install" : pm === "pnpm" ? "pnpm install" : `${pm} install`;
      out.push({ id: "pkg:install", label: "install", kind: "install", command: pm, args: ["install"], line, source: "package.json", description: "Install project dependencies" });
    }
  }
  return out;
}

async function pyProjectScripts(root: string): Promise<TaskDefinition[]> {
  const out: TaskDefinition[] = [];
  const pyText = (await readText(path.join(root, "pyproject.toml"))) ?? "";
  const python = (await pythonCommand(root)) ?? "python";
  // [project.scripts] accepts both `name = "pkg.mod:func"` and the dotted
  // `name = "pkg.mod.func"` entry-point spelling.
  const scriptsSection = /\[project\.scripts\]([\s\S]*?)(?:\n\[|$)/.exec(pyText);
  if (scriptsSection) {
    for (const line of scriptsSection[1].split(/\r?\n/)) {
      const m = /^\s*([A-Za-z0-9_.-]+)\s*=\s*"([^"]+)"/.exec(line);
      if (!m) continue;
      const name = m[1];
      const target = m[2].trim();
      let mod = "";
      let fn = "main";
      const colon = /^([A-Za-z0-9_.]+):([A-Za-z0-9_]+)$/.exec(target);
      const dotted = colon ? null : /^([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*)\.([A-Za-z0-9_]+)$/.exec(target);
      if (colon) {
        mod = colon[1];
        fn = colon[2];
      } else if (dotted) {
        mod = dotted[1];
        fn = dotted[2];
      } else {
        continue;
      }
      const line2 = fn === "main" ? `${python} -m ${mod}` : `${python} -c "import ${mod}; ${mod}.${fn}()"`;
      out.push({
        id: `py:${name}`,
        label: name,
        kind: "script",
        command: python,
        args: fn === "main" ? ["-m", mod] : ["-c", line2],
        line: line2,
        source: "python",
        script: name,
      });
    }
  }
  if (fileExists(root, "manage.py")) {
    out.push({ id: "py:django-run", label: "runserver", kind: "dev", command: python, args: ["manage.py", "runserver"], line: `${python} manage.py runserver`, source: "python", description: "Django development server" });
    out.push({ id: "py:django-test", label: "test (django)", kind: "test", command: python, args: ["manage.py", "test"], line: `${python} manage.py test`, source: "python" });
  }
  const hasPytest = fileExists(root, "pytest.ini") || /\[tool\.pytest/.test(pyText) || fileExists(root, "conftest.py") || fileExists(root, "tests");
  if (hasPytest) {
    out.push({ id: "py:pytest", label: "pytest", kind: "test", command: python, args: ["-m", "pytest"], line: `${python} -m pytest`, source: "python", description: "Run the test suite with pytest" });
  }
  if (/\[tool\.ruff/.test(pyText) || fileExists(root, "ruff.toml") || fileExists(root, ".ruff.toml")) {
    out.push({ id: "py:ruff", label: "ruff check", kind: "lint", command: python, args: ["-m", "ruff", "check", "."], line: `${python} -m ruff check .`, source: "python" });
  }
  if (/\[tool\.black/.test(pyText)) {
    out.push({ id: "py:black", label: "black check", kind: "lint", command: python, args: ["-m", "black", "--check", "."], line: `${python} -m black --check .`, source: "python" });
  }
  if (/\[tool\.mypy/.test(pyText)) {
    out.push({ id: "py:mypy", label: "mypy", kind: "lint", command: python, args: ["-m", "mypy", "."], line: `${python} -m mypy .`, source: "python" });
  }
  for (const entry of ["main.py", "app.py", "run.py", "server.py"]) {
    if (fileExists(root, entry)) {
      out.push({ id: `py:run:${entry}`, label: `run ${entry}`, kind: "run", command: python, args: [entry], line: `${python} ${entry}`, source: "python" });
      break;
    }
  }
  return out;
}

async function pythonCommand(root: string): Promise<string | null> {
  // A project-local virtualenv wins over the global interpreter.
  const candidates = process.platform === "win32" ? [".venv/Scripts/python.exe", "venv/Scripts/python.exe"] : [".venv/bin/python", "venv/bin/python", ".venv/bin/python3"];
  for (const c of candidates) if (fileExists(root, c)) return c;
  return "python";
}

async function cargoTasks(root: string): Promise<TaskDefinition[]> {
  const text = await readText(path.join(root, "Cargo.toml"));
  if (text === null) return [];
  const out: TaskDefinition[] = [];
  const binName = /^\s*name\s*=\s*"([^"]+)"/m.exec(text)?.[1] ?? "app";
  out.push({ id: "cargo:build", label: "cargo build", kind: "build", command: "cargo", args: ["build"], line: "cargo build", source: "cargo" });
  out.push({ id: "cargo:test", label: "cargo test", kind: "test", command: "cargo", args: ["test"], line: "cargo test", source: "cargo" });
  out.push({ id: "cargo:run", label: `cargo run (${binName})`, kind: "run", command: "cargo", args: ["run"], line: "cargo run", source: "cargo" });
  out.push({ id: "cargo:check", label: "cargo check", kind: "lint", command: "cargo", args: ["check"], line: "cargo check", source: "cargo" });
  return out;
}

async function cmakeTasks(root: string): Promise<TaskDefinition[]> {
  if (!fileExists(root, "CMakeLists.txt")) return [];
  return [
    {
      id: "cmake:build",
      label: "cmake build",
      kind: "build",
      command: "cmake",
      args: ["-S", ".", "-B", "build"],
      line: process.platform === "win32" ? "cmake -S . -B build && cmake --build build" : "cmake -S . -B build && cmake --build build",
      source: "cmake",
      description: "Configure into ./build and compile",
    },
    {
      id: "cmake:test",
      label: "ctest",
      kind: "test",
      command: "ctest",
      args: ["--test-dir", "build", "--output-on-failure"],
      line: "ctest --test-dir build --output-on-failure",
      source: "cmake",
    },
  ];
}

async function makeTasks(root: string): Promise<TaskDefinition[]> {
  const text = (await readText(path.join(root, "Makefile"))) ?? (await readText(path.join(root, "makefile")));
  if (text === null) return [];
  const targets = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Za-z0-9_][A-Za-z0-9_.-]*)\s*:(?!=)/.exec(line);
    if (m && !m[1].includes(".")) targets.add(m[1]);
  }
  const wanted = ["dev", "build", "test", "run", "lint", "format", "check", "all", "install"];
  const out: TaskDefinition[] = [];
  for (const t of wanted) {
    if (!targets.has(t)) continue;
    const kind: TaskKind = t === "dev" ? "dev" : t === "build" || t === "all" ? "build" : t === "test" || t === "check" ? "test" : t === "run" ? "run" : t === "lint" ? "lint" : t === "format" ? "format" : "script";
    out.push({ id: `make:${t}`, label: `make ${t}`, kind, command: "make", args: [t], line: `make ${t}`, source: "make" });
  }
  return out;
}

async function goTasks(root: string): Promise<TaskDefinition[]> {
  if (!fileExists(root, "go.mod")) return [];
  return [
    { id: "go:build", label: "go build", kind: "build", command: "go", args: ["build", "./..."], line: "go build ./...", source: "generic" },
    { id: "go:test", label: "go test", kind: "test", command: "go", args: ["test", "./..."], line: "go test ./...", source: "generic" },
    { id: "go:run", label: "go run", kind: "run", command: "go", args: ["run", "."], line: "go run .", source: "generic" },
  ];
}

async function dotnetTasks(root: string): Promise<TaskDefinition[]> {
  let has = false;
  try {
    const names = await readdir(root);
    has = names.some((n) => /\.(sln|csproj|fsproj)$/i.test(n));
  } catch {
    has = false;
  }
  if (!has) return [];
  return [
    { id: "dotnet:build", label: "dotnet build", kind: "build", command: "dotnet", args: ["build"], line: "dotnet build", source: "dotnet" },
    { id: "dotnet:test", label: "dotnet test", kind: "test", command: "dotnet", args: ["test"], line: "dotnet test", source: "dotnet" },
    { id: "dotnet:run", label: "dotnet run", kind: "run", command: "dotnet", args: ["run"], line: "dotnet run", source: "dotnet" },
  ];
}

async function bareCcTasks(root: string, index: WorkspaceIndex): Promise<TaskDefinition[]> {
  if (fileExists(root, "CMakeLists.txt") || fileExists(root, "Makefile") || fileExists(root, "Cargo.toml")) return [];
  const entries = index.entriesSnapshot().filter((e) => !e.dir && /\.(c|cc|cpp|cxx)$/i.test(e.path) && !isInternalPath(e.path) && !e.path.includes("/"));
  if (entries.length === 0) return [];
  const preferred = entries.find((e) => /^(main|app)\.(c|cc|cpp|cxx)$/i.test(e.path)) ?? entries[0];
  const isC = /\.c$/i.test(preferred.path);
  const exe = process.platform === "win32" ? `build/${preferred.path.replace(/\.[^.]+$/, ".exe")}` : `build/${preferred.path.replace(/\.[^.]+$/, "")}`;
  const compiler = isC ? "gcc" : "g++";
  const line = `${compiler} -O2 -std=${isC ? "c11" : "c++17"} ${quoteArg(preferred.path)} -o ${exe}`;
  return [
    { id: "cc:build", label: `compile ${preferred.path}`, kind: "build", command: compiler, args: ["-O2", preferred.path, "-o", exe], line, source: "generic" },
  ];
}

export interface DetectedProject {
  tasks: TaskDefinition[];
  packageManager: PackageManager | null;
  hasPackageJson: boolean;
  entryCandidates: string[];
}

/** Full task detection for one workspace root. */
export async function detectTasks(root: string, index: WorkspaceIndex): Promise<DetectedProject> {
  const tasks: TaskDefinition[] = [];
  const pkg = await readJsonFile<PackageJson>(path.join(root, "package.json"));
  const hasPackageJson = pkg !== null && typeof pkg === "object";
  const pm = hasPackageJson ? await detectPackageManager(root, pkg) : null;
  if (pkg && pm) tasks.push(...packageJsonTasks(pkg, pm));
  tasks.push(...(await cargoTasks(root)));
  tasks.push(...(await cmakeTasks(root)));
  tasks.push(...(await makeTasks(root)));
  tasks.push(...(await goTasks(root)));
  tasks.push(...(await dotnetTasks(root)));
  if (hasPackageJson || fileExists(root, "pyproject.toml") || fileExists(root, "requirements.txt") || fileExists(root, "manage.py") || fileExists(root, "pytest.ini")) {
    tasks.push(...(await pyProjectScripts(root)));
  }
  tasks.push(...(await bareCcTasks(root, index)));

  // Dedupe by id, stable order: dev → build → test → run → lint → format → script → install.
  const order: Record<TaskKind, number> = { dev: 0, build: 1, test: 2, run: 3, lint: 4, format: 5, script: 6, install: 7 };
  const seen = new Set<string>();
  const deduped: TaskDefinition[] = [];
  for (const t of tasks) {
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    deduped.push(t);
  }
  deduped.sort((a, b) => order[a.kind] - order[b.kind] || a.source.localeCompare(b.source) || a.label.localeCompare(b.label));

  const entryCandidates: string[] = [];
  if (pkg?.main) entryCandidates.push(pkg.main);
  if (pkg?.bin) {
    if (typeof pkg.bin === "string") entryCandidates.push(pkg.bin);
    else for (const v of Object.values(pkg.bin)) if (typeof v === "string") entryCandidates.push(v);
  }
  return { tasks: deduped, packageManager: pm, hasPackageJson, entryCandidates };
}

export interface TaskRunnerOptions {
  workspaceId: string;
  root: string;
  index: WorkspaceIndex;
  processes: ProcessManager;
  emit: (event: InfraEvent) => void;
}

export class TaskRunner {
  readonly workspaceId: string;
  private readonly root: string;
  private readonly index: WorkspaceIndex;
  private readonly processes: ProcessManager;
  private readonly emit: (event: InfraEvent) => void;
  private runs = new Map<string, TaskRun>();
  private runOrder: string[] = [];
  private activeRunId: string | null = null;
  private cached: { at: number; version: number; detected: DetectedProject } | null = null;
  private unsubscribe: () => void;
  private unsubscribeOutput: () => void;

  constructor(opts: TaskRunnerOptions) {
    this.workspaceId = opts.workspaceId;
    this.root = path.resolve(opts.root);
    this.index = opts.index;
    this.processes = opts.processes;
    this.emit = opts.emit;
    this.unsubscribe = opts.processes.onUpdate((info) => this.onProcessUpdate(info));
    this.unsubscribeOutput = opts.processes.onOutput((processId, chunk) => this.onProcessOutput(processId, chunk));
  }

  async detect(force = false): Promise<TaskDefinition[]> {
    return (await this.detectProject(force)).tasks;
  }

  async detectProject(force = false): Promise<DetectedProject> {
    const version = this.index.status().version;
    if (!force && this.cached && this.cached.version === version && Date.now() - this.cached.at < 10_000) return this.cached.detected;
    const detected = await detectTasks(this.root, this.index);
    this.cached = { at: Date.now(), version, detected };
    return detected;
  }

  /** Invalidate the detection cache (settings or config changed). */
  invalidate(): void {
    this.cached = null;
  }

  get activeRun(): TaskRun | null {
    if (!this.activeRunId) return null;
    const r = this.runs.get(this.activeRunId);
    return r ? { ...r } : null;
  }

  snapshot(tasks: TaskDefinition[]): TasksResponse {
    return {
      ok: true,
      workspaceId: this.workspaceId,
      tasks,
      // Newest run first.
      runs: [...this.runOrder].reverse().map((id) => ({ ...this.runs.get(id)! })).filter(Boolean),
      activeRunId: this.activeRunId,
    };
  }

  async start(
    taskId: string,
    opts: { args?: string[]; env?: Record<string, string>; labelSuffix?: string } = {},
  ): Promise<{ ok: true; run: TaskRun; task: TaskDefinition } | InfraFail> {
    const tasks = await this.detect();
    const task = tasks.find((t) => t.id === taskId);
    if (!task) return { ok: false, status: 404, error: `Task not found: ${taskId}` };
    const active = this.activeRunId ? this.runs.get(this.activeRunId) : null;
    if (active && active.state === "running") {
      return { ok: false, status: 409, error: `Task "${active.label}" is already running`, code: "busy" };
    }
    const extraArgs = (opts.args ?? []).filter((a) => typeof a === "string").map(quoteArg).join(" ");
    const line = extraArgs ? `${task.line} ${extraArgs}` : task.line;
    const cwd = task.cwd ? path.resolve(this.root, task.cwd) : this.root;
    const started = this.processes.start({
      kind: "task",
      workspaceId: this.workspaceId,
      taskId: task.id,
      label: opts.labelSuffix ? `${task.label} ${opts.labelSuffix}` : task.label,
      command: line,
      cwd,
      env: opts.env,
    });
    if (started.ok === false) return started;
    const now = Date.now();
    const run: TaskRun = {
      id: newId("run"),
      workspaceId: this.workspaceId,
      taskId: task.id,
      label: task.label,
      command: line,
      cwd,
      processId: started.process.id,
      state: "running",
      exitCode: null,
      startedAt: now,
      endedAt: null,
      outputTail: "",
    };
    this.runs.set(run.id, run);
    this.runOrder.push(run.id);
    this.activeRunId = run.id;
    this.trimHistory();
    this.publish(run);
    return { ok: true, run: { ...run }, task };
  }

  private findRunByProcess(processId: string): TaskRun | undefined {
    for (const id of this.runOrder) {
      const r = this.runs.get(id);
      if (r && r.processId === processId) return r;
    }
    return undefined;
  }

  /** Keep `outputTail` live while a run is still printing. */
  private onProcessOutput(processId: string, chunk: ProcessOutputChunk): void {
    const run = this.findRunByProcess(processId);
    if (!run || run.state !== "running") return;
    const text = run.outputTail + stripAnsi(chunk.data);
    run.outputTail = text.length > OUTPUT_TAIL_CHARS ? text.slice(-OUTPUT_TAIL_CHARS) : text;
  }

  private onProcessUpdate(info: ProcessInfo): void {
    if (info.kind !== "task" || info.workspaceId !== this.workspaceId) return;
    const run = this.runOrder.map((id) => this.runs.get(id)).find((r) => r && r.processId === info.id);
    if (!run || run.state !== "running") return;
    if (info.state === "exited" || info.state === "failed" || info.state === "stopped") {
      this.finishRun(run, info);
    }
  }

  private finishRun(run: TaskRun, info: ProcessInfo): void {
    let state: TaskRunState;
    if (info.state === "stopped") state = "stopped";
    else if (info.exitCode === 0) state = "exited";
    else state = "failed";
    run.state = state;
    run.exitCode = info.exitCode;
    run.endedAt = info.endedAt ?? Date.now();
    run.outputTail = stripAnsi(this.processes.tail(info.id, OUTPUT_TAIL_CHARS));
    if (this.activeRunId === run.id) this.activeRunId = null;
    this.publish(run);
  }

  private publish(run: TaskRun): void {
    try {
      this.emit({ type: "task", at: Date.now(), workspaceId: this.workspaceId, run: { ...run } });
    } catch {
      /* ignore */
    }
  }

  private trimHistory(): void {
    while (this.runOrder.length > MAX_RUNS) {
      const id = this.runOrder.shift();
      if (!id) break;
      const run = this.runs.get(id);
      if (!run) continue;
      if (run.state === "running") {
        this.runOrder.push(id);
        break;
      }
      this.runs.delete(id);
    }
  }

  /** Stop the active run (or a specific run id / taskId). */
  async stop(runIdOrTaskId?: string): Promise<{ ok: true; run: TaskRun | null } | InfraFail> {
    let run: TaskRun | undefined;
    if (!runIdOrTaskId || runIdOrTaskId === this.activeRunId) {
      run = this.activeRunId ? this.runs.get(this.activeRunId) : undefined;
    } else {
      run =
        this.runs.get(runIdOrTaskId) ??
        [...this.runs.values()].reverse().find((r) => r.taskId === runIdOrTaskId && r.state === "running");
    }
    if (!run) return { ok: true, run: null };
    if (run.state !== "running") return { ok: true, run: { ...run } };
    const stopped = await this.processes.stop(run.processId);
    if (stopped.ok === false) {
      // Process record vanished — settle the run anyway.
      run.state = "stopped";
      run.endedAt = Date.now();
      if (this.activeRunId === run.id) this.activeRunId = null;
      this.publish(run);
    }
    return { ok: true, run: { ...run } };
  }

  async restart(taskId: string, opts: { args?: string[]; env?: Record<string, string> } = {}): Promise<{ ok: true; run: TaskRun; task: TaskDefinition } | InfraFail> {
    await this.stop();
    return this.start(taskId, opts);
  }

  /** Cancel: stop if active; returns whether anything was stopped. */
  async cancel(): Promise<{ ok: true; stopped: boolean }> {
    if (!this.activeRunId) return { ok: true, stopped: false };
    const res = await this.stop(this.activeRunId);
    return { ok: true, stopped: res.ok && res.run !== null };
  }

  clearHistory(): { ok: true; cleared: number } {
    let cleared = 0;
    for (const id of [...this.runOrder]) {
      const run = this.runs.get(id);
      if (!run || run.state === "running") continue;
      this.runs.delete(id);
      this.runOrder = this.runOrder.filter((x) => x !== id);
      cleared++;
    }
    return { ok: true, cleared };
  }

  async dispose(): Promise<void> {
    this.unsubscribe();
    this.unsubscribeOutput();
    await this.stop().catch(() => undefined);
  }
}

/** Exposed for the preview service: pick the best dev-server task. */
export function pickDevTask(tasks: TaskDefinition[]): TaskDefinition | null {
  const dev = tasks.filter((t) => t.kind === "dev");
  if (dev.length === 0) return null;
  return (
    dev.find((t) => /^(dev|start|serve)$/i.test(t.label)) ??
    dev.find((t) => /dev/i.test(t.label)) ??
    dev[0]
  );
}

export { stat as _stat };
