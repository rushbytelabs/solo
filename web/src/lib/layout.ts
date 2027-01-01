/**
 * SOLO — workspace layout model.
 *
 * Every pane size, visibility flag and the active tool/preset lives in one
 * serialisable record. It is stored per workspace (`solo.layout.ws.v3.<hash>`)
 * so switching projects restores that project's own arrangement, while a
 * first visit always starts from the clean default. All reads are sanitised.
 */

export type ToolId = "files" | "search" | "changes" | "preview" | "terminal" | "tasks" | "notes";
export type DockTab = "terminal" | "problems" | "output" | "logs" | "tasks";
export type LayoutPresetId = "chat" | "code" | "review" | "debug" | "focus";

export interface LayoutState {
  workbenchOpen: boolean;
  /** Right pane showing its SOLO-style "New tab" launcher instead of a tool. */
  workbenchLauncher: boolean;
  workbenchWidth: number;
  activeTool: ToolId;
  editorOpen: boolean;
  editorWidth: number;
  editorSplit: boolean;
  dockOpen: boolean;
  dockHeight: number;
  activeDock: DockTab;
  /** Last preset applied; null once the user customises the layout. */
  preset: LayoutPresetId | null;
}

export const LIMITS = {
  workbench: [320, 1000],
  editor: [340, 1280],
  dock: [120, 540],
} as const;

export const TOOL_IDS: readonly ToolId[] = ["files", "search", "changes", "preview", "terminal", "tasks", "notes"];
export const DOCK_TABS: readonly DockTab[] = ["terminal", "problems", "output", "logs", "tasks"];
export const PRESET_IDS: readonly LayoutPresetId[] = ["chat", "code", "review", "debug", "focus"];

export const DEFAULT_LAYOUT: LayoutState = {
  workbenchOpen: false,
  workbenchLauncher: false,
  workbenchWidth: 560,
  activeTool: "files",
  editorOpen: false,
  editorWidth: 560,
  editorSplit: false,
  dockOpen: false,
  dockHeight: 220,
  activeDock: "terminal",
  preset: "chat",
};

export interface PresetInfo {
  id: LayoutPresetId;
  label: string;
  hint: string;
  keys: string;
}

export const PRESETS: readonly PresetInfo[] = [
  { id: "chat", label: "Chat", hint: "Conversation and composer only", keys: "1" },
  { id: "code", label: "Code", hint: "Editor and workbench beside the chat", keys: "2" },
  { id: "review", label: "Review", hint: "Changes tree + editor preview", keys: "3" },
  { id: "debug", label: "Debug", hint: "Editor, changes and the bottom dock", keys: "4" },
  { id: "focus", label: "Focus", hint: "Just the conversation — every pane tucked away", keys: "5" },
];

