/**
 * Bundle the SOLO server for the packaged desktop app.
 *
 * electron-vite bundles main + preload; this script produces the plain Node
 * server payload the Electron host forks (out/server):
 *
 *   out/server/index.cjs                 esbuild bundle of server/index.ts (ESM -> CJS)
 *   out/server/egress-proxy.bun.ts       Bun egress sidecar (runs from source, not bundled)
 *   out/server/egress-core.ts            sidecar import
 *   out/server/pty/                      node-pty payload (N-API prebuilds, win32-x64)
 *
 * Nothing here is TypeScript-at-runtime: the bundle is plain JS, the sidecar is
 * executed by Bun (bundled in the agent runtime), node-pty is prebuilt.
 */
import { build } from "esbuild";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "out", "server");

if (!existsSync(path.join(root, "node_modules", "node-pty"))) {
  console.error("build-server: node_modules/node-pty is missing - run npm install first");
  process.exit(1);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

await build({
  absWorkingDir: root,
  entryPoints: ["server/index.ts"],
  outfile: path.join(out, "index.cjs"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  sourcemap: false,
  logLevel: "warning",
  // import.meta.url -> this file's URL on disk (there is no ESM import.meta in CJS).
  define: { "import.meta.url": "__soloImportMetaUrl" },
  banner: {
    js: 'const __soloImportMetaUrl = require("node:url").pathToFileURL(__filename).href;',
  },
  // Native module: loaded with createRequire at runtime (repo node_modules, or
  // the pty/ payload shipped next to the bundled server).
  external: ["node-pty", "./pty"],
});

// Egress sidecar: Bun runs TypeScript directly, so ship the two sources verbatim.
for (const name of ["egress-proxy.bun.ts", "egress-core.ts"]) {
  cpSync(path.join(root, "server", name), path.join(out, name));
}

// node-pty runtime payload as `pty/` (no node_modules folder ships): lib +
// package.json + win32-x64 prebuilds + conpty helper. Skip tests, source maps,
// debug symbols, sources and non-Windows prebuilds.
const ptySrc = path.join(root, "node_modules", "node-pty");
const ptyDst = path.join(out, "pty");
const skip = (rel) =>
  /(^|[\\/])(\.git|src|deps|third_party|scripts|typings)([\\/]|$)/.test(rel) ||
  /\.(test\.js|ts|tsbuildinfo|map|pdb)$/.test(rel) ||
  /^prebuilds[\\/](darwin|win32-arm64)/.test(rel) ||
  /^build[\\/](Debug)/.test(rel);

function copyFiltered(src, dst, rel = "") {
  mkdirSync(dst, { recursive: true });
  for (const entry of readdirSync(src)) {
    const relPath = rel ? path.join(rel, entry) : entry;
    if (skip(relPath)) continue;
    const from = path.join(src, entry);
    const to = path.join(dst, entry);
    const st = statSync(from);
    if (st.isDirectory()) copyFiltered(from, to, relPath);
    else cpSync(from, to);
  }
}
copyFiltered(ptySrc, ptyDst);

function sizeOf(dir) {
  let total = 0;
  for (const entry of readdirSync(dir)) {
    const p = path.join(dir, entry);
    const st = statSync(p);
    total += st.isDirectory() ? sizeOf(p) : st.size;
  }
  return total;
}

console.log(
  `build-server: out/server/index.cjs ${(statSync(path.join(out, "index.cjs")).size / 1024).toFixed(0)} kB · payload ${(sizeOf(out) / 1024).toFixed(0)} kB`,
);
