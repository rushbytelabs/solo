import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FsEntry, FsSearchResponse } from "../../../shared/protocol";
import {
  baseNameOf,
  downloadWorkspaceFile,
  fileToBase64,
  formatBytes,
  formatModified,
  fs,
  joinRel,
  useFsList,
} from "../lib/fs";
import { canOpenFolder, canPickFolder, closeWorkspaceFolder, openWorkspaceFolder, pickWorkspaceFolder } from "../lib/desktop";
import {
  IconCheck,
  IconChevronRight,
  IconDownload,
  IconFile,
  IconFilePlus,
  IconFolder,
  IconFolderClose,
  IconFolderOpen,
  IconFolderPlus,
  IconImage,
  IconPencil,
  IconRefresh,
  IconSearch,
  IconTrash,
  IconUpload,
  IconX,
} from "./icons";

interface FilesBrowserProps {
  /** Workspace root directory; changing it resets navigation (project switch). */
  directory: string;
  /** Changes whenever the workspace state refreshes (agent edits, mutation). */
  refreshKey: number;
  /** Currently previewed file (highlighted in the list). */
  selected: string | null;
  onOpenFile: (path: string) => void;
  onClosePreview: () => void;
  /** Called after any successful filesystem mutation so the tree/preview refresh. */
  onMutated: () => void;
  /** Start in the content-search view. */
  initialMode?: "files" | "search";
  /** External request to navigate to a folder (command palette "Reveal in Files"). */
  jumpTo?: { path: string; nonce: number } | null;
  /** Desktop: reveal a folder (relative to the workspace root) in Explorer. */
  onOpenFolder?: (rel: string) => Promise<{ ok: boolean; error?: string }>;
  /** Desktop: native folder picker — switch the workspace to a folder from the PC. */
  onPickFolder?: () => void | Promise<unknown>;
  /** Close the active folder (returns to the no-folder screen; folder stays in recents). */
  onCloseFolder?: () => void | Promise<unknown>;
}

type ActionState =
  | { kind: "file"; dir: string }
  | { kind: "folder"; dir: string }
  | { kind: "rename"; target: FsEntry }
  | { kind: "delete"; target: FsEntry }
  | null;

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i;

function EntryIcon({ entry, size = 14 }: { entry: FsEntry; size?: number }) {
  if (entry.dir) return <IconFolder size={size} />;
  if (IMAGE_EXT.test(entry.name)) return <IconImage size={size} />;
  return <IconFile size={size} />;
}