export function clampSize(value: number, [min, max]: readonly [number, number]): number {
  if (!Number.isFinite(value)) return min;
  return Math.round(Math.min(max, Math.max(min, value)));
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function num(value: unknown, fallback: number, limit: readonly [number, number]): number {
  return typeof value === "number" && Number.isFinite(value) ? clampSize(value, limit) : fallback;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

export function sanitizeLayout(raw: unknown): LayoutState {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_LAYOUT;
  return {
    workbenchOpen: bool(r.workbenchOpen, d.workbenchOpen),
    workbenchLauncher: bool(r.workbenchLauncher, d.workbenchLauncher),
    workbenchWidth: num(r.workbenchWidth, d.workbenchWidth, LIMITS.workbench),
    activeTool: oneOf(r.activeTool, TOOL_IDS, d.activeTool),
    editorOpen: bool(r.editorOpen, d.editorOpen),
    editorWidth: num(r.editorWidth, d.editorWidth, LIMITS.editor),
    editorSplit: bool(r.editorSplit, d.editorSplit),
    dockOpen: bool(r.dockOpen, d.dockOpen),
    dockHeight: num(r.dockHeight, d.dockHeight, LIMITS.dock),
    activeDock: oneOf(r.activeDock, DOCK_TABS, d.activeDock),
    preset: r.preset === null ? null : oneOf(r.preset, PRESET_IDS, d.preset ?? "code"),
  };
}

/** Stable short hash of the workspace directory for per-project storage keys. */
export function workspaceKey(dir: string): string {
  let h = 2166136261;
  const s = dir || "default";
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

const wsKey = (dir: string) => `solo.layout.ws.v3.${workspaceKey(dir)}`;

function readJson(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as unknown) : null;
  } catch {
    return null;
  }
}

export function loadLayout(workspaceDir: string): LayoutState {
  const own = workspaceDir ? readJson(wsKey(workspaceDir)) : null;
  // No saved arrangement for this workspace: clean first-time default
  // (chat only, no editor/workbench/dock, no files open).
  if (!own) return { ...DEFAULT_LAYOUT };
  return sanitizeLayout(own);
}

export function saveLayout(state: LayoutState, workspaceDir: string): void {
  if (!workspaceDir) return;
  try {
    localStorage.setItem(wsKey(workspaceDir), JSON.stringify(state));
  } catch {
    /* quota or privacy mode — layout simply is not remembered */
  }
}

export function applyPreset(preset: LayoutPresetId, cur: LayoutState): LayoutState {
  const base: LayoutState = { ...cur, preset };
  switch (preset) {
    case "chat":
      return { ...base, workbenchOpen: false, workbenchLauncher: false, editorOpen: false, dockOpen: false };
    case "code":
      return { ...base, workbenchOpen: true, workbenchLauncher: false, activeTool: "files", editorOpen: true, dockOpen: false };
    case "review":
      return { ...base, workbenchOpen: true, workbenchLauncher: false, activeTool: "changes", editorOpen: true, dockOpen: false };
    case "debug":
      return {
        ...base,
        workbenchOpen: true,
        workbenchLauncher: false,
        activeTool: "changes",
        editorOpen: true,
        dockOpen: true,
        activeDock: "terminal",
      };
    case "focus":
      return { ...base, workbenchOpen: false, workbenchLauncher: false, editorOpen: false, dockOpen: false };
  }
}

/**
 * Responsive fit: the layout stores the user's preferred sizes; on narrower
 * windows the panes give way in a fixed order so the chat column never collapses.
 */
export const FIT = {
  /** Below this viewport width the editor and workbench become overlays. */
  overlay: 860,
  chatMin: 300,
  editorMin: 260,
  workbenchMin: 240,
} as const;

export interface EffectiveWidths {
  editor: number;
  workbench: number;
  overlay: boolean;
}

export function fitWidths(layout: LayoutState, viewport: number): EffectiveWidths {
  const raw: EffectiveWidths = {
    editor: layout.editorWidth,
    workbench: layout.workbenchWidth,
    overlay: viewport <= FIT.overlay,
  };
  if (raw.overlay) return raw;
  let editor = layout.editorOpen ? layout.editorWidth : 0;
  let workbench = layout.workbenchOpen ? layout.workbenchWidth : 0;
  // Not even the minimums fit side by side: fall back to overlay panes.
  const minimums =
    FIT.chatMin +
    (layout.editorOpen ? FIT.editorMin : 0) +
    (layout.workbenchOpen ? FIT.workbenchMin : 0);
  if (viewport < minimums) return { ...raw, overlay: true };
  // Splitters straddle the pane edge (negative margins), so they take no flow width.
  // Order of sacrifice: the workbench trims first, then the editor.
  let deficit = FIT.chatMin - (viewport - workbench - editor);
  if (deficit > 0 && layout.workbenchOpen) {
    const take = Math.min(deficit, workbench - FIT.workbenchMin);
    workbench -= take;
    deficit -= take;
  }
  if (deficit > 0 && editor > 0) {
    const take = Math.min(deficit, editor - FIT.editorMin);
    editor -= take;
    deficit -= take;
  }
  return { editor: layout.editorOpen ? editor : raw.editor, workbench, overlay: false };
}
