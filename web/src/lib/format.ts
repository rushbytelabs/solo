import type { LatencyStats } from "../../../shared/protocol";

export function classNames(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

export function relativeTime(at: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 5) return "now";
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.round(m / 60)}h ago`;
}

export function formatClock(at: number): string {
  const d = new Date(at);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export function formatTokens(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export function formatCost(usd: number): string {
  if (!usd) return "$0.00";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

/** Seconds with one decimal, e.g. `3.3s`; an em dash when unknown. */
export function formatSeconds(ms: number | null | undefined): string {
  return typeof ms === "number" && Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)}s` : "—";
}

export interface LatencyTrend {
  /** Completed turns recorded for this session (history length). */
  turns: number;
  /** Turns averaged (last ≤ 10). */
  window: number;
  avgTtftMs: number | null;
  avgTps: number | null;
  avgTotalMs: number | null;
  /** Latest turn's TTFT minus the average of the earlier turns (negative = faster). */
  deltaTtftMs: number | null;
  /** Latest turn's tok/s minus the average of the earlier turns. */
  deltaTps: number | null;
}

/** Windowed averages + latest-vs-prior deltas over a session's latency history. */
export function summarizeLatency(
  latency: LatencyStats | undefined | null,
  history: LatencyStats[] | undefined | null,
): LatencyTrend | null {
  const all = history && history.length > 0 ? history : latency ? [latency] : [];
  if (all.length === 0) return null;
  const win = all.slice(-10);
  const nums = (values: Array<number | null | undefined>): number[] =>
    values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const mean = (values: number[]): number | null =>
    values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
  const ttfts = nums(win.map((s) => s.ttftMs));
  const tpss = nums(win.map((s) => s.tokensPerSec));
  const totals = nums(win.map((s) => s.totalMs));
  let deltaTtftMs: number | null = null;
  let deltaTps: number | null = null;
  if (win.length >= 2) {
    const prior = win.slice(0, -1);
    const last = win[win.length - 1];
    const priorTtft = mean(nums(prior.map((s) => s.ttftMs)));
    if (last.ttftMs !== null && priorTtft !== null) deltaTtftMs = last.ttftMs - priorTtft;
    const priorTps = mean(nums(prior.map((s) => s.tokensPerSec)));
    if (last.tokensPerSec !== null && priorTps !== null) deltaTps = last.tokensPerSec - priorTps;
  }
  return {
    turns: all.length,
    window: win.length,
    avgTtftMs: mean(ttfts),
    avgTps: mean(tpss),
    avgTotalMs: mean(totals),
    deltaTtftMs,
    deltaTps,
  };
}

/** Compact `3.3s → 3.8s → 2.9s` trail for tooltips. */
export function formatLatencyTrail(history: LatencyStats[] | undefined | null, limit = 8): string {
  if (!history || history.length === 0) return "";
  return history
    .slice(-limit)
    .map((s) => formatSeconds(s.ttftMs))
    .join(" → ");
}

export function shortPath(path: string, max = 34): string {
  if (path.length <= max) return path;
  const head = path.slice(0, 12);
  const tail = path.slice(-(max - 13));
  return `${head}…${tail}`;
}

export interface PatchLine {
  kind: "add" | "del" | "hunk" | "meta" | "ctx";
  text: string;
}

/** Split a unified diff into renderable lines with a simple kind. */
export function splitPatch(patch: string): PatchLine[] {
  return patch.split("\n").map((text) => {
    if (text.startsWith("+++") || text.startsWith("---") || text.startsWith("diff --git") || text.startsWith("index "))
      return { kind: "meta", text };
    if (text.startsWith("@@")) return { kind: "hunk", text };
    if (text.startsWith("+")) return { kind: "add", text };
    if (text.startsWith("-")) return { kind: "del", text };
    return { kind: "ctx", text };
  });
}

/** Clipboard write that tolerates insecure contexts / older browsers. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to the legacy path */
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
