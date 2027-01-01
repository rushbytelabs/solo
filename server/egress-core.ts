/**
 * SOLO egress proxy core — transparent free-limit reset.
 *
 * The upstream model returns 429 FreeUsageLimitError once the
 * public egress IP has spent its free quota. A fresh IP resets it. This module
 * is the transport-agnostic brain of SOLO's local inference proxy:
 *
 *  - passes /v1 requests through to the upstream provider on the active route
 *  - when a chat-completion answers 429, rotates the egress (via deps.rotate)
 *    and retries the SAME request on the fresh route, up to maxAttempts
 *  - single-flights concurrent rotations, so parallel tool calls (subagents)
 *    that all hit the limit at once trigger exactly one rotation
 *  - remembers burnt /64 subnets, spaces rotations, caps them per hour and
 *    pauses after too many consecutive limit hits
 *  - streams successful SSE responses straight through (no buffering)
 *
 * No network, process or file I/O lives here: the Bun sidecar supplies
 * `forward` / `rotate`, and smoke tests drive it with fakes.
 */
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";

export type EgressRoute = "warp" | "direct";

export type EgressLogLevel = "info" | "warn" | "error";

export interface EgressRequestInit {
  method: string;
  headers: Record<string, string>;
  body: Uint8Array | null;
  signal?: AbortSignal;
}

export interface EgressRotation {
  ok: boolean;
  route?: EgressRoute;
  ip?: string | null;
  detail?: string;
}

export interface EgressRotationRecord {
  at: number;
  reason: string;
  fromRoute: EgressRoute;
  toRoute: EgressRoute;
  fromIp: string | null;
  toIp: string | null;
  ok: boolean;
  detail: string;
}

export interface EgressDeps {
  /** Send one upstream request on the given route. Must stream (no buffering of the body). */
  forward(route: EgressRoute, url: string, init: EgressRequestInit): Promise<Response>;
  /**
   * Switch to a fresh egress identity; resolves ok only when the new IP is
   * verified. `burntIps` are /64 keys already spent and must not be reused.
   */
  rotate(route: EgressRoute, currentIp: string | null, burntIps: readonly string[]): Promise<EgressRotation>;
  log?: (level: EgressLogLevel, text: string) => void;
  /** Called whenever state meaningfully changed (debounce persistence here). */
  onChange?: () => void;
}

export interface EgressProxyOptions {
  /** Upstream OpenAI-compatible base, default https://opencode.ai/inference/openai/v1 */
  upstreamBase?: string;
  maxAttempts?: number;
  maxRotationsPerHour?: number;
  minRotationIntervalMs?: number;
  maxConsecutiveLimits?: number;
  now?: () => number;
  /** Persisted state from a previous run (hydrated + validated). */
  state?: unknown;
  /** Force the effective starting route (the sidecar knows what is actually reachable). */
  route?: EgressRoute;
  /** Force the effective starting public IP (e.g. freshly probed). */
  currentIp?: string | null;
}

export interface EgressState {
  route: EgressRoute;
  currentIp: string | null;
  /** Burned IP subnets (IPv6 /64 keys, IPv4 full address). */
  burntIps: string[];
  /** Rotation timestamps (epoch ms) within the last hour. */
  rotations: number[];
  /** Recent rotation attempts, oldest first. */
  history: EgressRotationRecord[];
  requests: number;
  retries: number;
  limits: number;
  consecutiveLimits: number;
  lastLimitAt: number | null;
  lastRotation: EgressRotationRecord | null;
  /** Bumped on every successful rotation; stale 429s skip a redundant rotation. */
  epoch: number;
  updatedAt: number;
}

export const EGRESS_DEFAULTS = {
  upstreamBase: "https://opencode.ai/inference/openai/v1",
  maxAttempts: 3,
  maxRotationsPerHour: 90,
  minRotationIntervalMs: 1500,
  maxConsecutiveLimits: 15,
  historyLimit: 60,
  burntLimit: 120,
} as const;

/** Fixed paths and headers that must not be copied onto the upstream request. */
const SKIP_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "accept-encoding",
]);

