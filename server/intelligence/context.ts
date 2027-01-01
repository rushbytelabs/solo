/**
 * SOLO — project-aware context engine.
 *
 * Selects the smallest set of project facts worth sending to the model:
 * project instructions, configuration, active / changed / recent files,
 * verified memory, attachments and relevance-ranked code excerpts. Everything
 * is token-budgeted, deduplicated (by path and content hash), cached by file
 * version and exposed with source references for the timeline / UI.
 */
import type { ContextItem, ContextItemKind, ContextPreview } from "../../shared/intelligence.ts";
import { countOccurrences, estimateTokens, hashText, tokenizeQuery, truncateChars } from "./text.ts";

export interface ContextFs {
  /** All workspace files (relative, forward slashes). */
  walk(): Promise<string[]>;
  /** File content or null when unreadable / binary / missing. */
  read(rel: string): Promise<string | null>;
  /** Optional stat for cache validation. */
  stat?(rel: string): Promise<{ mtimeMs: number; size: number } | null>;
  /** Files changed in git (relative paths). */
  gitChanged?(): Promise<string[]>;
  /** Path of the file currently open in the editor. */
  activeFile?(): string | null;
}

export interface ContextAttachmentInput {
  name: string;
  kind: string;
  path?: string;
  content?: string;
}

export interface BuildContextOptions {
  query: string;
  attachments?: ContextAttachmentInput[];
  memoryText?: string;
  budgetTokens?: number;
  excludePaths?: string[];
  /** Latest terminal output worth showing the model. */
  terminalOutput?: string;
  force?: boolean;
}

export interface ProjectProfile {
  stack: string[];
  languages: string[];
  instructions: string[];
  entryPoints: string[];
  topDirs: string[];
  fileCount: number;
  packageName?: string;
  scripts: Record<string, string>;
}

export const DEFAULT_CONTEXT_BUDGET = 6000;

const INSTRUCTION_NAMES = new Set(["agents.md", "claude.md", ".cursorrules", "copilot-instructions.md", "contributing.md"]);
const CONFIG_NAMES = new Set([
  "package.json",
  "tsconfig.json",
  "tsconfig.base.json",
  "pyproject.toml",
  "requirements.txt",
  "cargo.toml",
  "go.mod",
  "composer.json",
  "gemfile",
  "pom.xml",
  "build.gradle",
  "makefile",
  "dockerfile",
  "opencode.json",
  "opencode.jsonc",
  "vite.config.ts",
  "vite.config.js",
  "next.config.js",
  "next.config.mjs",
  "next.config.ts",
  "webpack.config.js",
  "eslint.config.js",
  "eslint.config.mjs",
  ".eslintrc",
  ".eslintrc.json",
]);
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|bmp|avif|pdf|zip|gz|tgz|7z|rar|exe|dll|so|dylib|bin|woff2?|ttf|otf|eot|mp3|mp4|mov|wav|ogg|webm|wasm|sqlite|db|class|jar)$/i;
const MAX_FILE_BYTES = 512 * 1024;

interface FileCacheEntry {
  content: string | null;
  tokens: number;
  hash: string;
  mtimeMs?: number;
  size?: number;
  scannedAt: number;
}

export class ContextEngine {
  private readonly fs: ContextFs;
  private readonly defaultBudget: number;
  private readonly cacheTtlMs: number;
  private readonly now: () => number;
  private readonly fileCache = new Map<string, FileCacheEntry>();
  private previewCache: { key: string; at: number; version: number; preview: ContextPreview } | null = null;
  private profileCache: { version: number; profile: ProjectProfile } | null = null;
  private version = 1;
  private touched: Array<{ path: string; at: number }> = [];
  private terminalOutput = "";
  private extraInstructions: string[] = [];

