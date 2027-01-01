/**
 * SOLO — unified model provider engine.
 *
 * One interface for every model source (the private SOLO runtime, the offline
 * mock provider, or an OpenAI-compatible endpoint). Providers own their
 * credentials; callers only ever see `ProviderStatus` (configured/source),
 * never a key. Streaming, retries, timeouts, cancellation, capability probing
 * and error normalization live here so the agent engine never talks to a
 * vendor-specific transport directly.
 */
import type {
  AgentMode,
  CapabilitySource,
  ModelCapabilities,
  ModelCard,
  ProviderAuthState,
  ProviderConnection,
  ProviderStatus,
} from "../../shared/intelligence.ts";
import { estimateTokens, sleepAbortable, truncateText } from "./text.ts";

// ── Errors ─────────────────────────────────────────────────────────────────

export type ProviderErrorCode =
  | "auth"
  | "rate_limit"
  | "timeout"
  | "cancelled"
  | "network"
  | "server"
  | "invalid_request"
  | "unsupported"
  | "model_unavailable"
  | "not_configured"
  | "unknown";

export interface NormalizedProviderError {
  code: ProviderErrorCode;
  message: string;
  providerId: string;
  retryable: boolean;
  status?: number;
  retryAfterMs?: number;
}

export class ProviderError extends Error {
  code: ProviderErrorCode;
  providerId: string;
  retryable: boolean;
  status?: number;
  retryAfterMs?: number;

  constructor(init: {
    code: ProviderErrorCode;
    message: string;
    providerId?: string;
    retryable?: boolean;
    status?: number;
    retryAfterMs?: number;
  }) {
    super(redactSecrets(init.message));
    this.name = "ProviderError";
    this.code = init.code;
    this.providerId = init.providerId ?? "unknown";
    this.retryable = init.retryable ?? RETRYABLE_CODES.has(init.code);
    this.status = init.status;
    this.retryAfterMs = init.retryAfterMs;
  }

  toJSON(): NormalizedProviderError {
    return {
      code: this.code,
      message: this.message,
      providerId: this.providerId,
      retryable: this.retryable,
      ...(this.status !== undefined ? { status: this.status } : {}),
      ...(this.retryAfterMs !== undefined ? { retryAfterMs: this.retryAfterMs } : {}),
    };
  }
}

const RETRYABLE_CODES = new Set<ProviderErrorCode>(["rate_limit", "timeout", "network", "server"]);

/** Strip credentials from any text that might reach a log, feed or API error. */
export function redactSecrets(text: string): string {
  let out = String(text ?? "");
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 [redacted]");
  out = out.replace(/\b(sk|pk|rk|ghp|gho|ghs|github_pat|xoxb|xoxp|xoxa|AIza)[-_]?[A-Za-z0-9_-]{8,}\b/g, "[redacted]");
  out = out.replace(
    /\b(authorization|api[-_]?key|apikey|password|passwd|secret|access[-_]?token|refresh[-_]?token)\b(\s*[:=]\s*)["']?[^\s"',;}{]+["']?/gi,
    "$1$2[redacted]",
  );
  out = out.replace(/\b[A-Fa-f0-9]{40,}\b/g, "[redacted]");
  out = out.replace(/\b[A-Za-z0-9+/_-]{48,}={0,2}\b/g, "[redacted]");
  return out;
}

function parseRetryAfterMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n) && n >= 0) return n * 1000;
    const date = Date.parse(value);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
  return undefined;
}

function httpCodeToErrorCode(status: number): ProviderErrorCode {
  if (status === 401 || status === 403) return "auth";
  if (status === 404) return "model_unavailable";
  if (status === 408) return "timeout";
  if (status === 429) return "rate_limit";
  if (status >= 500) return "server";
  if (status >= 400) return "invalid_request";
  return "unknown";
}

