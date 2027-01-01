/**
 * SOLO infra — editor document service.
 *
 * Owns one authoritative in-memory buffer per open file: unsaved-change
 * tracking, monotonically increasing buffer/disk revisions, atomic saves,
 * encoding/BOM/EOL preservation, large-file + binary guards, external change
 * detection and concurrent-modification (409) protection.
 */
import { isUtf8 } from "node:buffer";
import type { Stats } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type {
  DocumentEvent,
  DocumentEventType,
  DocumentSaveResult,
  DocumentState,
  InfraFail,
  SaveDocumentRequest,
  TextEncoding,
} from "../../shared/infra.ts";
import { isInternalPath } from "./ignore.ts";
import { looksBinary } from "./index-engine.ts";
import { atomicWriteFile, errorCode, fail, newId, normalizeRelPath, sha256 } from "./util.ts";

/** Files above this size open in read-only head-slice mode. */
export const DOC_FULL_LIMIT = 2 * 1024 * 1024;
/** Bytes of a large file exposed in the read-only preview. */
export const DOC_SLICE_BYTES = 256 * 1024;
/** Upper bound for an editable buffer. */
export const MAX_EDIT_BYTES = 4 * 1024 * 1024;

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const UTF16LE_BOM = Buffer.from([0xff, 0xfe]);
const UTF16BE_BOM = Buffer.from([0xfe, 0xff]);

export function eolOf(text: string): "lf" | "crlf" {
  let crlf = 0;
  let lf = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      if (i > 0 && text.charCodeAt(i - 1) === 13) crlf++;
      else lf++;
    }
  }
  return crlf > 0 && crlf >= lf ? "crlf" : "lf";
}

function utf16beToLe(buf: Buffer): Buffer {
  const len = buf.length & ~1;
  const out = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 2) {
    out[i] = buf[i + 1];
    out[i + 1] = buf[i];
  }
  return out;
}

function leToUtf16be(buf: Buffer): Buffer {
  const len = buf.length & ~1;
  const out = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 2) {
    out[i] = buf[i + 1];
    out[i + 1] = buf[i];
  }
  return out;
}

export interface DecodedText {
  text: string;
  encoding: TextEncoding;
  eol: "lf" | "crlf";
  binary: boolean;
}

export function decodeBuffer(buf: Buffer): DecodedText {
  let encoding: TextEncoding = "utf8";
  let body = buf;
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    encoding = "utf8-bom";
    body = buf.subarray(3);
  } else if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    encoding = "utf16le";
    body = buf.subarray(2);
  } else if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    encoding = "utf16be";
    body = utf16beToLe(buf.subarray(2));
  }
  if (encoding === "utf8" || encoding === "utf8-bom") {
    if (looksBinary(body)) return { text: "", encoding, eol: "lf", binary: true };
    if (!isUtf8(body)) {
      encoding = "latin1";
      const raw = body.toString("latin1");
      return { text: normalizeEol(raw), encoding, eol: eolOf(raw), binary: false };
    }
    const raw = body.toString("utf8");
    return { text: normalizeEol(raw), encoding, eol: eolOf(raw), binary: false };
  }
  const raw = body.toString("utf16le");
  return { text: normalizeEol(raw), encoding, eol: eolOf(raw), binary: false };
}

/** Buffers are edited with LF line endings; CRLF is restored on save. */
export function normalizeEol(text: string): string {
  return text.includes("\r\n") ? text.replace(/\r\n/g, "\n") : text;
}

export function applyEol(text: string, eol: "lf" | "crlf"): string {
  if (eol !== "crlf") return text;
  return text.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n");
}

export function encodeText(text: string, encoding: TextEncoding, eol: "lf" | "crlf" = "lf"): Buffer {
  text = applyEol(text, eol);
  const body = Buffer.from(text, "utf8");
  switch (encoding) {
    case "utf8-bom":
      return Buffer.concat([UTF8_BOM, body]);
    case "utf16le":
      return Buffer.concat([UTF16LE_BOM, Buffer.from(text, "utf16le")]);
    case "utf16be":
      return Buffer.concat([UTF16BE_BOM, leToUtf16be(Buffer.from(text, "utf16le"))]);
    case "latin1":
      return Buffer.from(text, "latin1");
    default:
      return body;
  }
}

