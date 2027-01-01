/**
 * SOLO — workspace browser: project file tree + single-file reader.
 *
 * Backs the Workspace panel:
 *   tree  — every project file (git-aware: `git ls-files --cached --others
 *           --exclude-standard`, so .gitignore is respected; falls back to a
 *           bounded directory walk for non-git folders), flagged with its
 *           change status vs HEAD. `.git/.solo/.opencode/node_modules` are
 *           never listed even if tracked.
 *   file  — one file's current text content plus, when it differs from HEAD,
 *           the unified diff for it. Deleted files still return their diff,
 *           binaries report `binary: true`, oversized files are capped.
 *
 * Everything is local-only; paths are validated against the real workspace
 * root so `../` or symlink tricks can never escape it.
 */
import path from "node:path";
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { open, readdir, realpath, stat } from "node:fs/promises";
import type { DiffFile, WorkspaceFileResponse, WorkspaceTreeEntry, WorkspaceTreeResponse } from "../shared/protocol.ts";
import { readWorkspaceDiffCached, type DiffSnapshot } from "./workspace.ts";

const execFileAsync = promisify(execFile);

/** Hard cap on listed files. */
export const TREE_FILE_LIMIT = 4000;
/** Files larger than this are not loaded into the viewer in full. */
export const FILE_READ_LIMIT = 512 * 1024;
/** First bytes sniffed for NUL to decide "binary, don't render as text". */
const BINARY_SNIFF_BYTES = 8192;

const SKIP_DIRS = new Set([".git", ".solo", ".opencode", "node_modules"]);
const GIT_LIST_ARGS = ["ls-files", "-z", "--cached", "--others", "--exclude-standard"];

export type WorkspaceFileResult = WorkspaceFileResponse | { ok: false; status: number; error: string };

export function isBinary(buf: Buffer): boolean {
  const end = Math.min(buf.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < end; i++) if (buf[i] === 0) return true;
  return false;
}

export function isSkippedPath(rel: string): boolean {
  return rel.split("/").some((seg) => !seg || SKIP_DIRS.has(seg));
}

/** All project files via git (tracked + untracked-but-unignored). Null when not a git repo. */
async function gitListFiles(root: string): Promise<string[] | null> {
  try {
    const { stdout } = await execFileAsync("git", GIT_LIST_ARGS, {
      cwd: root,
      timeout: 8000,
      maxBuffer: 32 * 1024 * 1024,
      encoding: "utf8",
    });
    const out: string[] = [];
    for (const raw of String(stdout).split("\0")) {
      if (!raw) continue;
      const rel = raw.replace(/\\/g, "/");
      if (isSkippedPath(rel)) continue;
      // The diff snapshot marks untracked files intent-to-add (`git add -N`),
      // so deleting or renaming one leaves a phantom entry in the index.
      // Only real files on disk belong in the tree; deletions of genuinely
      // tracked files come back through the diff as status "deleted".
      if (!existsSync(path.join(root, rel))) continue;
      out.push(rel);
    }
    return out;
  } catch {
    return null;
  }
}

/** Bounded walk over the workspace (used for non-git trees and content search). */
export async function walkFiles(root: string): Promise<{ paths: string[]; truncated: boolean }> {
  const paths: string[] = [];
  let truncated = false;
  const walk = async (abs: string, rel: string): Promise<void> => {
    let dirents;
    try {
      dirents = await readdir(abs, { withFileTypes: true });
    } catch {
      return;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dirents) {
      if (paths.length >= TREE_FILE_LIMIT) {
        truncated = true;
        return;
      }
      if (SKIP_DIRS.has(d.name)) continue;
      const childRel = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) await walk(path.join(abs, d.name), childRel);
      else if (d.isFile()) paths.push(childRel);
      if (truncated) return;
    }
  };
  await walk(root, "");
  return { paths, truncated };
}

/**
 * List the workspace's project files with their change status vs HEAD.
 * Deleted-but-tracked files (in HEAD, gone from disk) are included too, so the
 * tree mirrors what "Changes" knows.
 */
