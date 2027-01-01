import { useCallback, useState } from "react";
import type { WorkspaceState } from "../../../shared/protocol";
import type { ConnectionState } from "../lib/useRoom";
import type { LayoutState, ToolId } from "../lib/layout";
import { useSoloServices } from "../lib/services";
import { compactUrl, isWebUrl } from "../lib/browser";
import type { WorkspaceTreeHandle } from "../lib/useWorkspace";
import { BrowserPane } from "./BrowserPane";
import { ChangesPane } from "./ChangesPane";
import { ProblemsPane, TasksPane, TerminalPane, useProblems, type TerminalStatus } from "./Dock";
import { FilePreview } from "./FilePreview";
import { FilesBrowser } from "./FilesBrowser";
import { NotesPane } from "./NotesPane";
import { SearchPane } from "./SearchPane";
import {
  IconFile,
  IconFolder,
  IconGit,
  IconGlobe,
  IconHammer,
  IconNotes,
  IconPanelRight,
  IconPlus,
  IconRefresh,
  IconReview,
  IconSearch,
  IconTerminal,
  IconX,
} from "./icons";

export interface ToolInfo {
  id: ToolId;
  label: string;
  title: string;
  icon: (props: { size?: number }) => React.ReactElement;
}

export const TOOLS = [
  { id: "files", label: "Files", title: "Files", icon: IconFolder },
  { id: "search", label: "Search", title: "Search", icon: IconSearch },
  { id: "changes", label: "Changes", title: "Changes", icon: IconGit },
  { id: "preview", label: "Browser", title: "Browser", icon: IconGlobe },
  { id: "terminal", label: "Terminal", title: "Terminal", icon: IconTerminal },
  { id: "tasks", label: "Tasks", title: "Tasks", icon: IconHammer },
  { id: "notes", label: "Notes", title: "Notes", icon: IconNotes },
] as const satisfies readonly ToolInfo[];

export function toolInfo(id: ToolId): ToolInfo {
  return TOOLS.find((t) => t.id === id) ?? TOOLS[0];
}

type RecentEntry =
  | { kind: "tool"; key: string; tool: ToolId; sub?: string }
  | { kind: "file"; key: string; path: string };

const RECENT_LIMIT = 6;

function pushRecent(list: RecentEntry[], entry: RecentEntry): RecentEntry[] {
  return [entry, ...list.filter((e) => e.key !== entry.key)].slice(0, RECENT_LIMIT);
}

interface WorkbenchProps {
  layout: LayoutState;
  workspace: WorkspaceState;
  tree: WorkspaceTreeHandle;
  /** Editor's active primary tab path (used for highlighting). */
  selected: string | null;
  /** File shown in the workbench preview. */
  previewPath: string | null;
  previewInitialView: "file" | "diff";
  /** Bump to re-fetch the preview file. */
  previewReloadKey: number;
  /** True when the editor pane is closed so previews open in the workbench. */
  inlinePreview: boolean;
  /** Jump request for the Files browser (from the command palette). */
  filesJump: { path: string; nonce: number } | null;
  roomError: string | null;
  connection: ConnectionState;
  /** Bump to auto-start a terminal from the command palette. */
  terminalRequest: number;
  onSelectTool: (tool: ToolId) => void;
  onCollapse: () => void;
  /** Switch the right pane back to its "New tab" launcher (the four entries). */
  onShowLauncher: () => void;
  /** Open the workspace file picker (quick open). */
  onQuickOpen: () => void;
  onOpenFile: (path: string, view?: "file" | "diff") => void;
  onClosePreview: () => void;
  onOpenInEditor: (path: string, view?: "file" | "diff") => void;
  onOpenDock: (tab: "problems" | "terminal" | "tasks") => void;
  onMutated: () => void;
  onAttachNote: (text: string) => void;
  onAsk: (text: string) => void;
  /** Desktop: native folder picker — switch the workspace to a folder from the PC. */
  onPickFolder?: () => void | Promise<unknown>;
  /** Close the active folder and return to the no-folder screen. */
  onCloseFolder?: () => void | Promise<unknown>;
}

/**
 * Right pane: SOLO's "New tab" launcher with its four entries and the tool
 * views that open in the same panel. Resizable through the splitter in App;
 * closed entirely until the top bar's panel button (or a shortcut) opens it.
 */
