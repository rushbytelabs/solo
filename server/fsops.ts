/**
 * SOLO — workspace filesystem operations.
 *
 * Real read/write access to the workspace, confined to the workspace root and
 * never touching internal folders (`.git`, `.solo`, `.opencode`, `node_modules`).
 * Every function returns a discriminated result `{ ok: true, … }` or
 * `{ ok: false, status, error }` so the HTTP layer can map failures straight
 * to status codes:
 *
 *   list    — one directory (folders first, capped)
 *   mkdir   — create a folder (idempotent)
 *   write   — create / overwrite a file (text, base64, create-only, mtime guard)
 *   read    — download raw bytes as base64 (text, image, media, binary)
 *   rename  — move / rename a file or folder inside the workspace
 *   delete  — delete a file or folder (recursive)
 *   search  — content search across workspace files (literal or regex)
 */
import path from "node:path";
import { lstat, mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import type { Dirent, Stats } from "node:fs";
import type {
  FsDataResponse,
  FsEntry,
  FsListResponse,
  FsMkdirResponse,
  FsSearchHit,
  FsSearchResponse,
  FsWriteResponse,
} from "../shared/protocol.ts";
import { isBinary, isSkippedPath, resolveWorkspacePath, walkFiles } from "./files.ts";

export const MAX_TEXT_WRITE = 2 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024;
export const SEARCH_RESULT_LIMIT = 200;
/** Alias used by the offline mock's virtual filesystem. */
export const SEARCH_LIMIT = SEARCH_RESULT_LIMIT;
export const SEARCH_SCAN_LIMIT = 3000;
const SEARCH_FILE_BYTES = 512 * 1024;
const SEARCH_LINE_PREVIEW = 240;
const LIST_LIMIT = 1000;

export interface FsFail {
  ok: false;
  status: number;
  error: string;
  conflict?: boolean;
}

export type FsResult<T> = T | FsFail;

function fail(status: number, error: string, conflict = false): FsFail {
  return conflict ? { ok: false, status, error, conflict: true } : { ok: false, status, error };
}

function isFail(v: unknown): v is FsFail {
  return typeof v === "object" && v !== null && (v as { ok?: unknown }).ok === false;
}

function errorCode(err: unknown): string {
  return String((err as NodeJS.ErrnoException)?.code ?? "");
}

async function lstatSafe(p: string): Promise<Stats | null> {
  try {
    return await lstat(p);
  } catch {
    return null;
  }
}

/**
 * Resolve a workspace-relative path for a mutating / listing operation.
 * `allowRoot` permits "" (the workspace root itself).
 */
async function confine(
  root: string,
  relPath: string,
  opts: { allowRoot?: boolean } = {},
): Promise<{ abs: string; rel: string } | FsFail> {
  if (typeof relPath !== "string" || relPath.includes("\0")) return fail(400, "Invalid path");
  const raw = relPath.trim();
  if (raw === "") {
    if (opts.allowRoot) return { abs: root, rel: "" };
    return fail(400, "A path is required");
  }
  if (raw.startsWith("/") || raw.startsWith("\\") || /^[a-zA-Z]:/.test(raw)) {
    return fail(403, "Paths must be relative to the workspace");
  }
  const resolved = await resolveWorkspacePath(root, raw);
  if (!resolved) return fail(403, "Path is outside the workspace");
  if (resolved.rel === "") {
    if (opts.allowRoot) return { abs: resolved.abs, rel: "" };
    return fail(400, "A path is required");
  }
  if (isSkippedPath(resolved.rel)) return fail(403, "That path is excluded from the workspace");
  return resolved;
}

function parentOf(rel: string): string | null {
  if (rel === "") return null;
  const i = rel.lastIndexOf("/");
  return i <= 0 ? "" : rel.slice(0, i);
}

function nameOf(rel: string): string {
  const i = rel.lastIndexOf("/");
  return i < 0 ? rel : rel.slice(i + 1);
}

/** Nearest existing ancestor of `abs` must be a directory (never a file). */
async function assertParentIsDir(abs: string): Promise<FsFail | null> {
  let cur = path.dirname(abs);
  for (let depth = 0; depth < 64; depth++) {
    const st = await lstatSafe(cur);
    if (st) {
      return st.isDirectory() ? null : fail(409, "A parent of that path is a file, not a folder");
    }
    const next = path.dirname(cur);
    if (next === cur) break;
    cur = next;
  }
  return null;
}

// ── list ──────────────────────────────────────────────────────────────────

export async function listWorkspaceDir(root0: string, relDir: string): Promise<FsResult<FsListResponse>> {
  const root = path.resolve(root0);
  const confined = await confine(root, relDir, { allowRoot: true });
  if (isFail(confined)) return confined;
  const { abs, rel } = confined;

  const st = await lstatSafe(abs);
  if (!st) return fail(404, "Folder not found");
  if (!st.isDirectory()) return fail(400, "Not a folder");

  let dirents: Dirent[];
  try {
    dirents = await readdir(abs, { withFileTypes: true });
  } catch (err) {
    return fail(500, `Could not read folder: ${errorCode(err) || "unknown error"}`);
  }

  const skipped = new Set([".git", ".solo", ".opencode", "node_modules"]);
  const kept = dirents.filter((d) => !skipped.has(d.name));
  const truncated = kept.length > LIST_LIMIT;
  const slice = truncated ? kept.slice(0, LIST_LIMIT) : kept;

  const entries: FsEntry[] = [];
  await Promise.all(
    slice.map(async (d) => {
      const childRel = rel ? `${rel}/${d.name}` : d.name;
      const childAbs = path.join(abs, d.name);
      let info: Stats | null = d.isSymbolicLink() ? await stat(childAbs).catch(() => null) : await lstatSafe(childAbs);
      if (!info) return;
      const dir = info.isDirectory();
      if (!dir && !info.isFile()) return;
      const entry: FsEntry = { name: d.name, path: childRel, dir };
      if (!dir) {
        entry.size = info.size;
        entry.mtime = info.mtimeMs;
      }
      entries.push(entry);
    }),
  );

  entries.sort((a, b) => {
    if (a.dir !== b.dir) return a.dir ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  });

  return { ok: true, path: rel, parent: parentOf(rel), entries, truncated };
}

// ── mkdir ─────────────────────────────────────────────────────────────────

export async function mkdirWorkspace(root0: string, relPath: string): Promise<FsResult<FsMkdirResponse>> {
  const root = path.resolve(root0);
  const confined = await confine(root, relPath);
  if (isFail(confined)) return confined;
  const { abs, rel } = confined;

  const existing = await lstatSafe(abs);
  if (existing) {
    return existing.isDirectory() ? { ok: true, path: rel } : fail(409, "A file with that name already exists");
  }
  const parentBad = await assertParentIsDir(abs);
  if (parentBad) return parentBad;
  try {
    await mkdir(abs, { recursive: true });
  } catch (err) {
    const code = errorCode(err);
    if (code === "EEXIST") return fail(409, "A file with that name already exists");
    return fail(500, `Could not create folder: ${code || "unknown error"}`);
  }
  return { ok: true, path: rel };
}

// ── write / upload ────────────────────────────────────────────────────────

export interface WriteOptions {
  /** UTF-8 text body (mutually exclusive with `base64`, which wins when both are set). */
  content?: string;
  /** Base64-encoded bytes (uploads / binary writes). */
  base64?: string;
  /** Reject with 409 when the file already exists (new-file creation). */
  createOnly?: boolean;
  /** Reject with 409 (conflict: true) when the file's mtime differs — stale editor buffer. */
  expectedMtime?: number;
  /** Override the byte cap (uploads use MAX_UPLOAD_BYTES). */
  maxBytes?: number;
}

export async function writeWorkspaceFile(
  root0: string,
  relPath: string,
  opts: WriteOptions,
): Promise<FsResult<FsWriteResponse>> {
  const root = path.resolve(root0);
  const confined = await confine(root, relPath);
  if (isFail(confined)) return confined;
  const { abs, rel } = confined;

  const existing = await lstatSafe(abs);
  if (existing) {
    if (existing.isDirectory()) return fail(400, "That path is a folder");
    if (!existing.isFile()) return fail(400, "Only regular files can be written");
    if (opts.createOnly) return fail(409, "A file with that name already exists");
    if (
      typeof opts.expectedMtime === "number" &&
      Number.isFinite(opts.expectedMtime) &&
      Math.abs(existing.mtimeMs - opts.expectedMtime) > 2
    ) {
      return fail(409, "The file changed on disk since it was loaded. Reload it before saving.", true);
    }
  }

  let bytes: Buffer;
  if (typeof opts.base64 === "string" && opts.base64.length > 0) {
    const clean = opts.base64.replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 === 1) {
      return fail(400, "Invalid base64 payload");
    }
    bytes = Buffer.from(clean, "base64");
  } else {
    bytes = Buffer.from(typeof opts.content === "string" ? opts.content : "", "utf8");
  }
  const cap = opts.maxBytes ?? MAX_TEXT_WRITE;
  if (bytes.length > cap) {
    return fail(413, `File is too large (${(bytes.length / 1024).toFixed(0)} KB). Limit is ${(cap / 1024 / 1024).toFixed(0)} MB.`);
  }

  const parentBad = await assertParentIsDir(abs);
  if (parentBad) return parentBad;
  try {
    await mkdir(path.dirname(abs), { recursive: true });
  } catch (err) {
    return fail(500, `Could not create the folder: ${errorCode(err) || "unknown error"}`);
  }

  try {
    if (opts.createOnly) await writeFile(abs, bytes, { flag: "wx" });
    else await writeFile(abs, bytes);
  } catch (err) {
    const code = errorCode(err);
    if (code === "EEXIST") return fail(409, "A file with that name already exists");
    if (code === "EACCES" || code === "EPERM" || code === "EBUSY") return fail(403, "The file is locked or read-only");
    return fail(500, `Could not write the file: ${code || "unknown error"}`);
  }

  const st = await stat(abs).catch(() => null);
  return { ok: true, path: rel, size: st?.size ?? bytes.length, mtime: st?.mtimeMs ?? Date.now() };
}

