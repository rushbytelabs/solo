/**
 * SOLO infra — small shared primitives (no workspace knowledge).
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, chmod } from "node:fs/promises";
import path from "node:path";
import type { InfraFail } from "../../shared/infra.ts";

let seq = 0;

/** Short, sortable, process-unique id. */
export function newId(prefix: string): string {
  seq = (seq + 1) % 0xffffff;
  return `${prefix}_${Date.now().toString(36)}_${seq.toString(36)}${randomBytes(2).toString("hex")}`;
}

export function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function fail(status: number, error: string, extra: Partial<InfraFail> = {}): InfraFail {
  return { ok: false, status, error, ...extra };
}

export function isFail(v: unknown): v is InfraFail {
  return typeof v === "object" && v !== null && (v as { ok?: unknown }).ok === false;
}

export function errorCode(err: unknown): string {
  return String((err as NodeJS.ErrnoException)?.code ?? "");
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function clamp(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

/** Normalise a workspace-relative path to POSIX, rejecting traversal / absolute paths. */
export function normalizeRelPath(raw: string): string | null {
  if (typeof raw !== "string" || raw.includes("\0")) return null;
  const p = raw.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (p === "") return "";
  if (p.startsWith("/") || /^[A-Za-z]:/.test(p)) return null;
  const segs = p.split("/");
  if (segs.some((s) => s === "" || s === "." || s === "..")) return null;
  return segs.join("/");
}

export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Serialise async work: each `run` waits for the previous one. */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}

export function withTimeout<T>(promise: Promise<T>, ms: number, label = "operation"): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    timer.unref?.();
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

// ── simple bounded LRU ─────────────────────────────────────────────────────

export class LruCache<K, V> {
  private map = new Map<K, { value: V; bytes: number }>();
  private used = 0;

  constructor(
    private readonly maxBytes: number,
    private readonly weight: (value: V) => number = () => 1,
  ) {}

  get(key: K): V | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.value;
  }

  set(key: K, value: V): void {
    const w = this.weight(value);
    const prev = this.map.get(key);
    if (prev) {
      this.used -= prev.bytes;
      this.map.delete(key);
    }
    if (w > this.maxBytes) return;
    this.map.set(key, { value, bytes: w });
    this.used += w;
    while (this.used > this.maxBytes) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      const entry = this.map.get(oldest)!;
      this.used -= entry.bytes;
      this.map.delete(oldest);
    }
  }

  delete(key: K): void {
    const prev = this.map.get(key);
    if (!prev) return;
    this.used -= prev.bytes;
    this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
    this.used = 0;
  }

  get size(): number {
    return this.map.size;
  }
}

// ── filesystem helpers ─────────────────────────────────────────────────────

/**
 * Atomic file write: temp file in the destination directory → fsync → rename.
 * Preserves the existing file mode when present. Cleans the temp file on failure.
 */
export async function atomicWriteFile(
  absPath: string,
  data: Buffer | string,
  opts: { mode?: number; mkdirs?: boolean; fsync?: boolean } = {},
): Promise<void> {
  const dir = path.dirname(absPath);
  if (opts.mkdirs !== false) await mkdir(dir, { recursive: true });
  let mode = opts.mode;
  if (mode === undefined) {
    try {
      const st = await stat(absPath);
      if (st.isFile()) mode = st.mode;
    } catch {
      /* new file */
    }
  }
  const tmp = path.join(dir, `.${path.basename(absPath)}.${process.pid}.${randomBytes(4).toString("hex")}.solo-tmp`);
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(tmp, "wx", mode ?? 0o644);
    await handle.writeFile(buf);
    // fsync is the expensive part on Windows; immutable CAS objects and other
    // crash-tolerant callers pass `fsync: false` (atomic rename still guarantees
    // readers never see a partial file, and manifests are written last).
    if (opts.fsync !== false) await handle.sync().catch(() => {});
    await handle.close();
    handle = null;
    if (mode !== undefined) await chmod(tmp, mode).catch(() => {});
    // Windows can refuse the replace while another process holds the target briefly.
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await rename(tmp, absPath);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        const code = errorCode(err);
        if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") break;
        await sleep(25 * (attempt + 1));
      }
    }
    if (lastErr) throw lastErr;
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(tmp, { force: true }).catch(() => {});
  }
}

export async function readJsonFile<T>(file: string): Promise<T | null> {
  try {
    const text = await readFile(file, "utf8");
    // Windows editors routinely save JSON with a UTF-8 BOM; strip it so real
    // project manifests (package.json, tsconfig.json, ...) still parse.
    return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as T;
  } catch {
    return null;
  }
}

export interface AtomicWriteJsonOptions {
  /** Fsync before rename (default true). Large derived state/caches pass false. */
  fsync?: boolean;
  /** Single-line JSON — smaller and faster to write/parse for big manifests. */
  compact?: boolean;
}

export async function atomicWriteJson(file: string, value: unknown, opts: AtomicWriteJsonOptions = {}): Promise<void> {
  const text = opts.compact ? JSON.stringify(value) : JSON.stringify(value, null, 2) + "\n";
  await atomicWriteFile(file, text, { mkdirs: true, fsync: opts.fsync });
}

/** Does `child` equal `parent` or live inside it? Both should be absolute. */
export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Percent-decode a URL segment defensively. */
export function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * Run an async mapper with bounded concurrency, preserving input order in the
 * results. Used by snapshot/backup loops where per-file IO latency dominates.
 */
export async function mapPool<T, R>(items: readonly T[], concurrency: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const width = Math.max(1, Math.min(concurrency, items.length));
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: width }, () => worker()));
  return results;
}

/** Strip ANSI escape sequences from terminal / dev-server output. */
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g;
export function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, "");
}
