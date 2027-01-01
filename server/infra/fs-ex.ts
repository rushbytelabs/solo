/**
 * SOLO infra — enhanced filesystem engine.
 *
 * Sits beside `server/fsops.ts` (which stays the source of truth for the
 * editor's basic list/search/write/rename/delete) and adds the project
 * manager capabilities: metadata, preview classification, hidden/ignored
 * flags, recoverable trash, bulk multi-select operations (move / copy /
 * duplicate / delete), uploads, trash restore and permanent deletion with
 * explicit confirmation. Bulk destructive operations always take a pre-bulk
 * history snapshot and refuse to touch internal folders.
 */
import { cp, lstat, mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import type {
  FsBulkItemResult,
  FsBulkRequest,
  FsBulkResult,
  FsEnhancedEntry,
  FsListEnhancedResponse,
  FsMetadata,
  InfraFail,
  InfraResult,
  TrashEntry,
  WorkspaceSettings,
} from "../../shared/infra.ts";
import { buildRootMatcher, isInternalPath, type IgnoreMatcher } from "./ignore.ts";
import { extOf, isBinaryExt, type WorkspaceIndex } from "./index-engine.ts";
import { atomicWriteFile, clamp, errorCode, errorText, fail, isInside, newId, normalizeRelPath, readJsonFile, sleep, toPosix } from "./util.ts";

const MAX_LIST_ENTRIES = 5000;
const MAX_UPLOAD_BYTES = 40 * 1024 * 1024;
const MAX_DUPLICATE_DEPTH = 40;

const LANG_BY_EXT: Record<string, string> = {
  ts: "typescript", tsx: "typescriptreact", js: "javascript", jsx: "javascriptreact", mjs: "javascript", cjs: "javascript",
  py: "python", rs: "rust", c: "c", h: "c", cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", go: "go", java: "java",
  kt: "kotlin", cs: "csharp", rb: "ruby", php: "php", swift: "swift", dart: "dart", lua: "lua",
  html: "html", htm: "html", css: "css", scss: "scss", sass: "sass", less: "less",
  json: "json", jsonc: "jsonc", yaml: "yaml", yml: "yaml", toml: "toml", xml: "xml", md: "markdown", mdx: "mdx",
  sh: "shellscript", bash: "shellscript", zsh: "shellscript", ps1: "powershell", bat: "bat", cmd: "bat",
  sql: "sql", graphql: "graphql", gql: "graphql", vue: "vue", svelte: "svelte", astro: "astro", dockerfile: "dockerfile",
};

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp",
  ico: "image/x-icon", svg: "image/svg+xml", avif: "image/avif", tif: "image/tiff", tiff: "image/tiff",
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4", flac: "audio/flac", aac: "audio/aac",
  mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", avi: "video/x-msvideo", mkv: "video/x-matroska",
  pdf: "application/pdf", zip: "application/zip", gz: "application/gzip", tar: "application/x-tar",
  json: "application/json", xml: "application/xml", html: "text/html", htm: "text/html", css: "text/css",
  js: "text/javascript", mjs: "text/javascript", ts: "text/typescript", md: "text/markdown", yml: "text/yaml", yaml: "text/yaml",
  woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf",
  exe: "application/vnd.microsoft.portable-executable", dll: "application/vnd.microsoft.portable-executable",
  wasm: "application/wasm", sqlite: "application/vnd.sqlite3", db: "application/vnd.sqlite3",
};

const RESERVED_WIN = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export function previewKindFor(ext: string, isDir: boolean): FsMetadata["previewKind"] {
  if (isDir) return "directory";
  const e = ext.toLowerCase();
  if (["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg", "avif", "tif", "tiff"].includes(e)) return "image";
  if (["mp3", "wav", "ogg", "m4a", "flac", "aac", "opus"].includes(e)) return "audio";
  if (["mp4", "webm", "mov", "avi", "mkv", "m4v", "ogv"].includes(e)) return "video";
  if (e === "pdf") return "pdf";
  if (isBinaryExt(e)) return "binary";
  return "text";
}

function mimeForExt(ext: string): string {
  const e = ext.toLowerCase();
  if (MIME_BY_EXT[e]) return MIME_BY_EXT[e];
  if (isBinaryExt(e)) return "application/octet-stream";
  return "text/plain";
}