/** Hop-by-hop response headers stripped before re-serving an upstream response. */
const SKIP_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRoute(value: unknown): EgressRoute | null {
  return value === "warp" || value === "direct" ? value : null;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : fallback;
  return Math.min(max, Math.max(min, n));
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function truncateText(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/**
 * Network identity of an IP. IPv6 is grouped by its /64 prefix (the routed
 * subnet Cloudflare assigns per WARP rotation); IPv4 is taken as-is.
 */
export function ipKey(ip: string | null | undefined): string {
  const raw = String(ip ?? "").trim().toLowerCase();
  if (!raw) return "";
  if (!raw.includes(":")) return raw;
  const sep = raw.indexOf("::");
  const head = sep >= 0 ? raw.slice(0, sep) : raw;
  const tail = sep >= 0 ? raw.slice(sep + 2) : "";
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const fill = sep >= 0 ? Math.max(0, 8 - h.length - t.length) : 0;
  const groups = [...h, ...new Array<string>(fill).fill("0"), ...t];
  const norm = groups.map((g) => {
    const n = Number.parseInt(g, 16);
    return Number.isFinite(n) ? n.toString(16) : "0";
  });
  while (norm.length < 4) norm.push("0");
  return norm.slice(0, 4).join(":");
}

/** Map a proxy-local `/v1/...` URL onto the upstream provider base. */
export function mapUpstreamUrl(base: string, incoming: URL): string {
  const root = base.replace(/\/+$/, "");
  let rel = incoming.pathname;
  if (rel === "/v1" || rel.startsWith("/v1/")) rel = rel.slice(3);
  if (!rel.startsWith("/")) rel = `/${rel}`;
  const out = new URL(`${root}${rel}`);
  out.search = incoming.search;
  return out.toString();
}

function createEmptyState(clock: number): EgressState {
  return {
    route: "warp",
    currentIp: null,
    burntIps: [],
    rotations: [],
    history: [],
    requests: 0,
    retries: 0,
    limits: 0,
    consecutiveLimits: 0,
    lastLimitAt: null,
    lastRotation: null,
    epoch: 0,
    updatedAt: clock,
  };
}

function sanitizeRecord(value: unknown): EgressRotationRecord | null {
  if (!isRecord(value)) return null;
  const at = typeof value.at === "number" && Number.isFinite(value.at) ? value.at : 0;
  const fromRoute = asRoute(value.fromRoute) ?? "warp";
  const toRoute = asRoute(value.toRoute) ?? fromRoute;
  return {
    at,
    reason: typeof value.reason === "string" ? value.reason : "",
    fromRoute,
    toRoute,
    fromIp: typeof value.fromIp === "string" ? value.fromIp : null,
    toIp: typeof value.toIp === "string" ? value.toIp : null,
    ok: value.ok === true,
    detail: typeof value.detail === "string" ? value.detail : "",
  };
}

/** Merge persisted state into `state`, dropping anything malformed or stale. */
function hydrateState(state: EgressState, raw: unknown, clock: number): void {
  if (!isRecord(raw)) return;
  const route = asRoute(raw.route);
  if (route) state.route = route;
  if (typeof raw.currentIp === "string" && raw.currentIp.trim()) state.currentIp = raw.currentIp.trim();
  if (Array.isArray(raw.burntIps)) {
    const seen = new Set<string>();
    for (const item of raw.burntIps) {
      const key = typeof item === "string" ? ipKey(item) : "";
      if (key) seen.add(key);
    }
    state.burntIps = [...seen].slice(-EGRESS_DEFAULTS.burntLimit);
  }
  const hourAgo = clock - 3_600_000;
  if (Array.isArray(raw.rotations)) {
    state.rotations = raw.rotations
      .filter((t): t is number => typeof t === "number" && Number.isFinite(t) && t > hourAgo && t <= clock + 60_000)
      .slice(-500);
  }
  if (Array.isArray(raw.history)) {
    state.history = raw.history
      .map(sanitizeRecord)
      .filter((r): r is EgressRotationRecord => r !== null)
      .slice(-EGRESS_DEFAULTS.historyLimit);
  }
  state.requests = clampInt(raw.requests, 0, 0, Number.MAX_SAFE_INTEGER);
  state.limits = clampInt(raw.limits, 0, 0, Number.MAX_SAFE_INTEGER);
  state.retries = clampInt(raw.retries, 0, 0, Number.MAX_SAFE_INTEGER);
  state.consecutiveLimits = clampInt(raw.consecutiveLimits, 0, 0, 1000);
  state.epoch = clampInt(raw.epoch, 0, 0, Number.MAX_SAFE_INTEGER);
  if (typeof raw.lastLimitAt === "number" && Number.isFinite(raw.lastLimitAt)) state.lastLimitAt = raw.lastLimitAt;
  const last = sanitizeRecord(raw.lastRotation);
  if (last) state.lastRotation = last;
  state.updatedAt = clock;
}

function requestHeaders(request: Request): Record<string, string> {
  const out: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (!SKIP_REQUEST_HEADERS.has(lower)) out[lower] = value;
  });
  return out;
}

