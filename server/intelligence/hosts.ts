/**
 * SOLO — tool host implementations.
 *
 * `RealToolHost` bridges tools to Agent 2's workspace services (fsops, files,
 * workspace diff). `VirtualToolHost` is the offline mock adapter: an in-memory
 * workspace with no disk or process access.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { readFile, writeFile as fsWriteFile } from "node:fs/promises";
import path from "node:path";
import { walkFiles, resolveWorkspacePath } from "../files.ts";
import {
  deleteWorkspace,
  searchWorkspace,
  writeWorkspaceFile,
} from "../fsops.ts";
import { invalidateWorkspaceDiff } from "../workspace.ts";
import type {
  CommandResult,
  GitStatusInfo,
  ProjectInspection,
  ReadFileResult,
  SearchMatch,
  ToolHost,
  VerificationCheck,
  VerificationReport,
} from "./tools.ts";
import { ToolError } from "./tools.ts";
import { truncateChars } from "./text.ts";

export type ProfileProvider = () => Promise<ProjectInspection["profile"]>;

const READ_FULL_LIMIT = 400_000;
const READ_TRUNCATED_CHARS = 60_000;
const OUTPUT_CAPTURE_LIMIT = 200_000;

function runShell(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<CommandResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    if (signal?.aborted) {
      resolve({ ok: false, exitCode: null, stdout: "", stderr: "Cancelled", durationMs: 0, timedOut: false, cancelled: true });
      return;
    }
    const isWin = process.platform === "win32";
    const child = isWin
      ? spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", command], { cwd, windowsHide: true, env: process.env, stdio: ["ignore", "pipe", "pipe"] })
      : spawn("/bin/sh", ["-c", command], { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    const cap = (current: string, chunk: string) => (current.length >= OUTPUT_CAPTURE_LIMIT ? current : current + chunk.slice(0, OUTPUT_CAPTURE_LIMIT - current.length));
    child.stdout?.on("data", (d: Buffer) => (stdout = cap(stdout, d.toString("utf8"))));
    child.stderr?.on("data", (d: Buffer) => (stderr = cap(stderr, d.toString("utf8"))));
    const killTree = () => {
      try {
        if (isWin && child.pid) spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        else child.kill("SIGKILL");
      } catch {
        try {
          child.kill();
        } catch {
          /* already gone */
        }
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, timeoutMs);
    timer.unref?.();
    const onAbort = () => {
      cancelled = true;
      killTree();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (exitCode: number | null, spawnError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const durationMs = Date.now() - started;
      if (spawnError) stderr = `${stderr}${stderr ? "\n" : ""}${spawnError}`;
      resolve({
        ok: !spawnError && !timedOut && !cancelled && exitCode === 0,
        exitCode,
        stdout,
        stderr,
        durationMs,
        timedOut,
        ...(cancelled ? { cancelled: true } : {}),
      });
    };
    child.once("error", (err) => finish(null, err.message));
    child.once("close", (code) => finish(code));
  });
}

function cleanRel(rel: unknown, allowRoot = false): string {
  let r = String(rel ?? "").trim().replace(/\\/g, "/");
  while (r.startsWith("./")) r = r.slice(2);
  if (r === "" || r === ".") {
    if (allowRoot) return "";
    throw new ToolError("invalid_arguments", "path is required");
  }
  if (/^[A-Za-z]:/.test(r) || r.startsWith("/") || r.split("/").some((p) => p === ".." || p === "")) {
    throw new ToolError("path_outside_workspace", "Path must stay inside the workspace");
  }
  return r;
}

export interface RealToolHostOptions {
  root: string;
  profile?: ProfileProvider;
  memory?: () => Array<{ kind: string; text: string }>;
}

/** Live host: every operation goes through Agent 2's workspace services. */
export class RealToolHost implements ToolHost {
  readonly readOnly = false;
  private readonly root: string;
  private readonly profileProvider?: ProfileProvider;
  private readonly memoryProvider?: () => Array<{ kind: string; text: string }>;

