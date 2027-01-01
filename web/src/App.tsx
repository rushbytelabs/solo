import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  APP_VERSION,
  type ClientCommand,
} from "../../shared/protocol";
import type { AttachmentInput, AttachmentSummary } from "../../shared/intelligence";
import { snippetName } from "./lib/attachments";
import { ChatPanel } from "./components/ChatPanel";
import { TopBar } from "./components/TopBar";
import { ClosedFolder } from "./components/ClosedFolder";
import { CommandPalette, type CommandItem, type PaletteMode } from "./components/CommandPalette";
import { Dock } from "./components/Dock";
import { IntelligencePanel } from "./components/IntelligencePanel";
import { EditorPanel } from "./components/EditorPanel";
import { SettingsDialog } from "./components/SettingsDialog";
import { Splitter } from "./components/Splitter";
import { StatusBar } from "./components/StatusBar";
import { Workbench } from "./components/Workbench";
import {
  IconActivity,
  IconAlert,
  IconAt,
  IconChat,
  IconCheck,
  IconCopy,
  IconDownload,
  IconEye,
  IconFile,
  IconFolder,
  IconFolderOpen,
  IconGit,
  IconHammer,
  IconHistory,
  IconLayout,
  IconList,
  IconNotes,
  IconPanelBottom,
  IconPanelRight,
  IconPencil,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconSplit,
  IconStop,
  IconTerminal,
  IconTrash,
  IconX,
  LogoMark,
} from "./components/icons";
import { cycleTab, openTab, useEditorState, type EditorState } from "./lib/editorTabs";
import { chatToMarkdown, downloadTextFile, exportFileName } from "./lib/exportChat";
import { copyText, relativeTime } from "./lib/format";
import { notifyDesktop, playChime } from "./lib/feedback";
import {
  applyPreset,
  DEFAULT_LAYOUT,
  fitWidths,
  LIMITS,
  loadLayout,
  PRESETS,
  saveLayout,
  type DockTab,
  type LayoutPresetId,
  type LayoutState,
  type ToolId,
} from "./lib/layout";
import { cleanPromptForDisplay, composePrompt, loadMode, saveMode, type ChatMode } from "./lib/modes";
import { canOpenFolder, canPickFolder, closeWorkspaceFolder, openWorkspaceFolder, pickWorkspaceFolder } from "./lib/desktop";
import { getPrefs, usePrefs } from "./lib/prefs";
import { useConnectivity, usePing } from "./lib/usePerf";
import { useRoom } from "./lib/useRoom";
import { useWorkspaceTree } from "./lib/useWorkspace";

interface PreviewState {
  path: string;
  view: "file" | "diff";
  /** Workbench tool to return to when the preview closes. */
  from: ToolId;
  /** Opened from the right pane's launcher, so closing returns to New tab. */
  fromLauncher?: boolean;
}

