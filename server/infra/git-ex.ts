/**
 * SOLO infra — Git workspace service.
 *
 * Complements (does not replace) `server/workspace.ts`, which keeps the live
 * diff feed for the room. Every call shells out to the real `git` binary in
 * the workspace root; mutating operations are serialised so index.lock races
 * cannot happen. Destructive operations always require `confirm: true`.
 */
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type {
  GitBranch,
  GitCommit,
  GitCommitResult,
  GitDiffResult,
  GitFileStatus,
  GitLogResult,
  GitStatus,
  InfraFail,
} from "../../shared/infra.ts";
import { fail, Mutex } from "./util.ts";

const MAX_GIT_OUTPUT = 16 * 1024 * 1024;
const DIFF_LIMIT = 400 * 1024;

interface RunResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

function runGit(cwd: string, args: string[], timeoutMs = 20_000): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      { cwd, timeout: timeoutMs, maxBuffer: MAX_GIT_OUTPUT, windowsHide: true, encoding: "buffer" },
      (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { code?: number | string; killed?: boolean }) | null;
        const out = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? "");
        const errBuf = Buffer.isBuffer(stderr) ? stderr.toString("utf8") : String(stderr ?? "");
        if (!e) {
          resolve({ code: 0, stdout: out, stderr: errBuf });
          return;
        }
        const killed = (e as { killed?: boolean }).killed === true;
        const numeric = typeof e.code === "number" ? e.code : e.code === "ENOENT" ? -2 : 1;
        resolve({
          code: numeric,
          stdout: out,
          stderr: errBuf || (killed ? "git timed out" : e.message || "git failed"),
        });
      },
    );
  });
}

function firstLine(s: string): string {
  const line = s.split(/\r?\n/).find((l) => l.trim().length > 0) ?? s.trim();
  return line.replace(/^(fatal|error):\s*/i, "").slice(0, 400);
}

function errText(r: RunResult): string {
  return firstLine(r.stderr) || `git exited with code ${r.code}`;
}