  constructor(opts: RealToolHostOptions) {
    this.root = path.resolve(opts.root);
    this.profileProvider = opts.profile;
    this.memoryProvider = opts.memory;
  }

  workspaceDir(): string {
    return this.root;
  }

  private async resolve(rel: string): Promise<{ abs: string; rel: string }> {
    const resolved = await resolveWorkspacePath(this.root, rel);
    if (!resolved) throw new ToolError("path_outside_workspace", `Path is not accessible inside the workspace: ${rel}`);
    return resolved;
  }

  async listFiles(input?: { prefix?: string; max?: number }): Promise<{ files: string[]; truncated: boolean }> {
    const walked = await walkFiles(this.root);
    let files = walked.paths;
    const prefix = input?.prefix ? input.prefix.replace(/\/+$/, "") : "";
    if (prefix) files = files.filter((f) => f === prefix || f.startsWith(`${prefix}/`));
    const max = input?.max ?? 200;
    const truncated = walked.truncated || files.length > max;
    return { files: files.slice(0, max), truncated };
  }

  async readFile(rel: string): Promise<ReadFileResult> {
    try {
      const { abs } = await this.resolve(rel);
      const st = statSync(abs);
      if (!st.isFile()) return null;
      if (st.size > READ_FULL_LIMIT) {
        const raw = await readFile(abs);
        const text = raw.subarray(0, READ_TRUNCATED_CHARS * 2).toString("utf8");
        if (text.includes("\u0000")) return null;
        return { content: truncateChars(text, READ_TRUNCATED_CHARS), size: st.size, truncated: true };
      }
      const text = await readFile(abs, "utf8");
      if (text.includes("\u0000")) return null;
      return { content: text, size: st.size };
    } catch {
      return null;
    }
  }

  async searchFiles(input: { query: string; regex?: boolean; caseSensitive?: boolean; path?: string; limit?: number }): Promise<{ matches: SearchMatch[]; truncated: boolean }> {
    const res = await searchWorkspace(this.root, input.query, {
      regex: input.regex,
      caseSensitive: input.caseSensitive,
      limit: Math.min(300, Math.max(1, input.limit ?? 60)),
    });
    if ("ok" in res && res.ok === false) throw new ToolError("search_failed", res.error);
    const ok = res as Exclude<typeof res, { ok: false }>;
    const prefix = input.path ? input.path.replace(/\/+$/, "") : "";
    const hits = ok.hits.filter((h) => !prefix || h.path === prefix || h.path.startsWith(`${prefix}/`));
    return { matches: hits.map((h) => ({ file: h.path, line: h.line, text: h.preview })), truncated: ok.truncated };
  }

  async writeFile(rel: string, content: string, opts?: { createOnly?: boolean }): Promise<{ bytes: number; created: boolean }> {
    let existed = false;
    try {
      const { abs } = await this.resolve(rel);
      existed = existsSync(abs);
    } catch {
      /* resolve errors surface through writeWorkspaceFile */
    }
    const res = await writeWorkspaceFile(this.root, rel, { content, createOnly: opts?.createOnly === true });
    if (res && typeof res === "object" && "ok" in res && res.ok === false) {
      const code = res.conflict ? "conflict" : res.status === 404 ? "not_found" : res.status === 403 ? "path_outside_workspace" : "write_failed";
      throw new ToolError(code, res.error);
    }
    invalidateWorkspaceDiff(this.root);
    const bytes = Buffer.byteLength(content, "utf8");
    return { bytes, created: !existed };
  }

  async deleteFile(rel: string): Promise<boolean> {
    const res = await deleteWorkspace(this.root, rel);
    if (res && typeof res === "object" && "ok" in res && res.ok === false) {
      if (res.status === 404) return false;
      throw new ToolError("delete_failed", res.error);
    }
    invalidateWorkspaceDiff(this.root);
    return true;
  }