/** Convert any thrown value into a safe, classified provider error. */
export function normalizeProviderError(providerId: string, err: unknown): ProviderError {
  if (err instanceof ProviderError) {
    return new ProviderError({
      code: err.code,
      providerId: err.providerId === "unknown" ? providerId : err.providerId,
      message: redactSecrets(err.message).slice(0, 400),
      retryable: err.retryable,
      status: err.status,
      retryAfterMs: err.retryAfterMs,
    });
  }
  if (err && typeof err === "object" && "error" in err) {
    // Already-normalized event payload.
    const nested = (err as { error?: unknown }).error;
    if (nested && typeof nested === "object" && "code" in nested && "message" in nested) {
      const n = nested as Partial<NormalizedProviderError>;
      return new ProviderError({
        code: (n.code as ProviderErrorCode) ?? "unknown",
        providerId: n.providerId ?? providerId,
        message: redactSecrets(String(n.message ?? "")).slice(0, 400),
        retryable: n.retryable,
        status: n.status,
        retryAfterMs: n.retryAfterMs,
      });
    }
  }
  const rec = err && typeof err === "object" ? (err as Record<string, unknown>) : {};
  const rawName = String(rec.name ?? "");
  const rawMessage = String(rec.message ?? err ?? "Provider request failed");
  const message = redactSecrets(rawMessage).slice(0, 400);
  const status =
    typeof rec.status === "number"
      ? rec.status
      : typeof rec.statusCode === "number"
        ? rec.statusCode
        : undefined;
  const retryAfterMs = parseRetryAfterMs(rec.retryAfter ?? rec.retryAfterMs ?? (rec.headers as Record<string, unknown> | undefined)?.["retry-after"]);

  if (rawName === "AbortError" || rawName === "TimeoutError" || /aborted|cancell?ed/i.test(rawMessage)) {
    return new ProviderError({ code: rawName === "TimeoutError" ? "timeout" : "cancelled", providerId, message });
  }
  const lower = rawMessage.toLowerCase();
  if (status !== undefined) {
    const code = httpCodeToErrorCode(status);
    return new ProviderError({ code, providerId, message, status, retryAfterMs, retryable: RETRYABLE_CODES.has(code) });
  }
  if (/rate.?limit|too many requests|usage limit|quota|limit reached|429/.test(lower)) {
    return new ProviderError({ code: "rate_limit", providerId, message, retryable: true, retryAfterMs });
  }
  if (/unauthor|invalid api.?key|authentication|forbidden|401|403/.test(lower)) {
    return new ProviderError({ code: "auth", providerId, message, retryable: false });
  }
  if (/timed? out|timeout|etimedout/.test(lower)) {
    return new ProviderError({ code: "timeout", providerId, message, retryable: true });
  }
  if (/context length|maximum context|too many tokens|context window/.test(lower)) {
    return new ProviderError({ code: "invalid_request", providerId, message, retryable: false });
  }
  if (/model.*(not found|unavailable|does not exist)|no such model/.test(lower)) {
    return new ProviderError({ code: "model_unavailable", providerId, message, retryable: false });
  }
  if (/not configured|missing.*(key|credential|token)|no api key/.test(lower)) {
    return new ProviderError({ code: "not_configured", providerId, message, retryable: false });
  }
  if (/unsupported|not supported/.test(lower)) {
    return new ProviderError({ code: "unsupported", providerId, message, retryable: false });
  }
  if (/econnrefused|econnreset|enotfound|fetch failed|network|socket hang up|eai_again/.test(lower)) {
    return new ProviderError({ code: "network", providerId, message, retryable: true });
  }
  return new ProviderError({ code: "unknown", providerId, message, retryable: false });
}

function cancelledError(providerId: string): ProviderError {
  return new ProviderError({ code: "cancelled", providerId, message: "Request cancelled", retryable: false });
}

// ── Provider contract ──────────────────────────────────────────────────────

export interface ProviderMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolCallId?: string;
  name?: string;
}

export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ProviderRequest {
  model: string;
  messages: ProviderMessage[];
  tools?: ToolSchema[];
  mode?: AgentMode;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxOutputTokens?: number;
  temperature?: number;
  /** Mock-mode only: exact reply text the scripted UI wants streamed. */
  mockReply?: string;
}

export interface UsageDelta {
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export type ProviderStreamEvent =
  | { type: "status"; status: "connecting" | "streaming" | "retrying" | "done"; detail?: string }
  | { type: "text_delta"; delta: string }
  | { type: "reasoning_delta"; delta: string }
  | { type: "tool_call"; callId: string; name: string; arguments: string }
  | { type: "tool_result"; callId: string; name: string; output: string; ok: boolean }
  | { type: "usage"; usage: UsageDelta }
  | { type: "done"; finishReason: string; text?: string; usage?: UsageDelta; costUsd?: number }
  | { type: "error"; error: NormalizedProviderError };

export interface ModelProvider {
  readonly id: string;
  readonly name: string;
  readonly kind: "runtime" | "mock" | "http";
  /** Never returns a secret — only configured/source. */
  authState(): ProviderAuthState;
  connection(opts?: { signal?: AbortSignal }): Promise<ProviderConnection>;
  models(): ModelCard[];
  stream(req: ProviderRequest): AsyncIterable<ProviderStreamEvent>;
  /** Optional credential hook; implementations must not echo or log the secret. */
  setCredential?(secret: string): void;
}

export const DEFAULT_MODEL_CAPABILITIES: ModelCapabilities = {
  streaming: false,
  toolCalling: false,
  reasoning: false,
  vision: false,
  attachments: false,
};

export function capabilityCard(base: Partial<ModelCard> & { id: string; providerID: string; name: string }): ModelCard {
  return {
    id: base.id,
    providerID: base.providerID,
    name: base.name,
    variant: base.variant ?? null,
    contextWindow: base.contextWindow ?? null,
    maxOutputTokens: base.maxOutputTokens ?? null,
    capabilities: { ...DEFAULT_MODEL_CAPABILITIES, ...(base.capabilities ?? {}) },
    capabilitySource: base.capabilitySource ?? "unknown",
    available: base.available ?? true,
  };
}

// ── Provider registry ──────────────────────────────────────────────────────

interface RegisteredProvider {
  provider: ModelProvider;
  models: ModelCard[];
}

export class ProviderRegistry {
  private providers = new Map<string, RegisteredProvider>();
  private active: { providerId: string; modelId: string } | null = null;