  constructor(opts: {
    fs: ContextFs;
    budgetTokens?: number;
    cacheTtlMs?: number;
    now?: () => number;
    extraInstructions?: string[];
  }) {
    this.fs = opts.fs;
    this.defaultBudget = Math.max(200, opts.budgetTokens ?? DEFAULT_CONTEXT_BUDGET);
    this.cacheTtlMs = Math.max(0, opts.cacheTtlMs ?? 4000);
    this.now = opts.now ?? (() => Date.now());
    this.extraInstructions = opts.extraInstructions ?? [];
  }

  get versionNumber(): number {
    return this.version;
  }

  /** Record a file the agent/user touched; used for recency scoring. */
  recordTouched(rel: string): void {
    const clean = normalizeRel(rel);
    if (!clean) return;
    this.touched = this.touched.filter((t) => t.path !== clean);
    this.touched.unshift({ path: clean, at: this.now() });
    if (this.touched.length > 20) this.touched.length = 20;
    this.invalidate([clean]);
  }

  recordTerminal(output: string): void {
    this.terminalOutput = truncateChars(output, 4000);
  }

  setExtraInstructions(instructions: string[]): void {
    this.extraInstructions = instructions;
    this.invalidate(undefined, true);
  }

  /** Invalidate one or more files (or everything). Bumps the context version. */
  invalidate(paths?: string[], profileAlso = false): void {
    this.version++;
    this.previewCache = null;
    if (!paths) {
      this.fileCache.clear();
      this.profileCache = null;
      return;
    }
    for (const raw of paths) {
      const rel = normalizeRel(raw);
      if (rel) this.fileCache.delete(rel);
    }
    if (profileAlso) this.profileCache = null;
  }

  /** Drop cached previews and file entries modified on disk since the last read. */
  async syncInvalidation(): Promise<boolean> {
    const files = await this.safeWalk();
    const present = new Set(files);
    let changed = false;
    for (const known of [...this.fileCache.keys()]) {
      if (!present.has(known)) {
        this.fileCache.delete(known);
        changed = true;
      }
    }
    if (this.fs.stat) {
      for (const rel of files) {
        const cached = this.fileCache.get(rel);
        if (!cached) continue;
        const st = await this.fs.stat(rel).catch(() => null);
        if (!st) continue;
        if (cached.mtimeMs !== st.mtimeMs || cached.size !== st.size) {
          this.fileCache.delete(rel);
          changed = true;
        }
      }
    }
    if (changed) this.invalidate(undefined, true);
    return changed;
  }

  private async safeWalk(): Promise<string[]> {
    try {
      const files = await this.fs.walk();
      return files.map(normalizeRel).filter(Boolean).sort();
    } catch {
      return [];
    }
  }