function responseHeaders(headers: Headers, dropEncoding: boolean): Headers {
  const out = new Headers();
  for (const [key, value] of headers) {
    const lower = key.toLowerCase();
    if (SKIP_RESPONSE_HEADERS.has(lower)) continue;
    if (dropEncoding && lower === "content-encoding") continue;
    out.append(key, value);
  }
  return out;
}

async function readDecoded(res: Response): Promise<{ bytes: Uint8Array; encodingDropped: boolean }> {
  const raw = new Uint8Array(await res.arrayBuffer());
  const enc = (res.headers.get("content-encoding") || "").trim().toLowerCase();
  if (!enc || enc === "identity") return { bytes: raw, encodingDropped: false };
  try {
    if (enc === "gzip" || enc === "x-gzip") return { bytes: new Uint8Array(gunzipSync(raw)), encodingDropped: true };
    if (enc === "deflate") return { bytes: new Uint8Array(inflateSync(raw)), encodingDropped: true };
    if (enc === "br") return { bytes: new Uint8Array(brotliDecompressSync(raw)), encodingDropped: true };
  } catch {
    /* leave encoded bytes + header as-is */
  }
  return { bytes: raw, encodingDropped: false };
}

function jsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function textResponse(status: number, text: string): Response {
  return new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}

export class EgressProxy {
  readonly state: EgressState;

  private readonly deps: EgressDeps;
  private readonly upstreamBase: string;
  private readonly maxAttempts: number;
  private readonly maxRotationsPerHour: number;
  private readonly minRotationIntervalMs: number;
  private readonly maxConsecutiveLimits: number;
  private readonly clock: () => number;
  private rotationPromise: Promise<boolean> | null = null;

  constructor(deps: EgressDeps, options: EgressProxyOptions = {}) {
    this.deps = deps;
    this.clock = options.now ?? (() => Date.now());
    this.upstreamBase = (options.upstreamBase || EGRESS_DEFAULTS.upstreamBase).replace(/\/+$/, "");
    this.maxAttempts = clampInt(options.maxAttempts, EGRESS_DEFAULTS.maxAttempts, 1, 6);
    this.maxRotationsPerHour = clampInt(options.maxRotationsPerHour, EGRESS_DEFAULTS.maxRotationsPerHour, 1, 1000);
    this.minRotationIntervalMs = clampInt(options.minRotationIntervalMs, EGRESS_DEFAULTS.minRotationIntervalMs, 0, 600_000);
    this.maxConsecutiveLimits = clampInt(options.maxConsecutiveLimits, EGRESS_DEFAULTS.maxConsecutiveLimits, 1, 200);

    this.state = createEmptyState(this.clock());
    if (options.state !== undefined) hydrateState(this.state, options.state, this.clock());
    if (options.route) this.state.route = options.route;
    if (options.currentIp !== undefined) this.state.currentIp = options.currentIp;
  }

  /** Attempts left in the rolling hour (diagnostics / tests). */
  get rotationBudget(): number {
    return Math.max(0, this.maxRotationsPerHour - this.state.rotations.length);
  }

