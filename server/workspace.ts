/**
 * SOLO — workspace tracking: git diff, unified-diff helpers.
 *
 * The live server keeps a real git repo in the workspace directory (one is
 * initialized with a root .gitignore if none exists) and derives the diff view
 * from `git diff` against the index.
 *
 * The diff generator and patch parser here are shared with the offline mock.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, watch, writeFileSync, appendFileSync, type FSWatcher } from "node:fs";
import path from "node:path";
import type { DiffFile, WorkspaceState } from "../shared/protocol.ts";

// ── git plumbing ──────────────────────────────────────────────────────────

interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

function git(cwd: string, args: string[], timeoutMs = 10_000): Promise<GitResult> {
  return new Promise((resolve) => {
    try {
      execFile(
        "git",
        ["-C", cwd, "-c", "core.quotepath=false", ...args],
        { timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } },
        (err, stdout, stderr) => {
          if (err) {
            resolve({ ok: false, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") || err.message });
          } else {
            resolve({ ok: true, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
          }
        },
      );
    } catch (err) {
      resolve({ ok: false, stdout: "", stderr: String((err as Error)?.message ?? err) });
    }
  });
}

const GITIGNORE_CONTENT = ".opencode/\n.solo/\n";

/**
 * Make sure `dir` is a usable git repo.
 * - If `dir/.git` does not exist: `git init`, write a root `.gitignore` that
 *   ignores `.opencode/` and `.solo/`, and commit it with a local identity.
 * - Always append `.opencode/` / `.solo/` to `<gitdir>/info/exclude` (local,
 *   never touches tracked files) so runtime scratch stays out of diffs.
 * Never throws; returns notes about what happened.
 */
export async function ensureWorkspace(dir: string): Promise<{ initialized: boolean; notes: string[] }> {
  const notes: string[] = [];
  mkdirSync(dir, { recursive: true });
  let initialized = false;

  if (!existsSync(path.join(dir, ".git"))) {
    const init = await git(dir, ["init", "-q"]);
    if (!init.ok) {
      notes.push(`git init failed: ${firstLine(init.stderr)}`);
      return { initialized, notes };
    }
    initialized = true;
    await git(dir, ["config", "core.autocrlf", "false"]);
    const ignorePath = path.join(dir, ".gitignore");
    if (!existsSync(ignorePath)) writeFileSync(ignorePath, GITIGNORE_CONTENT, "utf8");
    await git(dir, ["add", ".gitignore"]);
    const commit = await git(dir, [
      "-c", "user.email=solo@local",
      "-c", "user.name=solo",
      "commit", "-q", "--allow-empty",
      "-m", "solo: initial workspace",
    ]);
    if (!commit.ok) notes.push(`initial commit failed: ${firstLine(commit.stderr)}`);
  }

  // Keep runtime scratch out of diffs even in user repos.
  try {
    const gd = await git(dir, ["rev-parse", "--git-dir"]);
    if (gd.ok) {
      const gitDir = path.resolve(dir, gd.stdout.trim());
      const excludePath = path.join(gitDir, "info", "exclude");
      const existing = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
      const missing = [".opencode/", ".solo/"].filter((line) => !existing.split(/\r?\n/).some((l) => l.trim() === line));
      if (missing.length) {
        mkdirSync(path.dirname(excludePath), { recursive: true });
        const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
        appendFileSync(excludePath, `${prefix}${missing.join("\n")}\n`, "utf8");
      }
    }
  } catch (err) {
    notes.push(`exclude update failed: ${String((err as Error)?.message ?? err)}`);
  }
  return { initialized, notes };
}

function firstLine(s: string): string {
  return String(s ?? "").trim().split(/\r?\n/)[0] ?? "";
}

export async function readBranch(dir: string): Promise<string | null> {
  const r = await git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!r.ok) return null;
  const b = r.stdout.trim();
  return b ? b : null;
}

