/**
 * SOLO — typed streaming engine.
 *
 * Wraps a provider's raw stream into one structured result plus coalesced
 * observer callbacks (so the UI receives at most one text update per frame
 * window instead of one per token). Supports cancellation, timeout, bounded
 * retries, partial-response persistence and first-token measurement.
 */
import type { UsageDelta } from "./providers.ts";
import { ProviderRegistry, streamWithRetry } from "./providers.ts";
import type { ProviderRequest, ProviderStreamEvent } from "./providers.ts";

export interface ToolCallRecord {
  callId: string;
  name: string;
  arguments: string;
}

export interface PartialSnapshot {
  text: string;
  reasoning: string;
  done: boolean;
  at: number;
}

export interface StreamObserver {
  onStatus?(status: string, detail?: string): void;
  /** `text` is the cumulative response so far; `delta` the unflushed tail. */
  onText?(text: string, delta: string): void;
  onReasoning?(text: string, delta: string): void;
  onToolCall?(call: ToolCallRecord): void;
  onToolResult?(result: { callId: string; name: string; output: string; ok: boolean }): void;
  onUsage?(usage: UsageDelta): void;
  onPartial?(snapshot: PartialSnapshot): void;
}

export interface StreamSessionOptions {
  timeoutMs?: number;
  maxAttempts?: number;
  retryBaseDelayMs?: number;
  /** Text/reasoning observer coalescing window. 0 = immediate. */
  coalesceMs?: number;
  /** How often a partial response is persisted while streaming. */
  persistEveryMs?: number;
  signal?: AbortSignal;
}

export interface StreamResult {
  ok: boolean;
  text: string;
  reasoning: string;
  toolCalls: ToolCallRecord[];
  finishReason: string;
  usage: Required<Pick<UsageDelta, "inputTokens" | "outputTokens">> & UsageDelta;
  costUsd: number | null;
  error: { code: string; message: string; providerId: string; retryable: boolean; status?: number } | null;
  cancelled: boolean;
  ttftMs: number | null;
  durationMs: number;
  retries: number;
  partialPersisted: boolean;
}

export class StreamSession {
  private readonly controller = new AbortController();
  private readonly opts: StreamSessionOptions;
  private cancelledByCaller = false;
  private cancelReason: string | null = null;
  private unsubscribeExternal: (() => void) | null = null;

