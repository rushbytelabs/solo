/**
 * SOLO — editor tab state machine (pure).
 *
 * Tabs live in two panes (`primary` and `split`). A freshly opened file is a
 * disposable *preview* tab that the next preview replaces; pinning the tab or
 * starting an edit promotes it to a permanent one. Each tab belongs to exactly
 * one pane, so the same path is never open twice.
 */
import { useCallback, useEffect, useRef, useState } from "react";

export interface EditorTab {
  path: string;
  /** Disposable: replaced by the next preview-tab open. */
  preview: boolean;
  pinned: boolean;
  /** Which pane owns the tab. */
  pane: "primary" | "split";
}

export interface EditorState {
  tabs: EditorTab[];
  active: string | null;
  splitActive: string | null;
  split: boolean;
}

export const EMPTY_EDITOR: EditorState = { tabs: [], active: null, split: false, splitActive: null };

export interface OpenOptions {
  preview?: boolean;
  pane?: "primary" | "split";
  /** Make the tab permanent immediately (quick open, double-click). */
  permanent?: boolean;
}

function neighbour(tabs: EditorTab[], removedIndex: number, pane: EditorTab["pane"]): string | null {
  // Prefer the nearest tab in the same pane, then any tab.
  const samePane = tabs.filter((t) => t.pane === pane);
  if (samePane.length === 0) return tabs[Math.min(removedIndex, tabs.length - 1)]?.path ?? null;
  const before = tabs.slice(0, removedIndex).filter((t) => t.pane === pane);
  return before[before.length - 1]?.path ?? samePane[0]?.path ?? null;
}

export function openTab(state: EditorState, path: string, opts: OpenOptions = {}): EditorState {
  const existing = state.tabs.find((t) => t.path === path);
  if (existing) {
    const permanent = opts.permanent || opts.preview === false;
    let tabs = permanent ? state.tabs.map((t) => (t.path === path ? { ...t, preview: false } : t)) : state.tabs;
    let { active, splitActive, split } = state;
    if (opts.pane === "split") {
      // Move an existing preview tab into the split pane rather than duplicating it.
      if (existing.preview && !split) {
        split = true;
        splitActive = path;
        active = neighbour(tabs, tabs.indexOf(existing), "primary") ?? active;
        tabs = tabs.map((t) => (t.path === path ? { ...t, pane: "split" } : t));
        if (active === path) active = tabs.find((t) => t.pane === "primary")?.path ?? null;
      } else if (existing.pane === "split") {
        splitActive = path;
      } else {
        active = path;
      }
    } else if (existing.pane === "split") {
      splitActive = path;
    } else {
      active = path;
    }
    return { tabs, active, split, splitActive };
  }

  const preview = opts.permanent ? false : (opts.preview ?? false);
  const pane: EditorTab["pane"] = opts.pane === "split" ? "split" : "primary";
  let tabs = state.tabs;
  // Replace an existing disposable preview tab in the target pane.
  if (preview) {
    const idx = tabs.findIndex((t) => t.preview && !t.pinned && t.pane === pane);
    if (idx >= 0) tabs = tabs.filter((_, i) => i !== idx);
  }
  const tab: EditorTab = { path, preview, pinned: false, pane };
  let insertAt = tabs.length;
  if (pane === "primary" && state.active) {
    const a = tabs.findIndex((t) => t.path === state.active);
    if (a >= 0) insertAt = a + 1;
  } else if (pane === "split" && state.splitActive) {
    const a = tabs.findIndex((t) => t.path === state.splitActive);
    if (a >= 0) insertAt = a + 1;
  }
  const next = [...tabs.slice(0, insertAt), tab, ...tabs.slice(insertAt)];
  let active = state.active;
  let splitActive = state.splitActive;
  let split = state.split;
  if (pane === "split") {
    split = true;
    splitActive = path;
    if (!active) active = next.find((t) => t.pane === "primary")?.path ?? null;
  } else {
    active = path;
    if (state.active && !next.some((t) => t.pane === "split")) splitActive = null;
  }
  return { tabs: next, active, split, splitActive };
}

export function activateTab(state: EditorState, path: string): EditorState {
  const tab = state.tabs.find((t) => t.path === path);
  if (!tab) return state;
  return tab.pane === "split" ? { ...state, splitActive: path } : { ...state, active: path };
}