export async function readWorkspaceTree(dir: string): Promise<WorkspaceTreeResponse> {
  const root = path.resolve(dir);
  let diff: DiffSnapshot;
  try {
    diff = await readWorkspaceDiffCached(root);
  } catch {
    diff = { branch: null, files: [] as DiffFile[] };
  }
  // The cached diff snapshot is a stable object within its TTL and a fresh one
  // after every tracker refresh, so keying the assembled tree on it reuses
  // `git ls-files` results while staying in step with workspace changes.
  const cached = treeCache.get(diff);
  if (cached && cached.root === root) return cached;

  const gitPaths = await gitListFiles(root);
  let paths: string[];
  let truncated = false;
  if (gitPaths) {
    if (gitPaths.length > TREE_FILE_LIMIT) {
      paths = gitPaths.slice(0, TREE_FILE_LIMIT);
      truncated = true;
    } else {
      paths = gitPaths;
    }
  } else {
    const walked = await walkFiles(root);
    paths = walked.paths;
    truncated = walked.truncated;
  }

  const diffByPath = new Map<string, DiffFile>();
  for (const f of diff.files) diffByPath.set(f.file.replace(/\\/g, "/"), f);

  const entries: WorkspaceTreeEntry[] = [];
  const seen = new Set<string>();
  for (const rel of paths) {
    if (seen.has(rel)) continue;
    seen.add(rel);
    const d = diffByPath.get(rel);
    entries.push({ path: rel, ...(d ? { status: d.status, diff: true as const } : {}) });
  }
  // Diff-only files (e.g. staged deletes `git ls-files` did not report) still surface.
  for (const [rel, d] of diffByPath) {
    if (seen.has(rel)) continue;
    seen.add(rel);
    entries.push({ path: rel, status: d.status, diff: true });
  }

  entries.sort((a, b) => a.path.localeCompare(b.path));
  const tree: WorkspaceTreeResponse = {
    ok: true,
    root,
    branch: diff.branch,
    entries,
    truncated,
    totalFiles: entries.length,
  };
  treeCache.set(diff, tree);
  return tree;
}

/** Assembled trees keyed by the diff snapshot they were built from (GC'd with it). */
const treeCache = new WeakMap<DiffSnapshot, WorkspaceTreeResponse>();

/** Resolve a user-supplied relative path inside the workspace, refusing escapes. */
export async function resolveWorkspacePath(root: string, relPath: string): Promise<{ abs: string; rel: string } | null> {
  const clean = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!clean || clean.includes("\0")) return null;
  const abs = path.resolve(root, clean);
  if (abs !== root && !abs.startsWith(root + path.sep)) return null;
  // Follow symlinks only when the final target stays inside the real root.
  try {
    const realRoot = await realpath(root);
    let realAbs: string | null = null;
    try {
      realAbs = await realpath(abs);
    } catch {
      // Missing file (e.g. deleted from the working tree): resolve the nearest
      // existing ancestor and re-append the rest, so a symlinked parent is still checked.
      let parent = path.dirname(abs);
      for (let depth = 0; depth < 16; depth++) {
        try {
          const realParent = await realpath(parent);
          realAbs = path.join(realParent, path.relative(parent, abs));
          break;
        } catch {
          const next = path.dirname(parent);
          if (next === parent) break;
          parent = next;
        }
      }
    }
    if (realAbs && realAbs !== realRoot && !realAbs.startsWith(realRoot + path.sep)) return null;
  } catch {
    return null;
  }
  return { abs, rel: path.relative(root, abs).replace(/\\/g, "/") };
}

/** Read at most `limit` bytes from a file without loading the whole thing. */
async function readHead(abs: string, limit: number): Promise<Buffer> {
  const fh = await open(abs, "r");
  try {
    const buf = Buffer.allocUnsafe(limit);
    let total = 0;
    while (total < limit) {
      const { bytesRead } = await fh.read(buf, total, limit - total, total);
      if (bytesRead <= 0) break;
      total += bytesRead;
    }
    return total === limit ? buf : buf.subarray(0, total);
  } finally {
    await fh.close();
  }
}

/** Read one workspace file (current text) plus its diff vs HEAD, if any. */
export async function readWorkspaceFile(dir: string, relPath: string): Promise<WorkspaceFileResult> {
  const root = path.resolve(dir);
  const resolved = await resolveWorkspacePath(root, relPath);
  if (!resolved) return { ok: false, status: 403, error: "Path is outside the workspace" };
  const { abs, rel } = resolved;
  // Never serve runtime scratch even if asked directly.
  if (isSkippedPath(rel)) {
    return { ok: false, status: 403, error: "That path is excluded from the workspace" };
  }

  const diff = (await readWorkspaceDiffCached(root).catch(() => ({ branch: null, files: [] as DiffFile[] }))).files.find(
    (f) => f.file.replace(/\\/g, "/") === rel,
  );

  let st: Awaited<ReturnType<typeof stat>> | null = null;
  try {
    st = await stat(abs);
  } catch {
    st = null;
  }

  if (!st || !st.isFile()) {
    if (diff && diff.status === "deleted") {
      return { ok: true, path: rel, content: "", size: 0, truncated: false, binary: false, diff };
    }
    return { ok: false, status: 404, error: "File not found" };
  }

  const truncated = st.size > FILE_READ_LIMIT;
  let slice: Buffer;
  try {
    slice = await readHead(abs, Math.min(st.size, FILE_READ_LIMIT));
  } catch {
    return { ok: false, status: 404, error: "File not found" };
  }
  if (isBinary(slice)) {
    return { ok: true, path: rel, content: "", size: st.size, truncated, binary: true, diff: diff ?? null, mtime: st.mtimeMs };
  }
  return {
    ok: true,
    path: rel,
    content: slice.toString("utf8"),
    size: st.size,
    truncated,
    binary: false,
    diff: diff ?? null,
    mtime: st.mtimeMs,
  };
}