  private async readCached(rel: string): Promise<FileCacheEntry> {
    const cached = this.fileCache.get(rel);
    if (cached) {
      if (!this.fs.stat) return cached;
      const st = await this.fs.stat(rel).catch(() => null);
      if (st && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached;
    }
    let content: string | null = null;
    let mtimeMs: number | undefined;
    let size: number | undefined;
    try {
      const st = this.fs.stat ? await this.fs.stat(rel).catch(() => null) : null;
      if (st) {
        mtimeMs = st.mtimeMs;
        size = st.size;
      }
      if (size !== undefined && size > MAX_FILE_BYTES) content = null;
      else if (BINARY_EXT.test(rel)) content = null;
      else content = await this.fs.read(rel);
      if (content !== null && (content.includes("\u0000") || looksBinary(content))) content = null;
    } catch {
      content = null;
    }
    const entry: FileCacheEntry = {
      content,
      tokens: content ? estimateTokens(content) : 0,
      hash: content ? hashText(content) : "",
      mtimeMs,
      size,
      scannedAt: this.now(),
    };
    this.fileCache.set(rel, entry);
    return entry;
  }

  async profile(): Promise<ProjectProfile> {
    if (this.profileCache && this.profileCache.version === this.version) return this.profileCache.profile;
    const files = await this.safeWalk();
    const languages = new Map<string, number>();
    const topDirs = new Map<string, number>();
    const instructions: string[] = [];
    for (const rel of files) {
      const ext = (rel.match(/(\.[A-Za-z0-9]+)$/)?.[1] ?? "").toLowerCase();
      const language = LANGUAGE_BY_EXT[ext];
      if (language) languages.set(language, (languages.get(language) ?? 0) + 1);
      const top = rel.includes("/") ? rel.split("/")[0] : "(root)";
      topDirs.set(top, (topDirs.get(top) ?? 0) + 1);
      const base = rel.split("/").pop()?.toLowerCase() ?? "";
      if (INSTRUCTION_NAMES.has(base) && rel.split("/").length <= 3) instructions.push(rel);
    }
    const stack = new Set<string>();
    const sortedLangs = [...languages.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k);
    for (const lang of sortedLangs) {
      if (lang === "TypeScript") stack.add("TypeScript");
      if (lang === "JavaScript") stack.add("JavaScript");
      if (lang === "Python") stack.add("Python");
      stack.add(lang);
    }
    let packageName: string | undefined;
    const scripts: Record<string, string> = {};
    let entryPoints: string[] = [];

    const pkg = await this.readCached("package.json");
    if (pkg.content) {
      try {
        const parsed = JSON.parse(pkg.content) as {
          name?: string;
          main?: string;
          module?: string;
          scripts?: Record<string, string>;
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
        };
        packageName = typeof parsed.name === "string" ? parsed.name : undefined;
        if (parsed.main) entryPoints.push(normalizeRel(parsed.main));
        for (const [name, cmd] of Object.entries(parsed.scripts ?? {})) {
          if (typeof cmd === "string" && Object.keys(scripts).length < 12) scripts[name] = cmd;
        }
        const deps = { ...(parsed.dependencies ?? {}), ...(parsed.devDependencies ?? {}) };
        const depMap: Array<[string, string]> = [
          ["react", "React"],
          ["next", "Next.js"],
          ["vue", "Vue"],
          ["svelte", "Svelte"],
          ["vite", "Vite"],
          ["express", "Express"],
          ["fastify", "Fastify"],
          ["hono", "Hono"],
          ["electron", "Electron"],
          ["@tauri-apps/api", "Tauri"],
          ["tailwindcss", "Tailwind CSS"],
          ["typescript", "TypeScript"],
          ["three", "Three.js"],
          ["remotion", "Remotion"],
          ["prisma", "Prisma"],
          ["drizzle-orm", "Drizzle"],
        ];
        for (const [dep, label] of depMap) if (dep in deps) stack.add(label);
      } catch {
        /* malformed package.json: still listed as config */
      }
    }
    if (files.includes("Cargo.toml")) stack.add("Cargo");
    if (files.includes("go.mod")) stack.add("Go modules");
    if (files.includes("pyproject.toml")) stack.add("pyproject");
    if (files.includes("requirements.txt")) stack.add("pip");
    if (files.includes("Dockerfile")) stack.add("Docker");
    for (const guess of ["src/index.ts", "src/main.tsx", "src/App.tsx", "src/main.ts", "server/index.ts", "index.ts", "index.js", "main.py", "app.py", "src-tauri/src/main.rs", "src/main.rs", "cmd/main.go"]) {
      if (files.includes(guess) && !entryPoints.includes(guess)) entryPoints.push(guess);
    }
    entryPoints = entryPoints.slice(0, 8);
    const profile: ProjectProfile = {
      stack: [...stack].slice(0, 12),
      languages: sortedLangs.slice(0, 8),
      instructions,
      entryPoints,
      topDirs: [...topDirs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([d]) => d),
      fileCount: files.length,
      ...(packageName ? { packageName } : {}),
      scripts,
    };
    this.profileCache = { version: this.version, profile };
    return profile;
  }

  async build(opts: BuildContextOptions): Promise<ContextPreview> {
    const now = this.now();
    const budget = Math.max(200, opts.budgetTokens ?? this.defaultBudget);
    const query = opts.query ?? "";
    const terms = tokenizeQuery(query);
    const prof = await this.profile();
    await this.syncInvalidation();

    const attachKey = (opts.attachments ?? []).map((a) => `${a.kind}:${a.name}:${a.path ?? ""}:${a.content ? hashText(a.content) : ""}`).join("|");
    const key = hashText(`${query}\u0000${budget}\u0000${opts.memoryText ?? ""}\u0000${attachKey}\u0000${opts.terminalOutput ?? ""}\u0000${(opts.excludePaths ?? []).join(",")}`);
    if (!opts.force && this.previewCache && this.previewCache.key === key && this.previewCache.version === this.version && now - this.previewCache.at < this.cacheTtlMs) {
      return { ...this.previewCache.preview, cacheHit: true, items: this.previewCache.preview.items.map((i) => ({ ...i })) };
    }

    const excluded = new Set((opts.excludePaths ?? []).map(normalizeRel));
    const files = (await this.safeWalk()).filter((f) => !excluded.has(f));
    const fileSet = new Set(files);
    const candidates: Array<ContextItem & { hash?: string }> = [];
    const seenPaths = new Set<string>();

    const push = (item: ContextItem & { hash?: string }) => {
      const existing = candidates.find((c) => c.path === item.path);
      if (existing) {
        // Active / changed markers upgrade the kind of an already-queued file.
        if (item.kind === "active" || item.kind === "changed") existing.kind = item.kind;
        if (item.score > existing.score) existing.score = item.score;
        return;
      }
      seenPaths.add(item.path);
      candidates.push(item);
    };

    // 1. Project instructions (highest priority).
    const instructionPaths = new Set<string>([...prof.instructions, ...this.extraInstructions.filter((p) => fileSet.has(normalizeRel(p)))]);
    for (const rel of instructionPaths) {
      if (excluded.has(rel)) continue;
      const entry = await this.readCached(rel);
      if (entry.content === null) continue;
      const content = truncateChars(entry.content, Math.min(6500, Math.max(1200, Math.floor(budget * 0.3) * 4)));
      push({
        path: rel,
        kind: "instruction",
        score: 100,
        tokens: estimateTokens(content),
        content,
        reason: "project instructions",
        hash: entry.hash,
      });
    }
    for (const raw of this.extraInstructions) {
      if (raw.includes("\n") || !fileSet.has(normalizeRel(raw))) {
        const content = truncateChars(raw, 6000);
        if (!content.trim()) continue;
        const path = raw.includes("\n") ? "(project instructions)" : normalizeRel(raw);
        if (seenPaths.has(path) && raw.includes("\n")) continue;
        push({ path, kind: "instruction", score: 98, tokens: estimateTokens(content), content, reason: "configured instructions", hash: hashText(content) });
      }
    }

    // 2. Attachments.
    let attachmentIndex = 0;
    for (const att of opts.attachments ?? []) {
      attachmentIndex++;
      const rel = att.path ? normalizeRel(att.path) : "";
      let content = att.content;
      let path = rel || `(attachment ${att.name})`;
      if (content === undefined && rel && fileSet.has(rel)) {
        const entry = await this.readCached(rel);
        content = entry.content ?? undefined;
      }
      if (content === undefined) continue;
      const capped = truncateChars(content, Math.max(800, Math.floor(budget * 0.25)) * 4);
      const tokens = estimateTokens(capped);
      push({
        path: rel || `(attachment ${attachmentIndex}: ${att.name})`,
        kind: "attachment",
        score: 105,
        tokens,
        content: capped,
        reason: `attachment (${att.kind})`,
        hash: hashText(capped),
      });
    }

    // 3. Active editor file.
    const active = this.fs.activeFile ? normalizeRel(this.fs.activeFile() ?? "") : "";
    if (active && fileSet.has(active) && !excluded.has(active)) {
      const entry = await this.readCached(active);
      if (entry.content !== null) {
        const capped = truncateChars(entry.content, 3600);
        push({ path: active, kind: "active", score: 80, tokens: estimateTokens(capped), content: capped, reason: "open in editor", hash: entry.hash });
      }
    }

    // 4. Git changed files.
    let gitChanged: string[] = [];
    if (this.fs.gitChanged) {
      try {
        gitChanged = (await this.fs.gitChanged()).map(normalizeRel).filter((f) => fileSet.has(f) && !excluded.has(f));
      } catch {
        gitChanged = [];
      }
    }
    for (const rel of gitChanged.slice(0, 25)) {
      const entry = await this.readCached(rel);
      if (entry.content === null) continue;
      const relevant = matchTerms(entry.content, terms);
      const capped = truncateChars(entry.content, 1400);
      push({ path: rel, kind: "changed", score: 62 + Math.min(10, relevant), tokens: estimateTokens(capped), content: capped, reason: "changed in git", hash: entry.hash });
    }

    // 5. Recently touched files.
    for (const t of this.touched.slice(0, 8)) {
      if (!fileSet.has(t.path) || excluded.has(t.path)) continue;
      const entry = await this.readCached(t.path);
      if (entry.content === null) continue;
      const capped = truncateChars(entry.content, 1200);
      push({ path: t.path, kind: "active", score: 58, tokens: estimateTokens(capped), content: capped, reason: "recently modified", hash: entry.hash });
    }

    // 6. Memory (verified facts only).
    if (opts.memoryText && opts.memoryText.trim()) {
      const content = truncateChars(opts.memoryText, 2400);
      push({ path: "(project memory)", kind: "memory", score: 54, tokens: estimateTokens(content), content, reason: "verified project memory", hash: hashText(content) });
    }

    // 7. Terminal output.
    const terminal = opts.terminalOutput ?? this.terminalOutput;
    if (terminal && terminal.trim()) {
      const content = truncateChars(terminal, 1800);
      push({ path: "(terminal output)", kind: "attachment", score: 52, tokens: estimateTokens(content), content, reason: "latest terminal output", hash: hashText(content) });
    }

    // 8. Relevance-ranked workspace files.
    const scored: Array<{ rel: string; score: number; entry: FileCacheEntry; contentScore: number }> = [];
    for (const rel of files.slice(0, 800)) {
      if (excluded.has(rel) || seenPaths.has(rel)) continue;
      if (CONFIG_NAMES.has(baseName(rel).toLowerCase())) {
        const entry = await this.readCached(rel);
        if (entry.content === null) continue;
        const capped = truncateChars(entry.content, rel === "package.json" ? 1800 : 900);
        const boost = matchTerms(capped, terms);
        push({
          path: rel,
          kind: "config",
          score: 46 + boost,
          tokens: estimateTokens(capped),
          content: capped,
          reason: "project configuration",
          hash: entry.hash,
        });
        continue;
      }
      if (terms.length === 0) continue;
      const lowerRel = rel.toLowerCase();
      let fileScore = 0;
      for (const term of terms) {
        if (baseName(lowerRel).includes(term)) fileScore += 7;
        else if (lowerRel.includes(term)) fileScore += 3;
      }
      scored.push({ rel, score: fileScore, entry: { content: null, tokens: 0, hash: "", scannedAt: now }, contentScore: 0 });
    }
    if (terms.length > 0) {
      // Read content only for the most promising files first (bounded scan).
      const ordered = scored.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel)).slice(0, 260);
      const withContent: typeof ordered = [];
      for (const row of ordered) {
        const entry = await this.readCached(row.rel);
        if (entry.content === null) continue;
        const matches = matchTerms(entry.content, terms);
        if (matches === 0 && row.score === 0) continue;
        const contentScore = matches * 2;
        if (row.score + contentScore < 2) continue;
        withContent.push({ ...row, entry, contentScore });
      }
      withContent.sort((a, b) => b.score + b.contentScore - (a.score + a.contentScore) || a.rel.localeCompare(b.rel));
      for (const row of withContent.slice(0, 14)) {
        const full = row.entry.content as string;
        const maxChars = 2200;
        let content = full;
        let score = row.score + row.contentScore;
        let lines: [number, number] | undefined;
        if (full.length > maxChars) {
          const excerpt = excerptAround(full, terms, maxChars);
          content = excerpt.text;
          lines = [excerpt.startLine, excerpt.endLine];
        }
        // Small files without direct matches are only mildly useful.
        if (row.contentScore === 0) score = Math.max(2, score - 2);
        push({
          path: row.rel,
          kind: "match",
          score,
          tokens: estimateTokens(content),
          content,
          ...(lines ? { lines } : {}),
          reason: lines ? `matching excerpt (lines ${lines[0]}-${lines[1]})` : "relevant file",
          hash: row.entry.hash,
        });
      }
    }

