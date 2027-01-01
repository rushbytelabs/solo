/**
 * SOLO — small fuzzy matcher for the command palette and quick open.
 *
 * Exact substring matches rank first; otherwise a subsequence match scores
 * word-boundary hits, consecutive runs and early positions. Returns the
 * matched character positions so callers can highlight them.
 */

export interface FuzzyHit {
  score: number;
  positions: number[];
}

const BOUNDARY = /[\\/\s._\-:]/;

export function fuzzyMatch(query: string, target: string): FuzzyHit | null {
  const q = query.trim().toLowerCase();
  if (!q) return { score: 0, positions: [] };
  const t = target.toLowerCase();

  // Exact substring — highest signal, contiguous highlight.
  const at = t.indexOf(q);
  if (at >= 0) {
    const positions: number[] = [];
    for (let i = 0; i < q.length; i++) positions.push(at + i);
    let score = 1000 - at * 2 - (target.length - q.length) * 0.6;
    if (at === 0) score += 160;
    else if (BOUNDARY.test(target[at - 1] ?? "")) score += 90;
    return { score, positions };
  }

  // Subsequence match.
  const positions: number[] = [];
  let ti = 0;
  let prev = -1;
  let run = 0;
  let score = 0;
  let matched = 0;
  for (let qi = 0; qi < q.length; qi++) {
    const ch = q[qi];
    if (ch === " ") continue;
    let found = -1;
    while (ti < t.length) {
      if (t[ti] === ch) {
        found = ti;
        break;
      }
      ti++;
    }
    if (found < 0) return null;
    const boundary = found === 0 || BOUNDARY.test(t[found - 1] ?? "");
    if (found === prev + 1) run += 1;
    else run = 0;
    score += 12 + (boundary ? 16 : 0) + run * 7 - Math.min(6, found - prev - 1);
    positions.push(found);
    prev = found;
    ti = found + 1;
    matched++;
  }
  if (matched === 0) return null;
  score -= target.length * 0.12;
  return { score, positions };
}

export interface Ranked<T> {
  item: T;
  hit: FuzzyHit;
}

export function fuzzyRank<T>(
  query: string,
  items: readonly T[],
  key: (item: T) => string,
  limit = 80,
): Ranked<T>[] {
  const out: Ranked<T>[] = [];
  for (const item of items) {
    const hit = fuzzyMatch(query, key(item));
    if (hit) out.push({ item, hit });
  }
  out.sort((a, b) => b.hit.score - a.hit.score);
  return out.slice(0, limit);
}

/** Split `text` into highlighted / plain runs using matcher positions. */
export function highlightRuns(text: string, positions: readonly number[]): Array<{ text: string; hit: boolean }> {
  if (positions.length === 0) return [{ text, hit: false }];
  const set = new Set(positions);
  const runs: Array<{ text: string; hit: boolean }> = [];
  let cur = "";
  let curHit = set.has(0);
  for (let i = 0; i < text.length; i++) {
    const hit = set.has(i);
    if (hit !== curHit && cur) {
      runs.push({ text: cur, hit: curHit });
      cur = "";
    }
    curHit = hit;
    cur += text[i];
  }
  if (cur) runs.push({ text: cur, hit: curHit });
  return runs;
}