  register(provider: ModelProvider, models: ModelCard[] = provider.models()): void {
    this.providers.set(provider.id, { provider, models: models.map(cloneCard) });
    if (!this.active) {
      const first = models.find((m) => m.available) ?? models[0];
      if (first) this.active = { providerId: provider.id, modelId: first.id };
    }
  }

  unregister(providerId: string): void {
    this.providers.delete(providerId);
    if (this.active?.providerId === providerId) this.active = null;
  }

  has(providerId: string): boolean {
    return this.providers.has(providerId);
  }

  getProvider(providerId: string): ModelProvider | null {
    return this.providers.get(providerId)?.provider ?? null;
  }

  providersList(): ModelProvider[] {
    return [...this.providers.values()].map((r) => r.provider);
  }

  registerModel(providerId: string, card: ModelCard): void {
    const reg = this.providers.get(providerId);
    if (!reg) throw new Error(`Unknown provider: ${providerId}`);
    const idx = reg.models.findIndex((m) => m.id === card.id);
    if (idx >= 0) reg.models[idx] = cloneCard(card);
    else reg.models.push(cloneCard(card));
  }

  updateModel(providerId: string, modelId: string, patch: Partial<ModelCard>): void {
    const reg = this.providers.get(providerId);
    const card = reg?.models.find((m) => m.id === modelId);
    if (!card) return;
    Object.assign(card, patch);
    if (patch.capabilities) card.capabilities = { ...card.capabilities, ...patch.capabilities };
  }

  modelsFor(providerId?: string): ModelCard[] {
    if (providerId) return (this.providers.get(providerId)?.models ?? []).map(cloneCard);
    return [...this.providers.values()].flatMap((r) => r.models.map(cloneCard));
  }

  allModels(): Array<{ provider: ModelProvider; model: ModelCard }> {
    const out: Array<{ provider: ModelProvider; model: ModelCard }> = [];
    for (const r of this.providers.values()) for (const m of r.models) out.push({ provider: r.provider, model: cloneCard(m) });
    return out;
  }

  /** Select the active model. Omitted args fall back to the first available model. */
  selectModel(providerId?: string, modelId?: string): { provider: ModelProvider; model: ModelCard } {
    if (providerId) {
      const reg = this.providers.get(providerId);
      if (!reg) throw new ProviderError({ code: "model_unavailable", providerId, message: `Unknown provider: ${providerId}` });
      const model = modelId ? reg.models.find((m) => m.id === modelId) : (reg.models.find((m) => m.available) ?? reg.models[0]);
      if (!model) throw new ProviderError({ code: "model_unavailable", providerId, message: `Unknown model: ${modelId ?? "(none)"}` });
      if (!model.available) throw new ProviderError({ code: "model_unavailable", providerId, message: "The selected model is not available right now" });
      this.active = { providerId, modelId: model.id };
      return { provider: reg.provider, model: cloneCard(model) };
    }
    for (const reg of this.providers.values()) {
      const model = reg.models.find((m) => m.available);
      if (model) {
        this.active = { providerId: reg.provider.id, modelId: model.id };
        return { provider: reg.provider, model: cloneCard(model) };
      }
    }
    throw new ProviderError({ code: "not_configured", providerId: "none", message: "No model provider is available" });
  }

  activeSelection(): { provider: ModelProvider; model: ModelCard } | null {
    if (!this.active) {
      try {
        return this.selectModel();
      } catch {
        return null;
      }
    }
    const reg = this.providers.get(this.active.providerId);
    const model = reg?.models.find((m) => m.id === this.active!.modelId);
    if (!reg || !model) return null;
    return { provider: reg.provider, model: cloneCard(model) };
  }

  getModel(providerId: string, modelId: string): ModelCard | null {
    const card = this.providers.get(providerId)?.models.find((m) => m.id === modelId);
    return card ? cloneCard(card) : null;
  }

  /** Look up a model within the active provider by id or display name. */
  capabilities(modelId?: string): { model: ModelCard | null; capabilities: ModelCapabilities } {
    const active = this.activeSelection();
    const model = modelId
      ? (active && active.provider.id === this.active?.providerId
          ? active.provider.models().find((m) => m.id === modelId)
          : undefined) ?? this.allModels().find((x) => x.model.id === modelId)?.model ?? null
      : active?.model ?? null;
    return {
      model,
      capabilities: { ...DEFAULT_MODEL_CAPABILITIES, ...(model?.capabilities ?? {}) },
    };
  }