    // Workspace map fallback for empty / tiny queries.
    if (terms.length === 0) {
      const map = [
        `Project: ${prof.packageName ?? baseName(files[0] ?? "workspace")} — ${prof.fileCount} files`,
        prof.stack.length ? `Stack: ${prof.stack.join(", ")}` : "",
        prof.topDirs.length ? `Top-level: ${prof.topDirs.join(", ")}` : "",
        "Files:",
        ...files.slice(0, 60).map((f) => `  ${f}`),
        files.length > 60 ? `  … and ${files.length - 60} more` : "",
      ]
        .filter(Boolean)
        .join("\n");
      push({ path: "(workspace map)", kind: "match", score: 10, tokens: estimateTokens(map), content: map, reason: "project structure overview", hash: hashText(map) });
    }

    // Dedupe by content hash, keeping the higher-priority copy.
    candidates.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
    const seenHashes = new Map<string, string>();
    const unique: typeof candidates = [];
    for (const cand of candidates) {
      const h = cand.hash ?? hashText(cand.content);
      const prior = seenHashes.get(h);
      if (prior) continue;
      seenHashes.set(h, cand.path);
      unique.push(cand);
    }

    // Budget: greedy by score, per-item cap scaled to the budget.
    const items: ContextItem[] = [];
    const dropped: ContextPreview["dropped"] = [];
    let total = 0;
    const maxItemTokens = Math.max(250, Math.floor(budget * 0.34));
    for (const cand of unique) {
      let content = cand.content;
      let tokens = cand.tokens;
      if (tokens > maxItemTokens) {
        content = truncateChars(content, maxItemTokens * 4);
        tokens = estimateTokens(content);
      }
      if (total + tokens > budget) {
        if (dropped.length < 40) dropped.push({ path: cand.path, reason: "token budget exhausted", tokens });
        continue;
      }
      const item: ContextItem = {
        path: cand.path,
        kind: cand.kind as ContextItemKind,
        score: Math.round(cand.score * 10) / 10,
        tokens,
        content,
        reason: cand.reason,
        ...(cand.lines ? { lines: cand.lines } : {}),
      };
      items.push(item);
      total += tokens;
    }
    // Present in priority order, instructions first.
    items.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));

    const preview: ContextPreview = {
      query,
      budgetTokens: budget,
      totalTokens: total,
      items,
      dropped,
      profile: {
        stack: prof.stack,
        languages: prof.languages,
        instructions: prof.instructions,
        entryPoints: prof.entryPoints,
        topDirs: prof.topDirs,
        fileCount: prof.fileCount,
      },
      cacheHit: false,
      version: this.version,
      generatedAt: now,
    };
    this.previewCache = { key, at: now, version: this.version, preview };
    return preview;
  }

  /** Render a selected context preview as a prompt block with source references. */
  format(preview: ContextPreview): string {
    if (preview.items.length === 0) return "";
    const out: string[] = ["## Relevant project context (selected — not the whole project)", ""];
    for (const item of preview.items) {
      const isPseudo = item.path.startsWith("(");
      if (isPseudo) {
        out.push(`### ${item.path}`, item.content, "");
      } else {
        const label = item.lines ? `${item.path} (lines ${item.lines[0]}–${item.lines[1]})` : item.path;
        out.push(`### ${label} — ${item.reason}`, "```" + langForPath(item.path), item.content, "```", "");
      }
    }
    return out.join("\n").trim();
  }
}