/** Remove git's quoting from a path token in diff headers. */
function unquotePath(raw: string): string {
  let s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    s = s.slice(1, -1);
    try {
      // Decode git's C-style escapes (\" \\ \t \nnn octal).
      s = s.replace(/\\(["\\])/g, "$1").replace(/\\t/g, "\t").replace(/\\n/g, "\n");
      s = s.replace(/\\([0-7]{3})/g, (_m, oct: string) => String.fromCharCode(parseInt(oct, 8)));
    } catch {
      /* keep raw */
    }
  }
  return s;
}

function stripPrefix(p: string, prefix: string): string | null {
  return p.startsWith(prefix) ? p.slice(prefix.length) : null;
}

const MAX_PATCH_CHARS = 80_000;

/** Count additions/deletions in a unified-diff patch body. */
export function countPatch(patch: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  let inHunks = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) {
      inHunks = true;
      continue;
    }
    if (!inHunks) continue;
    if (line.startsWith("+")) additions++;
    else if (line.startsWith("-")) deletions++;
    else if (line.startsWith("diff --git ")) inHunks = false;
  }
  return { additions, deletions };
}

export interface ParsedDiffSection {
  file: string;
  patch: string;
  additions: number;
  deletions: number;
  isNew: boolean;
  isDeleted: boolean;
}

/** Split a `git diff` output into per-file sections with counts. */
export function parseGitDiff(diffOut: string): ParsedDiffSection[] {
  const out: ParsedDiffSection[] = [];
  if (!diffOut) return out;
  const lines = diffOut.replace(/\r\n/g, "\n").split("\n");
  let start = -1;
  const flush = (end: number) => {
    if (start < 0) return;
    const sectionLines = lines.slice(start, end);
    const section = sectionLines.join("\n");
    const first = sectionLines[0] ?? "";
    const m = first.match(/^diff --git (?:"?a\/)(.+?)"? (?:"?b\/)(.+?)"?$/);
    let file: string | null = null;
    let isNew = false;
    let isDeleted = false;
    for (let i = 1; i < sectionLines.length; i++) {
      const l = sectionLines[i];
      if (l.startsWith("--- ")) {
        const p = unquotePath(l.slice(4));
        if (p === "/dev/null") {
          isNew = true;
        } else {
          const rel = stripPrefix(p, "a/");
          if (rel && !file) file = rel;
        }
      } else if (l.startsWith("+++ ")) {
        const p = unquotePath(l.slice(4));
        if (p === "/dev/null") {
          isDeleted = true;
        } else {
          const rel = stripPrefix(p, "b/");
          if (rel) file = rel;
        }
      } else if (l.startsWith("new file mode")) {
        isNew = true;
      } else if (l.startsWith("deleted file mode")) {
        isDeleted = true;
      }
    }
    if (!file && m) file = unquotePath(m[2]);
    if (!file) {
      start = end + 1;
      return;
    }
    const counts = countPatch(section);
    let patch = section.replace(/\s+$/, "") + "\n";
    if (patch.length > MAX_PATCH_CHARS) {
      patch = patch.slice(0, MAX_PATCH_CHARS) + "\n… (diff truncated by SOLO)\n";
    }
    out.push({ file, patch, additions: counts.additions, deletions: counts.deletions, isNew, isDeleted });
    start = -1;
  };
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith("diff --git ")) {
      if (start >= 0) flush(i);
      start = i;
    }
  }
  if (start >= 0) flush(lines.length);
  return out;
}

interface PorcelainStatus {
  branch: string | null;
  /** path → two-char porcelain status code */
  map: Map<string, string>;
  /** Paths that are still untracked (`??`) and need `git add -N` for diffs. */
  untracked: string[];
}

/** Parse `git status --porcelain -z --branch` into branch + status map. */
function parsePorcelainZ(out: string): PorcelainStatus {
  const map = new Map<string, string>();
  const untracked: string[] = [];
  let branch: string | null = null;
  const tokens = out.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t) continue;
    if (t.startsWith("## ")) {
      const head = t.slice(3).trim();
      if (head && !head.startsWith("HEAD (no branch)")) {
        branch = head.split("...")[0].split(" ")[0] || null;
      }
      continue;
    }
    if (t.length < 4) continue;
    const code = t.slice(0, 2);
    const p = t.slice(3).replace(/\\/g, "/");
    if (code[0] === "R" || code[0] === "C") {
      // With -z, rename/copy entries are followed by the original path token.
      i++;
    }
    map.set(p, code);
    if (code === "??") untracked.push(p);
  }
  return { branch, map, untracked };
}