  async handle(request: Request): Promise<Response> {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return textResponse(400, "bad request");
    }

    if (url.pathname === "/__solo/egress/health") {
      return jsonResponse(200, { ok: true, ...this.status() });
    }
    if (url.pathname === "/__solo/egress/status") {
      return jsonResponse(200, this.status());
    }
    if (url.pathname === "/__solo/egress/rotate" && request.method === "POST") {
      const result = await this.manualRotate();
      return jsonResponse(result.ok ? 200 : 503, result);
    }
    if (url.pathname !== "/v1" && !url.pathname.startsWith("/v1/")) {
      return textResponse(404, "not found");
    }

    const method = request.method.toUpperCase();
    const headers = requestHeaders(request);
    let body: Uint8Array | null = null;
    if (method !== "GET" && method !== "HEAD") {
      try {
        body = new Uint8Array(await request.arrayBuffer());
      } catch {
        return textResponse(400, "could not read request body");
      }
    }

    const upstream = mapUpstreamUrl(this.upstreamBase, url);
    const init: EgressRequestInit = { method, headers, body, signal: request.signal };
    const retryable = method === "POST" && /\/chat\/completions$/.test(url.pathname);
    this.state.requests += 1;
    this.touch();

    if (!retryable) {
      try {
        const res = await this.deps.forward(this.state.route, upstream, init);
        return this.passthrough(res);
      } catch (err) {
        return textResponse(502, `egress error: ${truncateText(errorMessage(err), 200)}`);
      }
    }

    let lastLimited: { headers: Headers; bytes: Uint8Array } | null = null;
    for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
      if (request.signal.aborted) return textResponse(499, "client closed request");
      const epochBefore = this.state.epoch;
      let res: Response;
      try {
        res = await this.deps.forward(this.state.route, upstream, init);
      } catch (err) {
        const aborted = request.signal.aborted || (err instanceof Error && err.name === "AbortError");
        if (aborted) return textResponse(499, "client closed request");
        if (attempt >= this.maxAttempts - 1) {
          return textResponse(502, `egress error: ${truncateText(errorMessage(err), 200)}`);
        }
        const rotated = await this.rotateOnce("network error", epochBefore);
        if (!rotated) {
          return textResponse(502, `egress error: ${truncateText(errorMessage(err), 200)}`);
        }
        continue;
      }

      if (res.status !== 429) {
        if (this.state.consecutiveLimits !== 0) {
          this.state.consecutiveLimits = 0;
          this.touch();
        }
        return this.passthrough(res);
      }

      // 429: inspect (decode) the body so it can be replayed if rotation fails.
      const decoded = await readDecoded(res);
      this.state.limits += 1;
      this.state.lastLimitAt = this.clock();
      this.state.consecutiveLimits += 1;
      this.touch();
      lastLimited = {
        headers: responseHeaders(res.headers, decoded.encodingDropped),
        bytes: decoded.bytes,
      };