interface DocRecord {
  state: DocumentState;
  /** sha256 of the last known disk content (the "clean" baseline). */
  savedHash: string;
  diskMtimeMs: number;
  diskSize: number;
  /** Bytes of the clean baseline at the last save/reload. */
  savedBytes: number;
}

export interface DocumentServiceOptions {
  workspaceId: string;
  root: string;
  onEvent?: (event: DocumentEvent) => void;
  /** Called after a successful disk write. */
  onSaved?: (rel: string, doc: DocumentState) => void;
  /** When true, saves are refused (e.g. during a workspace restore). */
  isLocked?: () => boolean;
}

export type SaveOutcome = DocumentSaveResult | InfraFail;

export class DocumentService {
  private docs = new Map<string, DocRecord>();
  private byPath = new Map<string, DocRecord>();
  private readonly workspaceId: string;
  private readonly root: string;
  private readonly onEvent: (event: DocumentEvent) => void;
  private readonly onSaved: (rel: string, doc: DocumentState) => void;
  private readonly isLocked: () => boolean;

  constructor(opts: DocumentServiceOptions) {
    this.workspaceId = opts.workspaceId;
    this.root = path.resolve(opts.root);
    this.onEvent = opts.onEvent ?? (() => {});
    this.onSaved = opts.onSaved ?? (() => {});
    this.isLocked = opts.isLocked ?? (() => false);
  }

  private abs(rel: string): string {
    return path.join(this.root, rel);
  }

  private emit(type: DocumentEventType, rec: DocRecord): void {
    try {
      this.onEvent({ type, at: Date.now(), document: { ...rec.state } });
    } catch (err) {
      console.error("[solo] document event handler failed", err);
    }
  }

  private makeState(
    rel: string,
    decoded: { encoding: TextEncoding; eol: "lf" | "crlf"; binary: boolean },
    size: number,
    mtimeMs: number,
    content: string,
    large: boolean,
    truncated: boolean,
  ): DocumentState {
    const now = Date.now();
    const contentHash = sha256(content);
    return {
      id: `${this.workspaceId}:${rel}`,
      workspaceId: this.workspaceId,
      path: rel,
      version: 1,
      revision: 1,
      content,
      dirty: false,
      size,
      mtimeMs,
      contentHash,
      encoding: decoded.encoding,
      eol: decoded.eol,
      binary: decoded.binary,
      large,
      truncated,
      readonly: decoded.binary || large || truncated,
      externalChange: false,
      conflict: false,
      openAt: now,
      changedAt: now,
    };
  }

  // ── open / read ──────────────────────────────────────────────────────────

  async open(rawPath: string): Promise<{ ok: true; document: DocumentState; created: boolean } | InfraFail> {
    const rel = normalizeRelPath(rawPath);
    if (!rel) return fail(400, "Invalid file path");
    if (isInternalPath(rel)) return fail(403, "Protected internal path");
    const id = `${this.workspaceId}:${rel}`;
    const existing = this.docs.get(id);
    if (existing) {
      return { ok: true, document: { ...existing.state }, created: false };
    }
    const abs = this.abs(rel);
    let st: Stats;
    try {
      st = await stat(abs);
    } catch (err) {
      if (errorCode(err) === "ENOENT") return fail(404, "File not found");
      return fail(500, `Cannot read file: ${String(err)}`);
    }
    if (st.isDirectory()) return fail(400, "Path is a directory");
    if (!st.isFile()) return fail(400, "Not a regular file");

    const large = st.size > DOC_FULL_LIMIT;
    let buf: Buffer;
    let truncated = false;
    if (large) {
      const fh = await open(abs, "r");
      try {
        const head = Buffer.allocUnsafe(DOC_SLICE_BYTES);
        const { bytesRead } = await fh.read(head, 0, DOC_SLICE_BYTES, 0);
        buf = head.subarray(0, bytesRead);
      } finally {
        await fh.close();
      }
      truncated = true;
    } else {
      buf = await readFile(abs);
    }
    const decoded = decodeBuffer(buf);
    const content = decoded.binary ? "" : decoded.text;
    const state = this.makeState(rel, decoded, st.size, st.mtimeMs, content, large, truncated);
    const rec: DocRecord = {
      state,
      savedHash: state.contentHash,
      diskMtimeMs: st.mtimeMs,
      diskSize: st.size,
      savedBytes: content.length,
    };
    this.docs.set(state.id, rec);
    this.byPath.set(rel, rec);
    this.emit("opened", rec);
    return { ok: true, document: { ...state }, created: true };
  }

