/** Small text utilities shared by the intelligence modules. */

export function estimateTokens(text: string): number {
  if (!text) return 0;
  // ~4 characters per token is the usual planning heuristic; count words too
  // so code and CJK text are not wildly underestimated.
  const chars = Math.ceil(text.length / 4);
  const words = text.trim() ? Math.ceil(text.trim().split(/\s+/).length * 1.2) : 0;
  return Math.max(1, chars, words);
}

export function truncateText(text: string, max: number): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

export function truncateChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars);
}

const STOP_WORDS = new Set([
  "the", "a", "an", "and", "or", "but", "of", "to", "in", "on", "at", "for", "with", "from", "by", "as", "is",
  "are", "was", "were", "be", "been", "being", "it", "its", "this", "that", "these", "those", "i", "we", "you",
  "they", "he", "she", "me", "my", "our", "your", "their", "please", "can", "could", "would", "should", "will",
  "do", "does", "did", "have", "has", "had", "not", "no", "yes", "so", "if", "then", "than", "into", "about",
  "what", "which", "who", "how", "why", "when", "where", "make", "add", "get", "let", "need", "want", "all",
]);

/** Lowercased search terms, api/identifier fragments split on _ - . / and camelCase. */
export function tokenizeQuery(text: string): string[] {
  const out = new Set<string>();
  const lower = text.toLowerCase();
  for (const word of lower.split(/[^a-z0-9_$]+/)) {
    if (!word) continue;
    if (word.length >= 2 && !STOP_WORDS.has(word)) out.add(word);
    if (word.includes("_")) {
      for (const part of word.split("_")) if (part.length >= 3 && !STOP_WORDS.has(part)) out.add(part);
    }
  }
  // camelCase fragments from the original text
  for (const m of text.matchAll(/[A-Z][a-z]{2,}|[a-z]{3,}[A-Z][A-Za-z]*/g)) {
    const w = m[0].toLowerCase();
    if (!STOP_WORDS.has(w)) out.add(w);
  }
  return [...out].slice(0, 24);
}

export function countOccurrences(haystackLower: string, needleLower: string): number {
  if (!needleLower) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystackLower.indexOf(needleLower, from);
    if (at < 0) break;
    count++;
    from = at + needleLower.length;
    if (count > 200) break;
  }
  return count;
}

/** Cheap non-cryptographic string hash (FNV-1a, 32-bit hex). */
export function hashText(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

export function shaLike(text: string, len = 12): string {
  // Two seeded FNV variants to reduce collisions for content-addressing.
  const a = hashText(text);
  const b = hashText(`${text.length}:${text.slice(0, 64)}:${text.slice(-64)}`);
  return (a + b).slice(0, len);
}

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function shortLine(text: string, max = 100): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
