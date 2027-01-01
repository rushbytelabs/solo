/**
 * SOLO desktop preload — the only bridge between the page and Electron.
 * Sandboxed: exposes metadata, the two narrow folder actions and the embedded
 * browser channel; never Node or raw ipcRenderer.
 */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";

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

export interface BrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserState {
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error: string | null;
}

function onChannel<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_event: IpcRendererEvent, payload: T) => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

const api = Object.freeze({
  isDesktop: true,
  platform: process.platform,
  versions: Object.freeze({
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
  }),
  /**
   * Open a workspace folder in the OS file manager (Explorer). `relPath` is
   * relative to the active workspace root; "" / omitted opens the root folder
   * itself. The main process confines the path to the workspace before opening.
   */
  openFolder: (relPath?: string): Promise<OpenFolderResult> =>
    ipcRenderer.invoke("solo:open-folder", typeof relPath === "string" ? relPath : "") as Promise<OpenFolderResult>,
  /**
   * Show the native OS folder picker ("Open folder..."). Resolves with the
   * chosen absolute path, or `path: null` when cancelled. The page then asks
   * the server to switch its workspace to that folder.
   */
  pickFolder: (defaultPath?: string): Promise<PickFolderResult> =>
    ipcRenderer.invoke("solo:pick-folder", typeof defaultPath === "string" ? defaultPath : "") as Promise<PickFolderResult>,
  /**
   * Embedded browser surface: a sandboxed WebContentsView hosted by the main
   * process and positioned over the right pane by the renderer.
   */
  browser: Object.freeze({
    setBounds: (bounds: BrowserBounds | null): Promise<BrowserState | null> =>
      ipcRenderer.invoke("solo:browser:set-bounds", bounds ?? null) as Promise<BrowserState | null>,
    navigate: (url: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke("solo:browser:navigate", String(url)) as Promise<{ ok: boolean; error?: string }>,
    action: (kind: string): Promise<void> =>
      ipcRenderer.invoke("solo:browser:action", String(kind)) as Promise<void>,
    clearData: (): Promise<void> => ipcRenderer.invoke("solo:browser:clear-data") as Promise<void>,
    openExternal: (url: string): void => {
      void ipcRenderer.invoke("solo:browser:open-external", String(url));
    },
    onState: (cb: (state: BrowserState) => void): (() => void) => onChannel("solo:browser:state", cb),
    onFocusAddress: (cb: () => void): (() => void) => onChannel("solo:browser:focus-address", cb),
  }),
});

contextBridge.exposeInMainWorld("soloDesktop", api);