  list(): DocumentState[] {
    return [...this.docs.values()].map((r) => ({ ...r.state }));
  }

  get(docId: string): DocumentState | null {
    const rec = this.docs.get(docId);
    return rec ? { ...rec.state } : null;
  }

  get dirtyCount(): number {
    let n = 0;
    for (const r of this.docs.values()) if (r.state.dirty) n++;
    return n;
  }

  // ── edit ─────────────────────────────────────────────────────────────────

  edit(
    docId: string,
    content: string,
    opts: { expectedVersion?: number } = {},
  ): { ok: true; document: DocumentState } | InfraFail {
    const rec = this.docs.get(docId);
    if (!rec) return fail(404, "Document is not open");
    if (typeof content !== "string") return fail(400, "content must be a string");
    if (rec.state.readonly) return fail(409, "Document is read-only (binary, large or truncated)", { code: "readonly" });
    if (Buffer.byteLength(content, "utf8") > MAX_EDIT_BYTES) return fail(413, "Document exceeds the editable size limit");
    if (opts.expectedVersion !== undefined && opts.expectedVersion !== rec.state.version) {
      return fail(409, "Document changed in another edit", { conflict: true, code: "version" });
    }
    const s = rec.state;
    const hash = sha256(content);
    if (content !== s.content) {
      s.content = content;
      s.contentHash = hash;
      s.version++;
      s.changedAt = Date.now();
      s.dirty = hash !== rec.savedHash;
      this.emit("changed", rec);
    }
    return { ok: true, document: { ...s } };
  }

  // ── save ─────────────────────────────────────────────────────────────────

