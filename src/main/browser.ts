/**
 * Embedded browser surface for the right pane.
 *
 * The renderer owns the toolbar and the start page; this module owns the page
 * itself as a native WebContentsView layered over the pane's stage rect. That
 * gets around the iframe limits of the web build (X-Frame-Options,
 * CSP frame-ancestors) while keeping the page sandboxed in its own session.
 */
import { BrowserWindow, WebContentsView, ipcMain, session, shell, type IpcMainInvokeEvent } from "electron";

interface BrowserState {
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error: string | null;
}

interface BrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

const PARTITION = "persist:solo-browser";
const BG = "#141517";

const EMPTY: BrowserState = {
  url: "",
  title: "",
  loading: false,
  canGoBack: false,
  canGoForward: false,
  error: null,
};

let resolveHost: () => BrowserWindow | null = () => null;
let host: BrowserWindow | null = null;
let view: WebContentsView | null = null;
let attached = false;
let visible = false;
let state: BrowserState = { ...EMPTY };

function getHost(): BrowserWindow | null {
  const win = resolveHost();
  return win && !win.isDestroyed() ? win : null;
}

function allowedOrigin(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

function failMessage(code: number, description: string): string {
  switch (code) {
    case -105:
    case -137:
      return "Couldn't find that site. Check the address and your connection.";
    case -106:
      return "You're offline. Check your network connection.";
    case -102:
      return "The site refused the connection.";
    case -118:
    case -7:
      return "The page timed out.";
    case -6:
    case -21:
      return "This site's certificate couldn't be verified.";
    case -20:
    case -101:
    case -324:
      return "The connection was interrupted.";
    default:
      return description ? `Couldn't load the page (${description}).` : "Couldn't load the page.";
  }
}

function snapshot(): BrowserState {
  if (view && !view.webContents.isDestroyed()) {
    const wc = view.webContents;
    let canGoBack = false;
    let canGoForward = false;
    try {
      canGoBack = wc.navigationHistory.canGoBack();
      canGoForward = wc.navigationHistory.canGoForward();
    } catch {
      /* not attached to a history yet */
    }
    state = {
      ...state,
      url: wc.getURL() || state.url,
      title: wc.getTitle() || state.title,
      canGoBack,
      canGoForward,
    };
  }
  return { ...state };
}

function broadcast(): void {
  const win = getHost();
  if (!win || win.webContents.isDestroyed()) return;
  win.webContents.send("solo:browser:state", snapshot());
}

function patch(next: Partial<BrowserState>): void {
  state = { ...state, ...next };
  broadcast();
}

function attach(bounds: BrowserBounds): void {
  const win = getHost();
  if (!win || !view) return;
  if (!attached) {
    win.contentView.addChildView(view);
    attached = true;
  }
  view.setBounds(bounds);
  if (!visible) {
    view.setVisible(true);
    visible = true;
  }
}

function park(): void {
  if (!view || view.webContents.isDestroyed()) return;
  if (visible) {
    view.setVisible(false);
    visible = false;
  }
}

function clampBounds(win: BrowserWindow, b: BrowserBounds): BrowserBounds | null {
  const [cw, ch] = win.getContentSize();
  const x = Math.max(0, Math.min(cw, Math.round(Number.isFinite(b.x) ? b.x : 0)));
  const y = Math.max(0, Math.min(ch, Math.round(Number.isFinite(b.y) ? b.y : 0)));
  const width = Math.max(0, Math.min(cw - x, Math.round(Number.isFinite(b.width) ? b.width : 0)));
  const height = Math.max(0, Math.min(ch - y, Math.round(Number.isFinite(b.height) ? b.height : 0)));
  if (width < 2 || height < 2) return null;
  return { x, y, width, height };
}

function createView(): WebContentsView | null {
  const win = getHost();
  if (!win) return null;
  const ses = session.fromPartition(PARTITION);
  const v = new WebContentsView({
    webPreferences: {
      session: ses,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false,
    },
  });
  v.setBackgroundColor(BG);
  v.setVisible(false);
  const wc = v.webContents;

  wc.setWindowOpenHandler(({ url }) => {
    // The pane is one surface: links that ask for a new window load in place,
    // non-web schemes go to the OS handler.
    if (allowedOrigin(url)) void wc.loadURL(url);
    else void shell.openExternal(url);
    return { action: "deny" };
  });

  wc.on("will-navigate", (event, url) => {
    if (!allowedOrigin(url)) {
      event.preventDefault();
      void shell.openExternal(url);
    }
  });

  wc.on("did-start-loading", () => {
    patch({ loading: true, error: null });
  });

  wc.on("did-stop-loading", () => {
    state = { ...snapshot(), loading: false };
    broadcast();
  });

  wc.on("did-finish-load", () => {
    patch({ loading: false, error: null });
  });

  wc.on("did-navigate", (_event, url) => {
    patch({ url, error: null });
  });

  wc.on("did-navigate-in-page", (_event, url, isMainFrame) => {
    if (isMainFrame) patch({ url });
  });

  wc.on("page-title-updated", (_event, title) => {
    patch({ title });
  });

  wc.on("did-fail-load", (_event, code, description, validatedURL, isMainFrame) => {
    // -3 is ERR_ABORTED: the user navigated away or stopped a load.
    if (!isMainFrame || code === -3) return;
    state = {
      ...snapshot(),
      url: allowedOrigin(validatedURL) ? validatedURL : state.url,
      loading: false,
      error: failMessage(code, description),
    };
    broadcast();
  });

  wc.on("render-process-gone", () => {
    patch({ loading: false, error: "The page stopped responding and was closed." });
  });

  // Let the page keep browser-level keys even while it has keyboard focus.
  wc.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;
    const key = input.key.toLowerCase();
    if (input.alt && !input.control && key === "arrowleft") {
      event.preventDefault();
      if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
    } else if (input.alt && !input.control && key === "arrowright") {
      event.preventDefault();
      if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
    } else if (key === "f5" || (input.control && !input.alt && key === "r")) {
      event.preventDefault();
      if (wc.getURL()) void wc.loadURL(wc.getURL());
    } else if (key === "escape" && wc.isLoading()) {
      event.preventDefault();
      wc.stop();
    } else if (input.control && !input.alt && !input.shift && key === "l") {
      event.preventDefault();
      const win = getHost();
      if (win && !win.webContents.isDestroyed()) {
        win.webContents.focus();
        win.webContents.send("solo:browser:focus-address");
      }
    }
  });

  return v;
}

