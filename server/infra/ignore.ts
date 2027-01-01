/**
 * SOLO infra — gitignore-compatible ignore matching + default index exclusions.
 *
 * Supports the gitignore rules that matter for project indexing:
 *   comments, blank lines, `!` negation, trailing `/` (directory only),
 *   leading or embedded `/` anchoring, `*`, `?`, `**`, `[...]` classes,
 *   nested `.gitignore` files scoped to their own directory.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";

/** Runtime-internal folders that are never listed, indexed, edited or served. */
export const INTERNAL_DIRS = new Set([".git", ".solo", ".opencode"]);

/** Built-in exclusions for the project index (dependencies, build output, caches). */
export const DEFAULT_INDEX_EXCLUDES: string[] = [
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".output",
  ".turbo",
  ".parcel-cache",
  ".cache",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".venv",
  "venv",
  "target",
  ".gradle",
  "vendor",
  ".terraform",
  "*.pyc",
  "*.pyo",
  "*.class",
  "*.o",
  "*.obj",
  "*.pdb",
  "*.min.js.map",
  "*.log",
  "*.tmp",
  ".DS_Store",
  "Thumbs.db",
];

interface Rule {
  base: string; // POSIX relative dir, "" for root
  regex: RegExp;
  negate: boolean;
  dirOnly: boolean;
  /** True when the pattern has no slash and matches a basename at any depth. */
  basename: boolean;
  /** Exact basename for wildcard-free basename rules (`node_modules`), else null. */
  literal: string | null;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Translate a gitignore glob (no anchors) to a regex source string. */
export function globToRegexSource(glob: string): string {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        let j = i;
        while (glob[j + 1] === "*") j++;
        const atSegStart = i === 0 || glob[i - 1] === "/";
        if (glob[j + 1] === "/" && atSegStart) {
          out += "(?:.*/)?";
          i = j + 1;
        } else {
          out += ".*";
          i = j;
        }
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else if (c === "[") {
      let j = i + 1;
      if (glob[j] === "!" || glob[j] === "^") j++;
      if (glob[j] === "]") j++;
      while (j < glob.length && glob[j] !== "]") j++;
      if (j >= glob.length) {
        out += "\\[";
      } else {
        let body = glob.slice(i + 1, j);
        if (body.startsWith("!")) body = "^" + body.slice(1);
        out += `[${body.replace(/\\/g, "\\\\")}]`;
        i = j;
      }
    } else {
      out += escapeRegex(c);
    }
  }
  return out;
}

function compileRule(line: string, base: string): Rule | null {
  let p = line.replace(/(?<!\\)\s+$/, "");
  if (!p || p.startsWith("#")) return null;
  if (p.startsWith("\\#") || p.startsWith("\\!")) p = p.slice(1);
  let negate = false;
  if (p.startsWith("!")) {
    negate = true;
    p = p.slice(1);
  }
  if (!p) return null;
  let dirOnly = false;
  if (p.endsWith("/")) {
    dirOnly = true;
    p = p.replace(/\/+$/, "");
  }
  if (!p) return null;
  // A leading slash anchors the pattern to the .gitignore's own directory.
  const anchored = p.startsWith("/");
  p = p.replace(/^\/+/, "");
  if (!p) return null;
  const hasSlash = p.includes("/");
  const body = globToRegexSource(p);
  const basePrefix = base ? `${escapeRegex(base)}/` : "";
  let regex: RegExp;
  if (anchored || hasSlash) {
    regex = new RegExp(`^${basePrefix}${body}$`);
  } else {
    regex = new RegExp(`^${basePrefix}(?:.*/)?${body}$`);
  }
  const literal = !anchored && !hasSlash && !/[*?[\]]/.test(p) ? p : null;
  return { base, regex, negate, dirOnly, basename: !hasSlash, literal };
}

export function parseGitignore(text: string, baseRel: string): Rule[] {
  const base = baseRel.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const out: Rule[] = [];
  for (const raw of text.replace(/\r\n/g, "\n").split("\n")) {
    const r = compileRule(raw, base);
    if (r) out.push(r);
  }
  return out;
}

function parentDirs(rel: string): string[] {
  const parts = rel.split("/");
  const out: string[] = [];
  for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join("/"));
  return out;
}

export class IgnoreMatcher {
  private rules: Rule[] = [];

  constructor(defaults: string[] = DEFAULT_INDEX_EXCLUDES) {
    for (const pattern of defaults) this.addPattern(pattern, "", "builtin");
  }

