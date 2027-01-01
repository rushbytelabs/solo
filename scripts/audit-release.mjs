#!/usr/bin/env node
/**
 * Audit a packaged SOLO release folder before shipping it.
 *
 * Verifies the unpacked desktop payload after `npm run pack:win`:
 *  - required host, asar, server, PTY, runtime, UI and seed files exist
 *  - the packaged renderer HTML only references assets that are present
 *  - the packaged UI contains no vendor, model or competitor names
 *  - the starter workspace seed is clean (no VCS, state or probe folders)
 *  - leftover development files are reported as warnings
 *  - writes an inventory with hashes to release/release-audit.json
 *
 * Usage: node scripts/audit-release.mjs [--dir <unpacked>] [--out <json>] [--quiet]
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

function parseArgs(argv) {
  const opts = {
    dir: path.join(ROOT, "release", "win-unpacked"),
    out: path.join(ROOT, "release", "release-audit.json"),
    quiet: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dir" && argv[i + 1]) opts.dir = path.resolve(argv[++i]);
    else if (a === "--out" && argv[i + 1]) opts.out = path.resolve(argv[++i]);
    else if (a === "--quiet") opts.quiet = true;
  }
  return opts;
}

const REQUIRED = [
  "SOLO.exe",
  "resources/app.asar",
  "resources/icon.ico",
  "resources/icon.png",
  "resources/server/index.cjs",
  "resources/server/egress-proxy.bun.ts",
  "resources/server/egress-core.ts",
  "resources/server/pty/lib/index.js",
  "resources/server/pty/prebuilds/win32-x64/pty.node",
  "resources/web/index.html",
  "resources/seed/workspace/index.html",
];

const SEED_FORBIDDEN = [".git", ".solo", ".opencode", "node_modules", "_probe"];
const UI_FORBIDDEN = [
  /\bopencode\b/i,
  /\bopen\s+code\b/i,
  /\bSOLO-1\b/,
  /\bdeepseek\b/i,
  /\bopenai\b/i,
  /\banthropic\b/i,
  /\bclaude\b/i,
  /\bgemini\b/i,
];
const UI_SCAN_EXT = new Set([".html", ".js", ".css", ".json", ".svg", ".txt"]);

function human(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} kB`;
  return `${bytes} B`;
}

function walk(dir, base = dir, acc = []) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, base, acc);
    else acc.push({ rel: path.relative(base, full).split(path.sep).join("/"), bytes: st.size });
  }
  return acc;
}

function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function scanText(file, patterns) {
  const text = readFileSync(file, "utf8");
  const hits = [];
  for (const pattern of patterns) {
    const m = pattern.exec(text);
    if (m) hits.push(m[0]);
  }
  return hits;
}

function localAssetRefs(html) {
  const refs = new Set();
  for (const m of html.matchAll(/(?:src|href)\s*=\s*["']([^"']+)["']/gi)) {
    const ref = m[1].trim();
    if (!ref || ref.startsWith("#") || ref.startsWith("data:") || /^[a-z]+:/i.test(ref)) continue;
    refs.add(ref.replace(/^\.?\//, "").split(/[?#]/)[0]);
  }
  return [...refs];
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const dir = opts.dir;
  const errors = [];
  const warnings = [];
  const forbidden = [];

  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    console.error(`audit-release: folder not found: ${dir}`);
    process.exit(1);
  }

  const files = walk(dir);
  const byRel = new Map(files.map((f) => [f.rel, f]));

  /* required payload */
  for (const rel of REQUIRED) {
    if (!byRel.has(rel)) errors.push(`missing required file: ${rel}`);
  }

  /* renderer HTML asset references */
  const webIndex = byRel.get("resources/web/index.html");
  if (webIndex) {
    const html = readFileSync(path.join(dir, "resources/web/index.html"), "utf8");
    for (const ref of localAssetRefs(html)) {
      const target = `resources/web/${ref}`;
      if (!byRel.has(target)) errors.push(`renderer references missing asset: ${ref}`);
    }
    if (!/<div id="root">/.test(html)) warnings.push("renderer index.html has no #root mount node");
  }

  /* forbidden names in the packaged UI */
  let scanned = 0;
  for (const f of files) {
    if (!f.rel.startsWith("resources/web/")) continue;
    const ext = path.extname(f.rel).toLowerCase();
    if (!UI_SCAN_EXT.has(ext)) continue;
    scanned += 1;
    const hits = scanText(path.join(dir, f.rel), UI_FORBIDDEN);
    if (hits.length) forbidden.push({ path: f.rel, terms: [...new Set(hits)] });
  }
  if (forbidden.length) {
    errors.push(`vendor/model names found in packaged UI: ${forbidden.map((f) => `${f.path} (${f.terms.join(", ")})`).join("; ")}`);
  }

  /* starter workspace seed */
  const seed = path.join(dir, "resources", "seed", "workspace");
  if (existsSync(seed)) {
    const entries = readdirSync(seed);
    if (entries.length === 0) errors.push("starter workspace seed is empty");
    for (const bad of SEED_FORBIDDEN) {
      if (existsSync(path.join(seed, bad))) errors.push(`seed workspace contains ${bad}`);
    }
  }

  /* runtime payload */
  const runtimeExe = "runtime/opencode.exe";
  if (!byRel.has(runtimeExe)) {
    warnings.push("bundled runtime executable is absent (packaged runtime may be supplied separately)");
  } else if (byRel.get(runtimeExe).bytes < 20 * 1024 * 1024) {
    warnings.push("runtime executable is smaller than expected");
  }

  /* leftover development files */
  for (const f of files) {
    const low = f.rel.toLowerCase();
    if (low.endsWith(".map")) warnings.push(`source map shipped: ${f.rel}`);
    if (low.endsWith(".ts") && !f.rel.startsWith("resources/server/")) warnings.push(`TypeScript source shipped: ${f.rel}`);
    if (low.endsWith(".log") || low.endsWith(".tmp")) warnings.push(`temporary file shipped: ${f.rel}`);
    if (f.rel.includes("node_modules/")) warnings.push(`node_modules shipped: ${f.rel}`);
  }

  /* inventory */
  const largest = [...files].sort((a, b) => b.bytes - a.bytes).slice(0, 15);
  const topLevel = {};
  for (const f of files) {
    const key = f.rel.includes("/") ? f.rel.split("/")[0] : "(root files)";
    topLevel[key] ??= { files: 0, bytes: 0 };
    topLevel[key].files += 1;
    topLevel[key].bytes += f.bytes;
  }
  const hashes = {};
  for (const rel of ["SOLO.exe", "resources/app.asar", "resources/web/index.html", "resources/server/index.cjs"]) {
    const full = path.join(dir, rel);
    if (existsSync(full)) hashes[rel] = sha256(full);
  }
  const totalBytes = files.reduce((sum, f) => sum + f.bytes, 0);
  const report = {
    root: dir,
    verdict: errors.length ? "FAIL" : warnings.length ? "WARN" : "PASS",
    generated_at: new Date().toISOString(),
    file_count: files.length,
    total_bytes: totalBytes,
    errors,
    warnings,
    forbidden,
    ui_files_scanned: scanned,
    runtime: byRel.has(runtimeExe) ? { path: runtimeExe, bytes: byRel.get(runtimeExe).bytes } : null,
    hashes,
    largest,
    top_level: topLevel,
  };
  writeFileSync(opts.out, JSON.stringify(report, null, 2) + "\n");

  const log = (line) => {
    if (!opts.quiet || /FAIL|WARN/.test(line)) console.log(line);
  };
  log(`audit-release: ${report.verdict} — ${files.length} files, ${human(totalBytes)}`);
  log(`  root   ${dir}`);
  log(`  report ${opts.out}`);
  log(`  UI     ${scanned} files scanned, ${forbidden.length} forbidden hits`);
  for (const err of errors) log(`  ERROR  ${err}`);
  for (const warn of warnings) log(`  WARN   ${warn}`);
  if (errors.length) process.exit(1);
}

main();