function ensureView(): WebContentsView | null {
  const win = getHost();
  if (!win) return null;
  // A destroyed window takes its view with it; rebuild on the next host.
  if (view && view.webContents.isDestroyed()) {
    view = null;
    attached = false;
    visible = false;
  }
  if (!view) {
    view = createView();
    attached = false;
    visible = false;
  }
  return view;
}

function sameHost(win: BrowserWindow): boolean {
  if (host === win) return true;
  // Window was recreated: drop the old view.
  if (view && !view.webContents.isDestroyed()) {
    try {
      view.webContents.close();
    } catch {
      /* already gone */
    }
  }
  view = null;
  attached = false;
  visible = false;
  host = win;
  return false;
}

function isAllowed(event: IpcMainInvokeEvent): BrowserWindow | null {
  const win = getHost();
  if (!win || event.sender !== win.webContents) return null;
  return win;
}

export function registerBrowserIpc(getWindow: () => BrowserWindow | null): void {
  resolveHost = getWindow;
  ipcMain.handle("solo:browser:set-bounds", (event, raw: unknown) => {
    const win = isAllowed(event);
    if (!win) return null;
    sameHost(win);
    if (raw === null || typeof raw !== "object") {
      park();
      return snapshot();
    }
    const b = raw as Partial<BrowserBounds>;
    const next = clampBounds(win, {
      x: Number(b.x ?? 0),
      y: Number(b.y ?? 0),
      width: Number(b.width ?? 0),
      height: Number(b.height ?? 0),
    });
    if (!next || !state.url || state.url === "solo://newtab") {
      park();
      return state.url === "solo://newtab" ? { ...EMPTY } : snapshot();
    }
    const v = ensureView();
    if (!v) return null;
    attach(next);
    return snapshot();
  });

  ipcMain.handle("solo:browser:navigate", async (event, raw: unknown) => {
    const win = isAllowed(event);
    if (!win) return { ok: false, error: "Not allowed." };
    sameHost(win);
    const url = typeof raw === "string" ? raw.trim() : "";
    if (!allowedOrigin(url)) return { ok: false, error: "Only http and https addresses can open here." };
    const v = ensureView();
    if (!v) return { ok: false, error: "The browser surface is not available." };
    state = { ...EMPTY, url, loading: true };
    broadcast();
    try {
      await v.webContents.loadURL(url);
    } catch {
      // did-fail-load carries the readable reason; loadURL also rejects on ERR_ABORTED.
    }
    return { ok: true };
  });

  ipcMain.handle("solo:browser:action", async (event, kind: unknown) => {
    if (!isAllowed(event) || !view || view.webContents.isDestroyed()) return;
    const wc = view.webContents;
    switch (kind) {
      case "back":
        if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
        break;
      case "forward":
        if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
        break;
      case "reload":
        if (state.url && allowedOrigin(state.url)) {
          patch({ loading: true, error: null });
          void wc.loadURL(state.url).catch(() => undefined);
        }
        break;
      case "stop":
        wc.stop();
        break;
      default:
        break;
    }
  });

  ipcMain.handle("solo:browser:clear-data", async (event) => {
    if (!isAllowed(event)) return;
    try {
      await session.fromPartition(PARTITION).clearStorageData();
    } catch {
      /* nothing to clear */
    }
    if (view && !view.webContents.isDestroyed()) {
      view.webContents.navigationHistory.clear();
    }
  });

  ipcMain.handle("solo:browser:open-external", async (event, raw: unknown) => {
    if (!isAllowed(event) || typeof raw !== "string" || !allowedOrigin(raw)) return;
    await shell.openExternal(raw).catch(() => undefined);
  });
}

/** Tear down the native view (window closing / app quit). */
export function disposeBrowserView(): void {
  if (view && !view.webContents.isDestroyed()) {
    try {
      view.webContents.close();
    } catch {
      /* already gone */
    }
  }
  view = null;
  attached = false;
  visible = false;
  state = { ...EMPTY };
}

export type { BrowserState, BrowserBounds };
