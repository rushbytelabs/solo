/**
 * SOLO — integration seam for workspace services (terminal + tasks).
 *
 * The workbench/dock are presentation and interaction layers. Process
 * management is provided by a service host that registers itself on
 * `window.SoloServices` (or rises a `solo:services` event). When no service is
 * attached the views render an explicit "not connected" state instead of
 * pretending to run anything.
 */
import { useEffect, useRef, useState } from "react";
import type { PreviewConsoleLine, PreviewState } from "../../../shared/infra";

export interface TerminalSession {
  id: string;
  cwd: string;
  cols: number;
  rows: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  /** Subscribe to output chunks. Returns an unsubscribe function. */
  onData(cb: (chunk: string) => void): () => void;
  /** Subscribe to process exit. Returns an unsubscribe function. */
  onExit(cb: (code: number | null) => void): () => void;
  kill(): void;
  /**
   * Detach local listeners without stopping the shell (used when a view
   * unmounts and the session should survive for the next attach). Hosts
   * without persistent sessions omit it; callers then fall back to `kill()`.
   */
  dispose?(): void;
}

export interface TerminalService {
  create(opts: { cwd: string; cols: number; rows: number }): Promise<TerminalSession>;
}

export type TaskStatus = "queued" | "running" | "passed" | "failed" | "stopped";

export interface TaskRun {
  id: string;
  name: string;
  command: string;
  status: TaskStatus;
  startedAt: number;
  endedAt?: number;
  exitCode?: number | null;
  output?: string;
  script?: string;
}

export interface TaskService {
  list(): Promise<TaskRun[]>;
  /** Optional: scripts advertised by the project (from package.json etc.). */
  scripts?(): Promise<string[]>;
  start?(script: string): Promise<TaskRun>;
  stop?(id: string): Promise<void>;
  /** Optional push channel; when absent the UI polls `list()`. */
  subscribe?(cb: (runs: TaskRun[]) => void): () => void;
}

export type PreviewEvent =
  | { type: "state"; state: PreviewState }
  | { type: "console"; line: PreviewConsoleLine };

export interface PreviewService {
  /** Current snapshot: state plus buffered console lines. */
  get(): Promise<{ state: PreviewState; console: PreviewConsoleLine[] }>;
  start(mode?: "auto" | "static" | "dev"): Promise<PreviewState>;
  stop(): Promise<PreviewState>;
  restart(): Promise<PreviewState>;
  setViewport(width: number, height: number): Promise<PreviewState>;
  /** Optional push channel; when absent the UI polls while a preview is starting. */
  subscribe?(cb: (event: PreviewEvent) => void): () => void;
}

export interface SoloServices {
  terminal?: TerminalService;
  tasks?: TaskService;
  preview?: PreviewService;
}

declare global {
  interface Window {
    SoloServices?: SoloServices;
  }
}

export function getSoloServices(): SoloServices {
  return typeof window !== "undefined" && window.SoloServices ? window.SoloServices : {};
}

/** Reactive view of `window.SoloServices` (handles late registration + replacement). */
export function useSoloServices(): SoloServices {
  const [services, setServices] = useState<SoloServices>(() => getSoloServices());
  useEffect(() => {
    const refresh = () => setServices(getSoloServices());
    window.addEventListener("solo:services", refresh);
    return () => window.removeEventListener("solo:services", refresh);
  }, []);
  return services;
}

/**
 * Subscribe to a service's push channel when it exists, otherwise poll
 * `load()` on an interval. Returns null while loading for the first time.
 * Closures are read through refs so only `deps` / `pollMs` restart the effect.
 */
export function useServiceData<T>(
  load: (() => Promise<T>) | null,
  subscribe: ((cb: (value: T) => void) => () => void) | null,
  pollMs: number,
  deps: readonly unknown[],
): T | null {
  const [data, setData] = useState<T | null>(null);
  const loadRef = useRef(load);
  const subRef = useRef(subscribe);
  loadRef.current = load;
  subRef.current = subscribe;

  useEffect(() => {
    let alive = true;
    setData(null);
    const run = () => loadRef.current?.();
    void run()
      ?.then((value) => {
        if (alive) setData(value);
      })
      .catch(() => {
        if (alive) setData(null);
      });
    const unsub = subRef.current?.((value) => {
      if (alive) setData(value);
    });
    let timer: number | null = null;
    if (pollMs > 0) {
      timer = window.setInterval(() => {
        void run()
          ?.then((value) => {
            if (alive) setData(value);
          })
          .catch(() => {
            /* keep the last good value */
          });
      }, pollMs);
    }
    return () => {
      alive = false;
      unsub?.();
      if (timer !== null) window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, pollMs]);

  return data;
}
