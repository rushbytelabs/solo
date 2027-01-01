/**
 * SOLO — live execution timeline.
 * Structured, bounded history of everything the agent did. Every entry has an
 * id, task id, timestamp, type, status and optional metadata so the frontend
 * can render an expandable trace without parsing prose.
 */
import type { TimelineEvent, TimelineEventType, TimelineStatus } from "../../shared/intelligence.ts";
import { newId } from "./ids.ts";

export interface TimelineInput {
  taskId?: string | null;
  type: TimelineEventType;
  status: TimelineStatus;
  title: string;
  detail?: string;
  metadata?: Record<string, unknown>;
}

export const TIMELINE_LIMIT = 300;
export const TIMELINE_VIEW_LIMIT = 80;

export class Timeline {
  private events: TimelineEvent[] = [];
  private readonly limit: number;
  private readonly onChange: () => void;
  private readonly onEvent?: (event: TimelineEvent) => void;

  constructor(opts: { limit?: number; onChange?: () => void; onEvent?: (event: TimelineEvent) => void } = {}) {
    this.limit = Math.max(10, opts.limit ?? TIMELINE_LIMIT);
    this.onChange = opts.onChange ?? (() => {});
    this.onEvent = opts.onEvent;
  }

  push(input: TimelineInput): TimelineEvent {
    const event: TimelineEvent = {
      id: newId("tl"),
      taskId: input.taskId ?? null,
      ts: Date.now(),
      type: input.type,
      status: input.status,
      title: input.title,
      ...(input.detail ? { detail: input.detail } : {}),
      ...(input.metadata && Object.keys(input.metadata).length > 0 ? { metadata: input.metadata } : {}),
    };
    this.events.push(event);
    if (this.events.length > this.limit) this.events.splice(0, this.events.length - this.limit);
    try {
      this.onEvent?.(event);
    } catch {
      /* subscribers must not break the timeline */
    }
    this.onChange();
    return event;
  }

  list(taskId?: string): TimelineEvent[] {
    return taskId ? this.events.filter((e) => e.taskId === taskId) : [...this.events];
  }

  /** Most recent events for the compact room snapshot. */
  recent(limit = TIMELINE_VIEW_LIMIT): TimelineEvent[] {
    return this.events.slice(-limit);
  }

  hydrate(events: TimelineEvent[]): void {
    if (!Array.isArray(events)) return;
    this.events = events
      .filter((e) => e && typeof e.id === "string" && typeof e.ts === "number" && typeof e.type === "string")
      .slice(-this.limit);
  }

  clear(): void {
    this.events = [];
    this.onChange();
  }
}
