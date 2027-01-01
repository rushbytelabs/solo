/**
 * Embedded browser plumbing shared by the web build and the Electron shell.
 *
 * The renderer talks to an optional desktop bridge (`window.soloDesktop.browser`)
 * which hosts a native WebContentsView over the right pane. Without the bridge
 * (plain browser build / vite dev) the pane falls back to a sandboxed iframe.
 */

export const BROWSER_HOME = "solo://newtab";
export const BROWSER_SEARCH = "https://duckduckgo.com/?q=";

export interface BrowserState {
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error: string | null;
}

export interface BrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type BrowserAction = "back" | "forward" | "reload" | "stop";

export interface BrowserBridge {
  setBounds(bounds: BrowserBounds | null): Promise<BrowserState | null>;
  navigate(url: string): Promise<{ ok: boolean; error?: string }>;
  action(kind: BrowserAction): Promise<void>;
  openExternal(url: string): void;
  clearData(): Promise<void>;
  /** Subscribe to native page state; returns the unsubscribe function. */
  onState(cb: (state: BrowserState) => void): () => void;
  /** Ctrl+L inside the native page asks the toolbar to focus its address input. */
  onFocusAddress?(cb: () => void): () => void;
}

export const EMPTY_BROWSER_STATE: BrowserState = {
  url: "",
  title: "",
  loading: false,
  canGoBack: false,
  canGoForward: false,
  error: null,
};

/** The native browser bridge, or null in the web build. */
export function browserBridge(): BrowserBridge | null {
  if (typeof window === "undefined") return null;
  const desktop = (window as unknown as { soloDesktop?: { browser?: BrowserBridge } }).soloDesktop;
  const bridge = desktop?.browser;
  return bridge && typeof bridge.setBounds === "function" ? bridge : null;
}

function searchUrl(text: string): string {
  return `${BROWSER_SEARCH}${encodeURIComponent(text)}`;
}

function tryUrl(candidate: string): string | null {
  try {
    const u = new URL(candidate);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.href;
  } catch {
    return null;
  }
}

/**
 * Turn whatever the user typed into a navigable http(s) URL (or the start page).
 * Bare hosts / localhost get a scheme, everything else becomes a web search.
 */