function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Live viewport width, so the pane sizes can fit the window. */
function useViewportWidth(): number {
  const [width, setWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const onResize = () => setWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return width;
}

export default function App() {
  const { state, connection, notice, dismissNotice, send } = useRoom();
  const prefs = usePrefs();
  const conn = useConnectivity(connection);
  const ping = usePing();

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  const [layout, setLayout] = useState<LayoutState>(DEFAULT_LAYOUT);
  const [layoutFor, setLayoutFor] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [tabViews, setTabViews] = useState<Record<string, "file" | "diff">>({});
  const [filesJump, setFilesJump] = useState<{ path: string; nonce: number } | null>(null);
  const [dirtyPaths, setDirtyPaths] = useState<string[]>([]);
  const [terminalRequest, setTerminalRequest] = useState(0);
  const [palette, setPalette] = useState<{
    open: boolean;
    mode: PaletteMode;
    query: string;
    /** Where a picked file opens: the editor column, or the right pane's preview. */
    target: "editor" | "pane";
  }>({
    open: false,
    mode: "all",
    query: "",
    target: "editor",
  });
  const [mode, setMode] = useState<ChatMode>(loadMode);
  const [attaching, setAttaching] = useState(false);
  const [intelOpen, setIntelOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<number | null>(null);

  // Lets native surfaces (the browser's WebContentsView) step aside for modals.
  const modalOpen = palette.open || settingsOpen || intelOpen;
  useEffect(() => {
    if (modalOpen) document.documentElement.dataset.soloModal = "true";
    else delete document.documentElement.dataset.soloModal;
  }, [modalOpen]);

  const wsDir = state?.workspace.directory ?? "";
  // Folder name of the active workspace (the tab/window title and the header chip follow it).
  const wsFolderName = wsDir.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || wsDir || "workspace";
  const wsTitleLabel = state?.mock ? "Demo workspace" : wsFolderName;
  const viewport = useViewportWidth();
  const eff = useMemo(() => fitWidths(layout, viewport), [layout, viewport]);
  const editor = useEditorState(wsDir || "default");
  const editorRef = useRef(editor);
  editorRef.current = editor;
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  // Layout is loaded once the workspace directory is known and saved (debounced)
  // per project; a workspace with no saved layout starts clean.
  useEffect(() => {
    if (!wsDir) return;
    setLayout(loadLayout(wsDir));
    setLayoutFor(wsDir);
    setPreview(null);
    setFilesJump(null);
  }, [wsDir]);
  useEffect(() => {
    if (!wsDir || layoutFor !== wsDir) return;
    const t = window.setTimeout(() => saveLayout(layout, wsDir), 160);
    return () => window.clearTimeout(t);
  }, [layout, wsDir, layoutFor]);

  const flash = useCallback((text: string) => {
    setToast(text);
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 3200);
  }, []);
  useEffect(
    () => () => {
      if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    },
    [],
  );

  /* ── workspace tree (shared by workbench tools, editor, dock) ── */
  const treeEnabled = layout.workbenchOpen || layout.editorOpen || layout.dockOpen;
  const workspaceTree = useWorkspaceTree(state?.workspace ?? null, state?.running ?? false, treeEnabled);

  /* ── layout mutations ── */
  const updateLayout = useCallback((patch: Partial<LayoutState>) => {
    setLayout((cur) => ({ ...cur, ...patch, preset: null }));
  }, []);

  const toggleWorkbench = useCallback(() => {
    setLayout((cur) => {
      if (cur.workbenchOpen) return { ...cur, workbenchOpen: false, preset: null };
      return { ...cur, workbenchOpen: true, workbenchLauncher: true, preset: null };
    });
  }, []);
  const toggleDock = useCallback(() => {
    setLayout((cur) => ({ ...cur, dockOpen: !cur.dockOpen, preset: null }));
  }, []);
  const toggleEditor = useCallback(() => {
    if (layout.editorOpen) {
      if (dirtyPaths.length > 0 && !window.confirm(`${dirtyPaths.length} file${dirtyPaths.length === 1 ? "" : "s"} have unsaved changes. Close the editor and discard them?`)) {
        return;
      }
      updateLayout({ editorOpen: false });
    } else {
      updateLayout({ editorOpen: true });
    }
  }, [dirtyPaths, layout.editorOpen, updateLayout]);

  const applyLayoutPreset = useCallback(
    (id: LayoutPresetId) => {
      const cur = layoutRef.current;
      const next = applyPreset(id, cur);
      if (cur.editorOpen && !next.editorOpen && dirtyPaths.length > 0) {
        if (
          !window.confirm(
            `${dirtyPaths.length} file${dirtyPaths.length === 1 ? "" : "s"} have unsaved changes. Switching to the ${id} layout closes the editor and discards them. Continue?`,
          )
        ) {
          return;
        }
      }
      setLayout(next);
    },
    [dirtyPaths],
  );

  const cyclePreset = useCallback(() => {
    const order = PRESETS.map((p) => p.id);
    const at = layoutRef.current.preset ? order.indexOf(layoutRef.current.preset) : -1;
    applyLayoutPreset(order[(at + 1) % order.length]);
  }, [applyLayoutPreset]);

  /* ── command palette ── */
  const openPalette = useCallback((nextMode: PaletteMode = "all", query = "", target: "editor" | "pane" = "editor") => {
    setPalette({ open: true, mode: nextMode, query, target });
  }, []);
  const closePalette = useCallback(() => setPalette((p) => ({ ...p, open: false })), []);
  const togglePalette = useCallback((nextMode: PaletteMode) => {
    setPalette((p) => {
      if (p.open) {
        return p.mode === nextMode ? { ...p, open: false } : { open: true, mode: nextMode, query: "", target: "editor" };
      }
      return { open: true, mode: nextMode, query: "", target: "editor" };
    });
  }, []);

  /* ── editor / preview navigation ── */
  const inlinePreview =
    layout.workbenchOpen && !layout.editorOpen && (layout.workbenchLauncher || layout.activeTool !== "notes");

  const openInEditor = useCallback(
    (path: string, opts?: { permanent?: boolean; view?: "file" | "diff" }) => {
      editorRef.current.update((s) => openTab(s, path, opts?.permanent ? { permanent: true } : { preview: true }));
      if (opts?.view === "diff") {
        setTabViews((cur) => ({ ...cur, [path]: "diff" }));
      }
      setPreview(null);
      setLayout((cur) => (cur.editorOpen ? cur : { ...cur, editorOpen: true, preset: null }));
    },
    [],
  );

  const handleOpenPath = useCallback(
    (path: string, view?: "file" | "diff") => {
      const cur = layoutRef.current;
      const inline = cur.workbenchOpen && !cur.editorOpen && (cur.workbenchLauncher || cur.activeTool !== "notes");
      if (inline) {
        setPreview({
          path,
          view: view ?? "file",
          from: cur.activeTool === "preview" ? "files" : cur.activeTool,
          fromLauncher: cur.workbenchLauncher,
        });
        setLayout((c) => ({ ...c, workbenchOpen: true, activeTool: "preview", workbenchLauncher: false, preset: null }));
      } else {
        openInEditor(path, { permanent: false, view });
      }
    },
    [openInEditor],
  );

  const closePreview = useCallback(() => {
    setPreview((cur) => {
      const back = cur?.from ?? "files";
      const toLauncher = cur?.fromLauncher ?? false;
      setLayout((c) =>
        c.activeTool === "preview"
          ? { ...c, activeTool: toLauncher ? "files" : back, workbenchLauncher: toLauncher, preset: null }
          : c,
      );
      return null;
    });
  }, []);

  const openInEditorFromPreview = useCallback(
    (path: string) => {
      openInEditor(path, { permanent: true });
    },
    [openInEditor],
  );

  const selectTool = useCallback((tool: ToolId) => {
    const cur = layoutRef.current;
    if (cur.workbenchOpen && !cur.workbenchLauncher && cur.activeTool === tool) {
      setLayout((c) => ({ ...c, workbenchOpen: false, preset: null }));
      return;
    }
    if (cur.activeTool !== tool && cur.activeTool !== "preview") setPreview(null);
    if (tool !== "preview") setPreview(null);
    setLayout((c) => ({ ...c, workbenchOpen: true, activeTool: tool, workbenchLauncher: false, preset: null }));
  }, []);

  const showTool = useCallback((tool: ToolId) => {
    if (tool !== "preview") setPreview(null);
    setLayout((c) => ({ ...c, workbenchOpen: true, activeTool: tool, workbenchLauncher: false, preset: null }));
  }, []);

  const showLauncher = useCallback(() => {
    setPreview(null);
    setLayout((c) => ({ ...c, workbenchOpen: true, workbenchLauncher: true, preset: null }));
  }, []);

  const showDockTab = useCallback((tab: DockTab) => {
    setLayout((c) => ({ ...c, dockOpen: true, activeDock: tab, preset: null }));
  }, []);

  const openTerminalInDock = useCallback(() => {
    setLayout((c) => ({ ...c, dockOpen: true, activeDock: "terminal", preset: null }));
    setTerminalRequest((n) => n + 1);
  }, []);

  const revealInFiles = useCallback(
    (path: string) => {
      const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
      setPreview(null);
      setLayout((c) => ({ ...c, workbenchOpen: true, activeTool: "files", workbenchLauncher: false, preset: null }));
      setFilesJump((cur) => ({ path: dir, nonce: (cur?.nonce ?? 0) + 1 }));
    },
    [],
  );

  // Desktop shell only: reveal a workspace folder (relative, "" = root) in Explorer.
  const desktopFolders = canOpenFolder();
  const desktopPicker = canPickFolder();
  const openWorkspaceFolderInOS = useCallback(
    async (rel = "") => {
      const res = await openWorkspaceFolder(rel);
      if (!res.ok) flash(res.error ?? "Could not open the folder");
      return res;
    },
    [flash],
  );

  // Desktop shell only: native folder picker → switch the workspace to any
  // folder on the PC (the system folder picker). The server swaps its active
  // workspace (and the chat runtime) and broadcasts a fresh snapshot, so the
  // header chip, file tree, editor tabs and chat all follow the chosen folder.
  const pickFolderAndOpen = useCallback(async () => {
    if (!state) return;
    if (state.mock) {
      flash("Open folder is unavailable in the demo workspace - start SOLO live to open a real folder.");
      return;
    }
    let start: string | undefined;
    if (wsDir && (wsDir.includes("/") || wsDir.includes("\\")) && !wsDir.startsWith("(")) start = wsDir;
    const picked = await pickWorkspaceFolder(start);
    if (!picked.ok) {
      flash(picked.error ?? "Could not open the folder picker");
      return;
    }
    if (!picked.path) return; // cancelled — nothing changes
    try {
      const res = await fetch("/api/infra/workspaces/open", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dir: picked.path }),
      });
      const data = (await res.json().catch(() => null)) as
        | { ok?: boolean; error?: string; switched?: boolean; workspace?: { name?: string } }
        | null;
      if (!res.ok || !data?.ok) {
        flash(data?.error ?? `Could not open that folder (HTTP ${res.status})`);
        return;
      }
      if (data.switched === false) {
        flash("That folder is already the active workspace.");
        return;
      }
      flash(`Opened ${data.workspace?.name || picked.path}`);
      // Safety net: if the snapshot did not land on the chosen folder (stream
      // dropped), reload once so the page can never stay on the old folder.
      const chosen = picked.path;
      window.setTimeout(async () => {
        try {
          const next = (await fetch("/api/state").then((r) => (r.ok ? r.json() : null))) as
            | { workspace?: { directory?: string } }
            | null;
          const dir = next?.workspace?.directory;
          if (dir && dir.toLowerCase() !== chosen.toLowerCase()) window.location.reload();
        } catch {
          /* offline banner already covers this */
        }
      }, 1200);
    } catch (err) {
      flash(err instanceof Error ? err.message : "Could not open that folder");
    }
  }, [flash, state, wsDir]);

  // Close the active folder: the server tears down its workspace runtime and
  // swaps in the closed-folder room; the folder stays in recents so the
  // no-folder screen can reopen it with one click.
  const closeFolder = useCallback(async () => {
    if (!state) return;
    if (state.mock) {
      flash("Close folder is unavailable in the demo workspace.");
      return;
    }
    if (
      dirtyPaths.length > 0 &&
      !window.confirm(
        `${dirtyPaths.length} file${dirtyPaths.length === 1 ? "" : "s"} have unsaved changes. Closing the folder discards them. Continue?`,
      )
    ) {
      return;
    }
    const res = await closeWorkspaceFolder();
    if (!res.ok) flash(res.error ?? "Could not close the folder.");
  }, [dirtyPaths, flash, state]);

  /* ── room commands ── */
  const run = useCallback(
    (command: ClientCommand) => {
      void send(command);
    },
    [send],
  );

  const hasUser = state?.feed.some((item) => item.kind === "user") ?? false;
  const onSend = useCallback(
    (text: string) => {
      // Attachments are queued server-side and composed into this prompt by the
      // runtime; the composer only sends the typed text + mode hint.
      const full = composePrompt(text, mode);
      // Stable across streaming updates: only flips once, when the first user message lands.
      run(hasUser ? { type: "prompt", text: full } : { type: "start", task: full });
    },
    [run, hasUser, mode],
  );

  const onStop = useCallback(() => run({ type: "stop" }), [run]);
  const onInterrupt = useCallback(() => run({ type: "interrupt" }), [run]);
  const onReconnect = useCallback(() => run({ type: "reconnect" }), [run]);
  const onAnswerApproval = useCallback(
    (id: string, decision: "approve" | "decline") => run({ type: "approval", id, decision }),
    [run],
  );
  const onModeChange = useCallback(
    (next: ChatMode) => {
      saveMode(next);
      // The mode is enforced server-side (allow-lists + permission policy); the
      // local state only follows once the command is accepted (e.g. it is
      // rejected while a task is still running).
      void send({ type: "mode", mode: next }).then((res) => {
        if (res && res.ok) setMode(next);
      });
    },
    [send],
  );

  // Keep the composer's mode in sync with the server's intelligence state
  // (e.g. a plan was authorized or another client changed the mode).
  const intel = state?.intelligence;
  const serverMode = intel?.mode;
  useEffect(() => {
    if (!serverMode) return;
    setMode((cur) => {
      if (cur === serverMode) return cur;
      saveMode(serverMode);
      return serverMode;
    });
  }, [serverMode]);
  const pendingApprovalList = useMemo(
    () => (intel?.approvals ?? []).filter((a) => a.status === "pending"),
    [intel?.approvals],
  );
  const pendingApprovals = pendingApprovalList.length;
  useEffect(() => {
    if (pendingApprovals > 0) setIntelOpen(true);
  }, [pendingApprovals]);

  const openSettings = useCallback(() => setSettingsOpen(true), []);
  const closeSettings = useCallback(() => setSettingsOpen(false), []);

  /* ── context attachments (server-side queue per chat) ── */
  const attachments = useMemo<AttachmentSummary[]>(
    () => state?.intelligence?.attachments ?? [],
    [state?.intelligence?.attachments],
  );

  const queueAttachments = useCallback(
    async (inputs: AttachmentInput[]) => {
      if (inputs.length === 0) return;
      setAttaching(true);
      try {
        let added = 0;
        for (const attachment of inputs) {
          const res = await send({ type: "attach", attachment });
          if (res.ok) added += 1;
        }
        if (added > 0) flash(`Attached ${added} item${added === 1 ? "" : "s"} to the next message`);
      } finally {
        setAttaching(false);
      }
    },
    [flash, send],
  );

  const removeAttachment = useCallback(
    (id: string) => {
      void send({ type: "detach", attachmentId: id });
    },
    [send],
  );
  const clearAttachments = useCallback(() => {
    void send({ type: "clear-attachments" });
  }, [send]);

  const attachSnippet = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      void queueAttachments([{ kind: "reference", name: snippetName(trimmed), content: trimmed }]);
    },
    [queueAttachments],
  );

  const attachActiveFile = useCallback(async () => {
    const ed = editorRef.current.state;
    const path = ed.active ?? ed.splitActive ?? preview?.path ?? null;
    if (!path) {
      flash("No file is open — open one in the editor or workbench first");
      return;
    }
    const res = await send({ type: "attach", attachment: { kind: "file", path } });
    if (res.ok) flash(`Attached ${path}`);
  }, [flash, preview?.path, send]);

  const attachChanges = useCallback(() => {
    const files = state?.workspace.files ?? [];
    if (files.length === 0) {
      flash("Working tree is clean — nothing to attach");
      return;
    }
    const lines = files.map((f) => `${f.status.padEnd(8)} ${f.file} (+${f.additions} −${f.deletions})`);
    const branch = state?.workspace.branch ? ` on ${state.workspace.branch}` : "";
    void queueAttachments([{ kind: "reference", name: `Workspace changes${branch}`, content: lines.join("\n") }]);
  }, [flash, queueAttachments, state?.workspace.branch, state?.workspace.files]);

  const attachNote = useCallback(() => {
    let note = "";
    try {
      note = localStorage.getItem("solo.notes.v1") ?? "";
    } catch {
      /* storage unavailable */
    }
    const trimmed = note.trim();
    if (!trimmed) {
      flash("Scratchpad is empty — write a note in the Notes tool first");
      return;
    }
    void queueAttachments([{ kind: "reference", name: "Scratchpad note", content: trimmed }]);
  }, [flash, queueAttachments]);

  const contextSources = useMemo(
    () => ({
      activeFile: editor.state.active ?? editor.state.splitActive ?? preview?.path ?? null,
      onAttachActiveFile: () => void attachActiveFile(),
      onAttachChanges: attachChanges,
      onAttachNote: attachNote,
    }),
    [attachActiveFile, attachChanges, attachNote, editor.state.active, editor.state.splitActive, preview?.path],
  );

  /* ── chat actions ── */
  const onNewChat = useCallback(() => {
    run({ type: "chat-new" });
  }, [run]);
  const onSwitchChat = useCallback(
    (chatId: string) => {
      run({ type: "chat-switch", chatId });
    },
    [run],
  );

  const transcript = useCallback((): { title: string; markdown: string } | null => {
    if (!state) return null;
    const title = state.chats.find((c) => c.id === state.activeChatId)?.title?.trim() || "SOLO chat";
    return {
      title,
      markdown: chatToMarkdown({
        title,
        feed: state.feed,
      }),
    };
  }, [state]);

  const onClearChats = useCallback(() => run({ type: "chats-clear" }), [run]);
  const onExportChat = useCallback(() => {
    const t = transcript();
    if (!t) return;
    downloadTextFile(exportFileName(t.title), t.markdown);
  }, [transcript]);

  /* ── connection recovery: health probe comes back while stream is detached ── */
  const lastServerUp = useRef<boolean | null>(null);
  const attempt = useRef(0);
  const sawReconnecting = useRef(false);
  useEffect(() => {
    if (connection === "reconnecting") sawReconnecting.current = true;
    else if (connection === "connecting") sawReconnecting.current = false;
    if (connection === "open") attempt.current = 0;
  }, [connection]);
  useEffect(() => {
    const prev = lastServerUp.current;
    lastServerUp.current = conn.serverUp;
    if (!sawReconnecting.current) return;
    if (prev === false && conn.serverUp === true && connection !== "open" && attempt.current < 2) {
      attempt.current += 1;
      void send({ type: "reconnect" });
    }
  }, [conn.serverUp, connection, send]);

  /* ── completion feedback: chime / desktop notification when a run finishes ── */
  const wasRunning = useRef(false);
  useEffect(() => {
    const running = state?.running ?? false;
    const finished = wasRunning.current && !running;
    wasRunning.current = running;
    if (!finished || !state || state.error) return;
    const reply = [...state.feed].reverse().find((item) => item.kind === "text");
    if (!reply || reply.kind !== "text") return;
    const p = getPrefs();
    if (p.soundDone) playChime();
    if (p.notifyDone) {
      const body = reply.text.replace(/\s+/g, " ").trim().slice(0, 160);
      notifyDesktop("SOLO — reply ready", body || "Your task has finished.");
    }
  }, [state]);

  /* ── tab title mirrors the run and the active workspace folder ── */
  useEffect(() => {
    if (!state) {
      document.title = "SOLO — One agent. One workspace.";
      return;
    }
    const folder = wsTitleLabel ? ` — ${wsTitleLabel}` : "";
    const task = state.task?.trim();
    const taskLabel = task ? (task.length > 44 ? `${task.slice(0, 44)}…` : task) : "";
    document.title = state.running
      ? `● ${taskLabel || "Working"}${folder} — SOLO`
      : taskLabel
        ? `${taskLabel}${folder} — SOLO`
        : wsTitleLabel
          ? `${wsTitleLabel} — SOLO`
          : "SOLO — One agent. One workspace.";
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only these fields affect the title
  }, [state?.running, state?.task, state?.mock, wsTitleLabel]);

  /* ── global shortcuts ── */
  const hot = useRef({
    paletteOpen: false,
    settingsOpen: false,
    editor: editor.state as EditorState,
    layout,
  });
  hot.current = { paletteOpen: palette.open, settingsOpen, editor: editor.state, layout };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const h = hot.current;
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      const target = e.target as HTMLElement | null;
      const inField =
        !!target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable === true);
      const inEditor = !!target?.closest?.(".editor-panel, .wb-notes-body");

      if (h.settingsOpen) return;

      if (mod && !e.altKey && !e.shiftKey && key === "k") {
        e.preventDefault();
        togglePalette("all");
        return;
      }
      if (mod && !e.altKey && !e.shiftKey && key === "p") {
        e.preventDefault();
        togglePalette("files");
        return;
      }
      if (h.paletteOpen) return;

      // Right-pane shortcuts, mirroring SOLO's launcher rows.
      if (mod && e.altKey && !e.shiftKey) {
        if (key === "r") {
          e.preventDefault();
          showTool("changes");
          return;
        }
        if (key === "b") {
          e.preventDefault();
          showTool("preview");
          return;
        }
        if (key === "t") {
          e.preventDefault();
          showTool("terminal");
          return;
        }
        if (key === "p") {
          e.preventDefault();
          openPalette("files", "", "pane");
          return;
        }
      }

      if (mod && !e.altKey && !e.shiftKey && key === "w") {
        if (h.layout.editorOpen && h.editor.active && (!inField || inEditor)) {
          e.preventDefault();
          // EditorPanel owns the dirty-tab confirmation; it listens for this event.
          window.dispatchEvent(new Event("solo:editor-close-tab"));
        }
        return;
      }
      if (mod && !e.altKey && e.key === "Tab") {
        if (h.layout.editorOpen && h.editor.tabs.length > 1 && (!inField || inEditor)) {
          e.preventDefault();
          editorRef.current.update((s) => cycleTab(s, e.shiftKey ? -1 : 1));
        }
        return;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && /^[1-5]$/.test(e.key)) {
        e.preventDefault();
        const preset = PRESETS[Number(e.key) - 1];
        if (preset) applyLayoutPreset(preset.id);
        return;
      }
      if (e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey) {
        if (key === "n") {
          e.preventDefault();
          onNewChat();
        } else if (key === "c" || key === "w") {
          e.preventDefault();
          toggleWorkbench();
        } else if (key === "j") {
          e.preventDefault();
          toggleDock();
        } else if (key === "e") {
          e.preventDefault();
          toggleEditor();
        } else if (key === "l") {
          e.preventDefault();
          document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message SOLO"]')?.focus();
        } else if (key === "r") {
          e.preventDefault();
          onReconnect();
        } else if (key === "s") {
          e.preventDefault();
          setSettingsOpen((v) => !v);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    applyLayoutPreset,
    onNewChat,
    onReconnect,
    openPalette,
    showTool,
    toggleDock,
    toggleEditor,
    togglePalette,
    toggleWorkbench,
  ]);

  /* ── command palette items ── */
  const paletteItems = useMemo<CommandItem[]>(() => {
    const items: CommandItem[] = [];
    const push = (item: CommandItem) => items.push(item);

    for (const p of PRESETS) {
      push({
        id: `layout:${p.id}`,
        category: "Layout",
        title: `${p.label} layout`,
        subtitle: p.hint,
        hint: `Alt ${p.keys}`,
        icon: <IconLayout size={14} />,
        keywords: `preset workspace arrange panes ${p.id} layout`,
        perform: () => applyLayoutPreset(p.id),
      });
    }

    const toggleEditorAction = () => toggleEditor();
    push({
      id: "panel:workbench",
      category: "Panels",
      title: layout.workbenchOpen ? "Hide workbench" : "Show workbench",
      subtitle: "Contextual tool panel on the right",
      hint: "Alt+Shift+W",
      icon: <IconPanelRight size={14} />,
      keywords: "toggle workbench right panel",
      perform: toggleWorkbench,
    });
    push({
      id: "panel:editor",
      category: "Panels",
      title: layout.editorOpen ? "Close editor pane" : "Open editor pane",
      subtitle: "Tabbed file editor with split view",
      hint: "Alt+Shift+E",
      icon: <IconPencil size={14} />,
      keywords: "toggle editor code view split",
      perform: toggleEditorAction,
    });
    push({
      id: "panel:dock",
      category: "Panels",
      title: layout.dockOpen ? "Hide bottom dock" : "Show bottom dock",
      subtitle: "Terminal, problems, output, logs and tasks",
      hint: "Alt+Shift+J",
      icon: <IconPanelBottom size={14} />,
      keywords: "toggle bottom dock panel terminal",
      perform: toggleDock,
    });
    push({
      id: "panel:editor-split",
      category: "Panels",
      title: editor.state.split ? "Close editor split view" : "Split editor to the right",
      subtitle: "Show two editor panes side by side",
      icon: <IconSplit size={14} />,
      keywords: "split editor compare panes",
      perform: () => {
        setLayout((c) => (c.editorOpen ? c : { ...c, editorOpen: true, preset: null }));
        editorRef.current.update((s) => ({ ...s, split: !s.split && s.tabs.length > 0, splitActive: !s.split && s.active ? s.active : s.splitActive }));
      },
    });

    const toolEntries: Array<{ id: ToolId; label: string; icon: React.ReactNode; keywords: string }> = [
      { id: "files", label: "Files", icon: <IconFolder size={14} />, keywords: "files browser explorer folder workspace" },
      { id: "search", label: "Search", icon: <IconSearch size={14} />, keywords: "search find grep content names" },
      { id: "changes", label: "Changes", icon: <IconGit size={14} />, keywords: "changes git diff modified files" },
      { id: "preview", label: "Preview", icon: <IconEye size={14} />, keywords: "preview file viewer" },
      { id: "terminal", label: "Terminal", icon: <IconTerminal size={14} />, keywords: "terminal shell console" },
      { id: "tasks", label: "Tasks", icon: <IconHammer size={14} />, keywords: "tasks problems issues runs checks" },
      { id: "notes", label: "Notes", icon: <IconNotes size={14} />, keywords: "notes scratchpad notepad" },
    ];
    for (const t of toolEntries) {
      push({
        id: `tool:${t.id}`,
        category: "Panels",
        title: `Open ${t.label} tool`,
        subtitle: "Workbench",
        icon: t.icon,
        keywords: `workbench tool panel ${t.keywords}`,
        perform: () => showTool(t.id),
      });
    }

    const dockEntries: Array<{ id: DockTab; label: string; icon: React.ReactNode; keywords: string }> = [
      { id: "terminal", label: "Terminal", icon: <IconTerminal size={14} />, keywords: "terminal shell" },
      { id: "problems", label: "Problems", icon: <IconAlert size={14} />, keywords: "problems errors warnings diagnostics" },
      { id: "output", label: "Output", icon: <IconList size={14} />, keywords: "output activity log events" },
      { id: "logs", label: "Logs", icon: <IconActivity size={14} />, keywords: "logs server log stream" },
      { id: "tasks", label: "Tasks", icon: <IconHammer size={14} />, keywords: "tasks runs scripts" },
    ];
    for (const d of dockEntries) {
      push({
        id: `dock:${d.id}`,
        category: "Panels",
        title: `Show ${d.label} in dock`,
        subtitle: "Bottom dock",
        icon: d.icon,
        keywords: `bottom dock open ${d.keywords}`,
        perform: () => showDockTab(d.id),
      });
    }

    push({
      id: "nav:new-chat",
      category: "Navigate",
      title: "New chat",
      subtitle: "Start a fresh conversation",
      hint: "Alt+Shift+N",
      icon: <IconPlus size={14} />,
      keywords: "new conversation chat create",
      perform: onNewChat,
    });
    push({
      id: "nav:settings",
      category: "Navigate",
      title: "Open settings",
      subtitle: "Appearance, behaviour, workspace, about",
      hint: "Alt+Shift+S",
      icon: <IconSettings size={14} />,
      keywords: "preferences options configuration settings",
      perform: openSettings,
    });
    push({
      id: "nav:composer",
      category: "Navigate",
      title: "Focus composer",
      subtitle: "Jump to the prompt box",
      hint: "Alt+Shift+L",
      icon: <IconAt size={14} />,
      keywords: "composer prompt input focus message",
      perform: () => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message SOLO"]')?.focus(),
    });
    push({
      id: "nav:notes",
      category: "Navigate",
      title: "Attach scratchpad note",
      subtitle: "Add the Notes scratchpad to the next prompt",
      icon: <IconNotes size={14} />,
      keywords: "attach context note scratchpad",
      perform: attachNote,
    });
    push({
      id: "nav:attach-file",
      category: "Navigate",
      title: "Attach active file",
      subtitle: contextSources.activeFile ?? "Open a file in the editor first",
      icon: <IconFile size={14} />,
      keywords: "attach context active file editor",
      perform: () => void attachActiveFile(),
    });
    push({
      id: "nav:attach-changes",
      category: "Navigate",
      title: "Attach workspace changes",
      subtitle: `${state?.workspace.files.length ?? 0} changed files`,
      icon: <IconGit size={14} />,
      keywords: "attach context changes diff workspace",
      perform: attachChanges,
    });
    push({
      id: "nav:reveal",
      category: "Navigate",
      title: "Reveal active file in Files",
      subtitle: contextSources.activeFile ?? "No file open",
      icon: <IconFolder size={14} />,
      keywords: "reveal locate show files folder",
      perform: () => {
        const path = contextSources.activeFile;
        if (path) revealInFiles(path);
        else flash("No file is open - open one first");
      },
    });
    if (desktopFolders) {
      push({
        id: "nav:open-folder",
        category: "Navigate",
        title: "Open workspace folder in Explorer",
        subtitle: wsDir || "Workspace folder",
        icon: <IconFolderOpen size={14} />,
        keywords: "open folder explorer finder reveal workspace directory",
        perform: () => void openWorkspaceFolderInOS(""),
      });
    }

    if (state?.running) {
      push({
        id: "act:stop",
        category: "Actions",
        title: "Stop the current run",
        subtitle: "Ends the run cleanly",
        icon: <IconStop size={14} />,
        keywords: "stop cancel halt run",
        perform: onStop,
      });
      push({
        id: "act:interrupt",
        category: "Actions",
        title: "Interrupt the agent",
        subtitle: "Cancels the in-flight step (Esc)",
        icon: <IconX size={14} />,
        keywords: "interrupt cancel abort esc",
        perform: onInterrupt,
      });
    } else {
      push({
        id: "act:interrupt",
        category: "Actions",
        title: "Interrupt the agent",
        subtitle: "Cancels the in-flight step when a run is active",
        icon: <IconX size={14} />,
        keywords: "interrupt cancel abort esc",
        perform: onInterrupt,
      });
    }
    push({
      id: "act:new-terminal",
      category: "Actions",
      title: "New terminal",
      subtitle: "Open the bottom dock on a fresh shell",
      icon: <IconTerminal size={14} />,
      keywords: "terminal shell new open",
      perform: openTerminalInDock,
    });
    push({
      id: "act:close-tab",
      category: "Actions",
      title: "Close active editor tab",
      subtitle: editor.state.active ?? "No active tab",
      hint: "Ctrl+W",
      icon: <IconX size={14} />,
      keywords: "close tab editor file",
      perform: () => {
        if (!editorRef.current.state.active) {
          flash("No active editor tab");
          return;
        }
        window.dispatchEvent(new Event("solo:editor-close-tab"));
      },
    });
    push({
      id: "act:reconnect",
      category: "Actions",
      title: "Reconnect to the service",
      subtitle: "Re-attach the live bridge and replay the last prompt",
      hint: "Alt+Shift+R",
      icon: <IconRefresh size={14} />,
      keywords: "reconnect retry connection bridge",
      perform: onReconnect,
    });
    push({
      id: "act:export",
      category: "Actions",
      title: "Export chat as Markdown",
      subtitle: "Save the active conversation to a file",
      icon: <IconDownload size={14} />,
      keywords: "export download markdown save transcript",
      perform: onExportChat,
    });
    push({
      id: "act:copy",
      category: "Actions",
      title: "Copy transcript as Markdown",
      subtitle: "Active conversation on the clipboard",
      icon: <IconCopy size={14} />,
      keywords: "copy transcript markdown clipboard",
      perform: () => {
        const t = transcript();
        if (t) void copyText(t.markdown).then((ok) => flash(ok ? "Transcript copied" : "Could not copy to the clipboard"));
      },
    });
    push({
      id: "act:reset",
      category: "Actions",
      title: "Reset the session",
      subtitle: "Clear the active conversation and start a new agent session",
      icon: <IconTrash size={14} />,
      keywords: "reset clear session new agent",
      perform: () => {
        if (!window.confirm("Reset the session? The active conversation will be cleared.")) return;
        run({ type: "clear-attachments" });
        run({ type: "reset" });
        setPreview(null);
        flash("Session reset");
      },
    });
    push({
      id: "act:clear-chats",
      category: "Actions",
      title: "Delete all chats",
      subtitle: "Removes every stored conversation",
      icon: <IconTrash size={14} />,
      keywords: "delete clear all chats history conversations remove",
      perform: () => {
        if (!window.confirm("Delete every stored chat? This cannot be undone.")) return;
        run({ type: "chats-clear" });
        flash("All chats deleted");
      },
    });

    for (const chat of state?.chats ?? []) {
      const active = chat.id === state?.activeChatId;
      push({
        id: `chat:${chat.id}`,
        category: "Conversations",
        title: chat.title || "Untitled chat",
        subtitle: `${chat.pinned ? "Pinned · " : ""}${active ? "Current · " : ""}${chat.messageCount} ${chat.messageCount === 1 ? "message" : "messages"} · ${relativeTime(chat.updatedAt)}`,
        icon: <IconChat size={14} />,
        keywords: `chat conversation switch ${chat.preview ?? ""}`,
        perform: () => {
          if (!active) run({ type: "chat-switch", chatId: chat.id });
        },
      });
    }

    for (const entry of workspaceTree.data?.entries ?? []) {
      const slash = entry.path.lastIndexOf("/");
      push({
        id: `file:${entry.path}`,
        category: "Files",
        title: slash >= 0 ? entry.path.slice(slash + 1) : entry.path,
        subtitle: slash >= 0 ? entry.path.slice(0, slash) : "workspace root",
        icon: <IconFile size={14} />,
        keywords: entry.path,
        perform: () =>
          palette.target === "pane" ? handleOpenPath(entry.path) : openInEditor(entry.path, { permanent: true }),
      });
    }

    const recent = (state?.feed ?? []).slice(-14).reverse();
    for (const item of recent) {
      let title = "";
      let subtitle = "";
      if (item.kind === "user") {
        title = truncate(cleanPromptForDisplay(item.text), 70);
        subtitle = `You · ${relativeTime(item.at)}`;
      } else if (item.kind === "text") {
        title = truncate(item.text, 70) || "Reply";
        subtitle = `SOLO · ${relativeTime(item.at)}`;
      } else if (item.kind === "error") {
        title = truncate(item.text, 70);
        subtitle = `Error · ${relativeTime(item.at)}`;
      } else if (item.kind === "tool") {
        title = `${item.tool.name}`;
        subtitle = `Tool · ${item.tool.status} · ${relativeTime(item.at)}`;
      } else {
        title = truncate(item.text, 70);
        subtitle = `${item.kind} · ${relativeTime(item.at)}`;
      }
      if (!title) continue;
      push({
        id: `recent:${item.id}`,
        category: "Recent activity",
        title,
        subtitle,
        icon: <IconHistory size={14} />,
        keywords: "recent activity output transcript",
        perform: () => showDockTab("output"),
      });
    }

    return items;
  }, [
    applyLayoutPreset,
    attachActiveFile,
    attachChanges,
    attachNote,
    contextSources.activeFile,
    desktopFolders,
    editor.state.split,
    flash,
    handleOpenPath,
    layout.dockOpen,
    layout.editorOpen,
    layout.workbenchOpen,
    onExportChat,
    onInterrupt,
    onNewChat,
    onReconnect,
    onStop,
    openInEditor,
    openSettings,
    openTerminalInDock,
    openWorkspaceFolderInOS,
    palette.target,
    revealInFiles,
    run,
    showDockTab,
    showTool,
    state,
    toggleDock,
    toggleEditor,
    toggleWorkbench,
    transcript,
    workspaceTree.data,
    wsDir,
  ]);

  // No folder open: "Close folder" swapped the room to its empty workspace (or
  // SOLO booted with the folder closed). The workspace path is blank.
  if (state && !state.mock && state.workspace.directory === "") {
    return (
      <ClosedFolder
        onOpenFolder={desktopPicker ? () => void pickFolderAndOpen() : undefined}
        notice={notice}
        onDismissNotice={dismissNotice}
        toast={toast}
        onDismissToast={() => setToast(null)}
      />
    );
  }

  if (!state) {
    const offline = conn.serverUp === false;
    return (
      <div className="boot">
        <div className="boot-mark">
          <LogoMark size={46} />
        </div>
        <h1 className="boot-title">SOLO</h1>
        <p className="boot-sub">
          {offline
            ? "Can't reach SOLO's local service. Retrying automatically…"
            : connection === "reconnecting"
              ? "Reconnecting to the room…"
              : "Connecting to the agent…"}
        </p>
        <p className="boot-version">v{APP_VERSION}</p>
        {offline && (
          <button type="button" className="btn-ghost boot-retry" onClick={conn.check} disabled={conn.checking}>
            <IconRefresh size={13} />
            {conn.checking ? "Checking…" : "Retry now"}
          </button>
        )}
      </div>
    );
  }

  const showError = Boolean(state.error) && state.error !== dismissedError;
  const offline = connection !== "open" && conn.serverUp === false;
  const stalled = connection !== "open" && !offline;
  const activeChat = state.chats.find((c) => c.id === state.activeChatId);
  const chatTitle = activeChat?.title ?? "";
  const selectedPath = editor.state.active ?? preview?.path ?? null;
  const previewReloadKey = workspaceTree.data?.at ?? 0;
  const workspaceName = wsDir.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || wsDir || "workspace";

  return (
    <div
      className="solo-app"
      data-workbench={layout.workbenchOpen || undefined}
      data-editor={layout.editorOpen || undefined}
      data-dock={layout.dockOpen || undefined}
    >
      <TopBar
        chats={state.chats}
        activeChatId={state.activeChatId}
        onSwitchChat={onSwitchChat}
        onNewChat={onNewChat}
        onCommandPalette={() => openPalette("all")}
      />

      <div className="solo-body" data-overlay={eff.overlay || undefined}>
        <main className="solo-stage">
          {offline && (
            <div className="banner banner-error banner-offline" role="alert">
              <span className="banner-error-label">Offline</span>
              <span className="banner-error-text">
                Can&apos;t reach SOLO&apos;s local service. This window reconnects automatically when it is back.
              </span>
              <button type="button" className="banner-action" onClick={conn.check} disabled={conn.checking}>
                <IconRefresh size={12} />
                {conn.checking ? "Checking…" : "Retry"}
              </button>
            </div>
          )}
          {stalled && (
            <div className="banner banner-wait" role="status">
              <span className="spinner" aria-hidden />
              <span className="banner-error-text">
                {conn.serverUp === true
                  ? "The server is back, but the live stream hasn't re-attached yet."
                  : connection === "connecting"
                    ? "Connecting to the room…"
                    : "Connection lost — retrying. Controls may be out of date until it reconnects."}
              </span>
              <button type="button" className="banner-action" onClick={onReconnect}>
                <IconRefresh size={12} />
                Reconnect
              </button>
            </div>
          )}
          {showError && (
            <div className="banner banner-error" role="alert">
              <span className="banner-error-label">Error</span>
              <span className="banner-error-text">{state.error}</span>
              <button
                type="button"
                className="banner-close"
                onClick={() => setDismissedError(state.error)}
                aria-label="Dismiss error"
              >
                <IconX size={13} />
              </button>
            </div>
          )}

          <div className="solo-center" data-editor={layout.editorOpen || undefined}>
            <div className="chat-col">
              <ChatPanel
                key={state.activeChatId}
                chatId={state.activeChatId}
                agent={state.agent}
                feed={state.feed}
                running={state.running}
                task={state.task}
                chatTitle={chatTitle}
                workspace={state.workspace}
                changesOpen={layout.workbenchOpen}
                offline={conn.serverUp === false}
                mode={mode}
                onModeChange={onModeChange}
                attachments={attachments}
                attaching={attaching}
                onRemoveAttachment={removeAttachment}
                onClearAttachments={clearAttachments}
                onAttach={queueAttachments}
                onNotify={flash}
                onOpenPath={handleOpenPath}
                intelApprovals={pendingApprovalList}
                onAnswerApproval={onAnswerApproval}
                onOpenEditor={() => setLayout((c) => (c.editorOpen ? c : { ...c, editorOpen: true, preset: null }))}
                onReviewChanges={() => applyLayoutPreset("review")}
                onToggleChanges={toggleWorkbench}
                workspaceName={workspaceName}
                onSend={onSend}
                onInterrupt={onInterrupt}
              />
            </div>

            {layout.editorOpen && (
              <>
                <Splitter
                  orientation="vertical"
                  invert
                  label="Resize editor"
                  value={eff.editor}
                  min={LIMITS.editor[0]}
                  max={LIMITS.editor[1]}
                  defaultValue={DEFAULT_LAYOUT.editorWidth}
                  onChange={(v) => updateLayout({ editorWidth: v })}
                  onReset={() => updateLayout({ editorWidth: DEFAULT_LAYOUT.editorWidth })}
                  className="splitter-editor"
                />
                <div className="editor-col" style={{ width: eff.editor }}>
                  <EditorPanel
                    editor={editor.state}
                    update={editor.update}
                    reloadKey={previewReloadKey}
                    onQuickOpen={() => openPalette("files")}
                    onMutated={workspaceTree.reload}
                    onCloseEditor={() => updateLayout({ editorOpen: false })}
                    onDirtyPathsChange={setDirtyPaths}
                    views={tabViews}
                  />
                </div>
              </>
            )}
          </div>

          {layout.dockOpen && (
            <>
              <Splitter
                orientation="horizontal"
                invert
                label="Resize bottom dock"
                value={layout.dockHeight}
                min={LIMITS.dock[0]}
                max={LIMITS.dock[1]}
                defaultValue={DEFAULT_LAYOUT.dockHeight}
                onChange={(v) => updateLayout({ dockHeight: v })}
                onReset={() => updateLayout({ dockHeight: DEFAULT_LAYOUT.dockHeight })}
                className="splitter-dock"
              />
              <div className="dock-col" style={{ height: layout.dockHeight }}>
                <Dock
                  layout={layout}
                  workspace={state.workspace}
                  tree={workspaceTree}
                  feed={state.feed}
                  roomError={state.error}
                  connection={connection}
                  terminalRequest={terminalRequest}
                  onSelectTab={(tab) => updateLayout({ activeDock: tab })}
                  onClose={toggleDock}
                  onOpenFile={(path) => openInEditor(path, { permanent: true })}
                  onAsk={attachSnippet}
                />
              </div>
            </>
          )}
        </main>

        <IntelligencePanel
          intelligence={intel}
          open={intelOpen}
          onClose={() => setIntelOpen(false)}
          onCommand={(cmd) => send(cmd)}
          flash={flash}
        />

        {layout.workbenchOpen && (
          <Splitter
            orientation="vertical"
            invert
            label="Resize workbench"
            value={eff.workbench}
            min={LIMITS.workbench[0]}
            max={LIMITS.workbench[1]}
            defaultValue={DEFAULT_LAYOUT.workbenchWidth}
            onChange={(v) => updateLayout({ workbenchWidth: v })}
            onReset={() => updateLayout({ workbenchWidth: DEFAULT_LAYOUT.workbenchWidth })}
            className="splitter-workbench"
          />
        )}
        <div className="workbench-col" style={layout.workbenchOpen ? { width: eff.workbench } : undefined}>
          <Workbench
            layout={layout}
            workspace={state.workspace}
            tree={workspaceTree}
            selected={selectedPath}
            previewPath={preview?.path ?? null}
            previewInitialView={preview?.view ?? "file"}
            previewReloadKey={previewReloadKey}
            inlinePreview={inlinePreview}
            filesJump={filesJump}
            roomError={state.error}
            connection={connection}
            terminalRequest={terminalRequest}
            onSelectTool={selectTool}
            onCollapse={toggleWorkbench}
            onOpenFile={handleOpenPath}
            onClosePreview={closePreview}
            onOpenInEditor={openInEditorFromPreview}
            onOpenDock={(tab) => showDockTab(tab)}
            onMutated={workspaceTree.reload}
            onPickFolder={desktopPicker && !state.mock ? () => void pickFolderAndOpen() : undefined}
            onCloseFolder={!state.mock ? () => void closeFolder() : undefined}
            onAttachNote={(text) => {
              void queueAttachments([{ kind: "reference", name: "Scratchpad note", content: text }]);
            }}
            onAsk={attachSnippet}
            onShowLauncher={showLauncher}
            onQuickOpen={() => openPalette("files", "", "pane")}
          />
        </div>
      </div>

      <StatusBar
        workspaceName={workspaceName}
        branch={state.workspace.branch}
        changedCount={state.workspace.files.length}
        fileCount={workspaceTree.data?.totalFiles ?? null}
        openTabs={editor.state.tabs.length}
        dirtyCount={dirtyPaths.length}
        running={state.running}
        agentStatus={state.agent.status}
        connection={connection}
        mock={state.mock}
        pingMs={ping}
        layout={layout}
        onCommandPalette={() => openPalette("all")}
        onToggleDock={toggleDock}
        onToggleEditor={toggleEditor}
        onOpenLayouts={() => openPalette("all", ">layout ")}
        onOpenSettings={openSettings}
        onReconnect={onReconnect}
        onCyclePreset={cyclePreset}
      />

      {palette.open && (
        <CommandPalette
          open={palette.open}
          mode={palette.mode}
          initialQuery={palette.query}
          keepSeed={palette.query.length > 0}
          items={paletteItems}
          onClose={closePalette}
        />
      )}

      {settingsOpen && (
        <SettingsDialog
          prefs={prefs}
          onClose={closeSettings}
          onResetSession={() => {
            run({ type: "clear-attachments" });
            run({ type: "reset" });
          }}
          onClearChats={onClearChats}
          onExportChat={onExportChat}
          chatCount={state.chats.length}
          workspaceDir={wsDir || undefined}
          mock={state.mock}
        />
      )}

      {notice && (
        <div className="toast" role="status">
          <span>{notice}</span>
          <button type="button" onClick={dismissNotice} aria-label="Dismiss message">
            <IconX size={13} />
          </button>
        </div>
      )}
      {toast && (
        <div className="toast toast-app" role="status">
          <IconCheck size={13} />
          <span>{toast}</span>
          <button type="button" onClick={() => setToast(null)} aria-label="Dismiss message">
            <IconX size={13} />
          </button>
        </div>
      )}
    </div>
  );
}