// ── helpers ────────────────────────────────────────────────────────────────

const LANGUAGE_BY_EXT: Record<string, string> = {
  ".ts": "TypeScript",
  ".tsx": "TypeScript",
  ".mts": "TypeScript",
  ".cts": "TypeScript",
  ".js": "JavaScript",
  ".jsx": "JavaScript",
  ".mjs": "JavaScript",
  ".cjs": "JavaScript",
  ".py": "Python",
  ".rs": "Rust",
  ".go": "Go",
  ".java": "Java",
  ".kt": "Kotlin",
  ".c": "C",
  ".h": "C",
  ".cpp": "C++",
  ".cc": "C++",
  ".cs": "C#",
  ".rb": "Ruby",
  ".php": "PHP",
  ".swift": "Swift",
  ".html": "HTML",
  ".css": "CSS",
  ".scss": "SCSS",
  ".vue": "Vue",
  ".svelte": "Svelte",
  ".sql": "SQL",
  ".sh": "Shell",
  ".ps1": "PowerShell",
};

function normalizeRel(rel: string): string {
  return String(rel ?? "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "")
    .trim();
}

function baseName(rel: string): string {
  return rel.split("/").pop() ?? rel;
}

function looksBinary(text: string): boolean {
  const sample = text.slice(0, 512);
  let weird = 0;
  for (let i = 0; i < sample.length; i++) {
    const c = sample.charCodeAt(i);
    if (c === 0) return true;
    if (c < 9 || (c > 13 && c < 32)) weird++;
  }
  return weird > sample.length * 0.1;
}

function matchTerms(content: string, terms: string[]): number {
  if (terms.length === 0) return 0;
  const lower = content.toLowerCase();
  let score = 0;
  for (const term of terms) {
    const count = countOccurrences(lower, term);
    if (count > 0) score += Math.min(count, 6) * (term.length >= 5 ? 1.5 : 1);
  }
  return Math.min(40, score);
}

function excerptAround(content: string, terms: string[], maxChars: number): { text: string; startLine: number; endLine: number } {
  const lower = content.toLowerCase();
  let at = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx >= 0 && (at < 0 || idx < at)) at = idx;
  }
  if (at < 0) at = 0;
  const half = Math.floor(maxChars / 2);
  let start = Math.max(0, at - half);
  let end = Math.min(content.length, start + maxChars);
  start = Math.max(0, end - maxChars);
  // Snap to line boundaries where possible.
  if (start > 0) {
    const nl = content.indexOf("\n", start);
    if (nl >= 0 && nl < at) start = nl + 1;
  }
  if (end < content.length) {
    const nl = content.lastIndexOf("\n", end);
    if (nl > at) end = nl;
  }
  const before = content.slice(0, start);
  const startLine = before.split("\n").length;
  const endLine = startLine + content.slice(start, end).split("\n").length - 1;
  const prefix = start > 0 ? "…\n" : "";
  const suffix = end < content.length ? "\n…" : "";
  return { text: `${prefix}${content.slice(start, end)}${suffix}`, startLine, endLine };
}

function langForPath(rel: string): string {
  const ext = rel.match(/(\.[A-Za-z0-9]+)$/)?.[1]?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    ".ts": "ts",
    ".tsx": "tsx",
    ".js": "js",
    ".jsx": "jsx",
    ".json": "json",
    ".md": "md",
    ".py": "py",
    ".rs": "rs",
    ".go": "go",
    ".css": "css",
    ".html": "html",
    ".yml": "yml",
    ".yaml": "yaml",
    ".toml": "toml",
    ".sh": "sh",
  };
  return map[ext] ?? "";
}