function statusFromCode(code: string | undefined, parsed: ParsedDiffSection): DiffFile["status"] {
  if (code) {
    if (code === "??" || code[0] === "A") return "added";
    if (code[0] === "D") return "deleted";
    if (parsed.isNew) return "added";
    if (parsed.isDeleted) return "deleted";
    return "modified";
  }
  if (parsed.isNew) return "added";
  if (parsed.isDeleted) return "deleted";
  return "modified";
}

const DIFF_ARGS = ["diff", "HEAD", "--no-color", "--no-ext-diff", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/"];

/**
 * Read the current diff against HEAD (staged + unstaged + untracked, excluding
 * ignored files such as `.opencode/`).
 *
 * Fast path = ONE parallel git round-trip: `status --porcelain -z --branch`
 * (branch + statuses in a single call) alongside `git diff HEAD`. Untracked
 * files only exist on the slow path: they get an intent-to-add entry (never
 * staged content) and the pair is re-read once so new files appear in the diff.
 */
export async function readWorkspaceDiff(dir: string): Promise<{ branch: string | null; files: DiffFile[] }> {
  const fresh = await computeWorkspaceDiff(dir);
  diffCacheSet(dir, fresh);
  return fresh;
}

// ── diff cache ─────────────────────────────────────────────────────────────
// The tracker is the canonical reader (always fresh) and warms this cache on
// every refresh; the tree / file endpoints read through it so opening the
// workspace panel or previewing a file reuses the same git result instead of
// re-spawning three git processes per request.

export interface DiffSnapshot {
  branch: string | null;
  files: DiffFile[];
}

const DIFF_CACHE_TTL_MS = 800;
const DIFF_CACHE_MAX = 12;
const diffCache = new Map<string, { at: number; value: DiffSnapshot }>();

function diffCacheKey(dir: string): string {
  return path.resolve(dir);
}

function diffCacheSet(dir: string, value: DiffSnapshot): void {
  const key = diffCacheKey(dir);
  diffCache.delete(key);
  diffCache.set(key, { at: Date.now(), value });
  while (diffCache.size > DIFF_CACHE_MAX) {
    const oldest = diffCache.keys().next().value;
    if (oldest === undefined) break;
    diffCache.delete(oldest);
  }
}

/** Drop any cached diff for a workspace directory (tests / explicit invalidation). */
export function invalidateWorkspaceDiff(dir: string): void {
  diffCache.delete(diffCacheKey(dir));
}

/**
 * Cached variant of {@link readWorkspaceDiff}: returns a snapshot younger than
 * 800 ms when available, otherwise recomputes. `fresh` forces a recompute.
 */
export async function readWorkspaceDiffCached(
  dir: string,
  opts: { fresh?: boolean } = {},
): Promise<DiffSnapshot> {
  const hit = diffCache.get(diffCacheKey(dir));
  if (!opts.fresh && hit && Date.now() - hit.at < DIFF_CACHE_TTL_MS) return hit.value;
  const value = await readWorkspaceDiff(dir);
  return value;
}

async function computeWorkspaceDiff(dir: string): Promise<{ branch: string | null; files: DiffFile[] }> {
  let [statusRes, diffRes] = await Promise.all([
    git(dir, ["status", "--porcelain", "-z", "--branch"]),
    git(dir, DIFF_ARGS),
  ]);
  let parsed = parsePorcelainZ(statusRes.ok ? statusRes.stdout : "");

  if (parsed.untracked.length > 0) {
    // Intent-to-add so untracked paths show up in `git diff`. Safe: no content is staged.
    const add = await git(dir, ["add", "-N", "--", ...parsed.untracked]);
    if (add.ok) {
      [statusRes, diffRes] = await Promise.all([
        git(dir, ["status", "--porcelain", "-z", "--branch"]),
        git(dir, DIFF_ARGS),
      ]);
      parsed = parsePorcelainZ(statusRes.ok ? statusRes.stdout : "");
    }
  }

  const { branch, map: statusMap } = parsed;
  const sections = diffRes.ok ? parseGitDiff(diffRes.stdout) : [];
  const files: DiffFile[] = [];
  const seen = new Set<string>();
  for (const s of sections) {
    const norm = s.file.replace(/\\/g, "/");
    const status = statusFromCode(statusMap.get(norm), s);
    // Drop empty-diff artifacts (e.g. chmod-only) unless they are real adds/deletes.
    if (s.additions === 0 && s.deletions === 0 && status === "modified") continue;
    seen.add(norm);
    files.push({
      file: norm,
      status,
      additions: s.additions,
      deletions: s.deletions,
      patch: s.patch,
    });
  }
  // Files present in status but not in diff (e.g. empty new files, binary) get a minimal entry.
  for (const [p, code] of statusMap) {
    if (seen.has(p)) continue;
    const status: DiffFile["status"] = code === "??" || code[0] === "A" ? "added" : code[0] === "D" ? "deleted" : "modified";
    if (status === "modified") continue;
    files.push({
      file: p,
      status,
      additions: 0,
      deletions: 0,
      patch: `diff --git a/${p} b/${p}\n${status === "added" ? "new file mode 100644\n--- /dev/null\n+++ b/" + p : status === "deleted" ? "deleted file mode 100644\n--- a/" + p + "\n+++ /dev/null" : "--- a/" + p + "\n+++ b/" + p}\n`,
    });
  }
  files.sort((a, b) => a.file.localeCompare(b.file));
  return { branch, files };
}

// ── workspace tracker ─────────────────────────────────────────────────────

/**
 * Owns the workspace directory: ensures the repo and keeps
 * `RoomState.workspace` refreshed (debounced, serialized).
 */
export class WorkspaceTracker {
  readonly dir: string;
  private state: WorkspaceState;
  private running: Promise<void> | null = null;
  private queued = false;
  private onState: (ws: WorkspaceState) => void;
  private log: (level: "info" | "warn" | "error", text: string) => void;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollMs = 0;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private watcher: FSWatcher | null = null;
  /** Signature of the last published workspace, so unchanged polls skip the emit. */
  private lastSig = "";

  constructor(opts: {
    dir: string;
    onState: (ws: WorkspaceState) => void;
    log?: (level: "info" | "warn" | "error", text: string) => void;
  }) {
    this.dir = opts.dir;
    this.onState = opts.onState;
    this.log = opts.log ?? (() => {});
    this.state = { directory: opts.dir, branch: null, files: [] };
  }

  get current(): WorkspaceState {
    return this.state;
  }

  async init(): Promise<void> {
    try {
      const res = await ensureWorkspace(this.dir);
      for (const n of res.notes) this.log("warn", `workspace: ${n}`);
      if (res.initialized) this.log("info", `workspace: initialized git repo in ${this.dir}`);
    } catch (err) {
      this.log("warn", `workspace: setup failed: ${String((err as Error)?.message ?? err)}`);
    }
    await this.refresh();
  }

  /** Re-read git state and publish to the room if it changed. Serialized. */
  refresh(): Promise<void> {
    if (this.running) {
      this.queued = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.queued = false;
        await this.refreshOnce();
      } while (this.queued);
    })()
      .catch((err) => this.log("warn", `workspace refresh failed: ${String((err as Error)?.message ?? err)}`))
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  private async refreshOnce(): Promise<void> {
    // Canonical read: always fresh, and it warms the shared diff cache.
    const { branch, files } = await readWorkspaceDiff(this.dir);
    const next: WorkspaceState = {
      directory: this.dir,
      branch,
      files: files.map(({ file, status, additions, deletions }) => ({ file, status, additions, deletions })),
    };
    const sig = JSON.stringify(next);
    this.state = next;
    if (sig !== this.lastSig) {
      this.lastSig = sig;
      this.onState(next);
    }
  }

  /**
   * Debounced refresh for change hints (tool events, ping). Bursts of hints
   * inside the window collapse into one diff; deterministic backstop only.
   */
  schedule(ms = 120): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.refresh();
    }, ms);
    this.debounceTimer.unref?.();
  }

  startPolling(ms: number): void {
    this.pollMs = ms;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = setInterval(() => {
      void this.refresh();
    }, ms);
    this.pollTimer.unref?.();
    this.startWatching();
  }

  /**
   * Change the polling cadence without restarting the watcher. The watcher is
   * the primary signal for workspace edits; polling is only a backstop, so an
   * idle SOLO polls slowly and a running agent polls fast.
   */
  setPolling(ms: number): void {
    if (this.pollMs === ms) return;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = setInterval(() => {
        void this.refresh();
      }, ms);
      this.pollTimer.unref?.();
    }
    this.pollMs = ms;
  }

  stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.pollMs = 0;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.stopWatching();
  }

  /**
   * Native recursive watcher: any workspace write (agent edit, manual save)
   * schedules a debounced diff refresh within ~140 ms. `.git` / `.opencode`
   * churn is ignored (our own intent-to-add touches `.git/index`). If the
   * platform can't watch recursively, polling remains the backstop.
   */
  private startWatching(): void {
    if (this.watcher) return;
    try {
      this.watcher = watch(this.dir, { recursive: true }, (_event, filename) => {
        const name = String(filename ?? "");
        if (!name) return;
        if (name.split(/[\\/]/).some((part) => part === ".git" || part === ".opencode" || part === ".solo")) return;
        this.schedule(140);
      });
      this.watcher.on("error", () => this.stopWatching());
      this.watcher.unref?.();
    } catch {
      this.watcher = null;
    }
  }

  private stopWatching(): void {
    if (!this.watcher) return;
    try {
      this.watcher.close();
    } catch {
      /* already closed */
    }
    this.watcher = null;
  }
}

