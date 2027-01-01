import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import {
  addVisit,
  browserBridge,
  BROWSER_HOME,
  compactUrl,
  EMPTY_BROWSER_STATE,
  hostOf,
  hrefFor,
  isCrossOriginUrl,
  isWebUrl,
  loadProxyToken,
  loadVisits,
  normalizeAddress,
  PROXY_SANDBOX,
  proxySrcFor,
  samePage,
  saveVisits,
  type BrowserState,
  type BrowserVisit,
} from "../lib/browser";
import {
  IconChevronLeft,
  IconChevronRight,
  IconExternal,
  IconGlobe,
  IconHistory,
  IconHome,
  IconLock,
  IconRefresh,
  IconSearch,
  IconTerminal,
  IconX,
} from "./icons";

interface QuickLink {
  label: string;
  url: string;
  hint: string;
  icon: (p: { size?: number }) => React.ReactElement;
}

const QUICK_LINKS: readonly QuickLink[] = [
  { label: "Local app", url: "http://localhost:5173", hint: "localhost:5173", icon: IconTerminal },
  { label: "GitHub", url: "https://github.com", hint: "github.com", icon: IconGlobe },
  { label: "MDN Web Docs", url: "https://developer.mozilla.org", hint: "developer.mozilla.org", icon: IconGlobe },
  { label: "DuckDuckGo", url: "https://duckduckgo.com", hint: "duckduckgo.com", icon: IconSearch },
];

function ago(at: number): string {
  if (!at) return "";
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  return d < 30 ? `${d}d ago` : "";
}

function hostInitial(url: string): string {
  const host = hostOf(url).replace(/^www\./i, "");
  return (host[0] ?? "?").toUpperCase();
}

interface ProbeState {
  url: string;
  /** pending → waiting on probe · direct → frame the target · proxy → frame via local reverse proxy */
  status: "pending" | "direct" | "proxy";
  src?: string;
}

/** Probe answers are reusable for the whole page session (same URL → same policy). */
let probeCache: ProbeState | null = null;

/** True while a modal/palette covers the pane, so the native surface steps aside. */
function useModalCover(): boolean {
  const [covered, setCovered] = useState(() => document.documentElement.dataset.soloModal === "true");
  useEffect(() => {
    const root = document.documentElement;
    const read = () => setCovered(root.dataset.soloModal === "true");
    const mo = new MutationObserver(read);
    mo.observe(root, { attributes: true, attributeFilter: ["data-solo-modal"] });
    read();
    return () => mo.disconnect();
  }, []);
  return covered;
}

/**
 * Last web-fallback page. The pane unmounts while the launcher is showing, so
 * without this the frame would forget where it was every time the tab closes.
 */
let webCache: { stack: string[]; index: number } | null = null;

function cachedWebNav(): { stack: string[]; index: number } | null {
  return webCache && webCache.index >= 0 && webCache.index < webCache.stack.length ? webCache : null;
}

interface BrowserPaneProps {
  /** Hide the native surface while the editor floats over the pane. */
  hidden?: boolean;
  /** Report the active page so the pane's tab strip can label it. */
  onMeta?: (meta: { url: string; title: string; loading: boolean }) => void;
}

