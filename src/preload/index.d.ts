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

export interface DesktopBrowserBridge {
  setBounds(bounds: BrowserBounds | null): Promise<BrowserState | null>;
  navigate(url: string): Promise<{ ok: boolean; error?: string }>;
  action(kind: "back" | "forward" | "reload" | "stop"): Promise<void>;
  clearData(): Promise<void>;
  openExternal(url: string): void;
  onState(cb: (state: BrowserState) => void): () => void;
  onFocusAddress(cb: () => void): () => void;
}

export interface SoloDesktopBridge {
  readonly isDesktop: true;
  readonly platform: string;
  readonly versions: {
    readonly electron: string;
    readonly chrome: string;
    readonly node: string;
  };
  /** Open a workspace folder (relative to the workspace root, "" = root) in Explorer. */
  openFolder(relPath?: string): Promise<OpenFolderResult>;
  /** Show the native folder picker; resolves with the chosen absolute path or null. */
  pickFolder(defaultPath?: string): Promise<PickFolderResult>;
  /** Embedded browser surface (native WebContentsView over the right pane). */
  readonly browser: DesktopBrowserBridge;
}

declare global {
  interface Window {
    soloDesktop?: SoloDesktopBridge;
  }
}

export {};