// ── unified diff generator (shared with mock) ─────────────────────────────

function toLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

type Op = { t: " " | "-" | "+"; s: string };

function diffOps(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  // Guard against pathological inputs: fall back to a whole-file replacement.
  if (n * m > 400_000) {
    return [...a.map((s) => ({ t: "-" as const, s })), ...b.map((s) => ({ t: "+" as const, s }))];
  }
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ t: " ", s: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ t: "-", s: a[i] });
      i++;
    } else {
      ops.push({ t: "+", s: b[j] });
      j++;
    }
  }
  while (i < n) ops.push({ t: "-", s: a[i++] });
  while (j < m) ops.push({ t: "+", s: b[j++] });
  return ops;
}

/**
 * Produce a valid unified diff for `file` from old → new content.
 * `null` old = new file, `null` new = deleted file. Deterministic (no index
 * hashes needed by consumers).
 */
export function unifiedDiff(file: string, oldText: string | null, newText: string | null, context = 3): string {
  const a = oldText == null ? [] : toLines(oldText);
  const b = newText == null ? [] : toLines(newText);
  const ops = diffOps(a, b);
  const header = [`diff --git a/${file} b/${file}`];
  if (oldText == null) header.push("new file mode 100644");
  if (newText == null) header.push("deleted file mode 100644");
  header.push(`--- ${oldText == null ? "/dev/null" : "a/" + file}`);
  header.push(`+++ ${newText == null ? "/dev/null" : "b/" + file}`);

  const changeIdx: number[] = [];
  ops.forEach((o, i) => {
    if (o.t !== " ") changeIdx.push(i);
  });
  if (!changeIdx.length) return header.join("\n") + "\n";

  const groups: Array<[number, number]> = [];
  let start = Math.max(0, changeIdx[0] - context);
  let end = Math.min(ops.length - 1, changeIdx[0] + context);
  for (let k = 1; k < changeIdx.length; k++) {
    const c = changeIdx[k];
    if (c - context <= end + 1) {
      end = Math.min(ops.length - 1, c + context);
    } else {
      groups.push([start, end]);
      start = Math.max(0, c - context);
      end = Math.min(ops.length - 1, c + context);
    }
  }
  groups.push([start, end]);

  const out = [...header];
  for (const [s, e] of groups) {
    let oldBefore = 0;
    let newBefore = 0;
    for (let i = 0; i < s; i++) {
      if (ops[i].t !== "+") oldBefore++;
      if (ops[i].t !== "-") newBefore++;
    }
    let oldCount = 0;
    let newCount = 0;
    for (let i = s; i <= e; i++) {
      if (ops[i].t !== "+") oldCount++;
      if (ops[i].t !== "-") newCount++;
    }
    const oldStart = oldCount === 0 ? oldBefore : oldBefore + 1;
    const newStart = newCount === 0 ? newBefore : newBefore + 1;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (let i = s; i <= e; i++) out.push(ops[i].t + ops[i].s);
  }
  return out.join("\n") + "\n";
}

/** Build a complete DiffFile from base → current content. */
export function makeDiffFile(file: string, base: string | null, current: string | null): DiffFile {
  const patch = unifiedDiff(file, base, current);
  const counts = countPatch(patch);
  const status: DiffFile["status"] = base == null ? "added" : current == null ? "deleted" : "modified";
  return { file, status, additions: counts.additions, deletions: counts.deletions, patch };
}
