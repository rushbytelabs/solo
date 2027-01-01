/**
 * SOLO infra — project intelligence.
 *
 * Builds a cached project overview strictly from the incremental index plus a
 * handful of small config files (package.json, pyproject/requirements,
 * Cargo.toml, go.mod): languages, frameworks, package managers, dependencies,
 * scripts, entry points, config files, structure and recent activity.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { LanguageStat, ProjectOverview } from "../../shared/infra.ts";
import type { WorkspaceIndex } from "./index-engine.ts";
import type { TaskRunner } from "./tasks.ts";

const EXT_LANG: Record<string, string> = {
  ts: "TypeScript", tsx: "TypeScript", mts: "TypeScript", cts: "TypeScript",
  js: "JavaScript", jsx: "JavaScript", mjs: "JavaScript", cjs: "JavaScript",
  py: "Python", pyi: "Python",
  rs: "Rust",
  c: "C/C++", h: "C/C++", cc: "C/C++", cpp: "C/C++", cxx: "C/C++", hpp: "C/C++", hh: "C/C++",
  go: "Go", java: "Java", kt: "Kotlin", kts: "Kotlin", cs: "C#", fs: "F#",
  rb: "Ruby", php: "PHP", swift: "Swift", dart: "Dart", lua: "Lua", r: "R",
  scala: "Scala", ex: "Elixir", exs: "Elixir", hs: "Haskell", zig: "Zig",
  vue: "Vue", svelte: "Svelte", astro: "Astro",
  html: "HTML", htm: "HTML", css: "CSS", scss: "CSS", sass: "CSS", less: "CSS",
  sh: "Shell", bash: "Shell", zsh: "Shell", ps1: "PowerShell", bat: "Batch", cmd: "Batch",
  sql: "SQL", graphql: "GraphQL", gql: "GraphQL", proto: "Protocol Buffers",
  json: "JSON", md: "Markdown", mdx: "Markdown", yml: "YAML", yaml: "YAML", toml: "TOML",
};

const CONFIG_FILE_PATTERNS: RegExp[] = [
  /^package\.json$/i, /^tsconfig.*\.json$/i, /^jsconfig.*\.json$/i,
  /^vite\.config\.[cm]?[jt]s$/i, /^webpack\.config\.[cm]?[jt]s$/i, /^rollup\.config\.[cm]?[jt]s$/i,
  /^next\.config\.[cm]?[jt]s$/i, /^nuxt\.config\.[cm]?[jt]s$/i, /^svelte\.config\.[cm]?[jt]s$/i,
  /^astro\.config\.[cm]?[jt]s$/i, /^tailwind\.config\.[cm]?[jt]s$/i, /^postcss\.config\.[cm]?[jt]s$/i,
  /^\.?eslintrc(\.\w+)?$/i, /^eslint\.config\.[cm]?[jt]s$/i, /^\.prettierrc(\.\w+)?$/i, /^prettier\.config\.[cm]?[jt]s$/i,
  /^\.editorconfig$/i, /^\.gitignore$/i, /^\.gitattributes$/i, /^\.env(\..+)?$/i, /^\.nvmrc$/i,
  /^Cargo\.toml$/i, /^rust-toolchain(\.toml)?$/i,
  /^pyproject\.toml$/i, /^requirements.*\.txt$/i, /^setup\.(py|cfg)$/i, /^Pipfile$/i, /^poetry\.lock$/i, /^uv\.lock$/i, /^pytest\.ini$/i, /^ruff\.toml$/i,
  /^go\.mod$/i, /^go\.sum$/i, /^CMakeLists\.txt$/i, /^Makefile$/i, /^makefile$/i, /^GNUmakefile$/i,
  /^Dockerfile(\..+)?$/i, /^docker-compose(\.\w+)?\.ya?ml$/i, /^compose\.ya?ml$/i, /^\.dockerignore$/i,
  /^pom\.xml$/i, /^build\.gradle(\.kts)?$/i, /^.*\.(csproj|fsproj|sln)$/i, /^Package\.swift$/i, /^justfile$/i, /^Procfile$/i,
  /^\.github\/workflows\/[^/]+\.ya?ml$/i, /^vercel\.json$/i, /^netlify\.toml$/i, /^wrangler\.(toml|jsonc?)$/i,
];

const FRAMEWORK_DEPS: Array<[string, string]> = [
  ["next", "Next.js"], ["nuxt", "Nuxt"], ["@sveltejs/kit", "SvelteKit"], ["svelte", "Svelte"],
  ["astro", "Astro"], ["@angular/core", "Angular"], ["vue", "Vue"], ["react", "React"], ["solid-js", "SolidJS"],
  ["electron", "Electron"], ["react-native", "React Native"], ["expo", "Expo"],
  ["express", "Express"], ["fastify", "Fastify"], ["koa", "Koa"], ["@hapi/hapi", "hapi"], ["@nestjs/core", "NestJS"],
  ["hono", "Hono"], ["vite", "Vite"], ["webpack", "Webpack"], ["tailwindcss", "Tailwind CSS"],
  ["jest", "Jest"], ["vitest", "Vitest"], ["@playwright/test", "Playwright"], ["playwright", "Playwright"], ["cypress", "Cypress"],
  ["eslint", "ESLint"], ["prettier", "Prettier"], ["prisma", "Prisma"], ["drizzle-orm", "Drizzle"],
  ["three", "Three.js"], ["@remix-run/react", "Remix"], ["gatsby", "Gatsby"],
];

const MAX_DEP_NAMES = 300;

function safeDepName(spec: string): string {
  return spec.replace(/^["'\s]|["'\s,]+$/g, "").split(/[<>=!~;\[\s@]/)[0]?.trim() ?? "";
}

async function readSmall(file: string, max = 128 * 1024): Promise<string | null> {
  try {
    const buf = await readFile(file);
    if (buf.length > max) return buf.subarray(0, max).toString("utf8");
    return buf.toString("utf8");
  } catch {
    return null;
  }
}

function parsePackageJson(text: string | null): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function parseRequirements(text: string): Array<{ name: string; dev: boolean }> {
  const out: Array<{ name: string; dev: boolean }> = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line || line.startsWith("-")) continue;
    const name = safeDepName(line);
    if (name && /^[A-Za-z0-9_.-]+$/.test(name)) out.push({ name: name.toLowerCase(), dev: false });
  }
  return out;
}

function parseCargoDeps(text: string): Array<{ name: string; dev: boolean }> {
  const out: Array<{ name: string; dev: boolean }> = [];
  let section = "";
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const sec = /^\[([^\]]+)\]/.exec(line);
    if (sec) {
      section = sec[1].trim();
      continue;
    }
    if (!/^(dependencies|dev-dependencies|build-dependencies)/.test(section)) continue;
    if (section.startsWith("workspace")) continue;
    const m = /^([A-Za-z0-9_-]+)\s*=/.exec(line);
    if (m) out.push({ name: m[1], dev: section.startsWith("dev-dependencies") });
  }
  return out;
}

function parseGoDeps(text: string): Array<{ name: string; dev: boolean }> {
  const out: Array<{ name: string; dev: boolean }> = [];
  const req = /require\s*\(([\s\S]*?)\)/g;
  let m: RegExpExecArray | null;
  while ((m = req.exec(text)) !== null) {
    for (const line of m[1].split(/\r?\n/)) {
      const mod = line.trim().split(/\s+/)[0];
      if (mod && mod.includes("/")) out.push({ name: mod, dev: false });
    }
  }
  return out;
}

function parsePyprojectDeps(text: string): Array<{ name: string; dev: boolean }> {
  const out: Array<{ name: string; dev: boolean }> = [];
  const deps = /^dependencies\s*=\s*\[([\s\S]*?)\]/m.exec(text);
  const pushList = (body: string, dev: boolean) => {
    for (const q of body.matchAll(/["']([^"']+)["']/g)) {
      const name = safeDepName(q[1]).toLowerCase();
      if (name && /^[A-Za-z0-9_.-]+$/.test(name)) out.push({ name, dev });
    }
  };
  if (deps) pushList(deps[1], false);
  const opt = /\[project\.optional-dependencies\]([\s\S]*?)(?:\n\[|$)/.exec(text);
  if (opt) {
    for (const m of opt[1].matchAll(/=\s*\[([\s\S]*?)\]/g)) pushList(m[1], true);
  }
  return out;
}

export class ProjectInspector {
  private cache: { version: number; at: number; overview: ProjectOverview } | null = null;

  constructor(
    private readonly opts: {
      workspaceId: string;
      root: string;
      index: WorkspaceIndex;
      tasks: TaskRunner;
    },
  ) {}

  async overview(opts: { refresh?: boolean } = {}): Promise<ProjectOverview> {
    const started = Date.now();
    const version = this.opts.index.status().version;
    if (!opts.refresh && this.cache && this.cache.version === version && Date.now() - this.cache.at < 15_000) {
      return { ...this.cache.overview, cached: true, computeMs: Date.now() - started };
    }
    const overview = await this.compute(version);
    this.cache = { version, at: Date.now(), overview };
    return { ...overview, computeMs: Date.now() - started };
  }

  private async compute(indexVersion: number): Promise<ProjectOverview> {
    const { workspaceId, root, index, tasks } = this.opts;
    const status = index.status();
    const entries = index.entriesSnapshot();
    const fileSet = new Set<string>();
    const langBytes = new Map<string, { files: number; bytes: number }>();
    const topDirs = new Map<string, { files: number; dirs: number; bytes: number }>();
    let rootFiles = 0;
    let rootBytes = 0;
    const recent: Array<{ path: string; mtimeMs: number; size: number }> = [];

    for (const e of entries) {
      const slash = e.path.indexOf("/");
      const top = slash === -1 ? "." : e.path.slice(0, slash);
      if (!topDirs.has(top)) topDirs.set(top, { files: 0, dirs: 0, bytes: 0 });
      const bucket = topDirs.get(top)!;
      if (e.dir) {
        bucket.dirs++;
        continue;
      }
      fileSet.add(e.path);
      bucket.files++;
      bucket.bytes += e.size;
      if (slash === -1) {
        rootFiles++;
        rootBytes += e.size;
      }
      const lang = EXT_LANG[e.ext];
      if (lang) {
        const l = langBytes.get(lang) ?? { files: 0, bytes: 0 };
        l.files++;
        l.bytes += e.size;
        langBytes.set(lang, l);
      }
      if (e.mtimeMs > 0) recent.push({ path: e.path, mtimeMs: e.mtimeMs, size: e.size });
    }
    recent.sort((a, b) => b.mtimeMs - a.mtimeMs);

    const codeBytes = [...langBytes.values()].reduce((n, l) => n + l.bytes, 0) || 1;
    const languages: LanguageStat[] = [...langBytes.entries()]
      .map(([name, l]) => ({ name, files: l.files, bytes: l.bytes, percent: Math.round((l.bytes / codeBytes) * 1000) / 10 }))
      .sort((a, b) => b.bytes - a.bytes || b.files - a.files);

    // ── dependency / framework manifests ──────────────────────────────────
    const frameworks = new Set<string>();
    const packageManagers = new Set<string>();
    const buildSystems = new Set<string>();
    const testFrameworks = new Set<string>();
    const depNames: string[] = [];
    let runtimeCount = 0;
    let devCount = 0;
    const addDeps = (list: Array<{ name: string; dev: boolean }>) => {
      for (const d of list) {
        if (d.dev) devCount++;
        else runtimeCount++;
        if (!depNames.includes(d.name) && depNames.length < MAX_DEP_NAMES) depNames.push(d.name);
      }
    };

    const pkgText = await readSmall(path.join(root, "package.json"));
    const pkg = parsePackageJson(pkgText);
    const scripts: Array<{ name: string; command: string }> = [];
    let description: string | null = null;
    let version: string | null = null;
    const entryCandidates: string[] = [];

    if (pkg) {
      if (typeof pkg.description === "string") description = pkg.description;
      if (typeof pkg.version === "string") version = pkg.version;
      const rawScripts = (pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {}) as Record<string, unknown>;
      for (const [name, cmd] of Object.entries(rawScripts)) {
        if (typeof cmd === "string") scripts.push({ name, command: cmd });
      }
      const deps = { ...(pkg.dependencies as Record<string, string> | undefined), ...(pkg.peerDependencies as Record<string, string> | undefined) };
      const devDeps = (pkg.devDependencies ?? {}) as Record<string, string>;
      addDeps([...Object.keys(deps ?? {}).map((name) => ({ name, dev: false })), ...Object.keys(devDeps).map((name) => ({ name, dev: true }))]);
      const allDeps = new Set([...Object.keys(deps ?? {}), ...Object.keys(devDeps)]);
      for (const [dep, label] of FRAMEWORK_DEPS) if (allDeps.has(dep)) frameworks.add(label);
      if (allDeps.has("typescript") || fileSet.has("tsconfig.json")) buildSystems.add("tsc");
      if (allDeps.has("webpack")) buildSystems.add("Webpack");
      if (allDeps.has("rollup")) buildSystems.add("Rollup");
      if (allDeps.has("esbuild")) buildSystems.add("esbuild");
      if (allDeps.has("turbo")) buildSystems.add("Turborepo");
      if (allDeps.has("jest")) testFrameworks.add("Jest");
      if (allDeps.has("vitest")) testFrameworks.add("Vitest");
      if (allDeps.has("mocha")) testFrameworks.add("Mocha");
      if (allDeps.has("@playwright/test") || allDeps.has("playwright")) testFrameworks.add("Playwright");
      if (allDeps.has("cypress")) testFrameworks.add("Cypress");
      for (const entry of [pkg.main, pkg.module, typeof pkg.bin === "string" ? pkg.bin : undefined]) {
        if (typeof entry === "string") entryCandidates.push(entry.replace(/^\.\//, ""));
      }
      if (pkg.bin && typeof pkg.bin === "object") {
        for (const v of Object.values(pkg.bin as Record<string, unknown>)) if (typeof v === "string") entryCandidates.push(v.replace(/^\.\//, ""));
      }
      const pm = await (await import("./tasks.ts")).detectPackageManager(root, pkg as never);
      if (pm) packageManagers.add(pm === "npm" ? "npm" : pm);
    }

    // Python
    const pyproject = await readSmall(path.join(root, "pyproject.toml"));
    const requirements = (await readSmall(path.join(root, "requirements.txt"))) ?? (await readSmall(path.join(root, "requirements-dev.txt")));
    const hasPythonManifest = pyproject !== null || requirements !== null || fileSet.has("setup.py") || fileSet.has("Pipfile") || fileSet.has("manage.py");
    if (hasPythonManifest) {
      const pyDeps: Array<{ name: string; dev: boolean }> = [];
      if (pyproject) pyDeps.push(...parsePyprojectDeps(pyproject));
      if (requirements) pyDeps.push(...parseRequirements(requirements));
      addDeps(pyDeps);
      const pyAll = `${pyproject ?? ""}\n${requirements ?? ""}`.toLowerCase();
      if (pyAll.includes("fastapi")) frameworks.add("FastAPI");
      if (pyAll.includes("django") || fileSet.has("manage.py")) frameworks.add("Django");
      if (pyAll.includes("flask")) frameworks.add("Flask");
      if (pyAll.includes("pytest") || fileSet.has("pytest.ini") || fileSet.has("conftest.py")) testFrameworks.add("pytest");
      if (pyAll.includes("ruff")) frameworks.add("Ruff");
      if (fileSet.has("uv.lock")) packageManagers.add("uv");
      else if (fileSet.has("poetry.lock")) packageManagers.add("Poetry");
      else if (fileSet.has("Pipfile")) packageManagers.add("Pipenv");
      else packageManagers.add("pip");
      if (fileSet.has("setup.py")) buildSystems.add("setuptools");
      if (pyproject && /\[tool\.poetry\]/.test(pyproject)) buildSystems.add("Poetry");
      for (const entry of ["main.py", "app.py", "run.py", "manage.py", "server.py"]) if (fileSet.has(entry)) entryCandidates.push(entry);
    }

    // Rust
    const cargo = await readSmall(path.join(root, "Cargo.toml"));
    if (cargo !== null) {
      packageManagers.add("Cargo");
      buildSystems.add("Cargo");
      testFrameworks.add("cargo test");
      const deps = parseCargoDeps(cargo);
      addDeps(deps);
      const all = deps.map((d) => d.name);
      if (all.includes("actix-web")) frameworks.add("Actix Web");
      if (all.includes("axum")) frameworks.add("Axum");
      if (all.includes("rocket")) frameworks.add("Rocket");
      if (all.includes("tauri")) frameworks.add("Tauri");
      if (all.includes("bevy")) frameworks.add("Bevy");
      if (all.includes("leptos")) frameworks.add("Leptos");
      if (all.includes("yew")) frameworks.add("Yew");
      if (fileSet.has("src/main.rs")) entryCandidates.push("src/main.rs");
    }
    if (fileSet.has("go.mod")) {
      packageManagers.add("Go modules");
      buildSystems.add("Go");
      testFrameworks.add("go test");
      const goMod = (await readSmall(path.join(root, "go.mod"))) ?? "";
      addDeps(parseGoDeps(goMod));
      if (goMod.includes("github.com/gin-gonic/gin")) frameworks.add("Gin");
      if (goMod.includes("github.com/labstack/echo")) frameworks.add("Echo");
      if (goMod.includes("github.com/gofiber/fiber")) frameworks.add("Fiber");
      entryCandidates.push("main.go");
    }

    // C / C++ / .NET
    if (fileSet.has("CMakeLists.txt")) {
      buildSystems.add("CMake");
      packageManagers.add("CMake");
    }
    if (fileSet.has("Makefile") || fileSet.has("makefile") || fileSet.has("GNUmakefile")) buildSystems.add("Make");
    let dotnet = false;
    for (const e of entries) {
      if (e.dir) continue;
      if (/\.(csproj|fsproj|sln)$/i.test(path.posix.basename(e.path))) {
        dotnet = true;
        break;
      }
    }
    if (dotnet) {
      buildSystems.add("MSBuild");
      packageManagers.add("NuGet");
      testFrameworks.add("dotnet test");
    }
    const detectedTasks = await tasks.detectProject();
    if (detectedTasks.tasks.some((t) => t.kind === "test" && t.id === "cargo:test")) testFrameworks.add("cargo test");
    if (detectedTasks.tasks.some((t) => t.id === "cmake:test")) testFrameworks.add("CTest");

    // Entry points (only existing files, de-duplicated, config-guarded).
    const scanned = [".svelte-kit/generated", "dist", "build"];
    for (const candidate of ["src/main.tsx", "src/main.ts", "src/main.jsx", "src/main.js", "src/index.ts", "src/index.js", "src/index.tsx", "index.ts", "index.js", "index.html", "src/App.tsx", "src/App.jsx", "src/App.vue", "src/App.svelte", "app/page.tsx", "pages/index.tsx", "pages/index.vue", "pages/index.js"]) {
      if (fileSet.has(candidate)) entryCandidates.push(candidate);
    }
    const entryPoints = [...new Set(entryCandidates)].filter((p) => p && !p.startsWith("../") && fileSet.has(p) && !scanned.some((s) => p.startsWith(s))).slice(0, 20);

    // Config files
    const configFiles: string[] = [];
    for (const p of fileSet) {
      if (p.includes("/") && !p.startsWith(".github/")) continue; // root-level only, except workflows
      if (CONFIG_FILE_PATTERNS.some((re) => re.test(p))) configFiles.push(p);
      if (configFiles.length >= 80) break;
    }
    configFiles.sort();

    // Structure: top-level folders + root files
    const structure = [...topDirs.entries()]
      .filter(([name]) => name !== ".")
      .map(([p, v]) => ({ path: p, ...v }))
      .sort((a, b) => b.files - a.files || a.path.localeCompare(b.path))
      .slice(0, 24);
    if (rootFiles > 0) structure.push({ path: ".", files: rootFiles, dirs: 0, bytes: rootBytes });

    return {
      ok: true,
      workspaceId,
      root,
      name: typeof pkg?.name === "string" ? pkg.name : (cargo ? /^\s*name\s*=\s*"([^"]+)"/m.exec(cargo)?.[1] ?? path.basename(root) : path.basename(root)),
      generatedAt: Date.now(),
      cached: false,
      computeMs: 0,
      indexVersion,
      languages,
      frameworks: [...frameworks],
      packageManagers: [...packageManagers],
      buildSystems: [...buildSystems],
      testFrameworks: [...testFrameworks],
      dependencies: { total: runtimeCount + devCount, runtime: runtimeCount, dev: devCount, names: depNames },
      scripts,
      entryPoints,
      configFiles,
      structure,
      summary: {
        files: status.fileCount,
        folders: status.folderCount,
        totalBytes: status.totalBytes,
        recentFiles: recent.slice(0, 15),
      },
      description,
      version,
    };
  }
}

/** Exposed for tests / other services. */
export function fileExistsSync(p: string): boolean {
  return existsSync(p);
}
