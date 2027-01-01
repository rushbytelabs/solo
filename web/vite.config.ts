import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

export default defineConfig({
  root: here,
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: false,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:4310",
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: path.resolve(root, "dist/web"),
    emptyOutDir: true,
    // The SOLO UI runs in a current local browser; skip legacy downleveling.
    target: "es2022",
    // Native modulepreload is supported everywhere we target — drop the polyfill.
    modulePreload: { polyfill: false },
  },
});