function validBranchName(name: string): boolean {
  if (!name || name.length > 200) return false;
  if (name.startsWith("-") || /\s/.test(name)) return false;
  // eslint-disable-next-line no-control-regex
  if (/[~^:?*[\\\u0000-\u001f]/.test(name)) return false;
  if (name.includes("..") || name.includes("//") || name.startsWith("/") || name.endsWith("/") || name.endsWith(".lock") || name.endsWith(".")) return false;
  return true;
}

const CONFLICT_CODES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

export class GitService {
  private readonly mutex = new Mutex();

  constructor(readonly root: string) {}

  private git(args: string[], timeoutMs?: number): Promise<RunResult> {
    return runGit(this.root, args, timeoutMs);
  }

  private mutating<T>(fn: () => Promise<T>): Promise<T> {
    return this.mutex.run(fn);
  }

  async isRepo(): Promise<boolean> {
    const r = await this.git(["rev-parse", "--is-inside-work-tree"]);
    return r.code === 0 && r.stdout.toString("utf8").trim() === "true";
  }

  /** Absolute top-level of the repo containing the workspace. */
  async toplevel(): Promise<string | null> {
    const r = await this.git(["rev-parse", "--show-toplevel"]);
    return r.code === 0 ? r.stdout.toString("utf8").trim() : null;
  }

  private async hasHead(): Promise<boolean> {
    const r = await this.git(["rev-parse", "--verify", "-q", "HEAD"]);
    return r.code === 0;
  }

  private async gitDir(): Promise<string | null> {
    const r = await this.git(["rev-parse", "--absolute-git-dir"]);
    return r.code === 0 ? r.stdout.toString("utf8").trim() : null;
  }

  private async operation(): Promise<string | null> {
    const dir = await this.gitDir();
    if (!dir) return null;
    const checks: Array<[string, string]> = [
      ["MERGE_HEAD", "merge"],
      ["REBASE_HEAD", "rebase"],
      ["CHERRY_PICK_HEAD", "cherry-pick"],
      ["REVERT_HEAD", "revert"],
      ["BISECT_LOG", "bisect"],
    ];
    for (const [file, label] of checks) {
      try {
        await stat(path.join(dir, file));
        return label;
      } catch {
        /* not in progress */
      }
    }
    for (const [dirName, label] of [["rebase-merge", "rebase"], ["rebase-apply", "rebase"]] as const) {
      try {
        await stat(path.join(dir, dirName));
        return label;
      } catch {
        /* ignore */
      }
    }
    return null;
  }

  // ── status ───────────────────────────────────────────────────────────────

  async status(): Promise<GitStatus> {
    const empty: GitStatus = {
      ok: true,
      isRepo: false,
      branch: null,
      detached: false,
      ahead: 0,
      behind: 0,
      operation: null,
      clean: true,
      files: [],
    };
    if (!(await this.isRepo())) return empty;
    const r = await this.git(["status", "--porcelain=v1", "-z", "--branch", "--untracked-files=all"]);
    if (r.code !== 0) {
      // Empty repo before first commit still returns 0; anything else is a real error.
      return { ...empty, isRepo: true, files: [] };
    }
    const text = r.stdout.toString("utf8");
    const parts = text.split("\0");
    let branch: string | null = null;
    let detached = false;
    let ahead = 0;
    let behind = 0;
    const files: GitFileStatus[] = [];
    for (let i = 0; i < parts.length; i++) {
      let part = parts[i];
      if (!part) continue;
      if (part.startsWith("## ")) {
        const head = part.slice(3);
        const noCommits = /^No commits yet on (.+)$/.exec(head);
        if (noCommits) {
          branch = noCommits[1].trim();
        } else if (head.startsWith("HEAD (no branch)")) {
          detached = true;
          branch = null;
        } else {
          const track = /^(.+?)\.\.\.(\S+)(?:\s+\[(.+)\])?/.exec(head);
          if (track) {
            branch = track[1];
            const counts = track[3] ?? "";
            const a = /ahead (\d+)/.exec(counts);
            const b = /behind (\d+)/.exec(counts);
            ahead = a ? Number(a[1]) : 0;
            behind = b ? Number(b[1]) : 0;
          } else {
            branch = head.split(" ")[0] || null;
            if (branch === "HEAD") {
              detached = true;
              branch = null;
            }
          }
        }
        continue;
      }
      if (part.length < 4) continue;
      const x = part[0];
      const y = part[1];
      part = part.slice(3);
      let originalPath: string | undefined;
      if (x === "R" || x === "C" || y === "R" || y === "C") {
        originalPath = parts[++i];
      }
      const code = `${x}${y}`;
      const conflicted = CONFLICT_CODES.has(code);
      const untracked = x === "?" && y === "?";
      const staged = !untracked && x !== " ";
      const unstaged = !untracked && y !== " ";
      let state: GitFileStatus["state"] = "modified";
      if (conflicted) state = "conflicted";
      else if (untracked) state = "untracked";
      else if (x === "R" || y === "R") state = "renamed";
      else if (x === "C") state = "copied";
      else if (x === "A" || y === "A") state = "added";
      else if (x === "D" || y === "D") state = "deleted";
      files.push({ path: part, ...(originalPath ? { originalPath } : {}), indexCode: x === "?" ? "?" : x, worktreeCode: y, staged, unstaged, untracked, conflicted, state });
    }
    files.sort((a, b) => a.path.localeCompare(b.path));
    return {
      ok: true,
      isRepo: true,
      branch,
      detached,
      ahead,
      behind,
      operation: await this.operation(),
      clean: files.length === 0,
      files,
    };
  }

  // ── branches ─────────────────────────────────────────────────────────────

  async branches(): Promise<{ ok: true; branches: GitBranch[]; current: string | null; detached: boolean } | InfraFail> {
    if (!(await this.isRepo())) return fail(400, "Not a git repository", { code: "not_git" });
    const local = await this.git(["branch", "--format=%(refname:short)%09%(HEAD)%09%(objectname:short)%09%(contents:subject)"]);
    if (local.code !== 0) return fail(500, errText(local));
    const remote = await this.git(["branch", "-r", "--format=%(refname:short)%09%(refname:short)%09%(objectname:short)%09%(contents:subject)"]);
    const out: GitBranch[] = [];
    let current: string | null = null;
    const parse = (text: string, isRemote: boolean) => {
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const [name, head, commit, subject] = line.split("\t");
        if (!name || name.endsWith("/HEAD")) continue;
        const isCur = !isRemote && head === "*";
        if (isCur) current = name;
        out.push({ name: isRemote ? `remotes/${name}` : name, current: isCur, remote: isRemote, commit: commit ?? "", subject: subject ?? "" });
      }
    };
    parse(local.stdout.toString("utf8"), false);
    if (remote.code === 0) parse(remote.stdout.toString("utf8"), true);
    if (!current) {
      const head = await this.git(["symbolic-ref", "--short", "-q", "HEAD"]);
      if (head.code === 0) {
        const b = head.stdout.toString("utf8").trim();
        if (b) {
          current = b;
          const found = out.find((x) => !x.remote && x.name === b);
          if (found) found.current = true;
        }
      }
    }
    out.sort((a, b) => Number(b.current) - Number(a.current) || Number(a.remote) - Number(b.remote) || a.name.localeCompare(b.name));
    return { ok: true, branches: out, current, detached: current === null };
  }

  async switchBranch(name: string): Promise<{ ok: true; status: GitStatus; message: string } | InfraFail> {
    if (!validBranchName(name)) return fail(400, "Invalid branch name");
    return this.mutating(async () => {
      if (!(await this.isRepo())) return fail(400, "Not a git repository", { code: "not_git" });
      const st = await this.status();
      if (st.operation) return fail(409, `A git ${st.operation} is in progress; finish or abort it first`);
      if (st.branch === name) return { ok: true, status: st, message: `Already on ${name}` };
      let r = await this.git(["switch", name]);
      if (r.code !== 0) {
        // Older git fallback; also handles remote-tracking branch creation.
        r = await this.git(["checkout", name]);
      }
      if (r.code !== 0) return fail(409, errText(r));
      return { ok: true, status: await this.status(), message: `Switched to ${name}` };
    });
  }

  async createBranch(name: string, startPoint?: string): Promise<{ ok: true; status: GitStatus; message: string } | InfraFail> {
    if (!validBranchName(name)) return fail(400, "Invalid branch name");
    if (startPoint !== undefined && (startPoint.startsWith("-") || !/^[A-Za-z0-9._/@{}~^+-]+$/.test(startPoint))) {
      return fail(400, "Invalid start point");
    }
    return this.mutating(async () => {
      if (!(await this.isRepo())) return fail(400, "Not a git repository", { code: "not_git" });
      const args = ["switch", "-c", name];
      if (startPoint) args.push(startPoint);
      let r = await this.git(args);
      if (r.code !== 0 && !startPoint) r = await this.git(["checkout", "-b", name]);
      if (r.code !== 0) return fail(409, errText(r));
      return { ok: true, status: await this.status(), message: `Created and switched to ${name}` };
    });
  }

  // ── staging / diff / commit ──────────────────────────────────────────────

  async stage(paths: string[]): Promise<{ ok: true; status: GitStatus } | InfraFail> {
    return this.mutating(async () => {
      if (!(await this.isRepo())) return fail(400, "Not a git repository", { code: "not_git" });
      const args = ["add", "-A", "--", ...sanitizePaths(paths)];
      const r = await this.git(args);
      if (r.code !== 0) return fail(500, errText(r));
      return { ok: true, status: await this.status() };
    });
  }

  async unstage(paths: string[]): Promise<{ ok: true; status: GitStatus } | InfraFail> {
    return this.mutating(async () => {
      if (!(await this.isRepo())) return fail(400, "Not a git repository", { code: "not_git" });
      const clean = sanitizePaths(paths);
      let r = await this.git(["reset", "-q", "HEAD", "--", ...clean]);
      if (r.code !== 0) {
        // Unborn HEAD: reset without HEAD, fallback to rm --cached.
        r = await this.git(["reset", "-q", "--", ...clean]);
        if (r.code !== 0) r = await this.git(["rm", "-r", "--cached", "-q", "--", ...clean]);
      }
      if (r.code !== 0) return fail(500, errText(r));
      return { ok: true, status: await this.status() };
    });
  }

  async diff(opts: { path?: string; staged?: boolean } = {}): Promise<GitDiffResult | InfraFail> {
    if (!(await this.isRepo())) return fail(400, "Not a git repository", { code: "not_git" });
    const args = ["diff", "--no-color", "--no-ext-diff"];
    if (opts.staged) args.push("--cached");
    if (opts.path) args.push("--", opts.path);
    const r = await this.git(args, 30_000);
    if (r.code !== 0) return fail(500, errText(r));
    const full = r.stdout;
    const truncated = full.length > DIFF_LIMIT;
    const patch = full.subarray(0, DIFF_LIMIT).toString("utf8");
    const st = await this.status();
    const files = opts.path ? st.files.filter((f) => f.path === opts.path || f.originalPath === opts.path) : st.files;
    return { ok: true, patch, staged: opts.staged === true, truncated, files };
  }

  async commit(message: string, opts: { stageAll?: boolean; paths?: string[] } = {}): Promise<GitCommitResult | InfraFail> {
    const msg = (message ?? "").trim();
    if (!msg) return fail(400, "Commit message is required");
    if (msg.length > 20_000) return fail(400, "Commit message is too long");
    return this.mutating(async () => {
      if (!(await this.isRepo())) return fail(400, "Not a git repository", { code: "not_git" });
      const st = await this.status();
      if (st.operation) return fail(409, `A git ${st.operation} is in progress; finish or abort it first`);
      if (opts.stageAll) {
        const add = await this.git(["add", "-A"]);
        if (add.code !== 0) return fail(500, errText(add));
      } else if (opts.paths && opts.paths.length > 0) {
        const add = await this.git(["add", "-A", "--", ...sanitizePaths(opts.paths)]);
        if (add.code !== 0) return fail(500, errText(add));
      }
      const stagedBefore = await this.git(["diff", "--cached", "--name-only"]);
      if (stagedBefore.code === 0 && stagedBefore.stdout.toString("utf8").trim() === "") {
        return fail(400, "Nothing staged to commit", { code: "nothing_to_commit" });
      }
      const commit = await this.git(["commit", "-m", msg], 60_000);
      if (commit.code !== 0) {
        if (/nothing (added )?to commit|no changes added to commit/i.test(commit.stderr + commit.stdout.toString("utf8"))) {
          return fail(400, "Nothing to commit", { code: "nothing_to_commit" });
        }
        if (/Please tell me who you are|unable to auto-detect email|Author identity unknown/i.test(commit.stderr)) {
          return fail(409, "Git author identity is not configured (set user.name and user.email)", { code: "identity" });
        }
        return fail(500, errText(commit));
      }
      const hashR = await this.git(["rev-parse", "HEAD"]);
      const hash = hashR.code === 0 ? hashR.stdout.toString("utf8").trim() : "";
      const filesR = await this.git(["show", "--pretty=format:", "--name-only", "HEAD"]);
      const files = filesR.code === 0 ? filesR.stdout.toString("utf8").split(/\r?\n/).filter((l) => l.trim()).length : 0;
      const subject = msg.split(/\r?\n/)[0].slice(0, 120);
      return { ok: true, hash, subject, files, status: await this.status() };
    });
  }

  async log(opts: { limit?: number; skip?: number; path?: string } = {}): Promise<GitLogResult | InfraFail> {
    if (!(await this.isRepo())) return { ok: true, commits: [], hasMore: false };
    if (!(await this.hasHead())) return { ok: true, commits: [], hasMore: false };
    const limit = Math.min(200, Math.max(1, opts.limit ?? 30));
    const skip = Math.max(0, opts.skip ?? 0);
    const args = ["log", `--max-count=${limit + 1}`, `--skip=${skip}`, "--format=%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%s%x1f%D%x1e", "--no-color"];
    if (opts.path) args.push("--", opts.path);
    const r = await this.git(args);
    if (r.code !== 0) return fail(500, errText(r));
    const chunks = r.stdout.toString("utf8").split("\x1e");
    const commits: GitCommit[] = [];
    for (const chunk of chunks) {
      const line = chunk.replace(/^\r?\n/, "");
      if (!line.trim()) continue;
      const [hash, shortHash, author, email, date, subject, refs] = line.split("\x1f");
      commits.push({
        hash: hash ?? "",
        shortHash: shortHash ?? "",
        author: author ?? "",
        email: email ?? "",
        date: date ?? "",
        subject: subject ?? "",
        refs: (refs ?? "").split(",").map((s) => s.trim()).filter(Boolean),
      });
    }
    const hasMore = commits.length > limit;
    return { ok: true, commits: commits.slice(0, limit), hasMore };
  }

  async show(hash: string): Promise<{ ok: true; patch: string; truncated: boolean; commit: GitCommit | null } | InfraFail> {
    if (!/^[0-9a-fA-F]{4,64}$/.test(hash)) return fail(400, "Invalid commit hash");
    if (!(await this.isRepo())) return fail(400, "Not a git repository", { code: "not_git" });
    const meta = await this.git(["show", "-s", "--format=%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%s%x1f%D", hash]);
    if (meta.code !== 0) return fail(404, "Commit not found");
    const [h, shortHash, author, email, date, subject, refs] = meta.stdout.toString("utf8").trim().split("\x1f");
    const commit: GitCommit = {
      hash: h ?? hash,
      shortHash: shortHash ?? "",
      author: author ?? "",
      email: email ?? "",
      date: date ?? "",
      subject: subject ?? "",
      refs: (refs ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    };
    const r = await this.git(["show", "--no-color", "--format=fuller", "--patch", hash], 30_000);
    if (r.code !== 0) return fail(500, errText(r));
    const full = r.stdout;
    const truncated = full.length > DIFF_LIMIT;
    return { ok: true, patch: full.subarray(0, DIFF_LIMIT).toString("utf8"), truncated, commit };
  }

  /** Discard worktree changes for tracked files. Always destructive → needs confirm. */
  async discard(paths: string[], confirm: boolean): Promise<{ ok: true; status: GitStatus; discarded: string[] } | InfraFail> {
    if (confirm !== true) return fail(400, "Discarding changes requires explicit confirmation (confirm: true)");
    const clean = sanitizePaths(paths);
    if (clean.length === 0) return fail(400, "No paths given");
    return this.mutating(async () => {
      if (!(await this.isRepo())) return fail(400, "Not a git repository", { code: "not_git" });
      const st = await this.status();
      if (st.operation) return fail(409, `A git ${st.operation} is in progress; finish or abort it first`);
      if (!(await this.hasHead())) return fail(409, "Cannot discard changes before the first commit");
      const byPath = new Map(st.files.map((f) => [f.path, f]));
      const untracked = clean.filter((p) => byPath.get(p)?.untracked || st.files.some((f) => f.untracked && (p === f.path || f.path.startsWith(`${p}/`))));
      if (untracked.length > 0) {
        return fail(400, "Untracked files are not deleted by git discard; delete them through the file manager (recoverable trash) instead", { code: "untracked" });
      }
      const r = await this.git(["restore", "--source=HEAD", "--staged", "--worktree", "--", ...clean]);
      if (r.code !== 0) {
        // Older git: checkout index + worktree.
        const r2 = await this.git(["checkout", "HEAD", "--", ...clean]);
        if (r2.code !== 0) return fail(500, errText(r));
      }
      return { ok: true, status: await this.status(), discarded: clean };
    });
  }

  async init(): Promise<GitStatus | InfraFail> {
    return this.mutating(async () => {
      if (await this.isRepo()) return this.status();
      const r = await this.git(["init"]);
      if (r.code !== 0) return fail(500, errText(r));
      return this.status();
    });
  }
}

function sanitizePaths(paths: string[]): string[] {
  const out: string[] = [];
  for (const p of paths ?? []) {
    if (typeof p !== "string" || !p || p.includes("\0")) continue;
    if (p.startsWith("-")) continue;
    out.push(p);
  }
  return out;
}

export { runGit };