  supports(modelId: string | undefined, capability: keyof ModelCapabilities): boolean {
    return Boolean(this.capabilities(modelId).capabilities[capability]);
  }

  available(providerId?: string, modelId?: string): boolean {
    if (providerId) {
      const reg = this.providers.get(providerId);
      if (!reg) return false;
      if (modelId) return Boolean(reg.models.find((m) => m.id === modelId)?.available);
      return reg.models.some((m) => m.available);
    }
    return [...this.providers.values()].some((r) => r.models.some((m) => m.available));
  }

  async refresh(providerId?: string, signal?: AbortSignal): Promise<void> {
    const targets = providerId
      ? [this.providers.get(providerId)].filter(Boolean)
      : [...this.providers.values()];
    await Promise.all(
      targets.map(async (reg) => {
        if (!reg) return;
        try {
          const conn = await reg.provider.connection({ signal });
          const fresh = reg.provider.models();
          // Mirror availability from the provider's own card list (matching by id).
          for (const card of reg.models) {
            const live = fresh.find((m) => m.id === card.id);
            if (live) {
              if (conn.status === "disconnected") card.available = false;
              else card.available = live.available;
              // Adopt probed metadata without losing declared fields.
              card.capabilities = { ...card.capabilities, ...live.capabilities };
              if (live.capabilitySource !== "unknown") card.capabilitySource = live.capabilitySource;
              if (live.contextWindow !== null) card.contextWindow = live.contextWindow;
              if (live.maxOutputTokens !== null) card.maxOutputTokens = live.maxOutputTokens;
            } else if (conn.status === "disconnected") {
              card.available = false;
            }
          }
        } catch {
          /* connection() already normalizes; status stays whatever the provider set */
        }
      }),
    );
  }

  statuses(): ProviderStatus[] {
    const out: ProviderStatus[] = [];
    for (const reg of this.providers.values()) {
      const conn = lastConnection(reg.provider);
      out.push({
        id: reg.provider.id,
        name: reg.provider.name,
        kind: reg.provider.kind,
        auth: reg.provider.authState(),
        connection: conn,
        models: reg.models.map(cloneCard),
      });
    }
    return out;
  }
}

function cloneCard(card: ModelCard): ModelCard {
  return { ...card, capabilities: { ...card.capabilities } };
}

const connectionCache = new WeakMap<ModelProvider, ProviderConnection>();

function lastConnection(provider: ModelProvider): ProviderConnection {
  return (
    connectionCache.get(provider) ?? {
      status: "checking",
      latencyMs: null,
      lastCheckedAt: null,
    }
  );
}

export function rememberConnection(provider: ModelProvider, conn: ProviderConnection): ProviderConnection {
  const stamped = { ...conn, lastCheckedAt: conn.lastCheckedAt ?? Date.now() };
  connectionCache.set(provider, stamped);
  return stamped;
}

// ── Retrying, timed, cancellable streaming ─────────────────────────────────

export interface RetryOptions {
  maxAttempts?: number;
  retryBaseDelayMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onRetry?: (info: { attempt: number; error: NormalizedProviderError; delayMs: number }) => void;
}

export const DEFAULT_STREAM_TIMEOUT_MS = 120_000;

function timeoutError(providerId: string, ms: number): ProviderError {
  return new ProviderError({
    code: "timeout",
    providerId,
    message: `Request timed out after ${Math.round(ms / 1000)}s`,
    retryable: true,
  });
}

function retryDelay(error: NormalizedProviderError, attempt: number, baseMs: number): number {
  if (error.retryAfterMs !== undefined) return Math.min(error.retryAfterMs, 60_000);
  const exp = baseMs * 2 ** Math.max(0, attempt - 1);
  return Math.min(exp, 15_000);
}

/**
 * Consume a provider stream with a per-request timeout, bounded retries for
 * pre-output transient failures, and cancellation via `signal`.
 * Never throws for provider failures — they surface as typed `error` events.
 */
export async function* streamWithRetry(
  provider: ModelProvider,
  request: ProviderRequest,
  opts: RetryOptions = {},
): AsyncGenerator<ProviderStreamEvent, void, void> {
  const maxAttempts = Math.max(1, Math.floor(opts.maxAttempts ?? 3));
  const timeoutMs = Math.max(1, opts.timeoutMs ?? request.timeoutMs ?? DEFAULT_STREAM_TIMEOUT_MS);
  const baseDelay = Math.max(0, opts.retryBaseDelayMs ?? 250);
  const outerSignal = opts.signal ?? request.signal;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (outerSignal?.aborted) {
      yield { type: "error", error: cancelledError(provider.id).toJSON() };
      return;
    }
    const ctrl = new AbortController();
    let timedOut = false;
    const onAbort = () => ctrl.abort();
    outerSignal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, timeoutMs);

    let emitted = false;
    let retry: { error: NormalizedProviderError; delayMs: number } | null = null;