function sanitizeFileName(raw: string): string | null {
  let name = String(raw ?? "").replace(/\\/g, "/").split("/").pop() ?? "";
  // eslint-disable-next-line no-control-regex
  name = name.replace(/[\u0000-\u001f<>:"|?*]/g, "_").replace(/[. ]+$/g, "").trim();
  if (!name || name === "." || name === "..") return null;
  if (RESERVED_WIN.test(name)) name = `_${name}`;
  if (name.length > 200) {
    const ext = path.extname(name).slice(0, 20);
    name = name.slice(0, 200 - ext.length) + ext;
  }
  return name;
}

interface TrashMeta {
  id: string;
  workspaceId: string;
  originalPath: string;
  name: string;
  deletedAt: number;
  size: number;
  isDir: boolean;
  fileCount: number;
}

export interface FsServiceOptions {
  workspaceId: string;
  root: string;
  trashDir: string;
  index: WorkspaceIndex;
  getSettings: () => Pick<WorkspaceSettings, "hiddenFiles" | "exclude">;
  /** Pre-bulk history snapshot; returns the snapshot id. */
  preSnapshot?: (label: string, paths: string[]) => Promise<string | null>;
  /** Runtime hook after mutations (rescan index / refresh docs). */
  afterMutate?: (paths: string[], kind: "write" | "delete" | "move" | "copy") => Promise<void>;
  onTrashChange?: () => void;
}

export class FileSystemService {
  readonly workspaceId: string;
  readonly root: string;
  readonly trashDir: string;
  private readonly index: WorkspaceIndex;
  private readonly getSettings: FsServiceOptions["getSettings"];
  private readonly preSnapshot: NonNullable<FsServiceOptions["preSnapshot"]>;
  private readonly afterMutate: NonNullable<FsServiceOptions["afterMutate"]>;
  private readonly onTrashChange: NonNullable<FsServiceOptions["onTrashChange"]>;
  private matcher: { at: number; version: number; m: IgnoreMatcher } | null = null;

  constructor(opts: FsServiceOptions) {
    this.workspaceId = opts.workspaceId;
    this.root = path.resolve(opts.root);
    this.trashDir = path.resolve(opts.trashDir);
    this.index = opts.index;
    this.getSettings = opts.getSettings;
    this.preSnapshot = opts.preSnapshot ?? (async () => null);
    this.afterMutate = opts.afterMutate ?? (async () => {});
    this.onTrashChange = opts.onTrashChange ?? (() => {});
  }

  private abs(rel: string): string {
    return path.join(this.root, rel);
  }

  private async matcherNow(): Promise<IgnoreMatcher> {
    const version = this.index.status().version;
    if (this.matcher && this.matcher.version === version && Date.now() - this.matcher.at < 5000) return this.matcher.m;
    const m = await buildRootMatcher(this.root, this.getSettings().exclude);
    this.matcher = { at: Date.now(), version, m };
    return m;
  }

  private validate(raw: string, allowRoot = false): { ok: true; rel: string } | InfraFail {
    const rel = normalizeRelPath(raw);
    if (rel === null) return fail(400, `Invalid path: ${raw}`);
    if (rel === "" && !allowRoot) return fail(400, "Workspace root cannot be modified");
    if (rel !== "" && isInternalPath(rel)) return fail(403, "Protected internal path");
    return { ok: true, rel };
  }

  // ── listing / metadata ───────────────────────────────────────────────────

  async listEnhanced(rawDir: string): Promise<InfraListEnhanced | InfraFail> {
    const v = this.validate(rawDir, true);
    if (v.ok === false) return v;
    const relDir = v.rel;
    const absDir = this.abs(relDir);
    let dirents;
    try {
      dirents = await readdir(absDir, { withFileTypes: true });
    } catch (err) {
      if (errorCode(err) === "ENOENT") return fail(404, "Folder not found");
      if (errorCode(err) === "ENOTDIR") return fail(400, "Not a folder");
      return fail(500, errorText(err));
    }
    const showHidden = this.getSettings().hiddenFiles === true;
    const matcher = await this.matcherNow();
    const entries: FsEnhancedEntry[] = [];
    let truncated = false;
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dirents) {
      if (entries.length >= MAX_LIST_ENTRIES) {
        truncated = true;
        break;
      }
      if (isInternalPath(d.name)) continue;
      const hidden = d.name.startsWith(".");
      if (hidden && !showHidden) continue;
      const rel = relDir ? `${relDir}/${d.name}` : d.name;
      const dir = d.isDirectory();
      const entry: FsEnhancedEntry = { name: d.name, path: rel, dir, ext: dir ? "" : extOf(d.name), hidden, ignored: matcher.isIgnored(rel, dir) };
      if (!dir) {
        const indexed = this.index.getEntry(rel);
        if (indexed && !indexed.dir) {
          entry.size = indexed.size;
          entry.mtimeMs = indexed.mtimeMs;
        } else if (dirents.length <= 600) {
          try {
            const st = await lstat(path.join(absDir, d.name));
            if (st.isFile()) {
              entry.size = st.size;
              entry.mtimeMs = st.mtimeMs;
            }
          } catch {
            /* vanished between readdir and stat */
          }
        }
      } else {
        const indexed = this.index.getEntry(rel);
        if (indexed) entry.mtimeMs = indexed.mtimeMs;
      }
      entries.push(entry);
    }
    // Folders first, then name (case-insensitive), matching the original browser.
    entries.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    const parent = relDir === "" ? null : relDir.includes("/") ? relDir.slice(0, relDir.lastIndexOf("/")) : "";
    return { ok: true, path: relDir, parent, entries, truncated };
  }

  async metadata(rawPath: string): Promise<InfraMetadata | InfraFail> {
    const v = this.validate(rawPath, true);
    if (v.ok === false) return v;
    const rel = v.rel;
    const abs = rel === "" ? this.root : this.abs(rel);
    let lst;
    try {
      lst = await lstat(abs);
    } catch (err) {
      if (errorCode(err) === "ENOENT") return fail(404, "Path not found");
      return fail(500, errorText(err));
    }
    let isSymlink = lst.isSymbolicLink();
    let st = lst;
    if (isSymlink) {
      try {
        st = await stat(abs);
      } catch {
        /* broken link: report link stats */
        st = lst;
      }
    }
    const dir = st.isDirectory();
    const name = rel === "" ? path.basename(this.root) : rel.slice(rel.lastIndexOf("/") + 1);
    const ext = dir ? "" : extOf(name);
    const matcher = await this.matcherNow();
    const isBin = !dir && isBinaryExt(ext);
    return {
      ok: true,
      path: rel,
      name,
      dir,
      size: dir ? 0 : st.size,
      mtimeMs: st.mtimeMs,
      birthtimeMs: st.birthtimeMs,
      mode: st.mode,
      ext,
      isSymlink,
      hidden: name.startsWith("."),
      ignored: rel !== "" && matcher.isIgnored(rel, dir),
      mime: dir ? "inode/directory" : mimeForExt(ext),
      previewKind: previewKindFor(ext, dir),
      language: LANG_BY_EXT[ext] ?? null,
    };
  }

  // ── trash ────────────────────────────────────────────────────────────────

  private async safeNameIn(dir: string, name: string): Promise<string> {
    const ext = path.extname(name);
    const hasExt = ext !== "" && ext !== name;
    const stem = hasExt ? name.slice(0, -ext.length) : name;
    const suffix = hasExt ? ext : "";
    let candidate = name;
    let i = 2;
    while (true) {
      try {
        await lstat(path.join(dir, candidate));
      } catch {
        return candidate;
      }
      candidate = `${stem} (${i++})${suffix}`;
    }
  }

  /** Recursive copy that skips internal folders and respects .gitignore + depth limits. */
  private async copyTree(srcAbs: string, destAbs: string, matcher: IgnoreMatcher, depth: number): Promise<void> {
    await mkdir(destAbs, { recursive: true });
    const entries = await readdir(srcAbs, { withFileTypes: true });
    for (const d of entries) {
      const srcChild = path.join(srcAbs, d.name);
      const destChild = path.join(destAbs, d.name);
      const relChild = toPosix(path.relative(this.root, srcChild));
      if (isInternalPath(relChild)) continue;
      if (matcher.isIgnored(relChild, d.isDirectory())) continue;
      if (d.isSymbolicLink()) continue; // never follow links out of the workspace
      if (d.isDirectory()) {
        if (depth + 1 > MAX_DUPLICATE_DEPTH) throw new Error(`Folder nesting exceeds ${MAX_DUPLICATE_DEPTH} levels`);
        await this.copyTree(srcChild, destChild, matcher, depth + 1);
      } else if (d.isFile()) {
        await cp(srcChild, destChild, { force: false, errorOnExist: false });
      }
    }
  }

  private async uniqueChildPath(relDir: string, baseName: string): Promise<{ rel: string; abs: string }> {
    const absDir = relDir === "" ? this.root : this.abs(relDir);
    const name = await this.safeNameIn(absDir, baseName);
    return { rel: relDir ? `${relDir}/${name}` : name, abs: path.join(absDir, name) };
  }

  private async moveRename(from: string, to: string): Promise<void> {
    await mkdir(path.dirname(to), { recursive: true });
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await rename(from, to);
        return;
      } catch (err) {
        lastErr = err;
        const code = errorCode(err);
        if (code === "EXDEV") {
          await cp(from, to, { recursive: true, force: true, errorOnExist: false });
          await rm(from, { recursive: true, force: true });
          return;
        }
        if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") throw err;
        await sleep(25 * (attempt + 1));
      }
    }
    throw lastErr;
  }

  private subtreeStats(rel: string): { size: number; fileCount: number; isDir: boolean } {
    const direct = this.index.getEntry(rel);
    if (direct && !direct.dir) return { size: direct.size, fileCount: 1, isDir: false };
    let size = 0;
    let fileCount = 0;
    const prefix = `${rel}/`;
    for (const e of this.index.entriesSnapshot()) {
      if (e.dir || !e.path.startsWith(prefix)) continue;
      fileCount++;
      size += e.size;
    }
    return { size, fileCount: fileCount || (direct?.dir ? 0 : 0), isDir: direct ? direct.dir : true };
  }

  /** Move a file/folder into the trash. Returns the trash id. */
  async trashPath(rel: string): Promise<{ ok: true; trashId: string; entry: TrashEntry } | InfraFail> {
    const v = this.validate(rel);
    if (v.ok === false) return v;
    const abs = this.abs(rel);
    const lst = await lstat(abs).catch(() => null);
    if (!lst) return fail(404, "Path not found");
    await this.index.syncPending().catch(() => {});
    const stats = this.subtreeStats(rel);
    // Files that are not indexed (ignored extensions etc.) must still record
    // accurate metadata instead of defaulting to "directory".
    if (!lst.isDirectory()) {
      stats.isDir = false;
      stats.fileCount = 1;
      stats.size = lst.size;
    } else if (!this.index.getEntry(rel)) {
      stats.isDir = true;
    }
    const id = newId("trash");
    const entryDir = path.join(this.trashDir, id);
    const meta: TrashMeta = {
      id,
      workspaceId: this.workspaceId,
      originalPath: rel,
      name: rel.slice(rel.lastIndexOf("/") + 1),
      deletedAt: Date.now(),
      size: stats.size,
      isDir: stats.isDir,
      fileCount: stats.fileCount,
    };
    try {
      await mkdir(entryDir, { recursive: true });
      await this.moveRename(abs, path.join(entryDir, "content"));
      await atomicWriteFile(path.join(entryDir, "meta.json"), JSON.stringify(meta), { fsync: false });
    } catch (err) {
      return fail(500, `Could not move to trash: ${errorText(err)}`);
    }
    this.onTrashChange();
    return { ok: true, trashId: id, entry: meta };
  }

  async trashList(): Promise<TrashEntry[]> {
    const out: TrashEntry[] = [];
    let names: string[];
    try {
      names = await readdir(this.trashDir);
    } catch {
      return out;
    }
    for (const name of names) {
      const meta = await readJsonFile<TrashMeta>(path.join(this.trashDir, name, "meta.json"));
      if (!meta || meta.workspaceId !== this.workspaceId) continue;
      if (!(await lstat(path.join(this.trashDir, name, "content")).then(() => true, () => false))) continue;
      out.push({
        id: meta.id,
        workspaceId: meta.workspaceId,
        originalPath: meta.originalPath,
        name: meta.name,
        deletedAt: meta.deletedAt,
        size: meta.size,
        isDir: meta.isDir,
        fileCount: meta.fileCount,
      });
    }
    return out.sort((a, b) => b.deletedAt - a.deletedAt);
  }

  async restoreTrash(id: string): Promise<{ ok: true; restored: string } | InfraFail> {
    if (!/^trash_[A-Za-z0-9_]+$/.test(id)) return fail(400, "Invalid trash id");
    const entryDir = path.join(this.trashDir, id);
    const meta = await readJsonFile<TrashMeta>(path.join(entryDir, "meta.json"));
    if (!meta || meta.workspaceId !== this.workspaceId) return fail(404, "Trash entry not found");
    const content = path.join(entryDir, "content");
    if (!(await lstat(content).then(() => true, () => false))) return fail(404, "Trash content is missing");
    const targetRel = normalizeRelPath(meta.originalPath);
    if (!targetRel || isInternalPath(targetRel) || !isInside(this.root, path.join(this.root, targetRel))) {
      return fail(400, "Trash entry points outside the workspace");
    }
    // Never silently overwrite: restore beside the original with a suffix.
    const parentRel = targetRel.includes("/") ? targetRel.slice(0, targetRel.lastIndexOf("/")) : "";
    const base = targetRel.slice(targetRel.lastIndexOf("/") + 1);
    const parentAbs = parentRel ? this.abs(parentRel) : this.root;
    await mkdir(parentAbs, { recursive: true });
    let finalName = base;
    let n = 1;
    while (await lstat(path.join(parentAbs, finalName)).then(() => true, () => false)) {
      const ext = path.extname(base);
      const stem = ext ? base.slice(0, -ext.length) : base;
      finalName = `${stem} (restored${n > 1 ? ` ${n}` : ""})${ext}`;
      n++;
    }
    const finalRel = parentRel ? `${parentRel}/${finalName}` : finalName;
    try {
      await this.moveRename(content, path.join(parentAbs, finalName));
    } catch (err) {
      return fail(500, `Could not restore from trash: ${errorText(err)}`);
    }
    await rm(entryDir, { recursive: true, force: true }).catch(() => {});
    await this.afterMutate([finalRel], "write");
    this.onTrashChange();
    return { ok: true, restored: finalRel };
  }

  /** Permanently delete one trash entry (frees the recoverable copy). */
  async purgeTrash(id: string): Promise<{ ok: true } | InfraFail> {
    if (!/^trash_[A-Za-z0-9_]+$/.test(id)) return fail(400, "Invalid trash id");
    const entryDir = path.join(this.trashDir, id);
    const meta = await readJsonFile<TrashMeta>(path.join(entryDir, "meta.json"));
    if (!meta || meta.workspaceId !== this.workspaceId) return fail(404, "Trash entry not found");
    await rm(entryDir, { recursive: true, force: true });
    this.onTrashChange();
    return { ok: true };
  }

  async emptyTrash(): Promise<{ ok: true; removed: number }> {
    const entries = await this.trashList();
    for (const e of entries) await rm(path.join(this.trashDir, e.id), { recursive: true, force: true }).catch(() => {});
    this.onTrashChange();
    return { ok: true, removed: entries.length };
  }

  // ── bulk operations ──────────────────────────────────────────────────────

  async bulk(req: FsBulkRequest): Promise<InfraBulkOutcome> {
    if (!req || typeof req !== "object") return fail(400, "Invalid bulk request");
    const op = req.op;
    if (op !== "delete" && op !== "move" && op !== "copy" && op !== "duplicate") return fail(400, "Unknown bulk operation");
    if (!Array.isArray(req.paths) || req.paths.length === 0) return fail(400, "No paths selected");
    if (req.paths.length > 500) return fail(400, "Too many paths in one bulk operation (max 500)");
    if (op === "delete" && req.permanent === true && req.confirm !== true) {
      return fail(400, "Permanent deletion requires explicit confirmation (confirm: true)");
    }

    // Normalise, validate, dedupe and drop paths nested inside another selected path.
    const clean: string[] = [];
    for (const raw of req.paths) {
      const v = this.validate(raw);
      if (v.ok === false) return v;
      if (!clean.includes(v.rel)) clean.push(v.rel);
    }
    clean.sort();
    const selected = clean.filter((p, i) => i === 0 || !clean.some((other, j) => j !== i && p.startsWith(`${other}/`)));

    let destination = "";
    if (op === "move" || op === "copy") {
      const dv = this.validate(req.destination ?? "", true);
      if (dv.ok === false) return fail(400, "Destination folder is invalid");
      destination = dv.rel;
      const dst = destination ? this.abs(destination) : this.root;
      const st = await stat(dst).catch(() => null);
      if (!st || !st.isDirectory()) return fail(404, "Destination folder does not exist");
      if (destination !== "" && isInternalPath(destination)) return fail(403, "Protected destination");
    }

    await this.index.syncPending().catch(() => {});
    let preSnapshotId: string | null = null;
    if (op === "delete" || (op === "move" && req.paths.length > 0)) {
      try {
        preSnapshotId = await this.preSnapshot(
          op === "delete" ? (req.permanent ? "Before permanent delete" : "Before delete") : "Before move",
          selected,
        );
      } catch {
        if (req.permanent === true) return fail(500, "Could not create a safety snapshot; permanent deletion aborted");
      }
    }

    const succeeded: FsBulkItemResult[] = [];
    const failed: Array<{ path: string; error: string }> = [];
    const touched: string[] = [];
    const matcher = await this.matcherNow();

    for (const rel of selected) {
      try {
        const abs = this.abs(rel);
        const lst = await lstat(abs).catch(() => null);
        if (!lst) {
          failed.push({ path: rel, error: "Not found" });
          continue;
        }
        if (op === "delete") {
          if (req.permanent === true) {
            await rm(abs, { recursive: true, force: true });
            succeeded.push({ from: rel, action: "deleted" });
            touched.push(rel);
          } else {
            const trashed = await this.trashPath(rel);
            if (trashed.ok === false) {
              failed.push({ path: rel, error: trashed.error });
              continue;
            }
            succeeded.push({ from: rel, to: `trash:${trashed.trashId}`, trashId: trashed.trashId, action: "trashed" });
            touched.push(rel);
          }
          continue;
        }
        if (op === "move") {
          const base = rel.slice(rel.lastIndexOf("/") + 1);
          const destRel = destination ? `${destination}/${base}` : base;
          if (destRel === rel) {
            failed.push({ path: rel, error: "Already in that folder" });
            continue;
          }
          if (destination === rel || destination.startsWith(`${rel}/`)) {
            failed.push({ path: rel, error: "Cannot move a folder into itself" });
            continue;
          }
          const destAbs = this.abs(destRel);
          const existing = await lstat(destAbs).catch(() => null);
          if (existing) {
            if (req.overwrite !== true) {
              failed.push({ path: rel, error: "Destination already exists" });
              continue;
            }
            // Overwrite is recoverable: the replaced target goes to trash first.
            const trashed = await this.trashPath(destRel);
            if (trashed.ok === false) {
              failed.push({ path: rel, error: `Could not replace destination: ${trashed.error}` });
              continue;
            }
          }
          await this.moveRename(abs, destAbs);
          succeeded.push({ from: rel, to: destRel, action: "moved" });
          touched.push(rel, destRel);
          continue;
        }
        // copy / duplicate
        let destRel: string;
        if (op === "duplicate") {
          const parentRel = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
          const base = rel.slice(rel.lastIndexOf("/") + 1);
          const ext = lst.isDirectory() ? "" : path.extname(base);
          const stem = ext ? base.slice(0, -ext.length) : base;
          let name = `${stem} (copy)${ext}`;
          let absCandidate = parentRel ? this.abs(`${parentRel}/${name}`) : path.join(this.root, name);
          let n = 2;
          while (await lstat(absCandidate).then(() => true, () => false)) {
            name = `${stem} (copy ${n++})${ext}`;
            absCandidate = parentRel ? this.abs(`${parentRel}/${name}`) : path.join(this.root, name);
          }
          destRel = parentRel ? `${parentRel}/${name}` : name;
        } else {
          const base = rel.slice(rel.lastIndexOf("/") + 1);
          destRel = destination ? `${destination}/${base}` : base;
          if (destRel === rel) {
            failed.push({ path: rel, error: "Source and destination are the same" });
            continue;
          }
          if (destination === rel || destination.startsWith(`${rel}/`)) {
            failed.push({ path: rel, error: "Cannot copy a folder into itself" });
            continue;
          }
          const destAbs = this.abs(destRel);
          const existing = await lstat(destAbs).catch(() => null);
          if (existing) {
            if (req.overwrite !== true) {
              failed.push({ path: rel, error: "Destination already exists" });
              continue;
            }
            const trashed = await this.trashPath(destRel);
            if (trashed.ok === false) {
              failed.push({ path: rel, error: `Could not replace destination: ${trashed.error}` });
              continue;
            }
          }
        }
        const destAbs = this.abs(destRel);
        await mkdir(path.dirname(destAbs), { recursive: true });
        if (lst.isDirectory()) {
          await this.copyTree(abs, destAbs, matcher, 0);
        } else {
          await cp(abs, destAbs, { force: false, errorOnExist: false });
        }
        succeeded.push({ from: rel, to: destRel, action: op === "copy" ? "copied" : "duplicated" });
        touched.push(destRel);
      } catch (err) {
        failed.push({ path: rel, error: errorText(err) });
      }
    }

    if (touched.length > 0) {
      await this.afterMutate(touched, op === "delete" ? "delete" : op === "move" ? "move" : "copy").catch(() => {});
    }
    return { ok: true, op, succeeded, failed, preSnapshotId };
  }

  // ── upload ───────────────────────────────────────────────────────────────

  async upload(
    rawDir: string,
    files: Array<{ name: string; base64: string; overwrite?: boolean }>,
  ): Promise<{ ok: true; written: Array<{ path: string; size: number }>; failed: Array<{ name: string; error: string }> } | InfraFail> {
    const v = this.validate(rawDir, true);
    if (v.ok === false) return v;
    const dirRel = v.rel;
    const dirAbs = dirRel ? this.abs(dirRel) : this.root;
    const st = await stat(dirAbs).catch(() => null);
    if (!st || !st.isDirectory()) return fail(404, "Upload destination folder does not exist");
    if (!Array.isArray(files) || files.length === 0) return fail(400, "No files provided");
    if (files.length > 200) return fail(400, "Too many files in one upload (max 200)");
    const written: Array<{ path: string; size: number }> = [];
    const failed: Array<{ name: string; error: string }> = [];
    let total = 0;
    for (const f of files) {
      const name = sanitizeFileName(f?.name ?? "");
      if (!name) {
        failed.push({ name: String(f?.name ?? "?"), error: "Invalid file name" });
        continue;
      }
      if (typeof f.base64 !== "string") {
        failed.push({ name, error: "Missing file data" });
        continue;
      }
      const estBytes = Math.floor((f.base64.length * 3) / 4);
      if (estBytes > MAX_UPLOAD_BYTES) {
        failed.push({ name, error: "File exceeds the 40 MB upload limit" });
        continue;
      }
      total += estBytes;
      if (total > MAX_UPLOAD_BYTES * 2) {
        failed.push({ name, error: "Upload batch exceeds the size limit" });
        continue;
      }
      try {
        const buf = Buffer.from(f.base64, "base64");
        const targetRel = dirRel ? `${dirRel}/${name}` : name;
        const targetAbs = this.abs(targetRel);
        const existing = await lstat(targetAbs).catch(() => null);
        if (existing) {
          if (f.overwrite === true) {
            const trashed = await this.trashPath(targetRel);
            if (trashed.ok === false) {
              failed.push({ name, error: `Could not replace existing file: ${trashed.error}` });
              continue;
            }
          } else {
            // Auto-rename so an upload never destroys an existing file.
            const free = await this.uniqueChildPath(dirRel, name);
            const renamedAbs = free.abs;
            await atomicWriteFile(renamedAbs, buf, { mkdirs: false, fsync: false });
            written.push({ path: free.rel, size: buf.length });
            continue;
          }
        }
        await atomicWriteFile(targetAbs, buf, { mkdirs: false, fsync: false });
        written.push({ path: targetRel, size: buf.length });
      } catch (err) {
        failed.push({ name, error: errorText(err) });
      }
    }
    if (written.length > 0) await this.afterMutate(written.map((w) => w.path), "write").catch(() => {});
    return { ok: true, written, failed };
  }
}

type InfraListEnhanced = FsListEnhancedResponse & { ok: true };
type InfraMetadata = FsMetadata & { ok: true };
type InfraBulkOutcome = (FsBulkResult & { ok: true }) | InfraFail;

export type { InfraListEnhanced, InfraMetadata, InfraBulkOutcome };
export { clamp, readFile, MAX_DUPLICATE_DEPTH };
