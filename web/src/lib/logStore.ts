/**
 * SOLO — session log ring buffer.
 *
 * `log` events from the SSE stream are appended here instead of RoomState so
 * a chatty server does not re-render the whole app. The bottom dock's Logs
 * tab subscribes through `useLogs`.
 */
import { useSyncExternalStore } from "react";

export interface LogLine {
  id: number;
  at: number;
  level: string;
  text: string;
}

const MAX_LINES = 500;
let lines: LogLine[] = [];
let nextId = 1;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function pushLog(level: string, text: string): void {
  const next = [...lines, { id: nextId++, at: Date.now(), level, text }];
  lines = next.length > MAX_LINES ? next.slice(next.length - MAX_LINES) : next;
  emit();
}

export function clearLogs(): void {
  if (lines.length === 0) return;
  lines = [];
  emit();
}

export function getLogs(): LogLine[] {
  return lines;
}

export function useLogs(): LogLine[] {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    getLogs,
    getLogs,
  );
}