    try {
      yield { type: "status", status: attempt === 1 ? "connecting" : "retrying", detail: attempt > 1 ? `attempt ${attempt}/${maxAttempts}` : undefined };
      const iterable = provider.stream({ ...request, signal: ctrl.signal, timeoutMs });
      for await (const ev of iterable) {
        if (ev.type === "error") {
          const e = timedOut ? timeoutError(provider.id, timeoutMs).toJSON() : normalizeProviderError(provider.id, ev).toJSON();
          if (outerSignal?.aborted) {
            yield { type: "error", error: cancelledError(provider.id).toJSON() };
            return;
          }
          if (!emitted && e.retryable && attempt < maxAttempts) {
            retry = { error: e, delayMs: retryDelay(e, attempt, baseDelay) };
          } else {
            yield { type: "error", error: e };
            return;
          }
          break;
        }
        if (ev.type === "text_delta" || ev.type === "reasoning_delta" || ev.type === "tool_call" || ev.type === "tool_result") {
          emitted = true;
        }
        yield ev;
        if (ev.type === "done") return;
      }
    } catch (err) {
      if (outerSignal?.aborted) {
        yield { type: "error", error: cancelledError(provider.id).toJSON() };
        return;
      }
      const e = (timedOut ? timeoutError(provider.id, timeoutMs) : normalizeProviderError(provider.id, err)).toJSON();
      if (!emitted && e.retryable && attempt < maxAttempts) {
        retry = { error: e, delayMs: retryDelay(e, attempt, baseDelay) };
      } else {
        yield { type: "error", error: e };
        return;
      }
    } finally {
      clearTimeout(timer);
      outerSignal?.removeEventListener("abort", onAbort);
    }

    if (retry) {
      opts.onRetry?.({ attempt, error: retry.error, delayMs: retry.delayMs });
      yield {
        type: "status",
        status: "retrying",
        detail: `${retry.error.code}: ${truncateText(retry.error.message, 120)} — retrying in ${retry.delayMs}ms`,
      };
      await sleepAbortable(retry.delayMs, outerSignal);
      continue;
    }

    // Iterator ended without a done/error frame.
    if (outerSignal?.aborted) {
      yield { type: "error", error: cancelledError(provider.id).toJSON() };
      return;
    }
    if (!emitted && attempt < maxAttempts) {
      const e = new ProviderError({ code: "server", providerId: provider.id, message: "Stream ended before completion", retryable: true }).toJSON();
      opts.onRetry?.({ attempt, error: e, delayMs: baseDelay });
      yield { type: "status", status: "retrying", detail: `attempt ${attempt}/${maxAttempts}` };
      await sleepAbortable(baseDelay, outerSignal);
      continue;
    }
    yield {
      type: "error",
      error: new ProviderError({ code: "server", providerId: provider.id, message: "Stream ended before completion", retryable: false }).toJSON(),
    };
    return;
  }
}

// ── Mock provider (offline / deterministic) ────────────────────────────────

export interface MockProviderOptions {
  id?: string;
  name?: string;
  model: ModelCard;
  chunkSize?: number;
  chunkDelayMs?: number;
}

export class MockProvider implements ModelProvider {
  readonly id: string;
  readonly name: string;
  readonly kind = "mock" as const;
  private readonly model: ModelCard;
  private readonly chunkSize: number;
  private readonly chunkDelayMs: number;
  private connected = true;

  constructor(opts: MockProviderOptions) {
    this.id = opts.id ?? "solo-mock";
    this.name = opts.name ?? "SOLO mock runtime";
    this.model = cloneCard(opts.model);
    this.chunkSize = Math.max(1, opts.chunkSize ?? 24);
    this.chunkDelayMs = Math.max(0, opts.chunkDelayMs ?? 8);
  }

  authState(): ProviderAuthState {
    return { configured: true, source: "local" };
  }

  async connection(): Promise<ProviderConnection> {
    return rememberConnection(this, {
      status: this.connected ? "connected" : "disconnected",
      latencyMs: 0,
      lastCheckedAt: Date.now(),
      message: this.connected ? "Offline mock model" : "Mock provider offline",
    });
  }

  setConnected(value: boolean): void {
    this.connected = value;
  }

  models(): ModelCard[] {
    return [{ ...cloneCard(this.model), available: this.connected }];
  }

  async *stream(req: ProviderRequest): AsyncGenerator<ProviderStreamEvent, void, void> {
    const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
    const reply = req.mockReply ?? lastUser?.content ?? "";
    const inputText = req.messages.map((m) => m.content).join("\n");
    if (req.signal?.aborted) {
      yield { type: "error", error: cancelledError(this.id).toJSON() };
      return;
    }
    yield { type: "status", status: "streaming" };
    if (!reply) {
      yield { type: "done", finishReason: "stop", text: "", usage: { inputTokens: estimateTokens(inputText), outputTokens: 0 } };
      return;
    }
    for (let i = 0; i < reply.length; i += this.chunkSize) {
      if (req.signal?.aborted) {
        yield { type: "error", error: cancelledError(this.id).toJSON() };
        return;
      }
      const delta = reply.slice(i, i + this.chunkSize);
      yield { type: "text_delta", delta };
      if (this.chunkDelayMs > 0) await sleepAbortable(this.chunkDelayMs, req.signal);
    }
    const usage = { inputTokens: estimateTokens(inputText), outputTokens: estimateTokens(reply) };
    yield { type: "usage", usage };
    yield { type: "done", finishReason: "stop", text: reply, usage };
  }
}