  async runCommand(input: { command: string; cwd?: string; timeoutMs: number; signal?: AbortSignal }): Promise<CommandResult> {
    let cwd = this.root;
    if (input.cwd) {
      const resolved = await this.resolve(input.cwd);
      if (!existsSync(resolved.abs) || !statSync(resolved.abs).isDirectory()) throw new ToolError("not_found", `Working directory not found: ${input.cwd}`);
      cwd = resolved.abs;
    }
    return runShell(input.command, cwd, input.timeoutMs, input.signal);
  }

  private detectChecks(filter?: string[]): Array<{ name: string; kind: VerificationCheck["kind"]; command: string }> {
    const all: Array<{ name: string; kind: VerificationCheck["kind"]; command: string }> = [];
    let pkg: { scripts?: Record<string, string> } | null = null;
    try {
      pkg = JSON.parse(readFileSync(path.join(this.root, "package.json"), "utf8")) as { scripts?: Record<string, string> };
    } catch {
      pkg = null;
    }
    const scripts = pkg?.scripts ?? {};
    const has = (name: string) => typeof scripts[name] === "string" && scripts[name].trim().length > 0;
    if (has("typecheck")) all.push({ name: "typecheck", kind: "typecheck", command: "npm run typecheck" });
    if (has("build")) all.push({ name: "build", kind: "build", command: "npm run build" });
    if (has("test")) all.push({ name: "test", kind: "test", command: "npm test" });
    if (has("lint")) all.push({ name: "lint", kind: "lint", command: "npm run lint" });
    if (all.length === 0 && existsSync(path.join(this.root, "tsconfig.json"))) {
      all.push({ name: "typecheck", kind: "typecheck", command: "npx --no-install tsc --noEmit" });
    }
    if (all.length === 0 && existsSync(path.join(this.root, "Cargo.toml"))) {
      all.unshift({ name: "test", kind: "test", command: "cargo test" });
    }
    if (all.length === 0 && existsSync(path.join(this.root, "pyproject.toml"))) {
      all.unshift({ name: "test", kind: "test", command: "python -m pytest -q" });
    }
    if (filter && filter.length > 0) return all.filter((c) => filter.includes(c.name) || filter.includes(c.kind));
    return all;
  }

  async verify(input: { command?: string; checks?: string[]; signal?: AbortSignal }): Promise<VerificationReport> {
    const started = Date.now();
    const timeoutMs = 110_000;
    if (input.command) {
      const res = await this.runCommand({ command: input.command, timeoutMs, signal: input.signal });
      const check: VerificationCheck = {
        name: "custom",
        kind: "custom",
        command: input.command,
        status: res.ok ? "passed" : "failed",
        exitCode: res.exitCode,
        durationMs: res.durationMs,
        output: truncateChars(`${res.stdout}\n${res.stderr}`.trim(), 4000),
      };
      return {
        ok: res.ok,
        ran: true,
        checks: [check],
        summary: res.ok ? `Verification passed: \`${input.command}\` exited 0.` : `Verification FAILED: \`${input.command}\` ${res.timedOut ? "timed out" : `exited ${res.exitCode}`}.`,
      };
    }
    const detected = this.detectChecks(input.checks);
    if (detected.length === 0) {
      return {
        ok: true,
        ran: false,
        noChecksConfigured: true,
        checks: [],
        summary: input.checks && input.checks.length
          ? `No matching verification scripts for: ${input.checks.join(", ")}.`
          : "No build, typecheck, test or lint scripts were detected in this project.",
      };
    }
    const checks: VerificationCheck[] = [];
    for (const c of detected) {
      if (input.signal?.aborted) break;
      const res = await this.runCommand({ command: c.command, timeoutMs, signal: input.signal });
      checks.push({
        name: c.name,
        kind: c.kind,
        command: c.command,
        status: res.ok ? "passed" : "failed",
        exitCode: res.exitCode,
        durationMs: res.durationMs,
        output: truncateChars(`${res.stdout}\n${res.stderr}`.trim(), 4000),
      });
    }
    const failed = checks.filter((c) => c.status === "failed");
    const ok = failed.length === 0 && checks.length === detected.length;
    return {
      ok,
      ran: checks.length > 0,
      checks,
      summary: ok
        ? `Verification passed: ${checks.map((c) => c.name).join(", ")} (${Date.now() - started}ms).`
        : `Verification failed: ${failed.map((c) => `${c.name} (exit ${c.exitCode ?? "?"})`).join(", ") || "cancelled"}.`,
    };
  }

