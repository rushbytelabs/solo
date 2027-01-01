/**
 * Frameability check for the web build's iframe browser.
 *
 * A cross-origin page that sends X-Frame-Options or a CSP frame-ancestors
 * policy does not surface as an error in the parent page: the iframe fires
 * `load` on a blocked document with an opaque origin, indistinguishable from a
 * page that loaded fine. Headers are readable server-side, so the browser pane
 * asks here and can show a useful message instead of a blank frame.
 *
 * Only headers are read; the response body is cancelled immediately.
 */

const PROBE_TIMEOUT_MS = 7000;
const BLOCKED_REASON = "This site doesn't allow being shown inside another page.";

export interface FrameProbeResult {
  ok: true;
  frameable: boolean;
  url: string;
  reason: string | null;
}

export type FrameProbeResponse = FrameProbeResult | { ok: false; status: number; error: string };

export async function probeFrameable(rawUrl: string, rawParent: string): Promise<FrameProbeResponse> {
  let target: URL;
  try {
    target = new URL(rawUrl);
  } catch {
    return { ok: false, status: 400, error: "url must be a valid absolute URL" };
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    return { ok: false, status: 400, error: "url must use http or https" };
  }
  let parent = "";
  try {
    parent = new URL(rawParent).origin;
  } catch {
    parent = "";
  }

  try {
    const res = await fetch(target.href, {
      method: "GET",
      redirect: "follow",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      headers: {
        "user-agent": "Mozilla/5.0 (compatible; SOLO-Browser-Probe/1.0)",
        accept: "text/html,application/xhtml+xml,application/json;q=0.8,*/*;q=0.5",
      },
    });
    // Headers are all we need; drop the body so large pages are not downloaded.
    try {
      await res.body?.cancel();
    } catch {
      /* body already consumed or empty */
    }

    const finalUrl = res.url || target.href;
    let finalOrigin = target.origin;
    try {
      finalOrigin = new URL(finalUrl).origin;
    } catch {
      /* keep the requested origin */
    }
    const frameable = isFrameable(res.headers, parent, finalOrigin);
    return {
      ok: true,
      frameable,
      url: finalUrl,
      reason: frameable ? null : BLOCKED_REASON,
    };
  } catch {
    // Unreachable / slow: the iframe and its stall timer handle the failure.
    return { ok: true, frameable: true, url: target.href, reason: null };
  }
}

function isFrameable(headers: Headers, parentOrigin: string, pageOrigin: string): boolean {
  const xfo = headers.get("x-frame-options");
  if (xfo) {
    for (const token of xfo.split(",")) {
      const value = token.trim().toLowerCase();
      if (value === "deny") return false;
      if (value === "sameorigin" && parentOrigin !== pageOrigin) return false;
    }
  }
  const csp = headers.get("content-security-policy");
  if (csp) {
    const directives = collectFrameAncestors(csp);
    for (const sources of directives) {
      if (!allowedBySources(sources, parentOrigin, pageOrigin)) return false;
    }
  }
  return true;
}

/** Every `frame-ancestors` directive across all policies in a CSP header. */
function collectFrameAncestors(csp: string): string[][] {
  const out: string[][] = [];
  for (const policy of csp.split(",")) {
    for (const part of policy.split(";")) {
      const tokens = part.trim().split(/\s+/).filter(Boolean);
      if (tokens.length >= 1 && tokens[0].toLowerCase() === "frame-ancestors") {
        out.push(tokens.slice(1));
      }
    }
  }
  return out;
}

function allowedBySources(tokens: string[], parentOrigin: string, pageOrigin: string): boolean {
  if (tokens.length === 0) return true;
  const lower = tokens.map((t) => t.toLowerCase());
  if (lower.includes("'none'")) return false;
  let parent: URL | null = null;
  try {
    parent = new URL(parentOrigin);
  } catch {
    parent = null;
  }
  for (const raw of lower) {
    if (raw === "*") return true;
    if (raw === "'self'") {
      if (parentOrigin && parentOrigin === pageOrigin) return true;
      continue;
    }
    if (raw.endsWith(":")) {
      if (parent && parent.protocol === raw) return true;
      continue;
    }
    if (!parent) continue;
    const hostPattern = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").split("/")[0];
    if (!hostPattern) continue;
    const portAt = hostPattern.lastIndexOf(":");
    const hostOnly = portAt > 0 ? hostPattern.slice(0, portAt) : hostPattern;
    const port = portAt > 0 ? hostPattern.slice(portAt + 1) : "";
    const hostMatch = hostOnly.startsWith("*.")
      ? parent.hostname.endsWith(hostOnly.slice(1))
      : parent.hostname === hostOnly;
    if (!hostMatch) continue;
    if (!port) return true;
    if (parent.port === port || (port === "443" && parent.protocol === "https:" && !parent.port) || (port === "80" && parent.protocol === "http:" && !parent.port)) {
      return true;
    }
  }
  return false;
}
