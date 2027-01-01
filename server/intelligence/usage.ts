/**
 * SOLO — usage and performance tracking.
 * Token counts, latencies, tool/task timings, errors and retries. Cost is only
 * reported when the provider explicitly reported it — never estimated from
 * invented pricing tables.
 */
import type { ModelUsageRow, UsageSummary } from "../../shared/intelligence.ts";

export interface TurnUsageInput {
  model: string;
  provider: string;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  durationMs: number;
  ttftMs?: number | null;
  /** Provider-reported USD cost; omit when the provider did not report one. */
  costUsd?: number | null;
}

interface ModelAccumulator {
  model: string;
  provider: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  durationMs: number;
}

const n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

export class UsageTracker {
  private requests = 0;
  private inputTokens = 0;
  private outputTokens = 0;
  private reasoningTokens = 0;
  private cacheReadTokens = 0;
  private cacheWriteTokens = 0;
  private costTotal = 0;
  private costReliable = true;
  private sawCost = false;
  private durationMs = 0;
  private ttftSum = 0;
  private ttftCount = 0;
  private lastTtftMs: number | null = null;
  private toolCalls = 0;
  private toolDurationMs = 0;
  private toolErrors = 0;
  private providerErrors = 0;
  private retries = 0;
  private tasksCompleted = 0;
  private tasksFailed = 0;
  private byModel = new Map<string, ModelAccumulator>();

  recordTurn(t: TurnUsageInput): void {
    const input = n(t.inputTokens);
    const output = n(t.outputTokens);
    const total = input + output;
    this.requests++;
    this.inputTokens += input;
    this.outputTokens += output;
    this.reasoningTokens += n(t.reasoningTokens);
    this.cacheReadTokens += n(t.cacheReadTokens);
    this.cacheWriteTokens += n(t.cacheWriteTokens);
    this.durationMs += n(t.durationMs);
    if (typeof t.ttftMs === "number" && Number.isFinite(t.ttftMs) && t.ttftMs >= 0) {
      this.ttftSum += t.ttftMs;
      this.ttftCount++;
      this.lastTtftMs = t.ttftMs;
    }
    if (typeof t.costUsd === "number" && Number.isFinite(t.costUsd) && t.costUsd >= 0) {
      this.costTotal += t.costUsd;
      this.sawCost = true;
    } else {
      // A request with no reported cost makes the aggregate unknowable.
      this.costReliable = false;
    }
    const key = `${t.provider}\u0000${t.model}`;
    const row = this.byModel.get(key) ?? {
      model: t.model,
      provider: t.provider,
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      durationMs: 0,
    };
    row.requests++;
    row.inputTokens += input;
    row.outputTokens += output;
    row.totalTokens += total;
    row.durationMs += n(t.durationMs);
    this.byModel.set(key, row);
  }

  recordTool(durationMs: number, ok: boolean): void {
    this.toolCalls++;
    this.toolDurationMs += n(durationMs);
    if (!ok) this.toolErrors++;
  }

  recordProviderError(count = 1): void {
    this.providerErrors += Math.max(0, count);
  }

  recordRetry(count = 1): void {
    this.retries += Math.max(0, count);
  }

  recordTask(status: "completed" | "failed"): void {
    if (status === "completed") this.tasksCompleted++;
    else this.tasksFailed++;
  }

  summary(): UsageSummary {
    const rows: ModelUsageRow[] = [...this.byModel.values()]
      .map((r) => ({ ...r }))
      .sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests);
    const costUsd = this.sawCost && this.costReliable ? this.costTotal : null;
    return {
      requests: this.requests,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      reasoningTokens: this.reasoningTokens,
      totalTokens: this.inputTokens + this.outputTokens,
      cacheReadTokens: this.cacheReadTokens,
      cacheWriteTokens: this.cacheWriteTokens,
      costUsd,
      costReliable: costUsd !== null,
      totalDurationMs: this.durationMs,
      avgDurationMs: this.requests > 0 ? Math.round(this.durationMs / this.requests) : null,
      avgTtftMs: this.ttftCount > 0 ? Math.round(this.ttftSum / this.ttftCount) : null,
      lastTtftMs: this.lastTtftMs,
      toolCalls: this.toolCalls,
      toolDurationMs: this.toolDurationMs,
      toolErrors: this.toolErrors,
      providerErrors: this.providerErrors,
      retries: this.retries,
      tasksCompleted: this.tasksCompleted,
      tasksFailed: this.tasksFailed,
      byModel: rows,
    };
  }
}
