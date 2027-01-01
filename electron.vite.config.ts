import { defineConfig } from "electron-vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));

/**
 * Desktop build: electron-vite bundles the Electron main + preload processes and
 * the SOLO React UI (from web/) into out/.
 *
 *   out/main/index.js        Electron main (window + server lifecycle)
 *   out/preload/index.js     sandboxed contextBridge preload
 *   out/renderer/            the SOLO UI, served by the bundled server to the window
 *
 * The Node server itself is bundled separately by scripts/build-server.mjs
 * (out/server) because it runs in a utilityProcess, not in the main process.
 */
export default defineConfig({
  main: {
    build: {
      outDir: path.resolve(root, "out/main"),
      emptyOutDir: true,
      rollupOptions: { input: path.resolve(root, "src/main/index.ts") },
    },
  },
  preload: {
    build: {
      outDir: path.resolve(root, "out/preload"),
      emptyOutDir: true,
      rollupOptions: {
        input: path.resolve(root, "src/preload/index.ts"),
        // Sandboxed preload scripts are CommonJS; keep the entry as .js.
        output: { format: "cjs", entryFileNames: "[name].js" },
      },
    },
  },
  renderer: {
    root: path.resolve(root, "web"),
    base: "./",
    plugins: [react()],
    // Same UI source as the browser build (web/vite.config.ts).
    build: {
      outDir: path.resolve(root, "out/renderer"),
      emptyOutDir: true,
      target: "es2022",
      modulePreload: { polyfill: false },
      rollupOptions: { input: path.resolve(root, "web/index.html") },
    },
  },
});
