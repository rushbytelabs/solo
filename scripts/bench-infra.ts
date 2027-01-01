/**
 * SOLO — workspace infrastructure benchmark (Agent 2).
 *
 *   npx tsx scripts/bench-infra.ts [--files=2000] [--keep] [--json]
 *
 * Generates a real project of N files in a temp folder and measures the
 * operations the UI does on every interaction: cold scan, rescan, live
 * incremental index updates, content/filename/regex search, document
 * open→edit→save, full + incremental history snapshots, full + incremental
 * backups, enhanced directory listing and project intelligence.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { InfraHub } from "../server/infra/hub.ts";

const args = process.argv.slice(2);
const filesArg = args.find((a) => a.startsWith("--files="));
const FILE_COUNT = Math.max(50, Math.min(50_000, Number(filesArg?.slice("--files=".length) ?? 2000) || 2000));
const KEEP = args.includes("--keep");
const JSON_OUT = args.includes("--json");

interface Row {
  name: string;
  ms: number;
  note: string;
}

const rows: Row[] = [];

function record(name: string, ms: number, note: string): void {
  rows.push({ name, ms: Math.round(ms * 100) / 100, note });
}

async function time<T>(name: string, fn: () => Promise<T>, note: (result: T, ms: number) => string): Promise<T> {
  const t0 = performance.now();
  const result = await fn();
  const ms = performance.now() - t0;
  record(name, ms, note(result, ms));
  return result;
}

async function waitUntil(pred: () => boolean, timeoutMs = 10_000): Promise<number> {
  const t0 = performance.now();
  while (!pred()) {
    if (performance.now() - t0 > timeoutMs) throw new Error("waitUntil timed out");
    await new Promise((r) => setTimeout(r, 4));
  }
  return performance.now() - t0;
}

function filler(i: number): string {
  const lines: string[] = [];
  lines.push(`// generated module ${i}`);
  lines.push(`export interface Mod${i} { id: number; name: string; tags: string[] }`);
  lines.push(`export function helper${i}(x: number): number {`);
  lines.push(`  const doubled = x * 2;`);
  lines.push(`  return doubled + ${i};`);
  lines.push(`}`);
  lines.push("");
  for (let j = 0; j < 22; j++) {
    lines.push(`export const value${i}_${j} = "${"lorem ipsum dolor sit amet ".repeat(2)}${i}-${j}";`);
  }
  if (i % 10 === 0) lines.push(`export const benchmark_needle = ${i}; // searchable marker`);
  lines.push("");
  return lines.join("\n");
}

async function main(): Promise<void> {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "solo-bench-infra-"));
  const proj = path.join(tmp, "proj");
  const stateDir = path.join(tmp, "state");
  await mkdir(proj, { recursive: true });

  // ── generate the fixture ────────────────────────────────────────────────
  const paths: string[] = [];
  const genStart = performance.now();
  const writes: Array<Promise<void>> = [];
  for (let i = 0; i < FILE_COUNT; i++) {
    let rel: string;
    let body: string;
    if (i % 5 === 4) {
      rel = `docs/guide-${String(i).padStart(4, "0")}.md`;
      body = `# Guide ${i}\n\n${"Documentation paragraph with the benchmark_needle marker sometimes. ".repeat(12)}\n`;
      if (i % 10 !== 4) body = body.replace("benchmark_needle", "ordinary prose");
    } else if (i % 5 === 3) {
      rel = `data/record-${String(i).padStart(4, "0")}.json`;
      body = JSON.stringify({ id: i, name: `record ${i}`, flag: i % 7 === 0, items: Array.from({ length: 8 }, (_, k) => `item-${i}-${k}`) }, null, 2);
    } else {
      const bucket = String(i % 40).padStart(2, "0");
      rel = `src/module-${bucket}/file-${String(i).padStart(4, "0")}.ts`;
      body = filler(i);
    }
    paths.push(rel);
    writes.push(
      (async () => {
        const abs = path.join(proj, rel);
        await mkdir(path.dirname(abs), { recursive: true });
        await writeFile(abs, body, "utf8");
      })(),
    );
    if (writes.length >= 64) {
      await Promise.all(writes.splice(0, writes.length));
    }
  }
  await Promise.all(writes);
  const genMs = performance.now() - genStart;
  record("fixture: generate project", genMs, `${FILE_COUNT} files on disk`);

  const hub = new InfraHub({ stateDir, defaultWorkspaceDir: path.join(tmp, "default") });
  await hub.init();
  const opened = await hub.open(proj, { activate: true });
  if (opened.ok === false) throw new Error(`open workspace failed: ${opened.error}`);
  const rt = hub.activeRuntime()!;
  // Keep background jobs out of the measured path.
  rt.record.settings.autoSnapshot = false;
  rt.record.settings.autoBackup = false;

  // ── index ───────────────────────────────────────────────────────────────
  const cold = await time(
    "index: cold full scan",
    () => rt.index.scan(),
    (st, ms) => `${st.fileCount} files, ${st.folderCount} folders · ${Math.round(st.fileCount / (ms / 1000))} files/s`,
  );
  if (cold.fileCount !== FILE_COUNT) throw new Error(`expected ${FILE_COUNT} indexed files, got ${cold.fileCount}`);

  await time(
    "index: warm rescan (no changes)",
    () => rt.index.scan(),
    (st) => `${st.fileCount} files, unchanged via stat cache`,
  );

  // Target the TS files spread over module-XX buckets so recursive watch is exercised.
  const tsPaths = paths.filter((p) => p.startsWith("src/"));
  const pick = (n: number) => tsPaths[(n * 37) % tsPaths.length];

  const watchLatencies: number[] = [];
  for (let i = 0; i < 5; i++) {
    const rel = pick(i);
    const marker = `// watch-update-${i}\n`;
    const t0 = performance.now();
    await writeFile(path.join(proj, rel), marker + filler(i), "utf8");
    await waitUntil(() => {
      const e = rt.index.getEntry(rel);
      return e !== undefined && e.size === Buffer.byteLength(marker + filler(i), "utf8");
    });
    watchLatencies.push(performance.now() - t0);
  }
  const watchAvg = watchLatencies.reduce((a, b) => a + b, 0) / watchLatencies.length;
  record(
    "index: live watcher update (1 file)",
    Number(watchAvg.toFixed(2)),
    `avg of 5 edits, min ${Math.min(...watchLatencies).toFixed(1)}ms · includes ~70ms debounce`,
  );

  const refreshRuns: number[] = [];
  for (let i = 5; i < 10; i++) {
    const rel = pick(i);
    const body = `// explicit-refresh-${i}\n` + filler(i);
    const t0 = performance.now();
    await writeFile(path.join(proj, rel), body, "utf8");
    rt.index.refreshPath(rel);
    await waitUntil(() => rt.index.getEntry(rel)?.size === Buffer.byteLength(body, "utf8"));
    refreshRuns.push(performance.now() - t0);
  }
  record(
    "index: targeted refreshPath (1 file)",
    Number((refreshRuns.reduce((a, b) => a + b, 0) / refreshRuns.length).toFixed(2)),
    `avg of 5 explicit refreshes · includes 20ms debounce`,
  );

  // ── search ──────────────────────────────────────────────────────────────
  await time(
    "search: content \"benchmark_needle\"",
    () => rt.search.search({ query: "benchmark_needle", kind: "content", limit: 50 }),
    (r) => `${r.matches.length} matches (limit 50), scanned ${r.filesScanned}/${r.filesTotal} files`,
  );
  await time(
    "search: content, whole word, include *.ts",
    () => rt.search.search({ query: "benchmark_needle", kind: "content", include: "*.ts", limit: 100 }),
    (r) => `${r.matches.length} matches, scanned ${r.filesScanned} files`,
  );
  await time(
    "search: filename \"file-01\"",
    () => rt.search.search({ query: "file-01", kind: "filename", limit: 100 }),
    (r) => `${r.matches.length} filename matches`,
  );
  await time(
    "search: regex benchmark_needle\\s*=",
    () => rt.search.search({ query: "benchmark_needle\\s*=", kind: "content", regex: true, limit: 100 }),
    (r) => `${r.matches.length} regex matches, scanned ${r.filesScanned} files`,
  );
  await time(
    "search: no-match worst case (full scan)",
    () => rt.search.search({ query: "zzz_this_string_never_appears_zzz", kind: "content", limit: 50 }),
    (r) => `${r.matches.length} matches, scanned ${r.filesScanned} files`,
  );

  // ── documents ───────────────────────────────────────────────────────────
  const docTargets = tsPaths.slice(0, 20);
  const docTimes: number[] = [];
  for (const rel of docTargets) {
    const t0 = performance.now();
    const o = await rt.documents.open(rel);
    if (o.ok === false) throw new Error(`open ${rel}: ${o.error}`);
    const res = rt.documents.edit(o.document.id, o.document.content + "\n// edited by bench\n");
    if (res.ok === false) throw new Error(`edit ${rel}: ${res.error}`);
    const s = await rt.documents.save(o.document.id);
    if (s.ok === false) throw new Error(`save ${rel}: ${s.error}`);
    rt.documents.close(o.document.id);
    docTimes.push(performance.now() - t0);
  }
  record(
    "documents: open→edit→save→close (avg)",
    Number((docTimes.reduce((a, b) => a + b, 0) / docTimes.length).toFixed(2)),
    `avg of ${docTimes.length} files (atomic save, ~${Math.round((await rt.fs.metadata(docTargets[0])).size ?? 0)} B each)`,
  );
  const bigFile = "src/module-00/file-0000.ts";
  const bigOpen = await rt.documents.open(bigFile);
  if (bigOpen.ok) {
    const readMs = performance.now();
    void readMs;
    rt.documents.close(bigOpen.document.id);
  }

  // ── history / snapshots ─────────────────────────────────────────────────
  await rt.index.syncPending();
  const snap1 = await time(
    "history: first full snapshot",
    () => rt.history.takeSnapshot({ label: "bench full", kind: "manual", source: "manual" }),
    (s) => `${s.fileCount} files, ${s.newObjects} new objects, ${(s.totalBytes / 1024 / 1024).toFixed(2)} MiB`,
  );
  if (snap1.fileCount !== FILE_COUNT || !snap1.complete) throw new Error(`snapshot incomplete: ${snap1.fileCount}/${FILE_COUNT} complete=${snap1.complete}`);

  const changed = tsPaths.slice(30, 40);
  const snapBodies = new Map(changed.map((rel, i) => [rel, `// snapshot change ${rel}\n` + filler(999 + i)]));
  for (const rel of changed) {
    await writeFile(path.join(proj, rel), snapBodies.get(rel)!, "utf8");
    rt.index.refreshPath(rel);
  }
  await waitUntil(() => changed.every((rel) => rt.index.getEntry(rel)?.size === Buffer.byteLength(snapBodies.get(rel)!, "utf8")));
  const snap2 = await time(
    "history: incremental snapshot (10 changed)",
    () => rt.history.takeSnapshot({ label: "bench incremental", kind: "manual", source: "manual" }),
    (s) => `${s.fileCount} files, only ${s.newObjects} new objects (${s.filesChanged} changed)`,
  );
  if (snap2.newObjects !== 10 || snap2.filesChanged !== 10 || !snap2.complete) {
    throw new Error(`incremental snapshot unexpected: new=${snap2.newObjects} changed=${snap2.filesChanged} complete=${snap2.complete}`);
  }
  await time(
    "history: diff two snapshots",
    () => rt.history.diff(snap1.id, snap2.id),
    (d) => (d.ok ? `${d.entries.length} changed paths, +${d.additions}/-${d.deletions} lines` : "failed"),
  );
  await time(
    "history: file timeline (file-0000.ts)",
    () => rt.history.fileHistory("src/module-00/file-0000.ts"),
    (r) => (r.ok ? `${r.versions.length} versions` : "failed"),
  );

  // ── backups ─────────────────────────────────────────────────────────────
  const bak1 = await time(
    "backup: first full backup",
    () => rt.backups.create({ label: "bench full" }),
    (r) => (r.ok ? `${r.backup.fileCount} files, ${r.backup.newObjects} new objects, ${r.backup.totalBytes} B` : "failed"),
  );
  if (bak1.ok === false) throw new Error(bak1.error);
  if (bak1.backup.fileCount !== FILE_COUNT || !bak1.backup.complete) {
    throw new Error(`backup incomplete: ${bak1.backup.fileCount}/${FILE_COUNT} complete=${bak1.backup.complete}`);
  }

  const changed2 = tsPaths.slice(50, 60);
  const bakBodies = new Map(changed2.map((rel, i) => [rel, `// backup change ${rel}\n` + filler(1001 + i)]));
  for (const rel of changed2) {
    await writeFile(path.join(proj, rel), bakBodies.get(rel)!, "utf8");
    rt.index.refreshPath(rel);
  }
  await waitUntil(() => changed2.every((rel) => rt.index.getEntry(rel)?.size === Buffer.byteLength(bakBodies.get(rel)!, "utf8")));
  const bak2 = await time(
    "backup: incremental backup (10 changed)",
    () => rt.backups.create({ label: "bench incremental" }),
    (r) => (r.ok ? `${r.backup.fileCount} files, only ${r.backup.newObjects} new objects` : "failed"),
  );
  if (bak2.ok === false) throw new Error(bak2.error);
  if (bak2.backup.newObjects !== 10) throw new Error(`incremental backup expected 10 new objects, got ${bak2.backup.newObjects}`);

  await time(
    "backup: validate all objects (hash check)",
    () => rt.backups.validate(bak2.backup.id),
    (v) => (v.ok ? `valid=${v.valid}, checked ${v.checkedObjects} objects (${v.checkedFiles} files)` : "failed"),
  );

  // ── filesystem listing / project intelligence ────────────────────────────
  await time(
    "fs: listEnhanced workspace root",
    () => rt.fs.listEnhanced(""),
    (r) => (r.ok ? `${r.entries.length} root entries with metadata & ignore flags` : "failed"),
  );
  await time(
    "fs: listEnhanced src/ (40 folders)",
    () => rt.fs.listEnhanced("src"),
    (r) => (r.ok ? `${r.entries.length} entries` : "failed"),
  );
  await time(
    "project: overview (cold compute)",
    () => rt.inspector.overview({ refresh: true }),
    (o) => `${o.summary.files} files, ${o.languages.length} languages, ${o.frameworks.length} frameworks, ${o.computeMs.toFixed(1)}ms inside`,
  );
  await time(
    "project: overview (cached)",
    () => rt.inspector.overview(),
    (o) => `cached=${o.cached}`,
  );

  await hub.shutdown();

  // ── report ──────────────────────────────────────────────────────────────
  if (JSON_OUT) {
    console.log(JSON.stringify({ files: FILE_COUNT, generatorMs: genMs, rows }, null, 2));
  } else {
    console.log(`\nSOLO infra benchmark — ${FILE_COUNT} files · ${os.cpus()[0]?.model ?? "cpu"} · node ${process.version}\n`);
    const wName = Math.max(...rows.map((r) => r.name.length), 10);
    console.log(`${"operation".padEnd(wName)}  ${"ms".padStart(10)}  detail`);
    console.log(`${"-".repeat(wName)}  ${"-".repeat(10)}  ${"-".repeat(40)}`);
    for (const r of rows) {
      console.log(`${r.name.padEnd(wName)}  ${r.ms.toFixed(2).padStart(10)}  ${r.note}`);
    }
    console.log("");
  }

  if (!KEEP) await rm(tmp, { recursive: true, force: true }).catch(() => {});
  else console.log(`kept fixture at ${tmp}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
