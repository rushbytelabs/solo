import { APP_VERSION, type AgentStatus } from "../../../shared/protocol";
import type { ConnectionState } from "../lib/useRoom";
import type { LayoutState } from "../lib/layout";
import { PRESETS } from "../lib/layout";
import {
  IconActivity,
  IconBranch,
  IconFolder,
  IconLayout,
  IconPencil,
  IconSettings,
  IconTerminal,
} from "./icons";

interface StatusBarProps {
  workspaceName: string;
  branch: string | null;
  changedCount: number;
  fileCount: number | null;
  openTabs: number;
  dirtyCount: number;
  running: boolean;
  agentStatus: AgentStatus;
  connection: ConnectionState;
  mock: boolean;
  pingMs: number | null;
  layout: LayoutState;
  onCommandPalette: () => void;
  onToggleDock: () => void;
  onToggleEditor: () => void;
  onOpenLayouts: () => void;
  onOpenSettings: () => void;
  onReconnect: () => void;
  onCyclePreset: () => void;
}

const STATUS_LABEL: Record<AgentStatus, string> = {
  idle: "Ready",
  thinking: "Thinking",
  acting: "Working",
};

export function StatusBar({
  workspaceName,
  branch,
  changedCount,
  fileCount,
  openTabs,
  dirtyCount,
  running,
  agentStatus,
  connection,
  mock,
  pingMs,
  layout,
  onCommandPalette,
  onToggleDock,
  onToggleEditor,
  onOpenLayouts,
  onOpenSettings,
  onReconnect,
  onCyclePreset,
}: StatusBarProps) {
  const online = connection === "open";
  const connLabel = online ? "Connected" : connection === "connecting" ? "Connecting…" : "Reconnecting…";
  const preset = layout.preset ? PRESETS.find((p) => p.id === layout.preset) : null;
  const pingTone = pingMs === null ? "off" : pingMs < 40 ? "ok" : pingMs < 160 ? "warn" : "bad";

  return (
    <footer className="status-bar" role="contentinfo" aria-label="Status bar">
      <div className="sb-group">
        <button
          type="button"
          className="sb-item sb-conn"
          data-state={online ? (mock ? "mock" : "live") : "offline"}
          onClick={connection === "open" ? undefined : onReconnect}
          title={online ? "Event stream connected" : "Stream disconnected — click to reconnect"}
        >
          <span className="sb-dot" aria-hidden />
          <span>{connLabel}</span>
        </button>
        {branch && (
          <span className="sb-item" title={`Git branch: ${branch}`}>
            <IconBranch size={12} />
            <span className="sb-strong">{branch}</span>
          </span>
        )}
        <span className="sb-item" title={workspaceName}>
          <IconFolder size={12} />
          <span className="sb-trunc">{workspaceName}</span>
        </span>
        <span
          className="sb-item sb-changes"
          data-zero={changedCount === 0 || undefined}
          title={`${changedCount} changed file${changedCount === 1 ? "" : "s"} · ${fileCount ?? "…"} tracked files`}
        >
          {changedCount === 0 ? "Clean" : `${changedCount} changed`}
          {fileCount !== null && <span className="sb-dim"> · {fileCount} files</span>}
        </span>
      </div>

      <div className="sb-group sb-center">
        <button
          type="button"
          className="sb-item sb-btn"
          data-on={layout.editorOpen || undefined}
          onClick={onToggleEditor}
          title={layout.editorOpen ? "Close the editor pane (Alt+Shift+E)" : "Open the editor pane (Alt+Shift+E)"}
        >
          <IconPencil size={12} />
          <span>Editor</span>
          {openTabs > 0 && <span className="sb-dim">{openTabs}</span>}
          {dirtyCount > 0 && (
            <span className="sb-unsaved" title={`${dirtyCount} unsaved file${dirtyCount === 1 ? "" : "s"} in the editor`}>
              {dirtyCount} unsaved
            </span>
          )}
        </button>
        <button
          type="button"
          className="sb-item sb-btn"
          data-on={layout.dockOpen || undefined}
          onClick={onToggleDock}
          title="Toggle bottom dock (Alt+Shift+J)"
        >
          <IconTerminal size={12} />
          <span>Dock</span>
        </button>
        <button type="button" className="sb-item sb-btn" onClick={onCommandPalette} title="Command palette (Ctrl+K)">
          <span>Commands</span>
          <kbd className="sb-kbd">Ctrl K</kbd>
        </button>
      </div>

      <div className="sb-group sb-right">
        <span className="sb-item sb-run" data-running={running || undefined} data-status={agentStatus} title="Agent state">
          {running ? <IconActivity size={12} /> : <span className="sb-dot sb-dot-idle" aria-hidden />}
          <span>{running ? STATUS_LABEL[agentStatus] : "Idle"}</span>
        </span>
        <span className="sb-item sb-mono sb-ping" data-tone={pingTone} title="Server latency">
          <span className="sb-dot" aria-hidden />
          {pingMs === null ? "—" : `${pingMs} ms`}
        </span>
        <button type="button" className="sb-item sb-btn sb-layout" onClick={onOpenLayouts} title="Layout presets (Alt+1…5)">
          <IconLayout size={12} />
          <span>{preset ? preset.label : "Custom"}</span>
        </button>
        <button
          type="button"
          className="sb-item sb-btn sb-btn-icon"
          onClick={onCyclePreset}
          title="Cycle layout preset"
          aria-label="Cycle layout preset"
        >
          <IconActivity size={12} />
        </button>
        <button type="button" className="sb-item sb-btn sb-btn-icon" onClick={onOpenSettings} title="Settings (Alt+Shift+S)" aria-label="Open settings">
          <IconSettings size={12} />
        </button>
        <span className="sb-item sb-dim sb-version">v{APP_VERSION}</span>
      </div>
    </footer>
  );
}
