import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  activateTab,
  closeAll,
  closeOthers,
  closeTab,
  cycleTab,
  makePermanent,
  pinTab,
  reorderTabs,
  toggleSplit,
  type EditorState,
  type EditorTab,
} from "../lib/editorTabs";
import { copyText } from "../lib/format";
import {
  IconChevronLeft,
  IconChevronRight,
  IconFile,
  IconPin,
  IconSearch,
  IconSplit,
  IconX,
} from "./icons";
import { FilePreview } from "./FilePreview";

interface EditorPanelProps {
  editor: EditorState;
  update: (fn: (s: EditorState) => EditorState) => void;
  /** Bumps when workspace files change so open previews refresh from disk. */
  reloadKey: number;
  onQuickOpen: () => void;
  onMutated: () => void;
  onCloseEditor: () => void;
  /** Reports which open tabs currently hold unsaved edits (status bar, palette). */
  onDirtyPathsChange?: (paths: string[]) => void;
  /** Preferred opening view per path ("diff" opens the comparison first). */
  views?: Record<string, "file" | "diff">;
}

interface TabMenu {
  path: string;
  x: number;
  y: number;
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function dirName(path: string): string {
  const i = path.lastIndexOf("/");
  return i >= 0 ? path.slice(0, i) : "";
}

function fileGlyph(path: string): { label: string; tone: string } {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  const map: Record<string, [string, string]> = {
    ts: ["TS", "blue"],
    tsx: ["TX", "blue"],
    js: ["JS", "amber"],
    jsx: ["JX", "amber"],
    json: ["{}", "amber"],
    md: ["MD", "slate"],
    css: ["#", "violet"],
    html: ["<>", "rose"],
    py: ["PY", "green"],
    rs: ["RS", "rose"],
    go: ["GO", "cyan"],
    sh: ["$_", "green"],
    ps1: ["PS", "blue"],
    yml: ["YM", "slate"],
    yaml: ["YM", "slate"],
  };
  const hit = map[ext];
  if (hit) return { label: hit[0], tone: hit[1] };
  return { label: "", tone: "slate" };
}

/**
 * Editor workspace: two panes (primary + optional split), each with its own
 * tab strip. Every open tab mounts one FilePreview, hidden while inactive, so
 * drafts survive tab switches. Tabs support pin, drag-reorder, drag-across,
 * a context menu and the full close family.
 */
export function EditorPanel({
  editor,
  update,
  reloadKey,
  onQuickOpen,
  onMutated,
  onCloseEditor,
  onDirtyPathsChange,
  views,
}: EditorPanelProps) {
  const [dirty, setDirty] = useState<Record<string, boolean>>({});
  const [menu, setMenu] = useState<TabMenu | null>(null);
  const [dragPath, setDragPath] = useState<string | null>(null);
  const [dropAt, setDropAt] = useState<{ path: string | null; pane: "primary" | "split"; edge: "before" | "after" } | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const flashTimer = useRef<number | null>(null);
  const rootRef = useRef<HTMLElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const { tabs, active, splitActive, split } = editor;
  const primaryTabs = useMemo(() => tabs.filter((t) => t.pane === "primary"), [tabs]);
  const splitTabs = useMemo(() => tabs.filter((t) => t.pane === "split"), [tabs]);
  const dirtyPaths = useMemo(() => Object.keys(dirty).filter((p) => dirty[p] && tabs.some((t) => t.path === p)), [dirty, tabs]);
  const dirtyCount = dirtyPaths.length;

  useEffect(() => {
    onDirtyPathsChange?.(dirtyPaths);
  }, [dirtyPaths, onDirtyPathsChange]);
  useEffect(() => () => onDirtyPathsChange?.([]), [onDirtyPathsChange]);

  /* ── dirty registry ── */
  const reportDirty = useCallback((path: string, value: boolean) => {
    setDirty((prev) => {
      if (Boolean(prev[path]) === value) return prev;
      if (value) return { ...prev, [path]: true };
      const next = { ...prev };
      delete next[path];
      return next;
    });
  }, []);

  const say = useCallback((text: string) => {
    setFlash(text);
    if (flashTimer.current !== null) window.clearTimeout(flashTimer.current);
    flashTimer.current = window.setTimeout(() => setFlash(null), 1800);
  }, []);

  useEffect(
    () => () => {
      if (flashTimer.current !== null) window.clearTimeout(flashTimer.current);
    },
    [],
  );

  /* ── tab operations ── */
  const confirmClose = useCallback(
    (paths: string[]): boolean => {
      const unsafe = paths.filter((p) => dirty[p]);
      if (unsafe.length === 0) return true;
      const names = unsafe.map(baseName);
      const label =
        names.length === 1 ? `${names[0]} has unsaved changes. Close anyway?` : `${names.length} files have unsaved changes. Close anyway?`;
      return window.confirm(label);
    },
    [dirty],
  );

  const closeOne = useCallback(
    (path: string) => {
      if (!confirmClose([path])) return;
      update((s) => closeTab(s, path));
      // Let the hidden preview unmount before dropping its dirty flag.
      setDirty((prev) => {
        if (!prev[path]) return prev;
        const next = { ...prev };
        delete next[path];
        return next;
      });
    },
    [confirmClose, update],
  );

  // App-level Ctrl+W / palette "Close active tab" routes through this panel so
  // the unsaved-changes confirmation is shared.
  useEffect(() => {
    const onCloseEvent = () => {
      if (active) closeOne(active);
    };
    window.addEventListener("solo:editor-close-tab", onCloseEvent);
    return () => window.removeEventListener("solo:editor-close-tab", onCloseEvent);
  }, [active, closeOne]);

  const doCloseOthers = useCallback(
    (path: string) => {
      const others = tabs.filter((t) => t.path !== path).map((t) => t.path);
      if (!confirmClose(others)) return;
      update((s) => closeOthers(s, path));
      setDirty((prev) => {
        const next: Record<string, boolean> = {};
        if (prev[path]) next[path] = true;
        return next;
      });
    },
    [confirmClose, tabs, update],
  );

  const doCloseAll = useCallback(() => {
    if (!confirmClose(tabs.map((t) => t.path))) return;
    update(() => closeAll());
    setDirty({});
  }, [confirmClose, tabs, update]);

  // Closing the editor pane keeps tabs for later, but unsaved drafts live in
  // the mounted previews — warn before they would be dropped.
  const requestCloseEditor = useCallback(() => {
    if (!confirmClose(dirtyPaths)) return;
    setDirty((prev) => {
      if (Object.keys(prev).length === 0) return prev;
      return {};
    });
    onCloseEditor();
  }, [confirmClose, dirtyPaths, onCloseEditor]);

  const doPin = useCallback(
    (path: string) => {
      const tab = tabs.find((t) => t.path === path);
      if (!tab) return;
      const nextPinned = !tab.pinned;
      update((s) => pinTab(s, path, nextPinned));
      say(nextPinned ? "Tab pinned" : "Tab unpinned");
    },
    [say, tabs, update],
  );

  const doMovePane = useCallback(
    (path: string) => {
      const tab = tabs.find((t) => t.path === path);
      if (!tab) return;
      if (tab.pane === "primary") {
        update((s) => reorderTabs(s, path, null, "after", "split"));
      } else {
        update((s) => reorderTabs(s, path, null, "after", "primary"));
      }
    },
    [tabs, update],
  );

  const doCopyPath = useCallback(
    (path: string) => {
      void copyText(path).then((ok) => {
        if (ok) say("Path copied");
      });
    },
    [say],
  );

  /* ── context menu ── */
  const openMenu = useCallback((e: React.MouseEvent, path: string) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ path, x: e.clientX, y: e.clientY });
  }, []);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close();
      }
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
    };
  }, [menu]);

  const menuTab = menu ? tabs.find((t) => t.path === menu.path) ?? null : null;

  /* ── keyboard inside the editor ── */
  const onKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLElement>) => {
      if (e.defaultPrevented) return;
      const mod = e.ctrlKey || e.metaKey;
      if (!mod || e.altKey) return;
      const key = e.key.toLowerCase();
      if (key === "w" && !e.shiftKey) {
        if (!active) return;
        e.preventDefault();
        e.stopPropagation();
        closeOne(active);
      } else if (e.key === "Tab" && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        update((s) => cycleTab(s, e.ctrlKey && e.altKey ? -1 : 1));
      }
    },
    [active, closeOne, update],
  );

  /* ── scroll active tab into view ── */
  useEffect(() => {
    const strip = rootRef.current?.querySelector<HTMLElement>(".ed-strip[data-pane=\"primary\"]");
    const el = strip?.querySelector<HTMLElement>(".ed-tab[data-active]");
    el?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active]);

  /* ── drag and drop ── */
  const onDragStartTab = useCallback((e: ReactDragEvent<HTMLDivElement>, path: string) => {
    setDragPath(path);
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", path);
  }, []);

  const clearDrag = useCallback(() => {
    setDragPath(null);
    setDropAt(null);
  }, []);

  const onDragOverTab = useCallback(
    (e: ReactDragEvent<HTMLDivElement>, path: string) => {
      if (!dragPath || dragPath === path) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      const r = e.currentTarget.getBoundingClientRect();
      const edge = e.clientX < r.left + r.width / 2 ? "before" : "after";
      setDropAt((cur) => (cur && cur.path === path && cur.edge === edge ? cur : { path, pane: "primary", edge }));
    },
    [dragPath],
  );

  const onDropTab = useCallback(
    (e: ReactDragEvent<HTMLDivElement>, targetPath: string) => {
      e.preventDefault();
      e.stopPropagation();
      const path = dragPath || e.dataTransfer.getData("text/plain");
      if (!path) return;
      const edge = dropAt?.path === targetPath ? dropAt.edge : "before";
      update((s) => reorderTabs(s, path, targetPath, edge));
      clearDrag();
    },
    [clearDrag, dragPath, dropAt, update],
  );

  const onPaneDragOver = useCallback(
    (e: ReactDragEvent<HTMLDivElement>, pane: "primary" | "split") => {
      if (!dragPath) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      // Let tab-level handlers win when the pointer is over a tab.
      if ((e.target as HTMLElement).closest(".ed-tab")) return;
      setDropAt((cur) => (cur && cur.path === null && cur.pane === pane ? cur : { path: null, pane, edge: "after" }));
    },
    [dragPath],
  );

  const onPaneDrop = useCallback(
    (e: ReactDragEvent<HTMLDivElement>, pane: "primary" | "split") => {
      if (!dragPath) return;
      e.preventDefault();
      if ((e.target as HTMLElement).closest(".ed-tab")) return;
      update((s) => reorderTabs(s, dragPath, null, "after", pane));
      clearDrag();
    },
    [clearDrag, dragPath, update],
  );

  const openOnActivate = useCallback(
    (tab: EditorTab) => {
      update((s) => activateTab(s, tab.path));
    },
    [update],
  );

  /* ── rendering ── */
  const renderPane = (pane: "primary" | "split") => {
    const list = pane === "primary" ? primaryTabs : splitTabs;
    const activePath = pane === "primary" ? active : splitActive;
    const emptyHere = list.length === 0;
    const dropHere = dropAt && dropAt.path === null && dropAt.pane === pane;
    return (
      <div
        className={`ed-pane ed-pane-${pane}`}
        data-pane={pane}
        data-drop={dropHere || undefined}
        onDragOver={(e) => onPaneDragOver(e, pane)}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) {
            setDropAt((cur) => (cur && cur.path === null && cur.pane === pane ? null : cur));
          }
        }}
        onDrop={(e) => onPaneDrop(e, pane)}
      >
        <div className="ed-strip" data-pane={pane} role="tablist" aria-label={pane === "primary" ? "Editor tabs" : "Split editor tabs"}>
          <div className="ed-strip-tabs">
            {list.map((tab) => {
              const isActive = tab.path === activePath;
              const isDirty = Boolean(dirty[tab.path]);
              const glyph = fileGlyph(tab.path);
              const dropEdge = dropAt && dropAt.path === tab.path ? dropAt.edge : null;
              return (
                <div
                  key={tab.path}
                  role="tab"
                  aria-selected={isActive}
                  tabIndex={isActive ? 0 : -1}
                  className="ed-tab"
                  data-active={isActive || undefined}
                  data-dirty={isDirty || undefined}
                  data-preview={tab.preview || undefined}
                  data-dragging={dragPath === tab.path || undefined}
                  data-drop={dropEdge || undefined}
                  title={`${tab.path}${tab.preview ? " · preview" : ""}${isDirty ? " · unsaved changes" : ""}`}
                  draggable
                  onDragStart={(e) => onDragStartTab(e, tab.path)}
                  onDragEnd={clearDrag}
                  onDragOver={(e) => onDragOverTab(e, tab.path)}
                  onDrop={(e) => onDropTab(e, tab.path)}
                  onMouseDown={(e) => {
                    if (e.button === 1) {
                      e.preventDefault();
                      closeOne(tab.path);
                    }
                  }}
                  onClick={() => openOnActivate(tab)}
                  onDoubleClick={() => {
                    update((s) => pinTab(s, tab.path, true));
                  }}
                  onContextMenu={(e) => openMenu(e, tab.path)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      openOnActivate(tab);
                    } else if (e.key === "Delete" && e.shiftKey) {
                      e.preventDefault();
                      closeOne(tab.path);
                    }
                  }}
                >
                  <span className={`ed-tab-glyph ed-glyph-${glyph.tone}`} aria-hidden>
                    {glyph.label || <IconFile size={12} />}
                  </span>
                  <span className="ed-tab-name">{baseName(tab.path)}</span>
                  {tab.pinned && (
                    <span className="ed-tab-pin" title="Pinned" aria-label="Pinned">
                      <IconPin size={10} />
                    </span>
                  )}
                  <button
                    type="button"
                    className="ed-tab-close"
                    tabIndex={-1}
                    aria-label={`Close ${baseName(tab.path)}`}
                    title="Close tab (Ctrl+W)"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeOne(tab.path);
                    }}
                    onMouseDown={(e) => e.stopPropagation()}
                  >
                    {isDirty ? <span className="ed-tab-dot" aria-hidden /> : <IconX size={11} />}
                  </button>
                </div>
              );
            })}
          </div>
          <div className="ed-strip-tools">
            {pane === "primary" && (
              <>
                {dirtyCount > 0 && (
                  <span className="ed-dirty-count" title={`${dirtyCount} unsaved ${dirtyCount === 1 ? "file" : "files"}`}>
                    {dirtyCount} unsaved
                  </span>
                )}
                <button type="button" className="ed-tool-btn" onClick={() => update((s) => cycleTab(s, -1))} disabled={primaryTabs.length < 2} title="Previous tab (Ctrl+Shift+Tab)" aria-label="Previous tab">
                  <IconChevronLeft size={13} />
                </button>
                <button type="button" className="ed-tool-btn" onClick={() => update((s) => cycleTab(s, 1))} disabled={primaryTabs.length < 2} title="Next tab (Ctrl+Tab)" aria-label="Next tab">
                  <IconChevronRight size={13} />
                </button>
                <button type="button" className="ed-tool-btn" onClick={onQuickOpen} title="Quick open a file (Ctrl+P)" aria-label="Quick open a file">
                  <IconSearch size={13} />
                </button>
                <button
                  type="button"
                  className="ed-tool-btn"
                  data-on={split || undefined}
                  aria-pressed={split}
                  onClick={() => update((s) => toggleSplit(s))}
                  disabled={tabs.length === 0}
                  title={split ? "Close split view" : "Split editor to the right"}
                  aria-label={split ? "Close split view" : "Split editor to the right"}
                >
                  <IconSplit size={13} />
                </button>
              </>
            )}
            <button type="button" className="ed-tool-btn" onClick={requestCloseEditor} title="Close editor" aria-label="Close editor">
              <IconX size={13} />
            </button>
          </div>
        </div>

        <div className="ed-content" data-empty={emptyHere || undefined}>
          {list.map((tab) => (
            <div className="ed-doc" key={tab.path} hidden={tab.path !== activePath} data-doc={tab.path}>
              <FilePreview
                path={tab.path}
                reloadKey={reloadKey}
                initialView={views?.[tab.path] ?? "file"}
                onMutated={onMutated}
                onDirtyChange={(d) => reportDirty(tab.path, d)}
                onEditStart={() => update((s) => makePermanent(s, tab.path))}
              />
            </div>
          ))}
          {emptyHere &&
            (pane === "primary" ? (
              <div className="ed-empty">
                <span className="ed-empty-glyph" aria-hidden>
                  <IconFile size={22} />
                </span>
                <span className="ed-empty-title">No file open</span>
                <span className="ed-empty-text">
                  Pick a file in the workbench, or press <kbd>Ctrl</kbd> <kbd>P</kbd> to jump straight to one.
                </span>
                <div className="ed-empty-actions">
                  <button type="button" className="ed-empty-btn ed-empty-primary" onClick={onQuickOpen}>
                    <IconSearch size={13} /> Quick open
                  </button>
                </div>
              </div>
            ) : (
              <div className="ed-empty ed-empty-split">
                <span className="ed-empty-title">Drop a tab here</span>
                <span className="ed-empty-text">Drag any tab into this pane to compare two files side by side.</span>
              </div>
            ))}
        </div>
      </div>
    );
  };

  return (
    <section className="editor-panel" aria-label="Editor" ref={rootRef} onKeyDown={onKeyDown}>
      <div className="ed-panes" data-split={split || undefined}>
        {renderPane("primary")}
        {split && renderPane("split")}
      </div>
      {flash && (
        <div className="ed-flash" role="status">
          {flash}
        </div>
      )}
      {menu && menuTab && (
        <div
          className="ed-menu"
          role="menu"
          ref={menuRef}
          style={{
            left: Math.min(menu.x, window.innerWidth - 230),
            top: Math.min(menu.y, window.innerHeight - 300),
          }}
        >
          {menuTab.pane === "primary" ? (
            <button
              type="button"
              role="menuitem"
              className="ed-menu-item"
              onClick={() => {
                doPin(menuTab.path);
                setMenu(null);
              }}
            >
              <span>{menuTab.pinned ? "Unpin tab" : "Pin tab"}</span>
              <span className="ed-menu-hint">keeps it open</span>
            </button>
          ) : null}
          <button
            type="button"
            role="menuitem"
            className="ed-menu-item"
            onClick={() => {
              closeOne(menuTab.path);
              setMenu(null);
            }}
          >
            <span>Close</span>
            <kbd>Ctrl W</kbd>
          </button>
          <button
            type="button"
            role="menuitem"
            className="ed-menu-item"
            onClick={() => {
              doCloseOthers(menuTab.path);
              setMenu(null);
            }}
          >
            <span>Close others</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="ed-menu-item"
            onClick={() => {
              doCloseAll();
              setMenu(null);
            }}
          >
            <span>Close all</span>
          </button>
          <div className="ed-menu-sep" />
          <button
            type="button"
            role="menuitem"
            className="ed-menu-item"
            onClick={() => {
              doMovePane(menuTab.path);
              setMenu(null);
            }}
          >
            <span>{menuTab.pane === "primary" ? "Move to split pane" : "Move to main pane"}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="ed-menu-item"
            onClick={() => {
              doCopyPath(menuTab.path);
              setMenu(null);
            }}
          >
            <span>Copy relative path</span>
          </button>
          <div className="ed-menu-sep" />
          <div className="ed-menu-foot" title={menuTab.path}>
            {dirName(menuTab.path) || "./"}
          </div>
        </div>
      )}
    </section>
  );
}