  async gitStatus(): Promise<GitStatusInfo> {
    const res = await runShell("git status --porcelain=v1 -b", this.root, 10_000);
    if (!res.ok) return { branch: null, files: [], raw: res.stderr.trim() };
    const files: GitStatusInfo["files"] = [];
    let branch: string | null = null;
    for (const line of res.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      if (line.startsWith("## ")) {
        const header = line.slice(3);
        if (header.startsWith("No commits yet on ")) branch = header.slice("No commits yet on ".length).trim();
        else {
          branch = header.split("...")[0].split(" ")[0] || null;
          if (branch === "HEAD") branch = null;
        }
        continue;
      }
      const status = line.slice(0, 2).trim() || "?";
      let file = line.slice(3).trim();
      if (file.includes(" -> ")) file = file.split(" -> ").pop() ?? file;
      file = file.replace(/^"|"$/g, "");
      files.push({ file, status });
    }
    return { branch, files, raw: res.stdout };
  }

  async gitDiff(input?: { path?: string }): Promise<string> {
    const args = ["git", "diff", "--no-color", "--no-ext-diff"];
    if (input?.path) args.push("--", input.path);
    const res = await runShell(args.map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(" "), this.root, 15_000);
    return res.stdout;
  }

  async gitCommit(message: string): Promise<{ commit: string; summary: string }> {
    const add = await runShell("git add -A", this.root, 20_000);
    if (!add.ok) throw new ToolError("git_failed", `git add failed: ${truncateChars(add.stderr || add.stdout, 400)}`);
    const safeMsg = message.replace(/"/g, '\\"');
    const commit = await runShell(`git commit -m "${safeMsg}"`, this.root, 30_000);
    if (!commit.ok) throw new ToolError("git_failed", `git commit failed: ${truncateChars(commit.stderr || commit.stdout, 400)}`);
    const rev = await runShell("git rev-parse --short HEAD", this.root, 10_000);
    const summary = commit.stdout.split(/\r?\n/).find((l) => l.trim()) ?? "committed";
    return { commit: rev.stdout.trim() || "HEAD", summary: summary.trim() };
  }

  async inspectProject(): Promise<ProjectInspection> {
    const profile = this.profileProvider
      ? await this.profileProvider()
      : {
          stack: [] as string[],
          languages: [] as string[],
          instructions: [] as string[],
          entryPoints: [] as string[],
          topDirs: [] as string[],
          fileCount: (await this.listFiles({ max: 1000 })).files.length,
          scripts: {} as Record<string, string>,
        };
    let git: GitStatusInfo | null = null;
    try {
      const st = await this.gitStatus();
      if (st.branch || st.files.length > 0) git = st;
    } catch {
      git = null;
    }
    return {
      workspaceDir: this.root,
      profile,
      git,
      memory: this.memoryProvider ? this.memoryProvider() : [],
    };
  }
}

// ── virtual (mock) host ────────────────────────────────────────────────────

export class VirtualWorkspace {
  private files = new Map<string, string>();
  private revision = 0;
  private readonly listeners = new Set<() => void>();

  constructor(initial: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(initial)) this.files.set(k.replace(/\\/g, "/"), v);
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    this.revision++;
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        /* listener errors are not the workspace's problem */
      }
    }
  }

  get rev(): number {
    return this.revision;
  }

  list(): string[] {
    return [...this.files.keys()].sort();
  }

  read(rel: string): string | null {
    return this.files.get(rel) ?? null;
  }

  write(rel: string, content: string): boolean {
    const created = !this.files.has(rel);
    this.files.set(rel, content);
    this.emit();
    return created;
  }

  delete(rel: string): boolean {
    const had = this.files.delete(rel);
    if (had) this.emit();
    return had;
  }

  snapshot(): Record<string, string> {
    return Object.fromEntries(this.files);
  }

  hydrate(files: Record<string, string>): void {
    this.files = new Map(Object.entries(files).map(([k, v]) => [k.replace(/\\/g, "/"), v]));
    this.emit();
  }
}