  constructor(opts: StreamSessionOptions = {}) {
    this.opts = opts;
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get cancelled(): boolean {
    return this.cancelledByCaller;
  }

  cancel(reason = "Cancelled by user"): void {
    if (this.cancelledByCaller) return;
    this.cancelledByCaller = true;
    this.cancelReason = reason;
    this.controller.abort();
  }

  async run(registry: ProviderRegistry, request: ProviderRequest, observer: StreamObserver = {}): Promise<StreamResult> {
    const started = Date.now();
    const coalesceMs = Math.max(0, this.opts.coalesceMs ?? 16);
    const persistEveryMs = Math.max(0, this.opts.persistEveryMs ?? 250);

    let text = "";
    let reasoning = "";
    let pendingText = "";
    let pendingReasoning = "";
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    let persistTimer: ReturnType<typeof setInterval> | null = null;
    let partialPersisted = false;
    const toolCalls: ToolCallRecord[] = [];
    const usage: StreamResult["usage"] = { inputTokens: 0, outputTokens: 0 };
    let costUsd: number | null = null;
    let finishReason = "stop";
    let error: StreamResult["error"] = null;
    let ttftMs: number | null = null;
    let firstTokenSeen = false;
    let retries = 0;
    let done = false;

    const selection = registry.activeSelection();
    if (!selection) {
      return {
        ok: false,
        text: "",
        reasoning: "",
        toolCalls: [],
        finishReason: "error",
        usage,
        costUsd: null,
        error: { code: "not_configured", message: "No model provider is available", providerId: "none", retryable: false },
        cancelled: false,
        ttftMs: null,
        durationMs: Date.now() - started,
        retries: 0,
        partialPersisted: false,
      };
    }
    const effective: ProviderRequest = { ...request, model: request.model || selection.model.id };

    const flushText = () => {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (pendingText) {
        const delta = pendingText;
        pendingText = "";
        observer.onText?.(text, delta);
      }
      if (pendingReasoning) {
        const delta = pendingReasoning;
        pendingReasoning = "";
        observer.onReasoning?.(reasoning, delta);
      }
    };
    const scheduleFlush = () => {
      if (coalesceMs === 0) {
        flushText();
        return;
      }
      if (!flushTimer) {
        flushTimer = setTimeout(flushText, coalesceMs);
        flushTimer.unref?.();
      }
    };
    const persist = (isDone: boolean) => {
      if (!observer.onPartial) return;
      observer.onPartial({ text, reasoning, done: isDone, at: Date.now() });
      if (!isDone) partialPersisted = true;
    };
    if (persistEveryMs > 0 && observer.onPartial) {
      persistTimer = setInterval(() => {
        if (text || reasoning) persist(false);
      }, persistEveryMs);
      persistTimer.unref?.();
    }
    const onExternalAbort = () => this.cancel("Cancelled by caller");
    if (this.opts.signal) {
      if (this.opts.signal.aborted) this.cancel("Cancelled by caller");
      else {
        this.opts.signal.addEventListener("abort", onExternalAbort, { once: true });
        this.unsubscribeExternal = () => this.opts.signal?.removeEventListener("abort", onExternalAbort);
      }
    }

    const onRetry = (info: { attempt: number; error: { code: string; message: string }; delayMs: number }) => {
      retries = Math.max(retries, info.attempt);
      observer.onStatus?.("retrying", `${info.error.code}: ${info.error.message}`);
    };

    try {
      const stream = streamWithRetry(selection.provider, effective, {
        maxAttempts: this.opts.maxAttempts ?? 3,
        retryBaseDelayMs: this.opts.retryBaseDelayMs ?? 250,
        timeoutMs: this.opts.timeoutMs ?? request.timeoutMs,
        signal: this.controller.signal,
        onRetry,
      });
      for await (const ev of stream) {
        if (ev.type === "status") {
          observer.onStatus?.(ev.status, ev.detail);
          continue;
        }
        if (ev.type === "text_delta") {
          if (!firstTokenSeen) {
            firstTokenSeen = true;
            ttftMs = Date.now() - started;
          }
          text += ev.delta;
          pendingText += ev.delta;
          scheduleFlush();
          continue;
        }
        if (ev.type === "reasoning_delta") {
          if (!firstTokenSeen) {
            firstTokenSeen = true;
            ttftMs = Date.now() - started;
          }
          reasoning += ev.delta;
          pendingReasoning += ev.delta;
          scheduleFlush();
          continue;
        }
        if (ev.type === "tool_call") {
          if (!firstTokenSeen) {
            firstTokenSeen = true;
            ttftMs = Date.now() - started;
          }
          const call = { callId: ev.callId, name: ev.name, arguments: ev.arguments };
          toolCalls.push(call);
          observer.onToolCall?.(call);
          continue;
        }
        if (ev.type === "tool_result") {
          observer.onToolResult?.({ callId: ev.callId, name: ev.name, output: ev.output, ok: ev.ok });
          continue;
        }
        if (ev.type === "usage") {
          mergeUsage(usage, ev.usage);
          observer.onUsage?.({ ...usage });
          continue;
        }
        if (ev.type === "done") {
          done = true;
          finishReason = ev.finishReason || "stop";
          if (ev.usage) mergeUsage(usage, ev.usage);
          if (typeof ev.costUsd === "number" && Number.isFinite(ev.costUsd)) costUsd = ev.costUsd;
          if (!text && ev.text) {
            text = ev.text;
            pendingText += ev.text;
          }
          continue;
        }
        if (ev.type === "error") {
          error = { ...ev.error };
          finishReason = ev.error.code === "cancelled" ? "cancelled" : "error";
          break;
        }
      }
    } catch (err) {
      // streamWithRetry should not throw, but a buggy provider implementation must not crash the caller.
      error = {
        code: "unknown",
        message: err instanceof Error ? err.message.slice(0, 200) : "Stream failed",
        providerId: selection.provider.id,
        retryable: false,
      };
      finishReason = "error";
    } finally {
      flushText();
      if (persistTimer) clearInterval(persistTimer);
      this.unsubscribeExternal?.();
    }

    const cancelled = this.cancelledByCaller || error?.code === "cancelled";
    if (!error && !done && !cancelled) {
      error = { code: "server", message: "Stream ended without completion", providerId: selection.provider.id, retryable: false };
    }
    if (cancelled && this.cancelReason && error) error = { ...error, message: this.cancelReason };
    if (text || reasoning || observer.onPartial) persist(true);

    return {
      ok: (!error || cancelled) && (done || cancelled),
      text,
      reasoning,
      toolCalls,
      finishReason,
      usage,
      costUsd,
      error,
      cancelled,
      ttftMs,
      durationMs: Date.now() - started,
      retries,
      partialPersisted,
    };
  }
}

function mergeUsage(target: StreamResult["usage"], delta: UsageDelta): void {
  // Usage events are cumulative snapshots from providers; take the larger value.
  if (typeof delta.inputTokens === "number") target.inputTokens = Math.max(target.inputTokens, delta.inputTokens);
  if (typeof delta.outputTokens === "number") target.outputTokens = Math.max(target.outputTokens, delta.outputTokens);
  if (typeof delta.reasoningTokens === "number") target.reasoningTokens = Math.max(target.reasoningTokens ?? 0, delta.reasoningTokens);
  if (typeof delta.cacheReadTokens === "number") target.cacheReadTokens = Math.max(target.cacheReadTokens ?? 0, delta.cacheReadTokens);
  if (typeof delta.cacheWriteTokens === "number") target.cacheWriteTokens = Math.max(target.cacheWriteTokens ?? 0, delta.cacheWriteTokens);
}

/** Convenience: run one provider request through a fresh session. */
export async function runStream(
  registry: ProviderRegistry,
  request: ProviderRequest,
  opts: StreamSessionOptions = {},
  observer: StreamObserver = {},
): Promise<StreamResult> {
  return new StreamSession(opts).run(registry, request, observer);
}

export type { ProviderStreamEvent };