export function closeTab(state: EditorState, path: string): EditorState {
  const idx = state.tabs.findIndex((t) => t.path === path);
  if (idx < 0) return state;
  const closing = state.tabs[idx];
  const tabs = state.tabs.filter((t) => t.path !== path);
  let active = state.active;
  let splitActive = state.splitActive;
  if (closing.pane === "primary" && active === path) {
    const same = tabs.filter((t) => t.pane === "primary");
    if (same.length > 0) {
      active = neighbour(tabs, idx, "primary");
    } else {
      // Primary pane is empty: promote the split tab so the editor is never blank while tabs exist.
      const promote = tabs[0];
      if (promote) {
        tabs[0] = { ...promote, pane: "primary" };
        active = promote.path;
        splitActive = null;
      } else {
        active = null;
      }
    }
  }
  if (closing.pane === "split" && splitActive === path) {
    splitActive = tabs.some((t) => t.pane === "split") ? neighbour(tabs, idx, "split") : null;
  }
  if (!tabs.some((t) => t.pane === "split")) splitActive = null;
  const split = state.split && splitActive !== null;
  return { tabs, active, split, splitActive };
}

export function closeOthers(state: EditorState, path: string): EditorState {
  const keep = state.tabs.find((t) => t.path === path);
  if (!keep) return state;
  if (keep.pane === "split") {
    return { tabs: [keep], active: null, split: false, splitActive: null };
  }
  return { tabs: [keep], active: path, split: false, splitActive: null };
}

export function closeAll(): EditorState {
  return EMPTY_EDITOR;
}

export function pinTab(state: EditorState, path: string, pinned = true): EditorState {
  return {
    ...state,
    tabs: state.tabs.map((t) => (t.path === path ? { ...t, pinned, preview: pinned ? false : t.preview } : t)),
  };
}

/** Editing promotes a tab out of preview mode (it will no longer be replaced). */
export function makePermanent(state: EditorState, path: string): EditorState {
  const tab = state.tabs.find((t) => t.path === path);
  if (!tab || (!tab.preview && !tab.pinned)) return state;
  return { ...state, tabs: state.tabs.map((t) => (t.path === path ? { ...t, preview: false } : t)) };
}

/**
 * Move `path` before or after `targetPath`. Dropping onto a tab in the other
 * pane moves the tab across panes as well; dropping on a pane's empty space
 * (`targetPath === null`) appends to `fallbackPane`.
 */
export function reorderTabs(
  state: EditorState,
  path: string,
  targetPath: string | null,
  edge: "before" | "after" = "before",
  fallbackPane: EditorTab["pane"] = "primary",
): EditorState {
  const moving = state.tabs.find((t) => t.path === path);
  if (!moving) return state;
  if (targetPath === path) return state;
  const target = targetPath ? state.tabs.find((t) => t.path === targetPath) : undefined;
  const pane = target ? target.pane : fallbackPane;
  const rest = state.tabs.filter((t) => t.path !== path);
  let at: number;
  if (target) {
    at = rest.findIndex((t) => t.path === target.path) + (edge === "after" ? 1 : 0);
  } else {
    // Dropped on empty pane space: append to the end of that pane's run.
    let last = -1;
    rest.forEach((t, i) => {
      if (t.pane === fallbackPane) last = i;
    });
    at = last >= 0 ? last + 1 : 0;
  }
  const tabs = [...rest.slice(0, at), { ...moving, pane }, ...rest.slice(at)];

  let active = state.active;
  let splitActive = state.splitActive;
  if (moving.pane === "primary" && pane === "split") {
    if (active === path) active = rest.find((t) => t.pane === "primary")?.path ?? null;
    if (splitActive === null || splitActive === path) splitActive = path;
  } else if (moving.pane === "split" && pane === "primary") {
    if (splitActive === path) splitActive = tabs.find((t) => t.pane !== "primary")?.path ?? null;
    if (active === null || active === path) active = path;
  }
  const hasSplit = tabs.some((t) => t.pane === "split");
  if (!hasSplit) splitActive = null;
  // Keep the split pane pointing at a real split tab.
  if (splitActive !== null && !tabs.some((t) => t.path === splitActive)) {
    splitActive = tabs.find((t) => t.pane === "split")?.path ?? null;
  }
  return { tabs, active, split: state.split && hasSplit && splitActive !== null, splitActive };
}