export const FilesBrowser = memo(function FilesBrowser({
  directory,
  refreshKey,
  selected,
  onOpenFile,
  onClosePreview,
  onMutated,
  initialMode = "files",
  jumpTo = null,
  onOpenFolder,
  onPickFolder,
  onCloseFolder,
}: FilesBrowserProps) {
  const openFolder = onOpenFolder ?? openWorkspaceFolder;
  const canOpen = canOpenFolder();
  const canPick = canPickFolder();
  const pickFolder = onPickFolder ?? (() => pickWorkspaceFolder(directory));
  const closeFolder = onCloseFolder ?? closeWorkspaceFolder;
  const canClose = Boolean(onCloseFolder) || canPick;
  const [mode, setMode] = useState<"files" | "search">(initialMode);
  const [cwd, setCwd] = useState("");
  const [jump, setJump] = useState("");
  const [jumpFocus, setJumpFocus] = useState(false);
  const [nonce, setNonce] = useState(0);
  const [action, setAction] = useState<ActionState>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  // Search state
  const [query, setQuery] = useState("");
  const [regex, setRegex] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [searching, setSearching] = useState(false);
  const [searchRes, setSearchRes] = useState<FsSearchResponse | null>(null);
  const [searchErr, setSearchErr] = useState<string | null>(null);

  const uploadRef = useRef<HTMLInputElement>(null);
  const actionInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const noticeTimer = useRef<number | null>(null);

  const list = useFsList(cwd, `${refreshKey}:${nonce}`);

  // Reset navigation if the workspace directory changes (project switch).
  useEffect(() => {
    setCwd("");
    setAction(null);
    setSearchRes(null);
    setNotice(null);
  }, [directory]);

  // External navigation request (command palette → reveal in Files).
  useEffect(() => {
    if (!jumpTo) return;
    setMode("files");
    setCwd(jumpTo.path);
    setJump("");
    setAction(null);
    setNonce((n) => n + 1);
  }, [jumpTo]);

  useEffect(
    () => () => {
      if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    },
    [],
  );

  const flash = useCallback((tone: "ok" | "error", text: string) => {
    setNotice({ tone, text });
    if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(null), 5000);
  }, []);

  const refreshAll = useCallback(() => {
    setNonce((n) => n + 1);
    onMutated();
  }, [onMutated]);

  // Focus the action input when an inline form opens.
  useEffect(() => {
    if (action && action.kind !== "delete") {
      const t = window.setTimeout(() => {
        actionInputRef.current?.focus();
        actionInputRef.current?.select();
      }, 20);
      return () => window.clearTimeout(t);
    }
  }, [action]);

  // Esc cancels the open action form.
  useEffect(() => {
    if (!action) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setAction(null);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [action]);

  const openAction = useCallback(
    (next: ActionState) => {
      setAction(next);
      if (!next) {
        setDraft("");
        return;
      }
      if (next.kind === "file" || next.kind === "folder") setDraft("");
      else if (next.kind === "rename") setDraft(baseNameOf(next.target.path));
      else setDraft("");
    },
    [],
  );

  const entries = list.data?.entries ?? [];
  const shown = useMemo(() => {
    const j = jump.trim().toLowerCase();
    if (!j) return entries;
    return entries.filter((e) => e.name.toLowerCase().includes(j));
  }, [entries, jump]);

  const submitAction = useCallback(async () => {
    if (!action || busy) return;
    const name = draft.trim().replace(/[\\/]+/g, "").trim();
    setBusy(true);
    try {
      if (action.kind === "delete") {
        const target = action.target;
        const res = await fs.remove(target.path);
        if (!res.ok) {
          flash("error", res.error);
          return;
        }
        if (selected && (selected === target.path || selected.startsWith(`${target.path}/`))) onClosePreview();
        flash("ok", `Deleted ${target.name}`);
        openAction(null);
        refreshAll();
        return;
      }
      if (!name) {
        flash("error", action.kind === "rename" ? "A name is required" : action.kind === "file" ? "A file name is required" : "A folder name is required");
        return;
      }
      if (name === "." || name === "..") {
        flash("error", "That name is not allowed");
        return;
      }
      if (action.kind === "file") {
        const path = joinRel(action.dir, name);
        const res = await fs.write(path, "", { createOnly: true });
        if (!res.ok) {
          flash("error", res.error);
          return;
        }
        flash("ok", `Created ${name}`);
        openAction(null);
        refreshAll();
        onOpenFile(path);
        return;
      }
      if (action.kind === "folder") {
        const path = joinRel(action.dir, name);
        const res = await fs.mkdir(path);
        if (!res.ok) {
          flash("error", res.error);
          return;
        }
        flash("ok", `Created folder ${name}`);
        openAction(null);
        refreshAll();
        return;
      }
      // rename
      const target = action.target;
      const parent = target.path.includes("/") ? target.path.slice(0, target.path.lastIndexOf("/")) : "";
      if (name === baseNameOf(target.path)) {
        openAction(null);
        return;
      }
      const to = joinRel(parent, name);
      const res = await fs.rename(target.path, to);
      if (!res.ok) {
        flash("error", res.error);
        return;
      }
      if (selected && (selected === target.path || selected.startsWith(`${target.path}/`))) {
        const mapped = to + selected.slice(target.path.length);
        onOpenFile(mapped);
      }
      flash("ok", `Renamed to ${to}`);
      openAction(null);
      refreshAll();
    } finally {
      setBusy(false);
    }
  }, [action, busy, draft, flash, onClosePreview, onOpenFile, openAction, refreshAll, selected]);

  const onUploadPicked = useCallback(
    async (files: FileList | null) => {
      if (!files || files.length === 0) return;
      setBusy(true);
      const uploaded: string[] = [];
      let firstError: string | null = null;
      try {
        for (const file of Array.from(files)) {
          if (file.size > 10 * 1024 * 1024) {
            firstError = firstError ?? `${file.name} is larger than 10 MB`;
            continue;
          }
          const b64 = await fileToBase64(file);
          const res = await fs.upload(joinRel(cwd, file.name), b64);
          if (res.ok) uploaded.push(file.name);
          else firstError = firstError ?? (res.status === 409 ? `${file.name} already exists` : res.error);
        }
      } catch {
        firstError = firstError ?? "Could not read the selected file";
      } finally {
        setBusy(false);
        if (uploadRef.current) uploadRef.current.value = "";
      }
      if (uploaded.length > 0) {
        flash("ok", `Uploaded ${uploaded.length === 1 ? uploaded[0] : `${uploaded.length} files`}`);
        refreshAll();
      }
      if (firstError) flash("error", firstError);
    },
    [cwd, flash, refreshAll],
  );

  const runSearch = useCallback(async () => {
    const q = query.trim();
    if (!q) {
      searchInputRef.current?.focus();
      return;
    }
    setSearching(true);
    setSearchErr(null);
    const res = await fs.search(q, regex, caseSensitive);
    setSearching(false);
    if (res.ok) setSearchRes(res.data);
    else {
      setSearchRes(null);
      setSearchErr(res.error);
    }
  }, [caseSensitive, query, regex]);

  const openSearchHit = useCallback(
    (path: string) => {
      onOpenFile(path);
    },
    [onOpenFile],
  );

  const crumbs = useMemo(() => {
    if (!cwd) return [] as Array<{ label: string; path: string }>;
    const parts = cwd.split("/");
    return parts.map((label, i) => ({ label, path: parts.slice(0, i + 1).join("/") }));
  }, [cwd]);

  const download = useCallback(
    async (entry: FsEntry) => {
      const res = await downloadWorkspaceFile(entry.path);
      if (res.ok) flash("ok", `Downloaded ${entry.name}`);
      else flash("error", res.error);
    },
    [flash],
  );

  // ── action form (inline panel, also used for delete confirm) ──
  const actionPanel = action ? (
    <form
      className="fb-action"
      onSubmit={(e) => {
        e.preventDefault();
        void submitAction();
      }}
    >
      {action.kind === "delete" ? (
        <span className="fb-action-label">
          Delete <strong>{action.target.name}</strong>
          {action.target.dir ? " and everything inside it" : ""}? This cannot be undone.
        </span>
      ) : (
        <>
          <span className="fb-action-label">
            {action.kind === "file" ? "New file" : action.kind === "folder" ? "New folder" : "Rename"}
          </span>
          <input
            ref={actionInputRef}
            className="fb-action-input"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={action.kind === "folder" ? "Folder name" : action.kind === "file" ? "app.ts" : "New name"}
            aria-label={
              action.kind === "file" ? "New file name" : action.kind === "folder" ? "New folder name" : "New name"
            }
            spellCheck={false}
            autoComplete="off"
            maxLength={160}
            disabled={busy}
          />
        </>
      )}
      <button
        type="submit"
        className={action.kind === "delete" ? "fb-btn fb-btn-danger" : "fb-btn fb-btn-primary"}
        disabled={busy || (action.kind !== "delete" && !draft.trim())}
      >
        {busy ? "Working…" : action.kind === "delete" ? "Delete" : action.kind === "rename" ? "Rename" : "Create"}
      </button>
      <button type="button" className="fb-btn" onClick={() => openAction(null)} disabled={busy}>
        Cancel
      </button>
    </form>
  ) : null;

  return (
    <div className="fb-body">
      <div className="fb-toolbar">
        <button
          type="button"
          className="fb-tool"
          onClick={() => openAction({ kind: "file", dir: cwd })}
          title="Create a new file in this folder"
        >
          <IconFilePlus size={13} />
          File
        </button>
        <button
          type="button"
          className="fb-tool"
          onClick={() => openAction({ kind: "folder", dir: cwd })}
          title="Create a new folder here"
        >
          <IconFolderPlus size={13} />
          Folder
        </button>
        <button
          type="button"
          className="fb-tool"
          onClick={() => uploadRef.current?.click()}
          disabled={busy}
          title="Upload files from this computer (max 10 MB each)"
        >
          <IconUpload size={13} />
          Upload
        </button>
        {canPick && (
          <button
            type="button"
            className="fb-tool"
            onClick={() => void pickFolder()}
            disabled={busy}
            title="Choose a folder from your PC and open it as the workspace"
          >
            <IconFolderOpen size={13} />
            Open folder…
          </button>
        )}
        {canClose && (
          <button
            type="button"
            className="fb-tool"
            onClick={() => void closeFolder()}
            disabled={busy}
            title="Close this folder — it stays in your recent folders"
          >
            <IconFolderClose size={13} />
            Close folder
          </button>
        )}
        {canOpen && (
          <button
            type="button"
            className="fb-tool"
            onClick={() => void openFolder(cwd)}
            disabled={busy}
            title={cwd ? `Reveal "${baseNameOf(cwd)}" in File Explorer` : "Reveal the workspace folder in File Explorer"}
          >
            <IconFolder size={13} />
            Reveal
          </button>
        )}
        <span className="fb-tool-spacer" />
        <span className="fb-mode" role="group" aria-label="Files view">
          <button
            type="button"
            className="fb-mode-btn"
            data-active={mode === "files" || undefined}
            aria-pressed={mode === "files"}
            aria-label="Browse files"
            onClick={() => {
              setMode("files");
              setAction(null);
            }}
            title="Browse files and folders"
          >
            <IconFolder size={13} />
          </button>
          <button
            type="button"
            className="fb-mode-btn"
            data-active={mode === "search" || undefined}
            aria-pressed={mode === "search"}
            aria-label="Find in files"
            onClick={() => {
              setMode("search");
              setAction(null);
            }}
            title="Find text inside workspace files"
          >
            <IconSearch size={13} />
          </button>
        </span>
        <button
          type="button"
          className="fb-tool fb-tool-icon"
          onClick={() => {
            setNonce((n) => n + 1);
            onMutated();
          }}
          title="Refresh folder"
          aria-label="Refresh folder"
        >
          <IconRefresh size={13} />
        </button>
        <input
          ref={uploadRef}
          type="file"
          multiple
          className="fb-upload-input"
          onChange={(e) => void onUploadPicked(e.target.files)}
          tabIndex={-1}
          aria-hidden
        />
      </div>

      {mode === "files" ? (
        <div className="fb-crumbs" aria-label="Current folder">
          <button
            type="button"
            className="fb-crumb"
            data-current={(cwd === "" && !jumpFocus && !jump) || undefined}
            onClick={() => {
              setCwd("");
              setJump("");
            }}
            title="Workspace root"
          >
            workspace
          </button>
          {crumbs.map((c, i) => (
            <span key={c.path} className="fb-crumb-seg">
              <IconChevronRight size={10} />
              <button
                type="button"
                className="fb-crumb"
                data-current={(i === crumbs.length - 1 && !jumpFocus && !jump) || undefined}
                onClick={() => {
                  setCwd(c.path);
                  setJump("");
                }}
              >
                {c.label}
              </button>
            </span>
          ))}
          <input
            className="fb-jump"
            value={jump}
            onChange={(e) => setJump(e.target.value)}
            onFocus={() => setJumpFocus(true)}
            onBlur={() => setJumpFocus(false)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                setJump("");
                (e.target as HTMLInputElement).blur();
              }
            }}
            placeholder="Filter…"
            aria-label="Filter this folder"
            spellCheck={false}
            autoComplete="off"
          />
        </div>
      ) : (
        <form
          className="fb-searchbar"
          onSubmit={(e) => {
            e.preventDefault();
            void runSearch();
          }}
        >
          <div className="fb-search-row">
            <div className="fb-search-input">
              <IconSearch size={12} />
              <input
                ref={searchInputRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search inside files…"
                aria-label="Search inside files"
                spellCheck={false}
                autoComplete="off"
                autoFocus
              />
              {query && (
                <button
                  type="button"
                  className="fb-search-clear"
                  onClick={() => {
                    setQuery("");
                    setSearchRes(null);
                    searchInputRef.current?.focus();
                  }}
                  aria-label="Clear search"
                >
                  <IconX size={11} />
                </button>
              )}
            </div>
            <button type="submit" className="fb-btn fb-btn-primary" disabled={searching || !query.trim()}>
              {searching ? "…" : "Search"}
            </button>
          </div>
          <div className="fb-search-opts">
            <label className="fb-check">
              <input type="checkbox" checked={caseSensitive} onChange={(e) => setCaseSensitive(e.target.checked)} />
              Match case
            </label>
            <label className="fb-check">
              <input type="checkbox" checked={regex} onChange={(e) => setRegex(e.target.checked)} />
              Regex
            </label>
            <span className="fb-search-scope" title="Searches text files in the workspace, skipping .git, node_modules and .solo">
              workspace-wide
            </span>
          </div>
        </form>
      )}

      {actionPanel}

      {notice && (
        <div className="fb-notice" data-tone={notice.tone} role="status">
          <span>{notice.text}</span>
          <button type="button" className="fb-notice-x" onClick={() => setNotice(null)} aria-label="Dismiss message">
            <IconX size={11} />
          </button>
        </div>
      )}

      {mode === "files" ? (
        <div className="fb-scroll">
          {list.loading && !list.data ? (
            <div className="fb-state">Loading folder…</div>
          ) : list.error ? (
            <div className="fb-state fb-state-error">
              <span>{list.error}</span>
              <button type="button" className="fb-btn" onClick={list.reload}>
                Retry
              </button>
            </div>
          ) : shown.length === 0 ? (
            <div className="fb-state">
              {jump.trim()
                ? `No matches for “${jump.trim()}”`
                : cwd
                  ? "This folder is empty."
                  : "This workspace is empty."}
            </div>
          ) : (
            <ul className="fb-list">
              {shown.map((entry) => {
                const active = !entry.dir && selected === entry.path;
                return (
                  <li
                    key={entry.path}
                    className="fb-row"
                    data-dir={entry.dir || undefined}
                    data-active={active || undefined}
                  >
                    <button
                      type="button"
                      className="fb-row-main"
                      onClick={() => {
                        setAction(null);
                        if (entry.dir) {
                          setCwd(entry.path);
                          setJump("");
                        } else {
                          onOpenFile(entry.path);
                        }
                      }}
                      title={entry.dir ? `Open folder ${entry.name}` : `Preview ${entry.path}`}
                    >
                      <span className="fb-row-icon" aria-hidden>
                        <EntryIcon entry={entry} />
                      </span>
                      <span className="fb-row-name">{entry.name}</span>
                      <span className="fb-row-meta">
                        {entry.dir ? "folder" : formatBytes(entry.size ?? 0)}
                        {!entry.dir && entry.mtime ? ` · ${formatModified(entry.mtime)}` : ""}
                      </span>
                    </button>
                    <span className="fb-row-actions">
                      {!entry.dir && (
                        <button
                          type="button"
                          className="fb-row-btn"
                          onClick={() => void download(entry)}
                          title={`Download ${entry.name}`}
                          aria-label={`Download ${entry.name}`}
                        >
                          <IconDownload size={12} />
                        </button>
                      )}
                      <button
                        type="button"
                        className="fb-row-btn"
                        onClick={() => openAction({ kind: "rename", target: entry })}
                        title={`Rename ${entry.name}`}
                        aria-label={`Rename ${entry.name}`}
                      >
                        <IconPencil size={12} />
                      </button>
                      <button
                        type="button"
                        className="fb-row-btn fb-row-btn-danger"
                        onClick={() => openAction({ kind: "delete", target: entry })}
                        title={`Delete ${entry.name}`}
                        aria-label={`Delete ${entry.name}`}
                      >
                        <IconTrash size={12} />
                      </button>
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
          {list.data?.truncated && (
            <div className="fb-foot-note">Showing the first {list.data.entries.length.toLocaleString()} entries.</div>
          )}
        </div>
      ) : (
        <div className="fb-scroll">
          {searchErr ? (
            <div className="fb-state fb-state-error">{searchErr}</div>
          ) : !searchRes ? (
            <div className="fb-state">
              Type a word or expression and press Search. Results show the file, line and a preview.
            </div>
          ) : searchRes.hits.length === 0 ? (
            <div className="fb-state">
              No matches for “{searchRes.query}” in {searchRes.files.toLocaleString()} files.
            </div>
          ) : (
            <>
              <div className="fb-search-summary">
                <IconCheck size={11} />
                {searchRes.hits.length} {searchRes.hits.length === 1 ? "match" : "matches"} in {searchRes.files.toLocaleString()}{" "}
                {searchRes.files === 1 ? "file" : "files"}
                {searchRes.truncated ? " · capped" : ""}
              </div>
              <ul className="fb-hits">
                {searchRes.hits.map((hit) => (
                  <li key={`${hit.path}:${hit.line}:${hit.column}`}>
                    <button
                      type="button"
                      className="fb-hit"
                      onClick={() => openSearchHit(hit.path)}
                      title={`Open ${hit.path} at line ${hit.line}`}
                    >
                      <span className="fb-hit-head">
                        <span className="fb-hit-path">{hit.path}</span>
                        <span className="fb-hit-pos">
                          {hit.line}:{hit.column}
                        </span>
                      </span>
                      <code className="fb-hit-text">{hit.preview}</code>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </div>
  );
});
