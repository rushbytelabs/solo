/**
 * SOLO infra — content-addressed object store (sha256).
 *
 * Used by the history/snapshot engine and by backups for incremental storage:
 * an object is written once and shared by every snapshot/backup that
 * references the same bytes. Layout: `<root>/<aa>/<hash>`.
 */
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { errorCode, mapPool, sha256 } from "./util.ts";

const HASH_RE = /^[0-9a-f]{64}$/;
let tmpSeq = 0;

export function isObjectHash(hash: unknown): hash is string {
  return typeof hash === "string" && HASH_RE.test(hash);
}

export class ContentStore {
  /** Buckets already known to exist (skips a mkdir per object write). */
  private readyBuckets = new Set<string>();
  /**
   * Objects confirmed present in this process. Entries are immutable, so an
   * existence check only needs to hit the filesystem once; removals and
   * verify() evict. Keeps snapshot/backup scans off thousands of stats.
   */
  private present = new Set<string>();

  constructor(readonly dir: string) {}

  pathFor(hash: string): string {
    // `..` buckets from hostile hashes must never resolve outside the store.
    const bucket = HASH_RE.test(hash) ? hash.slice(0, 2) : "__invalid__";
    return path.join(this.dir, bucket, HASH_RE.test(hash) ? hash : "__invalid__");
  }

  async has(hash: string): Promise<boolean> {
    if (!isObjectHash(hash)) return false;
    if (this.present.has(hash)) return true;
    try {
      const st = await stat(this.pathFor(hash));
      if (!st.isFile()) return false;
      this.present.add(hash);
      return true;
    } catch {
      this.present.delete(hash);
      return false;
    }
  }

  /** Store bytes; returns the hash and whether the object was already present. */
  async put(data: Buffer | string): Promise<{ hash: string; existed: boolean }> {
    const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    const hash = sha256(buf);
    const file = this.pathFor(hash);
    if (this.present.has(hash)) return { hash, existed: true };
    try {
      const st = await stat(file);
      if (st.isFile() && st.size === buf.length) {
        this.present.add(hash);
        return { hash, existed: true };
      }
    } catch {
      /* not stored yet */
    }
    // Objects are immutable and referenced by hash: write to a unique temp
    // file in the same bucket, then rename into place. A torn write can only
    // leave an unreferenced `.solo-tmp` file (cleaned by cleanupTemp) — never
    // a partial object at the final path — and every read re-hashes, so
    // corruption is detected, not trusted. No fsync: the manifest is written
    // last, and fsync-per-object costs ~15ms/file on Windows.
    const dir = path.dirname(file);
    if (!this.readyBuckets.has(dir)) {
      await mkdir(dir, { recursive: true });
      this.readyBuckets.add(dir);
    }
    const tmp = `${file}.${process.pid.toString(36)}${(tmpSeq++).toString(36)}.solo-tmp`;
    try {
      await writeFile(tmp, buf, { flag: "wx", mode: 0o644 });
      await rename(tmp, file);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
    this.present.add(hash);
    return { hash, existed: false };
  }

  /**
   * Read bytes by address. The content is re-hashed on every read: a CAS
   * must never hand back bytes that do not match the hash they were asked
   * for (silent corruption would poison restores/version views).
   */
  async get(hash: string): Promise<Buffer | null> {
    if (!isObjectHash(hash)) return null;
    let buf: Buffer;
    try {
      buf = await readFile(this.pathFor(hash));
    } catch (err) {
      if (errorCode(err) === "ENOENT") this.present.delete(hash);
      return null;
    }
    if (sha256(buf) !== hash) return null;
    this.present.add(hash);
    return buf;
  }

  async getText(hash: string): Promise<string | null> {
    const buf = await this.get(hash);
    return buf ? buf.toString("utf8") : null;
  }

  async remove(hash: string): Promise<boolean> {
    if (!isObjectHash(hash)) return false;
    try {
      await rm(this.pathFor(hash), { force: false });
      this.present.delete(hash);
      return true;
    } catch (err) {
      if (errorCode(err) === "ENOENT") this.present.delete(hash);
      return false;
    }
  }

  /** All object hashes currently stored. */
  async list(): Promise<string[]> {
    const out: string[] = [];
    let buckets: string[];
    try {
      buckets = await readdir(this.dir);
    } catch {
      return out;
    }
    for (const bucket of buckets) {
      if (!/^[0-9a-f]{2}$/.test(bucket)) continue;
      let names: string[];
      try {
        names = await readdir(path.join(this.dir, bucket));
      } catch {
        continue;
      }
      for (const name of names) {
        if (name.endsWith(".solo-tmp")) continue;
        if (/^[0-9a-f]{64}$/.test(name)) out.push(name);
      }
    }
    return out;
  }

  /** Delete objects not in `referenced`. Returns the number removed. */
  async prune(referenced: Set<string>): Promise<number> {
    const all = await this.list();
    const doomed = all.filter((hash) => !referenced.has(hash));
    const results = await mapPool(doomed, 16, (hash) => this.remove(hash));
    let removed = 0;
    for (const ok of results) if (ok) removed++;
    return removed;
  }

  /** Full integrity check: always reads and re-hashes the bytes (never trusts the presence cache). */
  async verify(hash: string): Promise<"ok" | "missing" | "corrupt"> {
    if (!isObjectHash(hash)) return "missing";
    let buf: Buffer;
    try {
      buf = await readFile(this.pathFor(hash));
    } catch {
      this.present.delete(hash);
      return "missing";
    }
    if (sha256(buf) === hash) {
      this.present.add(hash);
      return "ok";
    }
    return "corrupt";
  }

  /** Delete leftover temp files (used by crash recovery). */
  async cleanupTemp(): Promise<void> {
    const all = await this.list().catch(() => []);
    void all;
    // Temp files live next to objects; sweep bucket directories for *.solo-tmp.
    let buckets: string[] = [];
    try {
      buckets = await readdir(this.dir);
    } catch {
      return;
    }
    for (const bucket of buckets) {
      const dir = path.join(this.dir, bucket);
      let names: string[];
      try {
        names = await readdir(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (name.endsWith(".solo-tmp")) await rm(path.join(dir, name), { force: true }).catch(() => {});
      }
    }
  }
}
