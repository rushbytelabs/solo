import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { WorkspaceFileResponse, WorkspaceState, WorkspaceTreeEntry, WorkspaceTreeResponse } from "../../../shared/protocol";

export interface WorkspaceTreeData {
  root: string;
  branch: string | null;
  entries: WorkspaceTreeEntry[];
  truncated: boolean;
  totalFiles: number;
  /** Timestamp of the last successful fetch — changes on every refresh. */
  at: number;
}

export interface WorkspaceTreeHandle {
  data: WorkspaceTreeData | null;
  error: string | null;
  /** True while the first load (or a retry after an error) is in flight. */
  loading: boolean;
  /** True during any refresh, including background ones. */
  refreshing: boolean;
  reload: () => void;
}

/**
 * Workspace browser data shared by the sidebar card and the Workspace panel.
 *
 * Fetched while `enabled` (sidebar or panel visible), refetched whenever the
 * diff signature changes (a run finishes, files change status), every 5 s
 * while the agent is running, and on window focus. Stale responses are aborted
 * so quick chat switches never race.
 */
export function useWorkspaceTree(
  workspace: WorkspaceState | null,
  running: boolean,
  enabled: boolean,
): WorkspaceTreeHandle {
  const [data, setData] = useState<WorkspaceTreeData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [tick, setTick] = useState(0);
  const directory = workspace?.directory ?? "";
  const files = workspace?.files;

  const signature = useMemo(
    () => (files ?? []).map((f) => `${f.file}:${f.status}:${f.additions}:${f.deletions}`).join("|"),
    [files],
  );
  const reload = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    if (!enabled || !directory) return;
    const ctrl = new AbortController();
    let alive = true;
    setRefreshing(true);
    setError(null);
    fetch("/api/workspace/tree", { signal: ctrl.signal, cache: "no-store" })
      .then(async (res) => {
        const body = (await res.json().catch(() => null)) as (WorkspaceTreeResponse & { ok: boolean; error?: string }) | null;
        if (!res.ok || !body || !body.ok) throw new Error(body?.error || `Workspace tree failed (${res.status})`);
        return body;
      })
      .then((body) => {
        if (!alive) return;
        setData({
          root: body.root,
          branch: body.branch,
          entries: body.entries,
          truncated: body.truncated,
          totalFiles: body.totalFiles,
          at: Date.now(),
        });
      })
      .catch((err) => {
        if (!alive || ctrl.signal.aborted) return;
        setError(err instanceof Error ? err.message : "Workspace unavailable");
      })
      .finally(() => {
        if (alive) setRefreshing(false);
      });
    return () => {
      alive = false;
      ctrl.abort();
    };
  }, [enabled, tick, signature, directory]);

  // A finished run usually changed files: pick that up right after `running` drops.
  const wasRunning = useRef(running);
  useEffect(() => {
    if (wasRunning.current && !running) setTick((t) => t + 1);
    wasRunning.current = running;
  }, [running]);

  useEffect(() => {
    if (!enabled) return;
    const onWake = () => setTick((t) => t + 1);
    const onVisible = () => {
      if (document.visibilityState === "visible") setTick((t) => t + 1);
    };
    window.addEventListener("focus", onWake);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", onWake);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [enabled]);

  useEffect(() => {
    if (!enabled || !running) return;
    const id = window.setInterval(() => setTick((t) => t + 1), 5000);
    return () => window.clearInterval(id);
  }, [enabled, running]);

  return useMemo(
    () => ({ data, error, loading: data === null && error === null && refreshing, refreshing, reload }),
    [data, error, refreshing, reload],
  );
}

export interface WorkspaceFileHandle {
  file: WorkspaceFileResponse | null;
  /** Error tagged with the path it belongs to, so a stale error never flashes under a new file. */
  error: { status: number; message: string; path: string } | null;
  loading: boolean;
}

/**
 * Fetch one workspace file whenever `relPath` changes or the tree is refreshed
 * (`reloadKey` = tree `at`), so a preview follows live edits while the agent runs.
 */
export function useWorkspaceFile(relPath: string | null, reloadKey: number): WorkspaceFileHandle {
  const [file, setFile] = useState<WorkspaceFileResponse | null>(null);
  const [error, setError] = useState<{ status: number; message: string; path: string } | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!relPath) {
      setFile(null);
      setError(null);
      setLoading(false);
      return;
    }
    const ctrl = new AbortController();
    let alive = true;
    setLoading(true);
    setError(null);
    // Switching files: drop the previous file's text immediately so it never flashes under a new name.
    setFile((prev) => (prev && prev.path === relPath ? prev : null));
    fetch(`/api/workspace/file?path=${encodeURIComponent(relPath)}`, { signal: ctrl.signal, cache: "no-store" })
      .then(async (res) => {
        const body = (await res.json().catch(() => null)) as (WorkspaceFileResponse & { ok: boolean; error?: string }) | null;
        if (!res.ok || !body || !body.ok) {
          const err = new Error(body?.error || `Could not read file (${res.status})`);
          (err as Error & { status?: number }).status = res.status;
          throw err;
        }
        return body;
      })
      .then((body) => {
        if (!alive) return;
        setFile(body);
        setError(null);
      })
      .catch((err) => {
        if (!alive || ctrl.signal.aborted) return;
        setError({
          status: (err as Error & { status?: number }).status ?? 0,
          message: err instanceof Error ? err.message : "Could not read file",
          path: relPath,
        });
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
      ctrl.abort();
    };
  }, [relPath, reloadKey]);

  return { file, error, loading };
}