// ── Runtime provider (wraps the private SOLO runtime) ──────────────────────

export interface RuntimeTransport {
  health(): Promise<{ ok: boolean; latencyMs: number | null; message?: string; endpoint?: string }>;
  /** Optional capability probe (model metadata exposed by the runtime). */
  inspect?(): Promise<{
    contextWindow?: number | null;
    maxOutputTokens?: number | null;
    capabilities?: Partial<ModelCapabilities>;
    source?: CapabilitySource;
  } | null>;
  stream?(req: ProviderRequest): AsyncIterable<ProviderStreamEvent>;
}

export class RuntimeProvider implements ModelProvider {
  readonly id: string;
  readonly name: string;
  readonly kind = "runtime" as const;
  private card: ModelCard;
  private readonly transport: RuntimeTransport;
  private credential: string | null = null;

  constructor(opts: { id?: string; name?: string; model: ModelCard; transport: RuntimeTransport }) {
    this.id = opts.id ?? "solo-runtime";
    this.name = opts.name ?? "SOLO runtime";
    this.card = cloneCard(opts.model);
    this.transport = opts.transport;
  }

  authState(): ProviderAuthState {
    // The runtime authenticates SOLO with a per-process password held by the
    // transport. That secret is never stored or surfaced here.
    const ok = this.credential !== null || this.card.available;
    return { configured: ok, source: ok ? "runtime" : "none" };
  }

  setCredential(secret: string): void {
    // Only records that a credential exists; the transport owns the value.
    this.credential = secret ? "set" : null;
  }

  async connection(opts?: { signal?: AbortSignal }): Promise<ProviderConnection> {
    try {
      const result = await this.transport.health();
      const conn = rememberConnection(this, {
        status: result.ok ? "connected" : "disconnected",
        latencyMs: result.latencyMs,
        lastCheckedAt: Date.now(),
        message: result.ok ? undefined : truncateText(redactSecrets(result.message ?? "Runtime unreachable"), 160),
        endpoint: result.endpoint,
      });
      this.card.available = result.ok;
      if (result.ok) await this.probe();
      void opts;
      return conn;
    } catch (err) {
      const e = normalizeProviderError(this.id, err);
      this.card.available = false;
      return rememberConnection(this, {
        status: "disconnected",
        latencyMs: null,
        lastCheckedAt: Date.now(),
        message: truncateText(e.message, 160),
      });
    }
  }

  /** Record an externally observed runtime state without probing. */
  setStatus(ok: boolean, message?: string): void {
    this.card.available = ok;
    if (ok) {
      rememberConnection(this, { status: "connected", latencyMs: null, lastCheckedAt: Date.now() });
    } else {
      rememberConnection(this, {
        status: "disconnected",
        latencyMs: null,
        lastCheckedAt: Date.now(),
        message: message ? truncateText(redactSecrets(message), 160) : undefined,
      });
    }
  }

  /** Pull capability / context-window metadata from the runtime when offered. */
  async probe(): Promise<void> {
    if (!this.transport.inspect) return;
    try {
      const info = await this.transport.inspect();
      if (!info) return;
      if (info.capabilities) {
        this.card.capabilities = { ...this.card.capabilities, ...info.capabilities };
        this.card.capabilitySource = info.source ?? "probed";
      }
      if (typeof info.contextWindow === "number" || info.contextWindow === null) {
        if (info.contextWindow !== undefined) this.card.contextWindow = info.contextWindow;
      }
      if (typeof info.maxOutputTokens === "number" || info.maxOutputTokens === null) {
        if (info.maxOutputTokens !== undefined) this.card.maxOutputTokens = info.maxOutputTokens;
      }
    } catch {
      /* capability probe is best-effort; unknowns stay unknown */
    }
  }

  /** Declared capabilities (used only when the runtime cannot be probed). */
  declare(patch: Partial<ModelCard>): void {
    this.card = { ...this.card, ...patch, capabilities: { ...this.card.capabilities, ...(patch.capabilities ?? {}) } };
  }

  models(): ModelCard[] {
    return [cloneCard(this.card)];
  }

