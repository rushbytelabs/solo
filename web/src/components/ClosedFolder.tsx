import { useCallback, useEffect, useMemo, useState } from "react";
import { APP_VERSION } from "../../../shared/protocol";
import type { WorkspaceInfo, WorkspaceListResponse } from "../../../shared/infra";
import { IconChevronRight, IconFolder, IconFolderOpen, IconX, LogoMark } from "./icons";

interface ClosedFolderProps {
  /** Desktop shell: native folder picker. Absent in the browser build. */
  onOpenFolder?: () => void;
  /** Connection/room notice from the hook (rendered like the main toast). */
  notice: string | null;
  onDismissNotice: () => void;
  toast: string | null;
  onDismissToast: () => void;
}

interface SwitchReply {
  ok?: boolean;
  error?: string;
}

/**
 * Shown when no folder is open ("Close folder" or a cold boot with a closed
 * registry). Reopen a recent folder or pick a new one from disk.
 */
export function ClosedFolder({ onOpenFolder, notice, onDismissNotice, toast, onDismissToast }: ClosedFolderProps) {
  const [recent, setRecent] = useState<WorkspaceInfo[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/infra/workspaces");
      const data = (await res.json().catch(() => null)) as WorkspaceListResponse | { ok?: false } | null;
      if (!res.ok || !data || !("ok" in data) || !data.ok) {
        setRecent([]);
        return;
      }
      const list = data.workspaces
        .filter((w) => w.exists)
        .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
        .slice(0, 8);
      setRecent(list);
    } catch {
      setRecent([]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const openRecent = useCallback(async (w: WorkspaceInfo) => {
    setBusyId(w.id);
    setError(null);
    try {
      const res = await fetch("/api/infra/workspaces/switch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: w.id }),
      });
      const data = (await res.json().catch(() => null)) as SwitchReply | null;
      if (!res.ok || !data?.ok) {
        setError(data?.error ?? `Could not open ${w.name} (HTTP ${res.status}).`);
        setBusyId(null);
      }
      // On success the room snapshot swaps in and this screen unmounts.
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not reach the SOLO service.");
      setBusyId(null);
    }
  }, []);

  // Show the folder name (last path segment) — the stored name is usually it.
  const rows = useMemo(() => recent ?? [], [recent]);

  return (
    <div className="cf-screen">
      <header className="cf-top">
        <span className="cf-brand">
          <LogoMark size={22} />
          <span className="cf-wordmark">SOLO</span>
        </span>
        <span className="cf-spacer" />
        <span className="cf-version">v{APP_VERSION}</span>
      </header>

      <main className="cf-main">
        <div className="cf-card">
          <div className="cf-mark" aria-hidden>
            <IconFolderOpen size={24} />
          </div>
          <h1 className="cf-title">No folder open</h1>
          <p className="cf-sub">
            Open a folder to give SOLO a workspace — files, terminal, preview and the agent all run against it.
          </p>

          {onOpenFolder ? (
            <button type="button" className="cf-open" onClick={onOpenFolder}>
              <IconFolderOpen size={15} />
              Open folder…
            </button>
          ) : (
            <p className="cf-hint">
              Start SOLO with <code>--workspace &lt;dir&gt;</code>, or open a folder from the desktop app.
            </p>
          )}

          <section className="cf-recents" aria-label="Recent folders">
            <div className="cf-recents-head">
              <span className="cf-recents-label">Recent folders</span>
              <button type="button" className="cf-refresh" onClick={() => void load()} title="Refresh recent folders">
                Refresh
              </button>
            </div>
            {recent === null ? (
              <p className="cf-empty">Loading…</p>
            ) : rows.length === 0 ? (
              <p className="cf-empty">No recent folders yet.</p>
            ) : (
              <ul className="cf-list">
                {rows.map((w) => (
                  <li key={w.id}>
                    <button
                      type="button"
                      className="cf-recent"
                      onClick={() => void openRecent(w)}
                      disabled={busyId !== null}
                      title={`Open ${w.path}`}
                    >
                      <span className="cf-recent-icon" aria-hidden>
                        <IconFolder size={15} />
                      </span>
                      <span className="cf-recent-text">
                        <span className="cf-recent-name">{w.name}</span>
                        <span className="cf-recent-path">{w.path}</span>
                      </span>
                      {busyId === w.id ? (
                        <span className="spinner" aria-label="Opening…" />
                      ) : (
                        <IconChevronRight size={14} />
                      )}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {error && (
            <div className="cf-error" role="alert">
              {error}
            </div>
          )}
        </div>
      </main>

      {notice && (
        <div className="toast" role="status">
          <span>{notice}</span>
          <button type="button" onClick={onDismissNotice} aria-label="Dismiss message">
            <IconX size={13} />
          </button>
        </div>
      )}
      {toast && (
        <div className="toast toast-app" role="status">
          <span>{toast}</span>
          <button type="button" onClick={onDismissToast} aria-label="Dismiss message">
            <IconX size={13} />
          </button>
        </div>
      )}
    </div>
  );
}
