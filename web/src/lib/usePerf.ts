import { useCallback, useEffect, useState } from "react";
import type { ConnectionState } from "./useRoom";

const PING_INTERVAL_MS = 4000;
const HEALTH_INTERVAL_MS = 2000;

export interface Connectivity {
  /** Reachability of the SOLO HTTP server: null until the first probe while disconnected. */
  serverUp: boolean | null;
  /** True while a health probe is in flight. */
  checking: boolean;
  /** Force an immediate health probe. */
  check: () => void;
}

/**
 * While the SSE stream is down, poll `/api/health` so the UI can tell the two
 * failure modes apart: server process gone (plain offline banner, no spinner
 * theatre) vs. server back but stream not yet attached (one-click reconnect).
 * Probes stop the moment the stream is open.
 */
export function useConnectivity(connection: ConnectionState): Connectivity {
  const [serverUp, setServerUp] = useState<boolean | null>(null);
  const [checking, setChecking] = useState(false);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (connection === "open") {
      setServerUp(true);
      setChecking(false);
      return;
    }
    let alive = true;
    let timer: number | null = null;
    const probe = async () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      if (document.hidden) {
        timer = window.setTimeout(probe, HEALTH_INTERVAL_MS);
        return;
      }
      setChecking(true);
      let ok = false;
      try {
        const res = await fetch(`/api/health?t=${Date.now()}`, { cache: "no-store" });
        await res.text();
        ok = res.ok;
      } catch {
        ok = false;
      }
      if (!alive) return;
      setServerUp(ok);
      setChecking(false);
      timer = window.setTimeout(probe, HEALTH_INTERVAL_MS);
    };
    void probe();
    return () => {
      alive = false;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [connection, nonce]);

  const check = useCallback(() => setNonce((n) => n + 1), []);
  return { serverUp, checking, check };
}

/**
 * Round-trip latency to the SOLO server, measured with a tiny `/api/ping`
 * fetch. Uses an integer ms value so the 4s probe doesn't re-render on noise;
 * only the small telemetry chip subscribes to it.
 */
export function usePing(): number | null {
  const [pingMs, setPingMs] = useState<number | null>(null);

  useEffect(() => {
    let alive = true;
    let timer: number | null = null;
    const probe = async () => {
      const url = `/api/ping?t=${Date.now()}`;
      try {
        const res = await fetch(url, { cache: "no-store" });
        await res.text();
        if (!alive) return;
        // Prefer the network-level timing (requestStart → responseEnd): it
        // excludes main-thread queueing, so the chip reports true server RTT
        // even while a snapshot is being parsed and rendered.
        const entry = performance.getEntriesByName(url).pop() as PerformanceResourceTiming | undefined;
        setPingMs(
          res.ok && entry ? Math.max(0, Math.round(entry.responseEnd - entry.requestStart)) : res.ok ? 0 : null,
        );
      } catch {
        if (alive) setPingMs(null);
      }
      if (alive) timer = window.setTimeout(probe, PING_INTERVAL_MS);
    };
    // Let the first snapshot settle before the first probe.
    timer = window.setTimeout(probe, 350);
    return () => {
      alive = false;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, []);

  return pingMs;
}