  async *stream(req: ProviderRequest): AsyncGenerator<ProviderStreamEvent, void, void> {
    if (!this.transport.stream) {
      yield {
        type: "error",
        error: new ProviderError({
          code: "unsupported",
          providerId: this.id,
          message: "The runtime provider streams through the live bridge, not the request API",
        }).toJSON(),
      };
      return;
    }
    try {
      yield* this.transport.stream(req);
    } catch (err) {
      yield { type: "error", error: normalizeProviderError(this.id, err).toJSON() };
    }
  }
}

// ── OpenAI-compatible HTTP provider ─────────────────────────────────────────

export interface OpenAICompatibleOptions {
  id: string;
  name: string;
  /** Base URL including the version segment, e.g. https://host/v1 */
  baseUrl: string;
  /** Env var holding the API key; read lazily, never stored in status. */
  apiKeyEnv?: string;
  models: ModelCard[];
  fetchImpl?: typeof fetch;
  headers?: Record<string, string>;
}

interface OpenAIToolCallAcc {
  id: string;
  name: string;
  arguments: string;
}

export class OpenAICompatibleProvider implements ModelProvider {
  readonly id: string;
  readonly name: string;
  readonly kind = "http" as const;
  private readonly baseUrl: string;
  private readonly apiKeyEnv?: string;
  private readonly cards: ModelCard[];
  private readonly fetchImpl: typeof fetch;
  private readonly extraHeaders: Record<string, string>;
  private secret: string | null = null;

  constructor(opts: OpenAICompatibleOptions) {
    this.id = opts.id;
    this.name = opts.name;
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.apiKeyEnv = opts.apiKeyEnv;
    this.cards = opts.models.map(cloneCard);
    this.fetchImpl = opts.fetchImpl ?? ((...args) => fetch(...args));
    this.extraHeaders = { ...(opts.headers ?? {}) };
  }

  private key(): string {
    if (this.secret !== null) return this.secret;
    if (this.apiKeyEnv) return process.env[this.apiKeyEnv] ?? "";
    return "";
  }

  setCredential(secret: string): void {
    this.secret = secret || null;
  }

  authState(): ProviderAuthState {
    if (!this.key()) return { configured: false, source: "none" };
    return { configured: true, source: this.secret !== null ? "local" : "env" };
  }

  models(): ModelCard[] {
    return this.cards.map(cloneCard);
  }