// ── download ──────────────────────────────────────────────────────────────

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".pdf": "application/pdf",
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".json": "application/json",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".cjs": "text/javascript",
  ".ts": "text/x-typescript",
  ".tsx": "text/x-typescript",
  ".jsx": "text/javascript",
  ".css": "text/css",
  ".html": "text/html",
  ".xml": "application/xml",
  ".csv": "text/csv",
};

export function mimeFor(rel: string): string {
  const ext = path.extname(rel).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

export function kindFor(buf: Buffer, mime: string): FsDataResponse["kind"] {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/") || mime.startsWith("video/")) return "media";
  if (mime.startsWith("text/") || mime === "application/json" || mime === "application/xml") return "text";
  return isBinary(buf) ? "binary" : "text";
}

export async function readWorkspaceDownload(root0: string, relPath: string): Promise<FsResult<FsDataResponse>> {
  const root = path.resolve(root0);
  const confined = await confine(root, relPath);
  if (isFail(confined)) return confined;
  const { abs, rel } = confined;

  const st = await lstatSafe(abs);
  if (!st) return fail(404, "File not found");
  if (st.isDirectory()) return fail(400, "Cannot download a folder");
  if (!st.isFile()) return fail(400, "Only regular files can be downloaded");
  if (st.size > MAX_DOWNLOAD_BYTES) {
    return fail(413, `File is too large to transfer through the workspace API (${(st.size / 1024 / 1024).toFixed(1)} MB).`);
  }
  let buf: Buffer;
  try {
    buf = await readFile(abs);
  } catch (err) {
    return fail(500, `Could not read the file: ${errorCode(err) || "unknown error"}`);
  }
  const mime = mimeFor(rel);
  return {
    ok: true,
    path: rel,
    size: buf.length,
    mtime: st.mtimeMs,
    mime,
    kind: kindFor(buf, mime),
    dataBase64: buf.toString("base64"),
  };
}

// ── rename ────────────────────────────────────────────────────────────────

export async function renameWorkspace(
  root0: string,
  relPath: string,
  toRelPath: string,
): Promise<FsResult<{ ok: true; path: string }>> {
  const root = path.resolve(root0);
  const from = await confine(root, relPath);
  if (isFail(from)) return from;
  const to = await confine(root, toRelPath);
  if (isFail(to)) return to;
  if (from.rel === to.rel) return { ok: true, path: to.rel };

  const src = await lstatSafe(from.abs);
  if (!src) return fail(404, "File or folder not found");

  const inside = path.relative(from.abs, to.abs);
  if (src.isDirectory() && inside !== "" && !inside.startsWith("..") && !path.isAbsolute(inside)) {
    return fail(409, "Cannot move a folder into itself");
  }

  const dst = await lstatSafe(to.abs);
  if (dst) {
    // Allow a case-only rename on case-insensitive filesystems (app.ts → App.ts).
    if (from.abs.toLowerCase() !== to.abs.toLowerCase()) return fail(409, "A file or folder with that name already exists");
  }
  const parentBad = await assertParentIsDir(to.abs);
  if (parentBad) return parentBad;
  try {
    await mkdir(path.dirname(to.abs), { recursive: true });
    await rename(from.abs, to.abs);
  } catch (err) {
    const code = errorCode(err);
    if (code === "EACCES" || code === "EPERM" || code === "EBUSY") return fail(403, "The item is locked or in use");
    return fail(500, `Could not rename: ${code || "unknown error"}`);
  }
  return { ok: true, path: to.rel };
}

// ── delete ────────────────────────────────────────────────────────────────

export async function deleteWorkspace(root0: string, relPath: string): Promise<FsResult<{ ok: true; path: string }>> {
  const root = path.resolve(root0);
  const confined = await confine(root, relPath);
  if (isFail(confined)) return confined;
  const { abs, rel } = confined;

  const st = await lstatSafe(abs);
  if (!st) return fail(404, "File or folder not found");
  try {
    if (st.isDirectory()) await rm(abs, { recursive: true, force: false });
    else await unlink(abs);
  } catch (err) {
    const code = errorCode(err);
    if (code === "EACCES" || code === "EPERM" || code === "EBUSY") return fail(403, "The item is locked or in use");
    if (code === "ENOTEMPTY") return fail(409, "The folder could not be removed because it is not empty");
    return fail(500, `Could not delete: ${code || "unknown error"}`);
  }
  return { ok: true, path: rel };
}

// ── content search ────────────────────────────────────────────────────────

export interface SearchOptions {
  caseSensitive?: boolean;
  regex?: boolean;
  limit?: number;
}

export async function searchWorkspace(
  root0: string,
  query: string,
  opts: SearchOptions = {},
): Promise<FsResult<FsSearchResponse>> {
  const root = path.resolve(root0);
  const q = typeof query === "string" ? query.trim() : "";
  if (!q) return fail(400, "Search text is required");
  if (q.length > 200) return fail(400, "Search text is too long");
  const limit = Math.max(1, Math.min(opts.limit ?? SEARCH_RESULT_LIMIT, SEARCH_RESULT_LIMIT));

  let test: (line: string) => number;
  if (opts.regex) {
    let re: RegExp;
    try {
      re = new RegExp(q, opts.caseSensitive ? "" : "i");
    } catch {
      return fail(400, "Invalid regular expression");
    }
    test = (line) => {
      const m = re.exec(line);
      return m ? m.index : -1;
    };
  } else {
    const needle = opts.caseSensitive ? q : q.toLowerCase();
    test = (line) => (opts.caseSensitive ? line.indexOf(needle) : line.toLowerCase().indexOf(needle));
  }

  const { paths } = await walkFiles(root);
  const hits: FsSearchHit[] = [];
  let scanned = 0;
  let truncated = false;

  const CONCURRENCY = 8;
  let cursor = 0;
  let stop = false;
  async function worker(): Promise<void> {
    while (!stop) {
      const idx = cursor++;
      if (idx >= paths.length) return;
      const rel = paths[idx];
      if (scanned >= SEARCH_SCAN_LIMIT) {
        truncated = true;
        return;
      }
      const abs = path.join(root, rel);
      let st: Stats | null = null;
      try {
        st = await stat(abs);
      } catch {
        continue;
      }
      if (!st.isFile() || st.size === 0 || st.size > SEARCH_FILE_BYTES) continue;
      scanned++;
      let buf: Buffer;
      try {
        buf = await readFile(abs);
      } catch {
        continue;
      }
      if (isBinary(buf)) continue;
      const lines = buf.toString("utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const at = test(line);
        if (at < 0) continue;
        hits.push({
          path: rel,
          line: i + 1,
          column: at + 1,
          preview: line.trim().slice(0, SEARCH_LINE_PREVIEW),
        });
        if (hits.length >= limit) {
          truncated = true;
          stop = true;
          return;
        }
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  if (cursor < paths.length && hits.length < limit) truncated = true;
  return { ok: true, query: q, hits, files: scanned, truncated };
}

/** Export for tests: the basename helper is used by the smoke suite. */
export { nameOf as fsBaseName };