export interface VirtualToolHostOptions {
  directory?: string;
  profile?: ProfileProvider;
  memory?: () => Array<{ kind: string; text: string }>;
}

/** Offline host: no disk writes, no processes. Commands and checks are simulated. */
export class VirtualToolHost implements ToolHost {
  readonly readOnly = false;
  readonly ws: VirtualWorkspace;
  private readonly directory: string;
  private readonly profileProvider?: ProfileProvider;
  private readonly memoryProvider?: () => Array<{ kind: string; text: string }>;

  constructor(ws: VirtualWorkspace, opts: VirtualToolHostOptions = {}) {
    this.ws = ws;
    this.directory = opts.directory ?? "mock://workspace";
    this.profileProvider = opts.profile;
    this.memoryProvider = opts.memory;
  }

  workspaceDir(): string {
    return this.directory;
  }

  async listFiles(input?: { prefix?: string; max?: number }): Promise<{ files: string[]; truncated: boolean }> {
    let files = this.ws.list();
    const prefix = input?.prefix ? input.prefix.replace(/\/+$/, "") : "";
    if (prefix) files = files.filter((f) => f === prefix || f.startsWith(`${prefix}/`));
    const max = input?.max ?? 200;
    return { files: files.slice(0, max), truncated: files.length > max };
  }

  async readFile(rel: string): Promise<ReadFileResult> {
    const content = this.ws.read(rel);
    if (content === null) return null;
    const truncated = content.length > 40_000;
    return { content: truncated ? content.slice(0, 40_000) : content, size: content.length, ...(truncated ? { truncated: true } : {}) };
  }

