/**
 * Tiny line tokenizer for the Workspace file preview.
 * Not a parser — enough to tint comments, strings, numbers, keywords and JSON
 * keys without shipping a syntax-highlighting dependency.
 */

export type CodeLang = "ts" | "json" | "css" | "html" | "md" | "py" | "hash" | "other";

export type TokenClass = "" | "com" | "str" | "num" | "kw" | "key";

export interface Token {
  text: string;
  cls: TokenClass;
}

const TS_KEYWORDS = new Set([
  "abstract", "as", "async", "await", "break", "case", "catch", "class", "const", "continue", "declare", "default",
  "delete", "do", "else", "enum", "export", "extends", "false", "finally", "for", "from", "function", "get", "if",
  "implements", "import", "in", "instanceof", "interface", "is", "keyof", "let", "namespace", "new", "null", "of",
  "private", "protected", "public", "readonly", "return", "satisfies", "set", "static", "super", "switch", "this",
  "throw", "true", "try", "type", "typeof", "undefined", "var", "void", "while", "yield",
]);

const PY_KEYWORDS = new Set([
  "False", "None", "True", "and", "as", "assert", "async", "await", "break", "case", "class", "continue", "def",
  "del", "elif", "else", "except", "finally", "for", "from", "global", "if", "import", "in", "is", "lambda", "match",
  "nonlocal", "not", "or", "pass", "raise", "return", "try", "while", "with", "yield",
]);

const JSON_KEYWORDS = new Set(["true", "false", "null"]);

const EXT_LANG: Record<string, CodeLang> = {
  ts: "ts", tsx: "ts", js: "ts", jsx: "ts", mjs: "ts", cjs: "ts", mts: "ts", cts: "ts",
  json: "json", jsonc: "json", json5: "json", webmanifest: "json",
  css: "css", scss: "css", less: "css",
  html: "html", htm: "html", svg: "html", xml: "html", vue: "html", svelte: "html",
  md: "md", mdx: "md", markdown: "md",
  py: "py", pyi: "py",
  sh: "hash", bash: "hash", zsh: "hash", yml: "hash", yaml: "hash", toml: "hash", ini: "hash", env: "hash", gitignore: "hash",
};

export function langFromPath(filePath: string): CodeLang {
  const name = filePath.split("/").pop() ?? filePath;
  const lower = name.toLowerCase();
  if (lower === ".gitignore" || lower === ".editorconfig" || lower.startsWith("dockerfile")) return "hash";
  const dot = lower.lastIndexOf(".");
  if (dot <= 0) return "other";
  return EXT_LANG[lower.slice(dot + 1)] ?? "other";
}

const ID_START = /[A-Za-z_$]/;
const ID_PART = /[A-Za-z0-9_$]/;
const DIGIT = /[0-9]/;

function tokenizeMarkdown(line: string): Token[] {
  if (/^\s{0,3}#{1,6}\s/.test(line)) return [{ text: line, cls: "kw" }];
  if (/^\s{0,3}>/.test(line)) return [{ text: line, cls: "com" }];
  if (/^\s{0,3}(```|~~~)/.test(line)) return [{ text: line, cls: "str" }];
  const out: Token[] = [];
  const re = /(`[^`]*`)|(\*\*[^*]+\*\*)|(\[[^\]]*\]\([^)]*\))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) {
    if (m.index > last) out.push({ text: line.slice(last, m.index), cls: "" });
    out.push({ text: m[0], cls: m[1] ? "str" : m[2] ? "kw" : "key" });
    last = m.index + m[0].length;
  }
  if (last < line.length) out.push({ text: line.slice(last), cls: "" });
  return out;
}

/** Split one line into styled tokens. Never throws; unknown syntax stays plain. */
export function tokenizeLine(line: string, lang: CodeLang): Token[] {
  if (!line) return [];
  if (lang === "md") return tokenizeMarkdown(line);

  const out: Token[] = [];
  const push = (text: string, cls: TokenClass = "") => {
    if (text) out.push({ text, cls });
  };
  const keywords = lang === "py" ? PY_KEYWORDS : lang === "json" ? JSON_KEYWORDS : lang === "ts" ? TS_KEYWORDS : null;
  const hashComment = lang === "py" || lang === "hash";
  const slashComment = lang === "ts" || lang === "css";
  let i = 0;

  while (i < line.length) {
    const ch = line[i];

    // Comments
    if (hashComment && ch === "#") {
      push(line.slice(i), "com");
      break;
    }
    if (slashComment && ch === "/" && line[i + 1] === "/") {
      push(line.slice(i), "com");
      break;
    }
    if (ch === "/" && line[i + 1] === "*") {
      const end = line.indexOf("*/", i + 2);
      const stop = end < 0 ? line.length : end + 2;
      push(line.slice(i, stop), "com");
      i = stop;
      continue;
    }
    if (lang === "html" && ch === "<" && line.startsWith("<!--", i)) {
      const end = line.indexOf("-->", i + 4);
      const stop = end < 0 ? line.length : end + 3;
      push(line.slice(i, stop), "com");
      i = stop;
      continue;
    }

    // Strings
    if (ch === '"' || ch === "'" || (ch === "`" && lang === "ts")) {
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === "\\") {
          j += 2;
          continue;
        }
        if (line[j] === ch) {
          j++;
          break;
        }
        j++;
      }
      const text = line.slice(i, j);
      if (lang === "json" && ch === '"' && /^\s*:/.test(line.slice(j))) push(text, "key");
      else push(text, "str");
      i = j;
      continue;
    }

    // Numbers
    if (DIGIT.test(ch) && !ID_PART.test(line[i - 1] ?? "")) {
      let j = i + 1;
      while (j < line.length && /[0-9a-fA-FxX._n]/.test(line[j])) j++;
      push(line.slice(i, j), "num");
      i = j;
      continue;
    }

    // Identifiers / keywords
    if (ID_START.test(ch)) {
      let j = i + 1;
      while (j < line.length && ID_PART.test(line[j])) j++;
      const word = line.slice(i, j);
      if (keywords?.has(word)) push(word, "kw");
      else if (lang === "css" && /^\s*:/.test(line.slice(j)) && !line.slice(0, i).includes("{")) push(word, "key");
      else push(word, "");
      i = j;
      continue;
    }

    // Plain run up to the next interesting character
    let j = i + 1;
    while (j < line.length && !/[A-Za-z0-9_$"'`/#<]/.test(line[j])) j++;
    push(line.slice(i, j), "");
    i = j;
  }

  return out;
}