  async save(docId: string, req: Partial<SaveDocumentRequest> = {}): Promise<SaveOutcome> {
    const rec = this.docs.get(docId);
    if (!rec) return fail(404, "Document is not open");
    const s = rec.state;
    if (typeof req.content === "string" && req.content !== s.content) {
      const edited = this.edit(docId, req.content, { expectedVersion: req.expectedVersion });
      if (edited.ok === false) return edited;
    } else if (req.expectedVersion !== undefined && req.expectedVersion !== s.version) {
      return fail(409, "Document changed in another edit", { conflict: true, code: "version" });
    }
    if (s.readonly) return fail(409, "Document is read-only and cannot be saved", { code: "readonly" });
    if (this.isLocked()) return fail(409, "Workspace is locked while a restore is running", { code: "locked" });
    const abs = this.abs(s.path);
    const force = req.force === true;

    // Fresh concurrent-modification guard against the real disk.
    let diskMtime = rec.diskMtimeMs;
    let diskSize = rec.diskSize;
    let st: Stats | null = null;
    try {
      st = await stat(abs);
    } catch (err) {
      if (errorCode(err) !== "ENOENT") return fail(500, "Cannot stat file before saving");
    }
    if (st && st.isFile()) {
      diskMtime = st.mtimeMs;
      diskSize = st.size;
      if (diskMtime !== rec.diskMtimeMs || diskSize !== rec.diskSize) {
        let diskHash: string | null = null;
        try {
          const buf = await readFile(abs);
          const decoded = decodeBuffer(buf);
          diskHash = sha256(decoded.binary ? "" : decoded.text);
        } catch {
          /* unreadable disk state: treat as changed */
        }
        if (diskHash !== rec.savedHash) {
          s.externalChange = true;
          if (!force) {
            s.conflict = true;
            this.emit("conflict", rec);
            const f = fail(409, "File changed on disk since it was opened. Reload or force-save.", { conflict: true, code: "external" });
            return Object.assign(f, { document: { ...s } });
          }
        }
      }
    }

    if (!s.dirty && !force) {
      // Nothing to write — keep the disk baseline in sync (mtime-only changes).
      rec.diskMtimeMs = diskMtime;
      rec.diskSize = diskSize;
      s.mtimeMs = diskMtime;
      s.size = diskSize;
      return { ok: true, document: { ...s }, savedAt: Date.now(), bytesWritten: 0 };
    }

    const buf = encodeText(s.content, s.encoding, s.eol);
    try {
      const existingMode = st ? st.mode : undefined;
      // Atomic temp→rename guards against torn files; skip the power-loss
      // fsync (50ms+ per save on Windows) for editor writes.
      await atomicWriteFile(abs, buf, { mode: existingMode, mkdirs: false, fsync: false });
    } catch (err) {
      if (errorCode(err) === "ENOENT") {
        try {
          await atomicWriteFile(abs, buf, { mkdirs: true, fsync: false });
        } catch (err2) {
          return fail(500, `Save failed: ${err2 instanceof Error ? err2.message : String(err2)}`);
        }
      } else {
        return fail(500, `Save failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const after = await stat(abs).catch(() => null);
    const savedAt = Date.now();
    rec.savedHash = s.contentHash;
    rec.savedBytes = s.content.length;
    rec.diskMtimeMs = after?.mtimeMs ?? Date.now();
    rec.diskSize = after?.size ?? buf.length;
    s.mtimeMs = rec.diskMtimeMs;
    s.size = rec.diskSize;
    s.dirty = false;
    s.conflict = false;
    s.externalChange = false;
    s.revision++;
    s.changedAt = savedAt;
    const snapshot = { ...s };
    this.emit("saved", rec);
    try {
      this.onSaved(s.path, snapshot);
    } catch {
      /* index refresh is best-effort */
    }
    return { ok: true, document: snapshot, savedAt, bytesWritten: buf.length };
  }

  /** Save every dirty, non-conflicting document (used on graceful shutdown). */
  async saveAllSafe(): Promise<{ saved: string[]; skipped: string[]; failed: Array<{ path: string; error: string }> }> {
    const saved: string[] = [];
    const skipped: string[] = [];
    const failed: Array<{ path: string; error: string }> = [];
    for (const rec of [...this.docs.values()]) {
      if (!rec.state.dirty) continue;
      if (rec.state.conflict || rec.state.readonly) {
        skipped.push(rec.state.path);
        continue;
      }
      const res = await this.save(rec.state.id, {});
      if (res.ok) saved.push(rec.state.path);
      else failed.push({ path: rec.state.path, error: res.error });
    }
    return { saved, skipped, failed };
  }

  // ── close / reload ───────────────────────────────────────────────────────

  close(docId: string): { ok: true; closed: boolean; discarded: boolean } | InfraFail {
    const rec = this.docs.get(docId);
    if (!rec) return fail(404, "Document is not open");
    const discarded = rec.state.dirty;
    this.docs.delete(docId);
    this.byPath.delete(rec.state.path);
    this.emit("closed", rec);
    return { ok: true, closed: true, discarded };
  }

  async reload(docId: string): Promise<{ ok: true; document: DocumentState } | InfraFail> {
    const rec = this.docs.get(docId);
    if (!rec) return fail(404, "Document is not open");
    await this.loadFromDisk(rec);
    return { ok: true, document: { ...rec.state } };
  }

  /** Re-read the disk content into the buffer, discarding local edits. */
  private async loadFromDisk(rec: DocRecord): Promise<boolean> {
    const s = rec.state;
    const abs = this.abs(s.path);
    let st: Stats;
    try {
      st = await stat(abs);
    } catch {
      return false;
    }
    if (!st.isFile()) return false;
    const large = st.size > DOC_FULL_LIMIT;
    let buf: Buffer;
    let truncated = false;
    if (large) {
      const fh = await open(abs, "r");
      try {
        const head = Buffer.allocUnsafe(DOC_SLICE_BYTES);
        const { bytesRead } = await fh.read(head, 0, DOC_SLICE_BYTES, 0);
        buf = head.subarray(0, bytesRead);
      } finally {
        await fh.close();
      }
      truncated = true;
    } else {
      try {
        buf = await readFile(abs);
      } catch {
        return false;
      }
    }
    const decoded = decodeBuffer(buf);
    const content = decoded.binary ? "" : decoded.text;
    const hash = sha256(content);
    s.content = content;
    s.contentHash = hash;
    s.encoding = decoded.encoding;
    s.eol = decoded.eol;
    s.binary = decoded.binary;
    s.large = large;
    s.truncated = truncated;
    s.readonly = decoded.binary || large || truncated;
    s.size = st.size;
    s.mtimeMs = st.mtimeMs;
    s.dirty = false;
    s.conflict = false;
    s.externalChange = false;
    s.version++;
    s.revision++;
    s.changedAt = Date.now();
    rec.savedHash = hash;
    rec.diskMtimeMs = st.mtimeMs;
    rec.diskSize = st.size;
    rec.savedBytes = content.length;
    return true;
  }

  // ── external change detection ────────────────────────────────────────────

  /** Feed index change events so open documents notice disk edits promptly. */
  async handleIndexChange(type: "reset" | "add" | "change" | "unlink" | "dir-add" | "dir-unlink", paths: string[]): Promise<void> {
    if (type === "reset") {
      for (const rec of [...this.docs.values()]) await this.checkExternal(rec);
      return;
    }
    if (type !== "change" && type !== "add" && type !== "unlink") return;
    for (const p of paths) {
      const rec = this.byPath.get(p);
      if (rec) await this.checkExternal(rec);
    }
  }

  private async checkExternal(rec: DocRecord): Promise<void> {
    const s = rec.state;
    const abs = this.abs(s.path);
    let st: Stats;
    try {
      st = await stat(abs);
    } catch {
      if (!s.externalChange) {
        s.externalChange = true;
        if (s.dirty) s.conflict = true;
        this.emit(s.conflict ? "conflict" : "external", rec);
      }
      return;
    }
    if (!st.isFile()) return;
    if (st.mtimeMs === rec.diskMtimeMs && st.size === rec.diskSize) return;
    if (st.size > DOC_FULL_LIMIT) {
      // Large file: cannot reload into buffer; flag and let the caller decide.
      s.externalChange = true;
      if (s.dirty) s.conflict = true;
      rec.diskMtimeMs = st.mtimeMs;
      rec.diskSize = st.size;
      this.emit(s.conflict ? "conflict" : "external", rec);
      return;
    }
    let buf: Buffer;
    try {
      buf = await readFile(abs);
    } catch {
      return;
    }
    const decoded = decodeBuffer(buf);
    const content = decoded.binary ? "" : decoded.text;
    const hash = sha256(content);
    if (hash === rec.savedHash) {
      // Touched, same content — just sync the baseline.
      rec.diskMtimeMs = st.mtimeMs;
      rec.diskSize = st.size;
      if (!s.dirty) {
        s.mtimeMs = st.mtimeMs;
        s.size = st.size;
      }
      return;
    }
    if (s.dirty) {
      if (!s.conflict) {
        s.conflict = true;
        s.externalChange = true;
        this.emit("conflict", rec);
      }
      return;
    }
    // Clean buffer: follow the disk.
    s.content = content;
    s.contentHash = hash;
    s.encoding = decoded.encoding;
    s.eol = decoded.eol;
    s.binary = decoded.binary;
    s.large = false;
    s.truncated = false;
    s.readonly = decoded.binary;
    s.size = st.size;
    s.mtimeMs = st.mtimeMs;
    s.dirty = false;
    s.conflict = false;
    s.externalChange = true;
    s.version++;
    s.revision++;
    s.changedAt = Date.now();
    rec.savedHash = hash;
    rec.diskMtimeMs = st.mtimeMs;
    rec.diskSize = st.size;
    rec.savedBytes = content.length;
    this.emit("external", rec);
  }

  /** Force re-sync of every open document (after watcher gaps). */
  async resyncAll(): Promise<void> {
    for (const rec of [...this.docs.values()]) await this.checkExternal(rec);
  }

  dispose(): void {
    this.docs.clear();
    this.byPath.clear();
  }
}

/** Helper for API clients: read a file through the document service (opens it). */
export async function readDocument(service: DocumentService, relPath: string): Promise<DocumentState | InfraFail> {
  const res = await service.open(relPath);
  return res.ok === false ? res : res.document;
}

export function docIdFor(workspaceId: string, rel: string): string {
  return `${workspaceId}:${rel}`;
}

export { newId as newDocumentId };