export function BrowserPane({ hidden = false, onMeta }: BrowserPaneProps) {
  const bridge = useMemo(() => browserBridge(), []);
  const [state, setState] = useState<BrowserState>(() => {
    if (bridge) return EMPTY_BROWSER_STATE;
    const cache = cachedWebNav();
    if (!cache) return EMPTY_BROWSER_STATE;
    return {
      url: cache.stack[cache.index],
      title: "",
      loading: true,
      canGoBack: cache.index > 0,
      canGoForward: cache.index < cache.stack.length - 1,
      error: null,
    };
  });
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState(false);
  const [nonce, setNonce] = useState(0);
  const [focused, setFocused] = useState(false);
  const [visits, setVisits] = useState<BrowserVisit[]>(loadVisits);
  const probeSeq = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const modalCover = useModalCover();

  // Web fallback history (cross-origin iframes don't expose their own).
  const webStack = useRef<string[]>(bridge ? [] : webCache ? [...webCache.stack] : []);
  const webIndex = useRef(bridge ? -1 : webCache ? webCache.index : -1);
  const [webNav, setWebNav] = useState(() => ({
    canBack: webIndex.current > 0,
    canFwd: webIndex.current >= 0 && webIndex.current < webStack.current.length - 1,
  }));

  /** Restored web page whose framing decision is already known from this session. */
  const restoredProbe = (): ProbeState | null => {
    if (bridge) return null;
    const cache = cachedWebNav();
    if (!cache) return null;
    const url = cache.stack[cache.index];
    return probeCache && probeCache.url === url && probeCache.status !== "pending" ? probeCache : null;
  };
  const [frameSrc, setFrameSrc] = useState<string | null>(() => {
    if (bridge) return null;
    const p = restoredProbe();
    if (p) return p.status === "proxy" ? (p.src ?? null) : p.url;
    return null;
  });
  const [proxied, setProxied] = useState<boolean>(() => restoredProbe()?.status === "proxy");

  // Proxied frames tag each document with a random id so late reports from an
  // outgoing page can't overwrite the page that replaced it.
  const activeDocRef = useRef<string | null>(null);
  const retiredDocs = useRef<Set<string>>(new Set());
  const awaitingDoc = useRef(true);
  const showFrame = useCallback((src: string | null) => {
    if (src) awaitingDoc.current = true;
    setFrameSrc(src);
  }, []);

  const atStart = !isWebUrl(state.url);
  const currentUrl = atStart ? "" : state.url;
  const loading = state.loading || pending;
  const canBack = bridge ? state.canGoBack : webNav.canBack;
  const canFwd = bridge ? state.canGoForward : webNav.canFwd;
  const https = /^https:\/\//i.test(currentUrl);
  const errorText = state.error;

  /* ── Bridge wiring ─────────────────────────────────────────────── */

  useEffect(() => {
    if (!bridge) return;
    const onState = (next: BrowserState) => {
      setPending(false);
      setState((prev) => {
        // While the start page is showing, ignore native echoes of the parked page.
        if (prev.url === BROWSER_HOME) return prev;
        return next;
      });
    };
    const off = bridge.onState(onState);
    const offFocus = bridge.onFocusAddress?.(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    let alive = true;
    // Seed with whatever the native surface last had, unless we start fresh.
    void bridge
      .setBounds(null)
      .then((seed) => {
        if (alive && seed && isWebUrl(seed.url)) setState(seed);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      off();
      offFocus?.();
      void bridge.setBounds(null).catch(() => undefined);
    };
  }, [bridge]);

  // Keep the native WebContentsView glued to the stage while visible.
  useEffect(() => {
    if (!bridge) return;
    const stage = stageRef.current;
    if (!stage) return;
    let frame = 0;
    const sync = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const el = stageRef.current;
        if (!el || hidden || modalCover || atStart) {
          void bridge.setBounds(null).catch(() => undefined);
          return;
        }
        const r = el.getBoundingClientRect();
        const width = Math.max(0, Math.round(r.width));
        const height = Math.max(0, Math.round(r.height));
        if (width < 2 || height < 2) {
          void bridge.setBounds(null).catch(() => undefined);
          return;
        }
        void bridge
          .setBounds({ x: Math.round(r.left), y: Math.round(r.top), width, height })
          .catch(() => undefined);
      });
    };
    const ro = new ResizeObserver(sync);
    ro.observe(stage);
    window.addEventListener("resize", sync);
    // Layout changes (splitter, dock, top bar) move the stage without resizing it.
    window.addEventListener("solo:layout", sync);
    sync();
    return () => {
      cancelAnimationFrame(frame);
      ro.disconnect();
      window.removeEventListener("resize", sync);
      window.removeEventListener("solo:layout", sync);
      void bridge.setBounds(null).catch(() => undefined);
    };
  }, [bridge, hidden, modalCover, atStart, currentUrl]);

  /* ── Meta + visit bookkeeping ──────────────────────────────────── */

  useEffect(() => {
    onMeta?.({ url: state.url, title: state.title, loading });
  }, [onMeta, state.url, state.title, loading]);

  useEffect(() => {
    if (!isWebUrl(state.url) || state.loading || state.error) return;
    // Debounced: in-page navigations report quickly, and only the settled page
    // should enter history.
    const timer = window.setTimeout(() => {
      setVisits((prev) => {
        const existing = prev.find((v) => v.url === state.url);
        const title = state.title || existing?.title || hostOf(state.url);
        if (existing && existing.title === title) return prev;
        return addVisit(prev, state.url, title);
      });
    }, 900);
    return () => window.clearTimeout(timer);
  }, [state.url, state.title, state.loading, state.error]);

  useEffect(() => {
    saveVisits(visits);
  }, [visits]);

  // Keep the unfinished address in sync with the committed URL.
  useEffect(() => {
    const el = inputRef.current;
    if (el && document.activeElement === el) return;
    setDraft(hrefFor(state.url));
  }, [state.url]);

  // Web fallback: surface stalled loads (X-Frame-Options refusals never error).
  useEffect(() => {
    if (bridge || !state.loading || atStart) return;
    const timer = window.setTimeout(() => {
      setState((prev) =>
        prev.loading
          ? { ...prev, loading: false, error: "This page is taking too long to load." }
          : prev,
      );
    }, 14000);
    return () => window.clearTimeout(timer);
  }, [bridge, state.loading, atStart, state.url, nonce]);

  /* ── Navigation ────────────────────────────────────────────────── */

  /**
   * Web build only: decide how a page gets framed.
   *  - same-origin: frame it directly;
   *  - cross-origin: ask the server whether embedding is allowed — if yes frame
   *    it directly, if no frame it through the local reverse proxy (which
   *    rewrites the page and serves it from this origin).
   */
  const runProbe = useCallback(
    (url: string) => {
      const seq = ++probeSeq.current;
      if (bridge || !isWebUrl(url)) {
        probeCache = null;
        showFrame(null);
        setProxied(false);
        return;
      }
      if (!isCrossOriginUrl(url)) {
        probeCache = { url, status: "direct" };
        showFrame(url);
        setProxied(false);
        return;
      }
      const cached = probeCache && probeCache.url === url && probeCache.status !== "pending" ? probeCache : null;
      if (cached) {
        showFrame(cached.status === "proxy" ? (cached.src ?? null) : url);
        setProxied(cached.status === "proxy");
        return;
      }
      showFrame(null);
      setProxied(false);
      void (async () => {
        let frameable = true;
        try {
          const qs = `url=${encodeURIComponent(url)}&parent=${encodeURIComponent(window.location.origin)}`;
          const res = await fetch(`/api/infra/browser/probe?${qs}`);
          if (res.ok) {
            const data = (await res.json()) as { frameable?: boolean };
            frameable = data.frameable !== false;
          }
        } catch {
          // No probe endpoint (static build): try framing directly.
        }
        if (probeSeq.current !== seq) return;
        if (frameable) {
          probeCache = { url, status: "direct" };
          showFrame(url);
          setProxied(false);
          return;
        }
        let token: string | null = null;
        try {
          token = await loadProxyToken();
        } catch {
          token = null;
        }
        if (probeSeq.current !== seq) return;
        if (!token) {
          // No proxy available: frame directly and let the page's own policy decide.
          probeCache = { url, status: "direct" };
          showFrame(url);
          setProxied(false);
          return;
        }
        const next: ProbeState = { url, status: "proxy", src: proxySrcFor(token, url) };
        probeCache = next;
        showFrame(next.src ?? null);
        setProxied(true);
      })();
    },
    [bridge, showFrame],
  );

  // A restored tab reuses its cached framing decision; without one, decide now.
  useEffect(() => {
    const cache = cachedWebNav();
    if (cache) runProbe(cache.stack[cache.index]);
    // Only on mount: later navigations call runProbe themselves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Proxied pages run in an opaque-origin sandbox, so they report their URL,
  // title and errors up through postMessage. Only our own frame is trusted.
  useEffect(() => {
    if (bridge) return;
    const onMessage = (ev: MessageEvent) => {
      const data = ev.data as
        | { __soloBrowser?: unknown; id?: unknown; url?: unknown; title?: unknown; error?: unknown }
        | null;
      if (!data || typeof data !== "object" || data.__soloBrowser !== 1) return;
      const sourceWin = frameRef.current?.contentWindow;
      if (!sourceWin || ev.source !== sourceWin) return;
      const docId = typeof data.id === "string" ? data.id : "";
      if (docId) {
        if (retiredDocs.current.has(docId)) return;
        if (activeDocRef.current !== docId) {
          if (activeDocRef.current) retiredDocs.current.add(activeDocRef.current);
          activeDocRef.current = docId;
          awaitingDoc.current = false;
        } else if (awaitingDoc.current) {
          // Still the outgoing document; ignore until the new one reports in.
          return;
        }
      }
      if (typeof data.error === "string" && data.error) {
        setState((prev) => ({ ...prev, loading: false, error: data.error as string }));
        return;
      }
      const nextUrl = typeof data.url === "string" && isWebUrl(data.url) ? data.url : null;
      const nextTitle = typeof data.title === "string" ? data.title.trim() : "";
      if (!nextUrl) return;
      // In-page navigation (links, pushState, redirects) updates the parent's
      // logical URL and history stack.
      const stack = webStack.current;
      const cur = webIndex.current >= 0 ? stack[webIndex.current] : null;
      if (cur && samePage(cur, nextUrl)) {
        // Same page, canonically re-encoded by the server: update in place.
        if (cur !== nextUrl) {
          stack[webIndex.current] = nextUrl;
          webCache = { stack: [...stack], index: webIndex.current };
        }
      } else if (cur !== nextUrl) {
        const nextStack = [...stack.slice(0, webIndex.current + 1), nextUrl];
        webStack.current = nextStack;
        webIndex.current = nextStack.length - 1;
        webCache = { stack: [...nextStack], index: webIndex.current };
        setWebNav({ canBack: webIndex.current > 0, canFwd: false });
      }
      setState((prev) => {
        const title = nextTitle || prev.title;
        if (prev.url === nextUrl && prev.title === title && !prev.loading && !prev.error) return prev;
        return { ...prev, url: nextUrl, title, loading: false, error: null };
      });
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [bridge]);

  const applyWebState = useCallback((url: string, loadingNow: boolean, error: string | null = null) => {
    const canGoBack = webIndex.current > 0;
    const canGoForward = webIndex.current >= 0 && webIndex.current < webStack.current.length - 1;
    webCache = { stack: [...webStack.current], index: webIndex.current };
    setWebNav({ canBack: canGoBack, canFwd: canGoForward });
    setState({
      url,
      title: "",
      loading: loadingNow,
      canGoBack,
      canGoForward,
      error,
    });
    setNonce((n) => n + 1);
  }, []);

  const goHome = useCallback(() => {
    probeSeq.current += 1;
    showFrame(null);
    setProxied(false);
    setPending(false);
    setDraft("");
    setWebNav({ canBack: false, canFwd: false });
    if (bridge) {
      // Returning to the start page leaves the native view parked (bounds null).
      // Native state may echo the last page; ignore it until the next navigate.
      setState({ ...EMPTY_BROWSER_STATE, url: BROWSER_HOME });
    } else {
      webStack.current = [];
      webIndex.current = -1;
      webCache = null;
      setState({ ...EMPTY_BROWSER_STATE });
      setNonce((n) => n + 1);
    }
  }, [bridge]);

  const navigateTo = useCallback(
    (raw: string) => {
      const target = normalizeAddress(raw);
      if (!target) return;
      if (target === BROWSER_HOME) {
        goHome();
        return;
      }
      setDraft(target);
      inputRef.current?.blur();
      runProbe(target);
      if (bridge) {
        setPending(true);
        setState((prev) => ({ ...prev, url: target, title: "", loading: true, error: null }));
        void bridge
          .navigate(target)
          .then((res) => {
            setPending(false);
            if (!res.ok) {
              setState((prev) => ({
                ...prev,
                loading: false,
                error: res.error ?? "Couldn't open that address.",
              }));
            }
          })
          .catch((err: unknown) => {
            setPending(false);
            setState((prev) => ({
              ...prev,
              loading: false,
              error: err instanceof Error ? err.message : "Couldn't open that address.",
            }));
          });
        return;
      }
      const stack = webStack.current.slice(0, webIndex.current + 1);
      stack.push(target);
      webStack.current = stack;
      webIndex.current = stack.length - 1;
      setPending(false);
      applyWebState(target, true);
    },
    [applyWebState, bridge, goHome, runProbe],
  );

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    navigateTo(draft);
  };

  const onBack = useCallback(() => {
    if (bridge) {
      if (state.canGoBack) void bridge.action("back").catch(() => undefined);
      return;
    }
    if (webIndex.current <= 0) return;
    webIndex.current -= 1;
    const url = webStack.current[webIndex.current];
    applyWebState(url, true);
    setDraft(url);
    runProbe(url);
  }, [applyWebState, bridge, runProbe, state.canGoBack]);

  const onForward = useCallback(() => {
    if (bridge) {
      if (state.canGoForward) void bridge.action("forward").catch(() => undefined);
      return;
    }
    if (webIndex.current >= webStack.current.length - 1) return;
    webIndex.current += 1;
    const url = webStack.current[webIndex.current];
    applyWebState(url, true);
    setDraft(url);
    runProbe(url);
  }, [applyWebState, bridge, runProbe, state.canGoForward]);

  const onReload = useCallback(() => {
    if (atStart) return;
    if (bridge) {
      if (state.loading) void bridge.action("stop").catch(() => undefined);
      else {
        void bridge.action("reload").catch(() => undefined);
        setState((prev) => ({ ...prev, loading: true, error: null }));
      }
      return;
    }
    applyWebState(state.url, true);
    runProbe(state.url);
  }, [applyWebState, atStart, bridge, runProbe, state.loading, state.url]);

  const onOpenExternal = useCallback(() => {
    if (!isWebUrl(currentUrl)) return;
    if (bridge) bridge.openExternal(currentUrl);
    else window.open(currentUrl, "_blank", "noopener,noreferrer");
  }, [bridge, currentUrl]);

  const onFrameLoad = useCallback(() => {
    setState((prev) => (prev.loading || prev.error ? { ...prev, loading: false, error: null } : prev));
  }, []);

  // Keyboard inside the pane mirrors a normal browser: Ctrl+L focuses the
  // address bar, Alt+Arrow navigates, F5/Ctrl+R reloads. (The native surface
  // handles these itself while its page has focus.)
  const onPaneKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    if (mod && !e.altKey && !e.shiftKey && key === "l") {
      e.preventDefault();
      e.stopPropagation();
      inputRef.current?.focus();
      inputRef.current?.select();
      return;
    }
    if (bridge) return;
    if (e.altKey && !mod && key === "arrowleft") {
      e.preventDefault();
      e.stopPropagation();
      onBack();
    } else if (e.altKey && !mod && key === "arrowright") {
      e.preventDefault();
      e.stopPropagation();
      onForward();
    } else if ((key === "f5" && !e.altKey) || (mod && !e.altKey && !e.shiftKey && key === "r")) {
      if (atStart) return;
      e.preventDefault();
      e.stopPropagation();
      onReload();
    }
  };

  const clearVisits = () => setVisits([]);

  const removeVisit = (url: string) => {
    setVisits((prev) => prev.filter((v) => v.url !== url));
  };

  /* ── Start page ────────────────────────────────────────────────── */

  const startPage = (
    <div className="br-start">
      <div className="br-start-inner">
        <div className="br-hero">
          <span className="br-hero-mark" aria-hidden>
            <IconGlobe size={22} />
          </span>
          <h2 className="br-hero-title">Where to?</h2>
          <p className="br-hero-sub">Search the web or open a local address from the bar above.</p>
        </div>

        <div className="br-quick" role="list" aria-label="Quick links">
          {QUICK_LINKS.map((q, i) => {
            const Icon = q.icon;
            return (
              <button
                key={q.url}
                type="button"
                role="listitem"
                className="br-quick-tile"
                style={{ ["--i" as string]: i }}
                onClick={() => navigateTo(q.url)}
              >
                <span className="br-quick-icon" aria-hidden>
                  <Icon size={15} />
                </span>
                <span className="br-quick-text">
                  <span className="br-quick-label">{q.label}</span>
                  <span className="br-quick-hint">{q.hint}</span>
                </span>
              </button>
            );
          })}
        </div>

        {visits.length > 0 && (
          <section className="br-recent" aria-label="Recently visited">
            <div className="br-recent-head">
              <span className="br-recent-title">
                <IconHistory size={13} />
                Recently visited
              </span>
              <button type="button" className="br-link-btn" onClick={clearVisits}>
                Clear
              </button>
            </div>
            <div className="br-recent-list">
              {visits.map((v, i) => (
                <div className="br-recent-item" key={v.url} style={{ ["--i" as string]: i }}>
                  <button
                    type="button"
                    className="br-recent-main"
                    onClick={() => navigateTo(v.url)}
                    title={v.url}
                  >
                    <span className="br-favicon" aria-hidden>
                      {hostInitial(v.url)}
                    </span>
                    <span className="br-recent-name">{v.title || hostOf(v.url)}</span>
                    <span className="br-recent-host">{compactUrl(v.url)}</span>
                    <span className="br-recent-time">{ago(v.at)}</span>
                  </button>
                  <button
                    type="button"
                    className="br-recent-x"
                    aria-label={`Forget ${hostOf(v.url)}`}
                    title="Remove from history"
                    onClick={() => removeVisit(v.url)}
                  >
                    <IconX size={12} />
                  </button>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );

  return (
    <div
      className="br-pane"
      data-mode={bridge ? "native" : "frame"}
      data-start={atStart || undefined}
      data-proxied={proxied || undefined}
      onKeyDown={onPaneKeyDown}
    >
      <div className="br-bar">
        <div className="br-nav">
          <button
            type="button"
            className="br-btn"
            onClick={onBack}
            disabled={!canBack}
            title="Back (Alt+Left)"
            aria-label="Back"
          >
            <IconChevronLeft size={16} />
          </button>
          <button
            type="button"
            className="br-btn"
            onClick={onForward}
            disabled={!canFwd}
            title="Forward (Alt+Right)"
            aria-label="Forward"
          >
            <IconChevronRight size={16} />
          </button>
          <button
            type="button"
            className="br-btn"
            onClick={onReload}
            disabled={atStart}
            title={loading ? "Stop loading" : "Reload"}
            aria-label={loading ? "Stop loading" : "Reload"}
            data-loading={loading || undefined}
          >
            {loading ? <IconX size={14} /> : <IconRefresh size={14} />}
          </button>
        </div>

        <form
          className="br-address"
          data-focused={focused || undefined}
          data-https={https || undefined}
          onSubmit={onSubmit}
        >
          <span className="br-secure" aria-hidden title={https ? "Secure connection" : undefined}>
            {https ? <IconLock size={11} /> : <IconGlobe size={12} />}
          </span>
          <input
            ref={inputRef}
            className="br-input"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onFocus={(e) => {
              setFocused(true);
              e.currentTarget.select();
            }}
            onBlur={() => {
              setFocused(false);
              setDraft(hrefFor(state.url));
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setDraft(hrefFor(state.url));
                e.currentTarget.blur();
              }
            }}
            placeholder="Search the web or enter an address"
            aria-label="Browser address"
            spellCheck={false}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
          />
          {draft && focused && (
            <button
              type="button"
              className="br-address-clear"
              aria-label="Clear address"
              tabIndex={-1}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setDraft("");
                inputRef.current?.focus();
              }}
            >
              <IconX size={11} />
            </button>
          )}
        </form>

        <button
          type="button"
          className="br-btn"
          data-on={atStart || undefined}
          onClick={goHome}
          title="New tab"
          aria-label="New tab"
        >
          <IconHome size={15} />
        </button>
        <button
          type="button"
          className="br-btn"
          onClick={onOpenExternal}
          disabled={atStart}
          title="Open in your browser"
          aria-label="Open in your browser"
        >
          <IconExternal size={14} />
        </button>
      </div>

      <div className="br-progress" data-on={loading || undefined} aria-hidden>
        <span />
      </div>

      <div className="br-body">
        {atStart ? (
          startPage
        ) : (
          <>
            <div className="br-native" ref={stageRef} aria-hidden />
            {!bridge && !frameSrc && !errorText && (
              <div className="br-pending" role="status" aria-live="polite">
                <span className="br-pending-spinner" aria-hidden />
                <span className="br-pending-text">Opening {hostOf(state.url)}</span>
              </div>
            )}
            {!bridge && frameSrc && (
              <iframe
                key={`${frameSrc}:${nonce}`}
                ref={frameRef}
                className="br-frame"
                src={frameSrc}
                title={state.title || hostOf(state.url)}
                onLoad={onFrameLoad}
                referrerPolicy="no-referrer"
                sandbox={proxied ? PROXY_SANDBOX : undefined}
                allow="clipboard-read; clipboard-write; fullscreen"
              />
            )}
            {errorText && (
              <div className="br-error" role="alert">
                <div className="br-error-card">
                  <span className="br-error-icon" aria-hidden>
                    <IconGlobe size={18} />
                  </span>
                  <div className="br-error-title">This page didn&apos;t load here</div>
                  <div className="br-error-text">{errorText}</div>
                  <div className="br-error-url">{compactUrl(state.url)}</div>
                  <div className="br-error-actions">
                    <button type="button" className="br-error-btn" onClick={onReload}>
                      <IconRefresh size={12} /> Try again
                    </button>
                    <button type="button" className="br-error-btn" onClick={onOpenExternal}>
                      <IconExternal size={12} /> Open in browser
                    </button>
                  </div>
                  <div className="br-error-note">
                    Check the address and your connection, then try again.
                  </div>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