export function toggleSplit(state: EditorState): EditorState {
  if (state.split) {
    // Merge any split-pane tabs back into primary, keeping the split pane's active tab focused.
    const tabs = state.tabs.map((t) => (t.pane === "split" ? { ...t, pane: "primary" as const } : t));
    return { tabs, active: state.splitActive ?? state.active, split: false, splitActive: null };
  }
  if (state.tabs.length === 0 || !state.active) return state;
  // Move the active preview tab to the split pane, or open a copy of the active path there.
  const active = state.active;
  const hasOther = state.tabs.some((t) => t.pane === "primary" && t.path !== active);
  if (hasOther) {
    const next = state.tabs.map((t) => (t.path === active ? { ...t, pane: "split" as const } : t));
    const remaining = next.find((t) => t.pane === "primary" && t.path !== active);
    return {
      tabs: next,
      active: remaining?.path ?? active,
      split: true,
      splitActive: active,
    };
  }
  // Only one tab: focus it in the split pane; primary shows the empty state.
  const next = state.tabs.map((t) => (t.path === active ? { ...t, pane: "split" as const } : t));
  return { tabs: next, active: null, split: true, splitActive: active };
}

export function cycleTab(state: EditorState, dir: 1 | -1): EditorState {
  const order = state.tabs.filter((t) => t.pane === "primary");
  if (order.length < 2 || !state.active) return state;
  const idx = order.findIndex((t) => t.path === state.active);
  if (idx < 0) return state;
  return { ...state, active: order[(idx + dir + order.length) % order.length].path };
}

/** Set the active primary tab to an arbitrary index (Ctrl+1…9). */
export function activateIndex(state: EditorState, index: number): EditorState {
  const order = state.tabs.filter((t) => t.pane === "primary");
  const tab = order[index];
  return tab ? { ...state, active: tab.path } : state;
}

/* ── Persistence ─────────────────────────────────────────────────────── */

function storageKey(ws: string): string {
  // v2: clean default — previously saved tab sets are not restored.
  return `solo.tabs.v2.${ws || "default"}`;
}

export function loadEditorState(ws: string): EditorState {
  try {
    const raw = localStorage.getItem(storageKey(ws));
    if (!raw) return EMPTY_EDITOR;
    const parsed = JSON.parse(raw) as Partial<EditorState> | null;
    if (!parsed || !Array.isArray(parsed.tabs)) return EMPTY_EDITOR;
    const tabs: EditorTab[] = [];
    for (const t of parsed.tabs as Array<Partial<EditorTab>>) {
      if (typeof t?.path !== "string" || !t.path) continue;
      if (tabs.some((x) => x.path === t.path)) continue;
      tabs.push({
        path: t.path,
        preview: Boolean(t.preview),
        pinned: Boolean(t.pinned),
        pane: t.pane === "split" ? "split" : "primary",
      });
    }
    const has = (p: unknown): p is string => typeof p === "string" && tabs.some((t) => t.path === p);
    const splitTabs = tabs.filter((t) => t.pane === "split");
    return {
      tabs,
      active: has(parsed.active) ? (parsed.active as string) : tabs.find((t) => t.pane === "primary")?.path ?? null,
      split: Boolean(parsed.split) && splitTabs.length > 0,
      splitActive: has(parsed.splitActive) && splitTabs.some((t) => t.path === parsed.splitActive)
        ? (parsed.splitActive as string)
        : (splitTabs[0]?.path ?? null),
    };
  } catch {
    return EMPTY_EDITOR;
  }
}

export function saveEditorState(state: EditorState, ws: string): void {
  try {
    localStorage.setItem(storageKey(ws), JSON.stringify(state));
  } catch {
    /* ignore */
  }
}

/** Stateful wrapper used by App: keeps tabs per workspace and persists edits. */
export interface EditorHandle {
  state: EditorState;
  update: (fn: (s: EditorState) => EditorState) => void;
}

export function useEditorState(wsKey: string): EditorHandle {
  const [state, setState] = useState<EditorState>(() => loadEditorState(wsKey));
  const first = useRef(true);
  useEffect(() => {
    // Workspace changed: load that project's tabs.
    first.current = true;
    setState(loadEditorState(wsKey));
  }, [wsKey]);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    saveEditorState(state, wsKey);
  }, [state, wsKey]);
  const update = useCallback((fn: (s: EditorState) => EditorState) => setState((prev) => fn(prev)), []);
  return { state, update };
}