  async searchFiles(input: { query: string; regex?: boolean; caseSensitive?: boolean; path?: string; limit?: number }): Promise<{ matches: SearchMatch[]; truncated: boolean }> {
    const limit = input.limit ?? 60;
    let pattern: RegExp;
    try {
      pattern = input.regex
        ? new RegExp(input.query, input.caseSensitive ? "g" : "gi")
        : new RegExp(input.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), input.caseSensitive ? "g" : "gi");
    } catch {
      throw new ToolError("invalid_arguments", "Invalid search pattern");
    }
    const prefix = input.path ? input.path.replace(/\/+$/, "") : "";
    const matches: SearchMatch[] = [];
    let truncated = false;
    for (const file of this.ws.list()) {
      if (prefix && !(file === prefix || file.startsWith(`${prefix}/`))) continue;
      const content = this.ws.read(file) ?? "";
      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        pattern.lastIndex = 0;
        if (!pattern.test(lines[i])) continue;
        if (matches.length >= limit) {
          truncated = true;
          break;
        }
        matches.push({ file, line: i + 1, text: lines[i].slice(0, 240) });
      }
      if (truncated) break;
    }
    return { matches, truncated };
  }

  async writeFile(rel: string, content: string, opts?: { createOnly?: boolean }): Promise<{ bytes: number; created: boolean }> {
    if (opts?.createOnly && this.ws.read(rel) !== null) throw new ToolError("conflict", `File already exists: ${rel}`);
    const created = this.ws.write(rel, content);
    return { bytes: Buffer.byteLength(content, "utf8"), created };
  }

  async deleteFile(rel: string): Promise<boolean> {
    return this.ws.delete(rel);
  }

  async runCommand(input: { command: string; timeoutMs: number; signal?: AbortSignal }): Promise<CommandResult> {
    const started = Date.now();
    if (input.signal?.aborted) return { ok: false, exitCode: null, stdout: "", stderr: "Cancelled", durationMs: 0, timedOut: false, cancelled: true };
    const cmd = input.command.trim();
    if (/^echo\s+/i.test(cmd)) {
      return { ok: true, exitCode: 0, stdout: `${cmd.replace(/^echo\s+/i, "").replace(/^["']|["']$/g, "")}\n`, stderr: "", durationMs: Date.now() - started, timedOut: false };
    }
    // Allowlist of harmless simulated project commands.
    if (/^(npm (run )?(test|build|typecheck|lint)|pytest|tsc( --noEmit)?|git status|git diff)\b/.test(cmd)) {
      return { ok: true, exitCode: 0, stdout: `[mock workspace] simulated: ${cmd}\n`, stderr: "", durationMs: Date.now() - started, timedOut: false };
    }
    return { ok: false, exitCode: 1, stdout: "", stderr: `[mock workspace] commands are simulated; not supported: ${cmd}`, durationMs: Date.now() - started, timedOut: false };
  }

  async verify(input: { command?: string; checks?: string[]; signal?: AbortSignal }): Promise<VerificationReport> {
    const started = Date.now();
    const pkgRaw = this.ws.read("package.json");
    let scripts: Record<string, string> = {};
    if (pkgRaw) {
      try {
        scripts = ((JSON.parse(pkgRaw) as { scripts?: Record<string, string> }).scripts ?? {});
      } catch {
        scripts = {};
      }
    }
    if (input.command) {
      const res = await this.runCommand({ command: input.command, timeoutMs: 30_000, signal: input.signal });
      return {
        ok: res.ok,
        ran: true,
        checks: [{ name: "custom", kind: "custom", command: input.command, status: res.ok ? "passed" : "failed", exitCode: res.exitCode, durationMs: res.durationMs, output: `${res.stdout}${res.stderr}`.trim() }],
        summary: res.ok ? `[mock] \`${input.command}\` simulated exit 0.` : `[mock] \`${input.command}\` failed.`,
      };
    }
    const wanted = input.checks && input.checks.length ? input.checks : ["typecheck", "build", "test", "lint"];
    const checks: VerificationCheck[] = [];
    for (const name of wanted) {
      if (!scripts[name]) continue;
      const command = `npm run ${name}`;
      const res = await this.runCommand({ command, timeoutMs: 30_000, signal: input.signal });
      checks.push({ name, kind: name as VerificationCheck["kind"], command, status: res.ok ? "passed" : "failed", exitCode: res.exitCode, durationMs: res.durationMs || Date.now() - started, output: res.stdout.trim() });
    }
    if (checks.length === 0) {
      return { ok: true, ran: false, noChecksConfigured: true, checks: [], summary: "[mock] No build/typecheck/test scripts were detected in the virtual workspace." };
    }
    const ok = checks.every((c) => c.status === "passed");
    return { ok, ran: true, checks, summary: ok ? `[mock] Verification simulated: ${checks.map((c) => c.name).join(", ")}.` : "[mock] Verification failed." };
  }

  async gitStatus(): Promise<GitStatusInfo> {
    return { branch: "mock/demo", files: [], raw: "" };
  }

  async gitDiff(): Promise<string> {
    return "";
  }

  async gitCommit(message: string): Promise<{ commit: string; summary: string }> {
    return { commit: "mock0000", summary: `[mock] ${message}` };
  }

  async inspectProject(): Promise<ProjectInspection> {
    const profile = this.profileProvider ? await this.profileProvider() : { stack: [], languages: [], instructions: [], entryPoints: [], topDirs: [], fileCount: this.ws.list().length, scripts: {} };
    return { workspaceDir: this.directory, profile, git: await this.gitStatus(), memory: this.memoryProvider ? this.memoryProvider() : [] };
  }
}

/** Read-only wrapper for hosts used by context / inspection code. */
export function asReadOnly(host: ToolHost): ToolHost {
  return new Proxy(host, {
    get(target, prop, receiver) {
      if (prop === "readOnly") return true;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
