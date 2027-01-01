/**
 * Prepare the electron-builder output folder for distribution:
 *
 *  - bundle the agent runtime (opencode.exe) into release/win-unpacked/runtime/
 *    so the installed app owns its runtime on a clean machine
 *  - add runtime/README.txt describing the bundled runtime
 *  - verify the unpacked app contains everything the host resolves at runtime
 *  - drop electron-builder helper files nothing needs
 *
 * Usage: node scripts/prepare-release.mjs [--skip-runtime] [--runtime <path-to-opencode.exe>]
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const unpacked = path.join(root, "release", "win-unpacked");
const args = process.argv.slice(2);
const skipRuntime = args.includes("--skip-runtime");
const runtimeArg = args.includes("--runtime") ? args[args.indexOf("--runtime") + 1] : "";

if (!existsSync(path.join(unpacked, "SOLO.exe"))) {
  console.error(`prepare-release: ${unpacked}\\SOLO.exe not found - run electron-builder first`);
  process.exit(1);
}

function runtimeCandidates() {
  const list = [];
  if (runtimeArg) list.push(runtimeArg);
  if (process.env.SOLO_RUNTIME_BIN) list.push(process.env.SOLO_RUNTIME_BIN);
  if (process.env.APPDATA) {
    list.push(path.join(process.env.APPDATA, "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe"));
  }
  return [...new Set(list.map((p) => path.resolve(p)))];
}

function human(bytes) {
  return bytes > 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${(bytes / 1024).toFixed(0)} kB`;
}

/* ── runtime ─────────────────────────────────────────────────────────────── */
const runtimeDir = path.join(unpacked, "runtime");
const runtimeDst = path.join(runtimeDir, "opencode.exe");
if (skipRuntime && existsSync(runtimeDst)) {
  console.log(`prepare-release: keeping existing runtime (${human(statSync(runtimeDst).size)})`);
} else if (!skipRuntime) {
  const src = runtimeCandidates().find((candidate) => existsSync(candidate));
  if (!src) {
    console.error("prepare-release: no opencode runtime found (set SOLO_RUNTIME_BIN or pass --runtime)");
    process.exit(1);
  }
  mkdirSync(runtimeDir, { recursive: true });
  rmSync(runtimeDst, { force: true });
  cpSync(src, runtimeDst);
  console.log(`prepare-release: runtime ${path.basename(src)} -> runtime/opencode.exe (${human(statSync(runtimeDst).size)})`);
}

if (existsSync(runtimeDst)) {
  const version = spawnSync(runtimeDst, ["--version"], { encoding: "utf8", timeout: 30_000, windowsHide: true });
  const versionText = (version.stdout || version.stderr || "").trim().split(/\r?\n/)[0] || "unknown";
  writeFileSync(
    path.join(runtimeDir, "README.txt"),
    [
      "Bundled agent runtime for SOLO",
      "",
      `opencode.exe (${versionText})`,
      "SOLO spawns this private runtime on a loopback port and stops it on exit.",
      "The runtime also embeds the Bun JS engine used by SOLO's local egress helper.",
      "",
    ].join("\r\n"),
  );
  console.log(`prepare-release: runtime version ${versionText}`);
}

/* ── layout verification ─────────────────────────────────────────────────── */
const required = [
  "SOLO.exe",
  "resources/app.asar",
  "resources/seed/workspace/index.html",
  "resources/server/index.cjs",
  "resources/server/pty/lib/index.js",
  "resources/server/pty/prebuilds/win32-x64/pty.node",
  "resources/server/egress-proxy.bun.ts",
  "resources/server/egress-core.ts",
  "resources/web/index.html",
  "resources/icon.ico",
  "resources/icon.png",
];
const missing = required.filter((rel) => !existsSync(path.join(unpacked, rel)));
if (missing.length) {
  console.error(`prepare-release: release folder incomplete:\n  ${missing.join("\n  ")}`);
  process.exit(1);
}
if (!skipRuntime && !existsSync(runtimeDst)) {
  console.error("prepare-release: bundled runtime missing");
  process.exit(1);
}

/* ── prune helper noise / stray seed state ───────────────────────────────── */
const prune = [
  path.join(unpacked, "resources", "seed", "workspace", ".git"),
  path.join(unpacked, "resources", "seed", "workspace", ".opencode"),
  path.join(unpacked, "resources", "seed", "workspace", ".solo"),
  path.join(unpacked, "resources", "seed", "workspace", "_probe"),
];
for (const target of prune) rmSync(target, { recursive: true, force: true });
const seedSite = path.join(unpacked, "resources", "seed", "workspace");
if (existsSync(seedSite) && readdirSync(seedSite).length === 0) {
  console.error("prepare-release: starter workspace seed is empty");
  process.exit(1);
}

/* ── report ──────────────────────────────────────────────────────────────── */
let files = 0;
let total = 0;
function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const p = path.join(dir, entry);
    const st = statSync(p);
    if (st.isDirectory()) walk(p);
    else {
      files += 1;
      total += st.size;
    }
  }
}
walk(unpacked);
console.log(`prepare-release: ${unpacked} ready — ${files} files, ${human(total)}`);
