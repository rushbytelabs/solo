/**
 * SOLO — user preferences.
 *
 * One localStorage record (`solo.prefs.v1`) holds every appearance and
 * behaviour option; values are validated on read so an edited or stale record
 * can never break the interface. Changing a preference applies live to
 * `<html>` data attributes / CSS variables and notifies React subscribers.
 */
import { useSyncExternalStore } from "react";

export type SendKey = "enter" | "mod-enter";
export type Density = "comfortable" | "compact";

export interface AccentOption {
  id: string;
  label: string;
  base: string;
  rgb: string;
}

export const ACCENTS = [
  { id: "violet", label: "Violet", base: "#9184f5", rgb: "145, 132, 245" },
  { id: "teal", label: "Teal", base: "#5eead4", rgb: "94, 234, 212" },
  { id: "blue", label: "Blue", base: "#60a5fa", rgb: "96, 165, 250" },
  { id: "pink", label: "Pink", base: "#f472b6", rgb: "244, 114, 182" },
  { id: "amber", label: "Amber", base: "#fbbf24", rgb: "251, 191, 36" },
] as const satisfies readonly AccentOption[];

export type AccentId = (typeof ACCENTS)[number]["id"];

export interface Prefs {
  /** Enter sends, or Ctrl/Cmd+Enter sends (Enter then adds a newline). */
  sendKey: SendKey;
  /** Comfortable or compact spacing in the conversation feed. */
  density: Density;
  /** Accent colour used across buttons, focus rings and highlights. */
  accent: AccentId;
  /** Show the model's thought process blocks in the transcript. */
  showReasoning: boolean;
  /** Show a time stamp on each message. */
  showStamps: boolean;
  /** Follow new output automatically while the agent is streaming. */
  autoScroll: boolean;
  /** Desktop notification when a finished reply arrives while the window is in the background. */
  notifyDone: boolean;
  /** Short chime when a reply finishes. */
  soundDone: boolean;
}

export const DEFAULT_PREFS: Prefs = {
  sendKey: "enter",
  density: "comfortable",
  accent: "violet",
  showReasoning: true,
  showStamps: false,
  autoScroll: true,
  notifyDone: false,
  soundDone: false,
};

const STORAGE_KEY = "solo.prefs.v2";
/** v1 record: same shape, but teal was the old default accent. Migrated on read. */
const LEGACY_PREFS_KEY = "solo.prefs.v1";

function isAccent(value: unknown): value is AccentId {
  return typeof value === "string" && ACCENTS.some((a) => a.id === value);
}

function sanitize(raw: unknown): Prefs {
  const out: Prefs = { ...DEFAULT_PREFS };
  if (!raw || typeof raw !== "object") return out;
  const r = raw as Record<string, unknown>;
  if (r.sendKey === "enter" || r.sendKey === "mod-enter") out.sendKey = r.sendKey;
  if (r.density === "comfortable" || r.density === "compact") out.density = r.density;
  if (isAccent(r.accent)) out.accent = r.accent;
  if (typeof r.showReasoning === "boolean") out.showReasoning = r.showReasoning;
  if (typeof r.showStamps === "boolean") out.showStamps = r.showStamps;
  if (typeof r.autoScroll === "boolean") out.autoScroll = r.autoScroll;
  if (typeof r.notifyDone === "boolean") out.notifyDone = r.notifyDone;
  if (typeof r.soundDone === "boolean") out.soundDone = r.soundDone;
  return out;
}

function load(): Prefs {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw) return sanitize(JSON.parse(raw));
    const legacy = window.localStorage.getItem(LEGACY_PREFS_KEY);
    if (legacy) {
      // The first release defaulted to teal; carry everything else forward but
      // start existing profiles on the new violet default.
      const migrated = sanitize(JSON.parse(legacy));
      if (migrated.accent === "teal") migrated.accent = "violet";
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(migrated));
      return migrated;
    }
  } catch {
    /* storage blocked — defaults */
  }
  return { ...DEFAULT_PREFS };
}

function apply(p: Prefs): void {
  const root = document.documentElement;
  root.dataset.density = p.density;
  if (p.accent === "violet") {
    // The stylesheet's :root tokens already are the violet palette.
    root.style.removeProperty("--accent");
    root.style.removeProperty("--accent-rgb");
  } else {
    const accent = ACCENTS.find((a) => a.id === p.accent) ?? ACCENTS[0];
    root.style.setProperty("--accent", accent.base);
    root.style.setProperty("--accent-rgb", accent.rgb);
  }
}

let current = load();
const listeners = new Set<() => void>();
apply(current);

export function getPrefs(): Prefs {
  return current;
}

export function setPref<K extends keyof Prefs>(key: K, value: Prefs[K]): void {
  if (current[key] === value) return;
  current = { ...current, [key]: value };
  apply(current);
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(current));
  } catch {
    /* storage blocked — the session still keeps the value */
  }
  for (const listener of listeners) listener();
}

export function resetPrefs(): void {
  current = { ...DEFAULT_PREFS };
  apply(current);
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(current));
  } catch {
    /* ignore */
  }
  for (const listener of listeners) listener();
}

export function isDefaultPrefs(p: Prefs): boolean {
  return (Object.keys(DEFAULT_PREFS) as Array<keyof Prefs>).every((k) => p[k] === DEFAULT_PREFS[k]);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function usePrefs(): Prefs {
  return useSyncExternalStore(subscribe, getPrefs, getPrefs);
}
