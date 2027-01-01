/** Tiny zero-dependency test harness for the SOLO infra integration suite. */
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

let passed = 0;
let failed = 0;
const failures: string[] = [];
const groupTimes: Array<{ name: string; ms: number; passed: number; failed: number }> = [];

export function check(name: string, cond: unknown, detail?: unknown): void {
  if (cond) {
    passed++;
    return;
  }
  failed++;
  failures.push(name);
  const extra =
    detail === undefined ? "" : ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}`;
  console.error(`  FAIL  ${name}${extra}`);
}

export function eq(name: string, actual: unknown, expected: unknown): void {
  check(name, Object.is(actual, expected), { actual, expected });
}

export function contains(name: string, haystack: string, needle: string): void {
  check(name, haystack.includes(needle), `expected output to include ${JSON.stringify(needle)} — got ${JSON.stringify(haystack.slice(-400))}`);
}

export async function group(name: string, fn: () => Promise<void>): Promise<void> {
  const started = Date.now();
  const p0 = passed;
  const f0 = failed;
  console.log(`\n[${name}]`);
  try {
    await fn();
  } catch (err) {
    failed++;
    const msg = err instanceof Error ? `${err.message}\n${err.stack ?? ""}` : String(err);
    failures.push(`${name}: threw`);
    console.error(`  THREW ${name}: ${msg}`);
  }
  const ms = Date.now() - started;
  groupTimes.push({ name, ms, passed: passed - p0, failed: failed - f0 });
  console.log(`  ${passed - p0} passed, ${failed - f0} failed (${ms}ms)`);
}

export function summary(): { passed: number; failed: number; failures: string[]; groups: typeof groupTimes } {
  return { passed, failed, failures: [...failures], groups: [...groupTimes] };
}

export async function makeTmp(prefix: string): Promise<string> {
  const base = path.join(os.tmpdir(), "opencode");
  await mkdir(base, { recursive: true });
  return mkdtemp(path.join(base, `${prefix}-`));
}

export async function put(dir: string, rel: string, content: string | Buffer): Promise<string> {
  const abs = path.join(dir, rel);
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, content);
  return abs;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function samePath(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const norm = (p: string) => path.resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
}

export async function waitFor<T>(
  label: string,
  fn: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 8000,
  intervalMs = 60,
): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v as T;
      last = v;
    } catch (err) {
      last = err;
    }
    await sleep(intervalMs);
  }
  console.error(`  waitFor timeout: ${label} (last=${last instanceof Error ? last.message : JSON.stringify(last)})`);
  return null;
}