  addPattern(pattern: string, baseRel = "", _source = "custom"): void {
    const r = compileRule(pattern, baseRel);
    if (r) this.rules.push(r);
  }

  addGitignore(text: string, baseRel = ""): void {
    for (const r of parseGitignore(text, baseRel)) this.rules.push(r);
  }

  /** Raw gitignore evaluation (no built-ins) — used for display flags. */
  private matchRules(rel: string, isDir: boolean): boolean {
    let ignored = false;
    const segs = rel.split("/");
    const last = segs.length - 1;
    const baseDepths = new Map<string, number>();
    const depthOf = (base: string): number => {
      let d = baseDepths.get(base);
      if (d === undefined) {
        d = base.split("/").length;
        baseDepths.set(base, d);
      }
      return d;
    };
    let ancestors: string[] | null = null;
    for (const rule of this.rules) {
      if (rule.base !== "" && rel !== rule.base && !rel.startsWith(`${rule.base}/`)) continue;
      // Exact basename rules (node_modules, *.log's literal cousins) match by
      // segment equality — no regex per rule per ancestor (the scan hot path).
      if (rule.basename && rule.literal !== null) {
        const from = rule.base ? depthOf(rule.base) : 0;
        for (let i = from; i <= last; i++) {
          if (segs[i] !== rule.literal) continue;
          if (rule.dirOnly && i === last && !isDir) continue;
          ignored = !rule.negate;
          break;
        }
        continue;
      }
      // Direct match: target itself.
      if (rule.regex.test(rel)) {
        if (!rule.dirOnly || isDir) ignored = !rule.negate;
        continue;
      }
      // A rule matching an ancestor directory also covers everything inside it.
      if (ancestors === null) ancestors = parentDirs(rel);
      for (const anc of ancestors) {
        if (rule.base && anc !== rule.base && !anc.startsWith(`${rule.base}/`)) continue;
        if (anc.length <= rule.base.length) continue;
        if (rule.regex.test(anc)) {
          ignored = !rule.negate;
          break;
        }
      }
    }
    return ignored;
  }

  /** True when the path violates built-ins / gitignore / extra exclusions. */
  isIgnored(rel: string, isDir: boolean): boolean {
    if (!rel) return false;
    return this.matchRules(rel, isDir);
  }

  get ruleCount(): number {
    return this.rules.length;
  }
}

/** `.git`, `.solo`, `.opencode` — never part of the user-visible workspace. */
export function isInternalPath(rel: string): boolean {
  let start = 0;
  for (;;) {
    const end = rel.indexOf("/", start);
    const seg = end < 0 ? (start === 0 ? rel : rel.slice(start)) : rel.slice(start, end);
    if (INTERNAL_DIRS.has(seg)) return true;
    if (end < 0) return false;
    start = end + 1;
  }
}

/**
 * Build a matcher for the workspace: gitignore rules loaded lazily per folder
 * by the index scanner via {@link loadGitignoreForDir}.
 */
export async function loadGitignoreForDir(root: string, relDir: string): Promise<string | null> {
  try {
    return await readFile(path.join(root, relDir, ".gitignore"), "utf8");
  } catch {
    return null;
  }
}

/** One-shot loader for the root-level ignores (used by tools that do not walk). */
export async function buildRootMatcher(root: string, extraExcludes: string[]): Promise<IgnoreMatcher> {
  const m = new IgnoreMatcher();
  for (const pattern of extraExcludes) m.addPattern(pattern, "", "settings");
  const gi = await loadGitignoreForDir(root, "");
  if (gi) m.addGitignore(gi, "");
  try {
    const exclude = await readFile(path.join(root, ".git", "info", "exclude"), "utf8");
    m.addGitignore(exclude, "");
  } catch {
    /* no repo */
  }
  return m;
}

/** Simple glob matcher for search path filters (`*.ts`, `src/**`, or substring). */
export function globMatch(pattern: string, rel: string): boolean {
  const pat = pattern.trim().replace(/\\/g, "/");
  if (!pat) return true;
  const anchored = pat.startsWith("/");
  const stripped = pat.replace(/^\/+/, "");
  const hasSlash = stripped.includes("/");
  if (!/[*?[\]]/.test(pat)) {
    if (anchored) return rel === stripped;
    return rel.toLowerCase().includes(stripped.toLowerCase());
  }
  const body = globToRegexSource(stripped);
  const re = anchored || hasSlash ? new RegExp(`^${body}$`) : new RegExp(`(?:^|/)${body}$`);
  return re.test(rel);
}