export function normalizeAddress(raw: string): string | null {
  const text = raw.trim();
  if (!text) return null;
  if (text === BROWSER_HOME || text === "solo://home" || text === "solo://start") return BROWSER_HOME;
  if (/^https?:\/\//i.test(text)) return tryUrl(text) ?? searchUrl(text);

  // localhost / loopback, with or without port or path.
  if (/^(localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\])(?::\d{1,5})?(?:[/?#].*)?$/i.test(text)) {
    return tryUrl(`http://${text}`) ?? searchUrl(text);
  }
  // IPv4 with optional port/path.
  if (/^\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?(?:[/?#].*)?$/.test(text)) {
    return tryUrl(`http://${text}`) ?? searchUrl(text);
  }
  // host:port (e.g. devbox:3000).
  if (/^[a-z0-9-]+:\d{1,5}(?:[/?#].*)?$/i.test(text)) {
    return tryUrl(`http://${text}`) ?? searchUrl(text);
  }
  // Dotted domain with a real TLD (example.com, docs.example.com/path?q=1).
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?::\d{1,5})?(?:[/?#].*)?$/i.test(text) && !/\s/.test(text)) {
    return tryUrl(`https://${text}`) ?? searchUrl(text);
  }
  return searchUrl(text);
}

/** Host + path, omitting the scheme and a bare trailing slash. */
export function compactUrl(url: string): string {
  try {
    const u = new URL(url);
    const path = u.pathname === "/" ? "" : u.pathname;
    return `${u.host}${path}${u.search}${u.hash}`;
  } catch {
    return url;
  }
}

/**
 * True when two URLs address the same page, ignoring query encoding differences
 * (spaces as %20 vs +) that servers commonly normalise on redirect.
 */
export function samePage(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    if (ua.origin !== ub.origin || ua.pathname !== ub.pathname || ua.hash !== ub.hash) return false;
    const norm = (u: URL) => {
      try {
        return decodeURIComponent(u.search.replace(/\+/g, " "));
      } catch {
        return u.search;
      }
    };
    return norm(ua) === norm(ub);
  } catch {
    return false;
  }
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function isWebUrl(url: string | undefined | null): url is string {
  return typeof url === "string" && /^https?:\/\//i.test(url);
}

/* ── Recent visits (localStorage) ───────────────────────────────────── */

export interface BrowserVisit {
  url: string;
  title: string;
  at: number;
}

const RECENT_KEY = "solo.browser.recent.v1";
const RECENT_MAX = 24;

/* ── Reverse proxy (web build only; blocked pages load through the server) ── */

export const PROXY_PATH_ROOT = "/api/infra/browser/proxy/";

/** Sandbox flags for proxied pages: scripts/forms/popups, but no same-origin access. */
export const PROXY_SANDBOX =
  "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals allow-pointer-lock";

let proxyTokenPromise: Promise<string | null> | null = null;

/** Fetch the per-process proxy token from the local server (cached per full page load). */
export function loadProxyToken(): Promise<string | null> {
  if (!proxyTokenPromise) {
    proxyTokenPromise = fetch("/api/infra/browser/token")
      .then((res) => (res.ok ? (res.json() as Promise<{ token?: unknown }>) : null))
      .then((data) => (data && typeof data.token === "string" ? data.token : null))
      .catch(() => null);
  }
  return proxyTokenPromise;
}

/**
 * Origin that serves the proxy routes directly. Dev runs the UI on Vite's port
 * while the API server listens on 4310 (the token endpoint rides Vite's /api
 * proxy, but proxied frames talk to 4310 directly).
 */
export function proxyOrigin(): string {
  const dev = Boolean((import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV);
  if (dev) {
    const host = window.location.hostname === "localhost" ? "127.0.0.1" : window.location.hostname;
    return `${window.location.protocol}//${host}:4310`;
  }
  return window.location.origin;
}

export function isCrossOriginUrl(url: string): boolean {
  try {
    return new URL(url).origin !== window.location.origin;
  } catch {
    return false;
  }
}

/** Proxy URL for a target http(s) URL. */
export function proxySrcFor(token: string, url: string): string {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return url;
    const scheme = u.protocol === "http:" ? "http" : "https";
    return `${proxyOrigin()}${PROXY_PATH_ROOT}${token}/${scheme}/${u.host}${u.pathname || "/"}${u.search}${u.hash}`;
  } catch {
    return url;
  }
}

export function loadVisits(): BrowserVisit[] {
  try {
    const raw = window.localStorage.getItem(RECENT_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: BrowserVisit[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const v = item as Record<string, unknown>;
      if (typeof v.url !== "string" || !isWebUrl(v.url)) continue;
      out.push({
        url: v.url,
        title: typeof v.title === "string" ? v.title.slice(0, 160) : "",
        at: typeof v.at === "number" ? v.at : 0,
      });
      if (out.length >= RECENT_MAX) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function saveVisits(visits: BrowserVisit[]): void {
  try {
    window.localStorage.setItem(RECENT_KEY, JSON.stringify(visits.slice(0, RECENT_MAX)));
  } catch {
    /* storage full / blocked — history is best-effort */
  }
}

export function addVisit(visits: BrowserVisit[], url: string, title = ""): BrowserVisit[] {
  if (!isWebUrl(url)) return visits;
  const next = [{ url, title, at: Date.now() }, ...visits.filter((v) => v.url !== url)];
  return next.slice(0, RECENT_MAX);
}

export function hrefFor(url: string): string {
  return url === BROWSER_HOME ? "" : url;
}