export function Workbench({
  layout,
  workspace,
  tree,
  selected,
  previewPath,
  previewInitialView,
  previewReloadKey,
  inlinePreview,
  filesJump,
  roomError,
  connection,
  terminalRequest,
  onSelectTool,
  onCollapse,
  onShowLauncher,
  onQuickOpen,
  onOpenFile,
  onClosePreview,
  onOpenInEditor,
  onOpenDock,
  onMutated,
  onAttachNote,
  onAsk,
  onPickFolder,
  onCloseFolder,
}: WorkbenchProps) {
  const open = layout.workbenchOpen;
  const launcher = open && layout.workbenchLauncher;
  const tool = layout.activeTool;
  const info = toolInfo(tool);
  const changedCount = workspace.files.length;
  const refreshKey = tree.data?.at ?? 0;
  const ToolIcon = info.icon;
  const services = useSoloServices();
  const problems = useProblems(workspace, tree, roomError, connection);
  const [tasksView, setTasksView] = useState<"problems" | "tasks">("problems");
  const [termStatus, setTermStatus] = useState<TerminalStatus>("idle");
  const [recent, setRecent] = useState<RecentEntry[]>([]);
  const [browserTitle, setBrowserTitle] = useState("");
  const [browserUrl, setBrowserUrl] = useState("");

  const onBrowserMeta = useCallback((meta: { url: string; title: string; loading: boolean }) => {
    setBrowserUrl(meta.url);
    setBrowserTitle(isWebUrl(meta.url) ? meta.title.trim() || compactUrl(meta.url) : "");
  }, []);

  const rememberOpen = () => {
    setRecent((cur) => {
      let next = cur;
      if (previewPath) next = pushRecent(next, { kind: "file", key: `file:${previewPath}`, path: previewPath });
      if (open && !layout.workbenchLauncher) {
        const sub = tool === "preview" ? (isWebUrl(browserUrl) ? compactUrl(browserUrl) : "New tab") : undefined;
        next = pushRecent(next, { kind: "tool", key: `tool:${tool}`, tool, sub });
      }
      return next;
    });
  };

  /** Select a tool from the launcher, remembering what was closed. */
  const openTool = (id: ToolId) => {
    rememberOpen();
    onSelectTool(id);
  };

  /** Switch to the launcher tab, remembering the tool/file being left. */
  const openLauncherTab = () => {
    rememberOpen();
    onShowLauncher();
  };

  const closePreview = () => {
    if (previewPath) {
      const path = previewPath;
      setRecent((cur) => pushRecent(cur, { kind: "file", key: `file:${path}`, path }));
    }
    onClosePreview();
  };

  const showPreview = tool !== "notes" && previewPath !== null;

  const subtitle =
    tool === "files" && tree.data
      ? `${tree.data.totalFiles.toLocaleString()} ${tree.data.totalFiles === 1 ? "file" : "files"}`
      : tool === "changes"
        ? changedCount === 0
          ? "Clean"
          : `${changedCount} changed`
        : tool === "search"
          ? "Workspace"
          : tool === "preview"
            ? previewPath ?? (browserTitle || "New tab")
            : tool === "terminal"
              ? !services.terminal
                ? "Not connected"
                : termStatus === "live"
                  ? "Connected"
                  : termStatus === "connecting"
                    ? "Starting"
                    : termStatus === "error"
                      ? "Error"
                      : termStatus === "exited"
                        ? "Exited"
                        : "Idle"
              : tool === "tasks"
                ? tasksView === "tasks"
                  ? "Task runs"
                  : problems.length > 0
                    ? `${problems.length} ${problems.length === 1 ? "problem" : "problems"}`
                    : "No problems"
                : "Scratchpad";

  return (
    <aside
      className="workbench"
      data-collapsed={!open || undefined}
      data-launcher={launcher || undefined}
      data-tool={tool}
      aria-label="Workbench"
    >
      {launcher && (
        <div className="solo-right">
          <div className="solo-right-tabs">
            <span className="solo-rtab" data-active>
              <span className="solo-rtab-label">New tab</span>
              <button
                type="button"
                className="solo-rtab-close"
                onClick={onCollapse}
                title="Close tab"
                aria-label="Close tab"
              >
                <IconX size={12} />
              </button>
            </span>
            <button
              type="button"
              className="solo-rtab-add"
              onClick={openLauncherTab}
              title="New tab"
              aria-label="New tab"
            >
              <IconPlus size={15} />
            </button>
            <span className="solo-rtab-spacer" />
            <button
              type="button"
              className="solo-rtab-add"
              onClick={onCollapse}
              title="Collapse right pane"
              aria-label="Collapse right pane"
            >
              <IconPanelRight size={15} />
            </button>
          </div>
          <div className="solo-right-body">
            <div className="solo-launch">
              <button type="button" className="solo-launch-row" onClick={() => openTool("changes")}>
                <span className="solo-launch-icon" aria-hidden>
                  <IconReview size={15} />
                </span>
                <span className="solo-launch-title">Review</span>
                <span className="solo-launch-sub">
                  {changedCount === 0 ? "No changes" : `${changedCount} ${changedCount === 1 ? "file" : "files"} changed`}
                </span>
                <span className="solo-keys" aria-hidden>
                  <kbd>Ctrl</kbd>
                  <kbd>Alt</kbd>
                  <kbd>R</kbd>
                </span>
              </button>
              <button type="button" className="solo-launch-row" onClick={() => openTool("preview")}>
                <span className="solo-launch-icon" aria-hidden>
                  <IconGlobe size={15} />
                </span>
                <span className="solo-launch-title">Browser</span>
                <span className="solo-keys" aria-hidden>
                  <kbd>Ctrl</kbd>
                  <kbd>Alt</kbd>
                  <kbd>B</kbd>
                </span>
              </button>
              <button type="button" className="solo-launch-row" onClick={() => openTool("terminal")}>
                <span className="solo-launch-icon" aria-hidden>
                  <IconTerminal size={15} />
                </span>
                <span className="solo-launch-title">Terminal</span>
                <span className="solo-keys" aria-hidden>
                  <kbd>Ctrl</kbd>
                  <kbd>Alt</kbd>
                  <kbd>T</kbd>
                </span>
              </button>
              <button type="button" className="solo-launch-row" onClick={onQuickOpen}>
                <span className="solo-launch-icon" aria-hidden>
                  <IconFolder size={15} />
                </span>
                <span className="solo-launch-title">Open file</span>
                <span className="solo-keys" aria-hidden>
                  <kbd>Ctrl</kbd>
                  <kbd>Alt</kbd>
                  <kbd>P</kbd>
                </span>
              </button>
            </div>

            {recent.length > 0 && (
              <div className="solo-recent">
                <div className="solo-recent-label">Recently closed</div>
                {recent.map((entry) => {
                  if (entry.kind === "tool") {
                    const t = toolInfo(entry.tool);
                    const Icon = t.icon;
                    return (
                      <button
                        key={entry.key}
                        type="button"
                        className="solo-recent-row"
                        onClick={() => openTool(entry.tool)}
                      >
                        <span className="solo-recent-icon" aria-hidden>
                          <Icon size={14} />
                        </span>
                        <span className="solo-recent-name">{t.title}</span>
                        <span className="solo-recent-sub">{entry.sub ?? "workbench"}</span>
                      </button>
                    );
                  }
                  const parts = entry.path.split("/");
                  const name = parts.pop() ?? entry.path;
                  const dir = parts.join("/") || "workspace";
                  return (
                    <button
                      key={entry.key}
                      type="button"
                      className="solo-recent-row"
                      onClick={() => {
                        rememberOpen();
                        onOpenFile(entry.path);
                      }}
                    >
                      <span className="solo-recent-icon" aria-hidden>
                        <IconFile size={14} />
                      </span>
                      <span className="solo-recent-name">{name}</span>
                      <span className="solo-recent-sub">{dir}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {open && !launcher && (
        <div className="wb-main">
          <header className="wb-head">
            <div className="wb-tool-tab">
              <ToolIcon size={14} />
              <span className="wb-head-name">{info.title}</span>
              <span
                className="wb-head-meta"
                data-dirty={(tool === "changes" && changedCount > 0) || undefined}
                title={tool === "preview" && previewPath ? previewPath : undefined}
              >
                {subtitle}
              </span>
              <button
                type="button"
                className="wb-tab-x"
                onClick={openLauncherTab}
                title="Close tool tab"
                aria-label="Close tool tab"
              >
                <IconX size={12} />
              </button>
            </div>
            <button
              type="button"
              className="wb-icon-btn wb-new-tab"
              onClick={openLauncherTab}
              title="New tab"
              aria-label="New tab"
            >
              <IconPlus size={15} />
            </button>
            <span className="wb-head-spacer" />
            <button
              type="button"
              className="wb-icon-btn"
              onClick={tree.reload}
              title="Refresh workspace data"
              aria-label="Refresh workspace data"
              data-spinning={tree.refreshing || undefined}
            >
              <IconRefresh size={13} />
            </button>
            <button
              type="button"
              className="wb-icon-btn wb-collapse-btn"
              onClick={onCollapse}
              title="Collapse right pane"
              aria-label="Collapse right pane"
            >
              <IconPanelRight size={15} />
            </button>
          </header>

          <div className="wb-panel">
            {showPreview && previewPath ? (
              <div className="wb-preview">
                <FilePreview
                  key={`${previewPath}:${previewInitialView}`}
                  path={previewPath}
                  reloadKey={previewReloadKey}
                  initialView={previewInitialView}
                  onBack={closePreview}
                  onOpenInEditor={() => onOpenInEditor(previewPath, previewInitialView)}
                  onMutated={onMutated}
                />
              </div>
            ) : tool === "notes" ? (
              <NotesPane onAttach={onAttachNote} />
            ) : tool === "files" ? (
              <FilesBrowser
                directory={workspace.directory}
                refreshKey={refreshKey}
                selected={selected}
                onOpenFile={(path) => onOpenFile(path)}
                onClosePreview={closePreview}
                onMutated={onMutated}
                jumpTo={filesJump}
                onPickFolder={onPickFolder}
                onCloseFolder={onCloseFolder}
              />
            ) : tool === "search" ? (
              <SearchPane
                directory={workspace.directory}
                tree={tree}
                refreshKey={refreshKey}
                onOpenFile={(path) => (inlinePreview ? onOpenFile(path) : onOpenInEditor(path))}
              />
            ) : tool === "changes" ? (
              <ChangesPane
                tree={tree}
                changes={workspace.files}
                selected={selected ?? previewPath}
                onOpenFile={(path, view) => (inlinePreview ? onOpenFile(path, view) : onOpenInEditor(path, view))}
              />
            ) : tool === "preview" ? (
              <BrowserPane hidden={layout.editorOpen} onMeta={onBrowserMeta} />
            ) : tool === "terminal" ? (
              <div className="wb-terminal">
                <TerminalPane
                  service={services.terminal}
                  cwd={workspace.directory}
                  auto={terminalRequest}
                  onStatus={setTermStatus}
                />
                <div className="wb-terminal-foot">
                  <span>Terminal sessions are hosted by the workspace service layer.</span>
                  <span className="wb-spacer" />
                  <button type="button" className="wb-mini-btn" onClick={() => onOpenDock("terminal")} title="Open the wider terminal in the bottom dock">
                    Open in dock
                  </button>
                </div>
              </div>
            ) : tool === "tasks" ? (
              <div className="wb-pane tasks-view">
                <div className="wb-tasks-tabs" role="tablist" aria-label="Tasks views">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tasksView === "problems"}
                    className="wb-seg-btn"
                    data-active={tasksView === "problems" || undefined}
                    onClick={() => setTasksView("problems")}
                  >
                    Problems
                    {problems.length > 0 && <span className="wb-seg-count">{problems.length}</span>}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tasksView === "tasks"}
                    className="wb-seg-btn"
                    data-active={tasksView === "tasks" || undefined}
                    onClick={() => setTasksView("tasks")}
                  >
                    Task runs
                  </button>
                </div>
                {tasksView === "problems" ? (
                  <div className="wb-tasks-body">
                    <ProblemsPane problems={problems} onOpenFile={(path) => onOpenFile(path)} onAsk={onAsk} />
                  </div>
                ) : (
                  <div className="wb-tasks-body">
                    <TasksPane service={services.tasks} />
                  </div>
                )}
              </div>
            ) : null}
          </div>
        </div>
      )}

    </aside>
  );
}