      if (attempt >= this.maxAttempts - 1) break;
      if (this.state.consecutiveLimits >= this.maxConsecutiveLimits) {
        this.log("warn", `egress: ${this.state.consecutiveLimits} consecutive 429s — pausing rotation for this turn`);
        break;
      }
      if (this.state.epoch !== epochBefore) {
        // Another in-flight request rotated while ours was on the wire: retry
        // on the fresh route without burning another rotation.
        continue;
      }
      const rotated = await this.rotateOnce("http 429", epochBefore);
      if (!rotated) break;
    }

    return new Response(lastLimited?.bytes ?? new Uint8Array(), {
      status: 429,
      headers: lastLimited?.headers ?? new Headers(),
    });
  }

  status(): Record<string, unknown> {
    return {
      ...this.state,
      burntCount: this.state.burntIps.length,
      rotationBudget: this.rotationBudget,
      maxRotationsPerHour: this.maxRotationsPerHour,
      maxAttempts: this.maxAttempts,
    };
  }

  /** Force a rotation outside a request (diagnostics via POST /__solo/egress/rotate). */
  async manualRotate(): Promise<{ ok: boolean; detail: string; state: EgressState }> {
    if (this.rotationPromise) {
      const ok = await this.rotationPromise;
      return { ok, detail: this.state.lastRotation?.detail ?? "", state: this.state };
    }
    const ok = await this.doRotate("manual");
    return { ok, detail: this.state.lastRotation?.detail ?? "", state: this.state };
  }

  private log(level: EgressLogLevel, text: string): void {
    try {
      this.deps.log?.(level, text);
    } catch {
      /* logging never breaks traffic */
    }
  }

  private touch(): void {
    this.state.updatedAt = this.clock();
    try {
      this.deps.onChange?.();
    } catch {
      /* persistence is best-effort */
    }
  }

  private passthrough(res: Response): Response {
    const headers = responseHeaders(res.headers, false);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }

  private async rotateOnce(reason: string, epochBefore: number): Promise<boolean> {
    if (this.state.epoch !== epochBefore) return true;
    if (this.rotationPromise) return this.rotationPromise;
    const pending = this.doRotate(reason).finally(() => {
      if (this.rotationPromise === pending) this.rotationPromise = null;
    });
    this.rotationPromise = pending;
    return pending;
  }

  private markBurnt(ip: string): void {
    const key = ipKey(ip);
    if (!key) return;
    if (!this.state.burntIps.includes(key)) this.state.burntIps.push(key);
    if (this.state.burntIps.length > EGRESS_DEFAULTS.burntLimit) {
      this.state.burntIps = this.state.burntIps.slice(-EGRESS_DEFAULTS.burntLimit);
    }
  }

  private async doRotate(reason: string): Promise<boolean> {
    const now = this.clock();
    const hourAgo = now - 3_600_000;
    this.state.rotations = this.state.rotations.filter((t) => t > hourAgo && t <= now + 60_000);
    const fromRoute = this.state.route;
    const fromIp = this.state.currentIp;

    if (this.state.rotations.length >= this.maxRotationsPerHour) {
      this.log("warn", `egress: rotation budget reached (${this.maxRotationsPerHour}/h)`);
      this.touch();
      return false;
    }
    const last = this.state.rotations[this.state.rotations.length - 1];
    if (last !== undefined && now - last < this.minRotationIntervalMs) {
      this.log("warn", `egress: rotation cooldown active (${Math.max(0, Math.round(now - last))}ms since last)`);
      this.touch();
      return false;
    }

    let result: EgressRotation;
    try {
      result = await this.deps.rotate(fromRoute, fromIp, [...this.state.burntIps]);
    } catch (err) {
      result = { ok: false, detail: errorMessage(err) };
    }
    const at = this.clock();
    const ok = result.ok === true;
    const toRoute = asRoute(result.route) ?? fromRoute;
    const toIp = ok && typeof result.ip === "string" && result.ip ? result.ip : null;
    const record: EgressRotationRecord = {
      at,
      reason,
      fromRoute,
      toRoute,
      fromIp,
      toIp: ok ? toIp ?? fromIp : null,
      ok,
      detail: truncateText(result.detail || (ok ? "rotated" : "rotation failed"), 220),
    };

    // Every attempt spends rotation budget, successful or not.
    this.state.rotations.push(at);
    if (ok) {
      if (fromIp) this.markBurnt(fromIp);
      if (toIp) this.state.currentIp = toIp;
      this.state.route = toRoute;
      this.state.epoch += 1;
      this.state.retries += 1;
    }
    this.state.lastRotation = record;
    this.state.history.push(record);
    if (this.state.history.length > EGRESS_DEFAULTS.historyLimit) {
      this.state.history = this.state.history.slice(-EGRESS_DEFAULTS.historyLimit);
    }
    this.log(
      ok ? "info" : "warn",
      `egress: rotation ${ok ? "ok" : "failed"} (${reason}) ${fromRoute}/${fromIp ?? "?"} -> ${toRoute}/${toIp ?? "?"} · ${record.detail}`,
    );
    this.touch();
    return ok;
  }
}