  async connection(opts?: { signal?: AbortSignal }): Promise<ProviderConnection> {
    if (!this.authState().configured) {
      for (const card of this.cards) card.available = false;
      return rememberConnection(this, {
        status: "disconnected",
        latencyMs: null,
        lastCheckedAt: Date.now(),
        message: "No credentials configured",
      });
    }
    const started = Date.now();
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/models`, {
        method: "GET",
        headers: this.headers(),
        signal: opts?.signal,
      });
      const ms = Date.now() - started;
      if (!res.ok) {
        const e = normalizeProviderError(this.id, { status: res.status, message: `HTTP ${res.status}` });
        for (const card of this.cards) card.available = false;
        return rememberConnection(this, {
          status: "disconnected",
          latencyMs: ms,
          lastCheckedAt: Date.now(),
          message: e.message,
          endpoint: this.baseUrl,
        });
      }
      // If the endpoint lists models, only advertise models it actually serves.
      let ids: Set<string> | null = null;
      try {
        const body = (await res.json()) as { data?: Array<{ id?: unknown }> };
        if (Array.isArray(body?.data)) {
          ids = new Set(body.data.map((m) => String(m.id ?? "")).filter(Boolean));
        }
      } catch {
        /* non-JSON list response: keep declared availability */
      }
      for (const card of this.cards) card.available = ids ? ids.has(card.id) : true;
      return rememberConnection(this, {
        status: "connected",
        latencyMs: ms,
        lastCheckedAt: Date.now(),
        endpoint: this.baseUrl,
      });
    } catch (err) {
      const e = normalizeProviderError(this.id, err);
      for (const card of this.cards) card.available = false;
      return rememberConnection(this, {
        status: "disconnected",
        latencyMs: null,
        lastCheckedAt: Date.now(),
        message: e.message,
        endpoint: this.baseUrl,
      });
    }
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { "content-type": "application/json", ...this.extraHeaders };
    const key = this.key();
    if (key) headers.authorization = `Bearer ${key}`;
    return headers;
  }

  async *stream(req: ProviderRequest): AsyncGenerator<ProviderStreamEvent, void, void> {
    const key = this.key();
    if (!key) {
      throw new ProviderError({ code: "not_configured", providerId: this.id, message: "No credentials configured" });
    }
    const messages: Array<Record<string, unknown>> = req.messages.map((m) => {
      if (m.role === "tool") return { role: "tool", tool_call_id: m.toolCallId ?? "call", content: m.content };
      return { role: m.role, content: m.content };
    });
    const body: Record<string, unknown> = {
      model: req.model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (req.tools && req.tools.length > 0) {
      body.tools = req.tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }
    if (req.maxOutputTokens) body.max_tokens = req.maxOutputTokens;
    if (req.temperature !== undefined) body.temperature = req.temperature;

    const res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
      signal: req.signal,
    });
    if (!res.ok || !res.body) {
      let detail = `HTTP ${res.status}`;
      try {
        const text = await res.text();
        const parsed = JSON.parse(text) as { error?: { message?: string } };
        if (parsed?.error?.message) detail = `${detail}: ${parsed.error.message}`;
      } catch {
        /* keep status-only detail */
      }
      const retryAfter = parseRetryAfterMs(res.headers.get("retry-after"));
      throw new ProviderError({
        code: httpCodeToErrorCode(res.status),
        providerId: this.id,
        message: redactSecrets(detail).slice(0, 300),
        status: res.status,
        retryAfterMs: retryAfter,
      });
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let text = "";
    let reasoning = "";
    let finishReason = "stop";
    let sawDone = false;
    const toolAcc = new Map<number, OpenAIToolCallAcc>();
    const usage: UsageDelta = {};

    const handleFrame = (frame: string): ProviderStreamEvent[] => {
      const out: ProviderStreamEvent[] = [];
      for (const line of frame.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === "[DONE]") {
          sawDone = true;
          continue;
        }
        let json: Record<string, unknown>;
        try {
          json = JSON.parse(payload) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (json.error && typeof json.error === "object") {
          const msg = String((json.error as { message?: unknown }).message ?? "Provider stream error");
          throw new ProviderError({ code: "server", providerId: this.id, message: redactSecrets(msg).slice(0, 300), retryable: true });
        }
        const u = json.usage as Record<string, unknown> | undefined;
        if (u && typeof u === "object") {
          if (typeof u.prompt_tokens === "number") usage.inputTokens = u.prompt_tokens;
          const promptDetails = u.prompt_tokens_details as Record<string, unknown> | undefined;
          const cached = promptDetails?.cached_tokens ?? u.cache_read_input_tokens;
          if (typeof cached === "number") usage.cacheReadTokens = cached;
          if (typeof u.prompt_cache_miss_tokens === "number") void u.prompt_cache_miss_tokens;
          if (typeof u.completion_tokens === "number") usage.outputTokens = u.completion_tokens;
          if (typeof u.reasoning_tokens === "number") usage.reasoningTokens = u.reasoning_tokens;
          const details = u.completion_tokens_details as Record<string, unknown> | undefined;
          if (details && typeof details.reasoning_tokens === "number") usage.reasoningTokens = details.reasoning_tokens;
        }
        const choices = Array.isArray(json.choices) ? (json.choices as Array<Record<string, unknown>>) : [];
        const choice = choices[0];
        if (!choice) continue;
        if (typeof choice.finish_reason === "string" && choice.finish_reason) finishReason = choice.finish_reason;
        const delta = (choice.delta ?? {}) as Record<string, unknown>;
        if (typeof delta.content === "string" && delta.content) {
          text += delta.content;
          out.push({ type: "text_delta", delta: delta.content });
        }
        const r = delta.reasoning_content ?? delta.reasoning;
        if (typeof r === "string" && r) {
          reasoning += r;
          out.push({ type: "reasoning_delta", delta: r });
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const raw of delta.tool_calls as Array<Record<string, unknown>>) {
            const index = typeof raw.index === "number" ? raw.index : 0;
            const acc = toolAcc.get(index) ?? { id: "", name: "", arguments: "" };
            if (typeof raw.id === "string" && raw.id) acc.id = raw.id;
            const fn = (raw.function ?? {}) as Record<string, unknown>;
            if (typeof fn.name === "string" && fn.name) acc.name = fn.name;
            if (typeof fn.arguments === "string") acc.arguments += fn.arguments;
            toolAcc.set(index, acc);
          }
        }
      }
      return out;
    };

    let emittedAny = false;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      let idx: number;
      while ((idx = buf.indexOf("\n\n")) !== -1) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        for (const ev of handleFrame(frame)) {
          emittedAny = true;
          yield ev;
        }
      }
    }
    if (buf.trim()) {
      for (const ev of handleFrame(buf)) {
        emittedAny = true;
        yield ev;
      }
    }
    for (const [index, acc] of [...toolAcc.entries()].sort((a, b) => a[0] - b[0])) {
      yield {
        type: "tool_call",
        callId: acc.id || `call_${index}`,
        name: acc.name,
        arguments: acc.arguments,
      };
      emittedAny = true;
    }
    if (!emittedAny && !sawDone && finishReason === "stop" && !text) {
      throw new ProviderError({ code: "server", providerId: this.id, message: "Empty stream response", retryable: true });
    }
    if (usage.inputTokens !== undefined || usage.outputTokens !== undefined) yield { type: "usage", usage };
    yield {
      type: "done",
      finishReason: toolAcc.size > 0 && finishReason === "stop" ? "tool_calls" : finishReason,
      text,
      ...(usage.outputTokens !== undefined ? { usage } : {}),
      ...(reasoning ? {} : {}),
    };
  }
}
