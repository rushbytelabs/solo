/**
 * Desktop bridge (Electron preload → window.soloDesktop).
 *
 * The browser build has no bridge: `canOpenFolder()` / `canPickFolder()` are
 * false there and the desktop-only folder actions are hidden. In the desktop
 * app:
 *  - `pickWorkspaceFolder()` opens the native OS folder picker so the user can
 *    choose any folder on the computer as the workspace (native picker style).
 *  - `openWorkspaceFolder()` shows a workspace folder in the OS file manager.
 */
export interface OpenFolderResult {
  ok: boolean;
  error?: string;
}

export interface PickFolderResult {
  ok: boolean;
  /** Chosen absolute folder path; null when the user cancelled the dialog. */
  path?: string | null;
  error?: string;
}

interface SoloDesktopBridge {
  isDesktop?: boolean;
  openFolder?: (rel?: string) => Promise<OpenFolderResult>;
  pickFolder?: (defaultPath?: string) => Promise<PickFolderResult>;
}

function soloDesktop(): SoloDesktopBridge | null {
  if (typeof window === "undefined") return null;
  const bridge = (window as unknown as { soloDesktop?: SoloDesktopBridge }).soloDesktop;
  return bridge && typeof bridge === "object" ? bridge : null;
}

/** True when the page can ask the OS to reveal a folder (Electron shell). */
export function canOpenFolder(): boolean {
  return typeof soloDesktop()?.openFolder === "function";
}

/** True when the page can open the native folder picker (Electron shell). */
export function canPickFolder(): boolean {
  return typeof soloDesktop()?.pickFolder === "function";
}

/** Open a folder (relative to the workspace root, "" = the root) in the OS file manager. */
export async function openWorkspaceFolder(rel = ""): Promise<OpenFolderResult> {
  const bridge = soloDesktop();
  if (!bridge?.openFolder) return { ok: false, error: "Open folder is only available in the SOLO desktop app." };
  try {
    return await bridge.openFolder(rel);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Close the active workspace folder without removing it from recents. The
 * server swaps to its closed-folder room and every connected client lands on
 * the no-folder screen.
 */
export async function closeWorkspaceFolder(): Promise<OpenFolderResult> {
  try {
    const res = await fetch("/api/infra/workspaces/close", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
    if (!res.ok || !data?.ok) {
      return { ok: false, error: data?.error ?? `Could not close the folder (HTTP ${res.status}).` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Show the native folder picker; resolves with the chosen absolute path or null. */
export async function pickWorkspaceFolder(defaultPath?: string): Promise<PickFolderResult> {
  const bridge = soloDesktop();
  if (!bridge?.pickFolder) return { ok: false, error: "Opening a folder from disk is only available in the SOLO desktop app." };
  try {
    return await bridge.pickFolder(defaultPath);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
