import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { copyText, splitPatch } from "../lib/format";
import { downloadWorkspaceFile, formatBytes, fs } from "../lib/fs";
import { langFromPath, tokenizeLine } from "../lib/highlight";
import { useWorkspaceFile } from "../lib/useWorkspace";
import {
  IconArrowLeft,
  IconCheck,
  IconCopy,
  IconDownload,
  IconEye,
  IconFile,
  IconPencil,
  IconSave,
  IconX,
} from "./icons";

const CODE_LINE_LIMIT = 1500;
const DIFF_LINE_LIMIT = 400;
const EDITOR_TAB = "  ";

export interface FilePreviewProps {
  path: string;
  /** Bump to re-fetch the file (disk mutations, conflict reload). */
  reloadKey?: number;
  /** Standalone (workbench preview): show a back button that clears the preview. */
  onBack?: () => void;
  /** Called after a save / external reload so workspace data refreshes. */
  onMutated?: () => void;
  /** Shown in the workbench preview: promotes the file into the editor pane. */
  onOpenInEditor?: () => void;
  /** Notifies the host when the unsaved state changes (tab dot). */
  onDirtyChange?: (dirty: boolean) => void;
  /** Editing started — hosts use this to pin a preview tab. */
  onEditStart?: () => void;
  /** Initial view for standalone previews ("diff" opens on the diff). */
  initialView?: "file" | "diff";
}

const STATUS_LABEL: Record<string, string> = { added: "Added", modified: "Modified", deleted: "Deleted" };

/**
 * One file's preview + inline editor.
 *
 * Mounted once per open tab (hidden while inactive) so switching tabs keeps
 * the draft, edit mode and conflict banner. Text saves send the mtime captured
 * at load so a stale write comes back as a 409 conflict instead of clobbering.
 */
export const FilePreview = memo(function FilePreview({
  path,
  reloadKey = 0,
  onBack,
  onMutated,
  onOpenInEditor,
  onDirtyChange,
  onEditStart,
  initialView = "file",
}: FilePreviewProps) {
  const { file, error, loading } = useWorkspaceFile(path, reloadKey);
  const rootRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const copyTimer = useRef<number | null>(null);
  const savedTimer = useRef<number | null>(null);
  const [copied, setCopied] = useState(false);
  const [showDiff, setShowDiff] = useState(initialView === "diff");
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [base, setBase] = useState<{ text: string; mtime: number | undefined; eol: "\n" | "\r\n" } | null>(null);
  const [saving, setSaving] = useState(false);
  const [banner, setBanner] = useState<{ text: string; conflict?: boolean } | null>(null);
  const [savedFlash, setSavedFlash] = useState(false);

  useEffect(
    () => () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
      if (savedTimer.current !== null) window.clearTimeout(savedTimer.current);
    },
    [],
  );

  const current = file && file.path === path ? file : null;
  const staleError = error && error.path === path ? error : null;
  const diff = current?.diff ?? null;
  const lang = useMemo(() => langFromPath(path), [path]);
  const lines = useMemo(() => {
    if (!current || current.binary || current.content === "") return [];
    const arr = current.content.replace(/\r\n?/g, "\n").split("\n");
    if (arr.length > 1 && arr[arr.length - 1] === "") arr.pop();
    return arr;
  }, [current]);
  const tokens = useMemo(() => lines.slice(0, CODE_LINE_LIMIT).map((line) => tokenizeLine(line, lang)), [lines, lang]);
  const patchLines = useMemo(() => (current?.diff?.patch ? splitPatch(current.diff.patch) : []), [current?.diff?.patch]);

  const deleted = diff?.status === "deleted" && current !== null && current.content === "";
  const editable = current !== null && !current.binary && !current.truncated && !deleted;
  const dirty = editing && base !== null && draft !== base.text;
  const externalChanged =
    editing && base !== null && current !== null && !current.binary && current.mtime !== base.mtime && current.content !== base.text;

  // Report dirty state to the tab strip.
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  // Warn before closing the window with unsaved edits.
  useEffect(() => {
    if (!dirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty]);

  // A file removed under our feet ends the edit session.
  useEffect(() => {
    if (staleError && staleError.status === 404 && editing) {
      setEditing(false);
      setBase(null);
      setDraft("");
    }
  }, [staleError, editing]);

  // Focus the editor when edit mode opens.
  useEffect(() => {
    if (!editing) return;
    const t = window.setTimeout(() => {
      const el = editorRef.current;
      if (!el) return;
      el.focus();
      el.scrollTop = 0;
    }, 20);
    return () => window.clearTimeout(t);
  }, [editing]);

  const copy = useCallback(async () => {
    if (!current || current.binary) return;
    if (!(await copyText(current.content))) return;
    setCopied(true);
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopied(false), 1400);
  }, [current]);

  const download = useCallback(async () => {
    const res = await downloadWorkspaceFile(path);
    if (!res.ok) setBanner({ text: res.error });
  }, [path]);

  const startEdit = useCallback(() => {
    if (!current || current.binary || current.truncated || deleted) return;
    const eol: "\n" | "\r\n" = current.content.includes("\r\n") ? "\r\n" : "\n";
    const text = current.content.replace(/\r\n?/g, "\n");
    setBase({ text, mtime: current.mtime, eol });
    setDraft(text);
    setBanner(null);
    setSavedFlash(false);
    setEditing(true);
    onEditStart?.();
  }, [current, deleted, onEditStart]);

  const cancelEdit = useCallback(() => {
    if (dirty && !window.confirm("Discard unsaved changes to this file?")) return;
    setEditing(false);
    setBase(null);
    setDraft("");
    setBanner(null);
    rootRef.current?.focus();
  }, [dirty]);

  const reloadFromDisk = useCallback(() => {
    if (dirty && !window.confirm("Reload from disk and discard your changes?")) return;
    setEditing(false);
    setBase(null);
    setDraft("");
    setBanner(null);
    onMutated?.();
  }, [dirty, onMutated]);

  const save = useCallback(async () => {
    if (!editing || !base || saving) return;
    setSaving(true);
    setBanner(null);
    const payload = base.eol === "\r\n" ? draft.replace(/\n/g, "\r\n") : draft;
    const res = await fs.write(path, payload, { expectedMtime: base.mtime });
    setSaving(false);
    if (res.ok) {
      setEditing(false);
      setBase(null);
      setDraft("");
      setSavedFlash(true);
      if (savedTimer.current !== null) window.clearTimeout(savedTimer.current);
      savedTimer.current = window.setTimeout(() => setSavedFlash(false), 2200);
      onMutated?.();
      return;
    }
    if (res.conflict) {
      setBanner({
        text: "This file changed on disk since you opened it. Reload it before saving again.",
        conflict: true,
      });
      return;
    }
    setBanner({ text: res.error });
  }, [base, draft, editing, onMutated, path, saving]);

  const onEditorKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        e.stopPropagation();
        void save();
        return;
      }
      if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        const el = e.currentTarget;
        const start = el.selectionStart;
        const end = el.selectionEnd;
        const next = draft.slice(0, start) + EDITOR_TAB + draft.slice(end);
        setDraft(next);
        window.requestAnimationFrame(() => {
          const caret = start + EDITOR_TAB.length;
          el.setSelectionRange(caret, caret);
        });
      }
    },
    [draft, save],
  );

  // Escape cancels an edit; otherwise the host handles it (closes preview / tab).
  const onRootKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (editing) {
        e.preventDefault();
        e.stopPropagation();
        cancelEdit();
      }
    },
    [cancelEdit, editing],
  );

  const crumbs = path.split("/").filter(Boolean);

  let body: ReactNode;
  if (staleError && !current) {
    body = (
      <div className="ws-state" role="alert">
        <div className="ws-state-title">{staleError.status === 404 ? "File not found" : "Couldn't open this file"}</div>
        <p className="ws-state-hint">{staleError.message}</p>
        <div className="ws-state-actions">
          <button type="button" className="btn-subtle" onClick={() => onMutated?.()}>
            Retry
          </button>
          {onBack && (
            <button type="button" className="btn-subtle" onClick={onBack}>
              Close preview
            </button>
          )}
        </div>
      </div>
    );
  } else if (!current && loading) {
    body = (
      <div className="ws-state" role="status">
        <span className="spinner" aria-hidden />
        <div className="ws-state-title">Loading file…</div>
      </div>
    );
  } else if (!current) {
    body = (
      <div className="ws-state" role="status">
        <div className="ws-state-title">Loading file…</div>
      </div>
    );
  } else if (editing && base) {
    body = (
      <div className="ws-editor-wrap">
        {banner && (
          <div className="ws-edit-err" role="alert">
            <span>{banner.text}</span>
            {banner.conflict && (
              <button type="button" className="btn-subtle ws-reload-btn" onClick={reloadFromDisk}>
                Reload from disk
              </button>
            )}
          </div>
        )}
        {!banner && externalChanged && (
          <div className="ws-note">This file changed on disk while you were editing. Saving will ask you to reload.</div>
        )}
        <textarea
          ref={editorRef}
          className="ws-editor"
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            if (banner && !banner.conflict) setBanner(null);
          }}
          onKeyDown={onEditorKeyDown}
          spellCheck={false}
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          wrap="off"
          disabled={saving}
          aria-label={`Edit ${path}`}
        />
      </div>
    );
  } else if (current.binary) {
    body = (
      <div className="ws-state">
        <span className="ws-state-glyph" aria-hidden>
          <IconFile size={18} />
        </span>
        <div className="ws-state-title">Binary file</div>
        <p className="ws-state-hint">{formatBytes(current.size)} · binary files are not shown as text.</p>
        <div className="ws-state-actions">
          <button type="button" className="btn-subtle" onClick={() => void download()}>
            <IconDownload size={13} /> Download
          </button>
        </div>
      </div>
    );
  } else if (deleted) {
    body = (
      <>
        <div className="ws-note">Deleted from the working tree{diff?.patch ? " — showing the diff vs HEAD." : "."}</div>
        {patchLines.length > 0 && (
          <pre className="diff-body ws-diff-body">
            {patchLines.slice(0, DIFF_LINE_LIMIT).map((line, i) => (
              <div key={i} className="diff-line" data-kind={line.kind}>
                {line.text || " "}
              </div>
            ))}
            {patchLines.length > DIFF_LINE_LIMIT && (
              <div className="diff-line diff-more">… {patchLines.length - DIFF_LINE_LIMIT} more lines</div>
            )}
          </pre>
        )}
      </>
    );
  } else if (showDiff && patchLines.length > 0) {
    body = (
      <>
        <div className="ws-note">Unified diff against HEAD.</div>
        <pre className="diff-body ws-diff-body" tabIndex={0} aria-label={`Diff of ${path}`}>
          {patchLines.slice(0, DIFF_LINE_LIMIT).map((line, i) => (
            <div key={i} className="diff-line" data-kind={line.kind}>
              {line.text || " "}
            </div>
          ))}
          {patchLines.length > DIFF_LINE_LIMIT && (
            <div className="diff-line diff-more">… {patchLines.length - DIFF_LINE_LIMIT} more lines</div>
          )}
        </pre>
      </>
    );
  } else if (lines.length === 0) {
    body = (
      <div className="ws-state">
        <div className="ws-state-title">Empty file</div>
        <p className="ws-state-hint">{editable ? "Nothing here yet — start writing." : "Nothing to preview."}</p>
        {editable && (
          <div className="ws-state-actions">
            <button type="button" className="btn-subtle" onClick={startEdit}>
              <IconPencil size={13} /> Start writing
            </button>
          </div>
        )}
      </div>
    );
  } else {
    body = (
      <>
        {current.truncated && <div className="ws-note">Large file — showing only the first 512 KB.</div>}
        <pre className="ws-code" tabIndex={0} aria-label={`Contents of ${path}`}>
          {tokens.map((toks, i) => (
            <Fragment key={i}>
              <span className="ws-line">
                {toks.length === 0
                  ? "\u200b"
                  : toks.map((t, k) =>
                      t.cls ? (
                        <span key={k} className={`tok-${t.cls}`}>
                          {t.text}
                        </span>
                      ) : (
                        <span key={k}>{t.text}</span>
                      ),
                    )}
              </span>
              {"\n"}
            </Fragment>
          ))}
        </pre>
        {lines.length > CODE_LINE_LIMIT && (
          <div className="ws-foot-note">
            Preview capped at {CODE_LINE_LIMIT.toLocaleString()} of {lines.length.toLocaleString()} lines — the editor loads the
            full file.
          </div>
        )}
      </>
    );
  }

  const canToggleDiff = !!diff && patchLines.length > 0 && !current?.binary && !deleted;
  const lineCount = editing ? draft.split("\n").length : lines.length;

  return (
    <div className="ws-preview fp" ref={rootRef} tabIndex={-1} onKeyDown={onRootKeyDown}>
      <div className="fp-head">
        <div className="fp-head-row">
          {onBack ? (
            <button type="button" className="fp-icon-btn" onClick={onBack} title="Close preview (Esc)" aria-label="Close preview">
              <IconArrowLeft size={14} />
            </button>
          ) : null}
          <nav className="fp-crumbs" aria-label="File path" title={path}>
            {crumbs.map((part, i) => (
              <Fragment key={i}>
                {i > 0 && <span className="fp-crumb-sep" aria-hidden>/</span>}
                <span className={i === crumbs.length - 1 ? "fp-crumb fp-crumb-file" : "fp-crumb"}>{part}</span>
              </Fragment>
            ))}
          </nav>
          {dirty && <span className="fp-unsaved-dot" title="Unsaved changes" aria-label="Unsaved changes" />}
          {diff && (
            <span className="ws-status fp-status" data-status={diff.status} title={STATUS_LABEL[diff.status] ?? diff.status}>
              {diff.status === "added" ? "A" : diff.status === "deleted" ? "D" : "M"}
            </span>
          )}
          <span className="fp-head-spacer" />
          {savedFlash && (
            <span className="fp-saved" role="status">
              <IconCheck size={12} /> Saved
            </span>
          )}
          {onOpenInEditor && !editing && (
            <button type="button" className="fp-tool fp-tool-accent fp-tool-editor" onClick={onOpenInEditor} title="Open in the editor pane (keeps tabs, split view and drafts)">
              <IconPencil size={13} />
              <span>Open in editor</span>
            </button>
          )}
          {editing ? (
            <>
              <button type="button" className="fp-save" onClick={() => void save()} disabled={saving || !dirty} title="Save (Ctrl+S)">
                <IconSave size={13} />
                <span>{saving ? "Saving…" : "Save"}</span>
              </button>
              <button type="button" className="fp-icon-btn" onClick={cancelEdit} disabled={saving} title="Cancel editing (Esc)" aria-label="Cancel editing">
                <IconX size={14} />
              </button>
            </>
          ) : (
            <>
              {canToggleDiff && (
                <button
                  type="button"
                  className="fp-tool"
                  data-active={showDiff || undefined}
                  onClick={() => setShowDiff((v) => !v)}
                  title={showDiff ? "Show the file contents" : "Show the unified diff against HEAD"}
                  aria-pressed={showDiff}
                >
                  <IconEye size={13} />
                  <span>{showDiff ? "Source" : "Diff"}</span>
                </button>
              )}
              <button
                type="button"
                className="fp-tool fp-tool-accent"
                onClick={startEdit}
                disabled={!editable}
                title={
                  editable
                    ? "Edit file"
                    : current?.binary
                      ? "Binary files cannot be edited as text"
                      : deleted
                        ? "Deleted files cannot be edited"
                        : "This file is too large to edit safely"
                }
              >
                <IconPencil size={13} />
                <span>Edit</span>
              </button>
              <button type="button" className="fp-icon-btn" onClick={() => void download()} title="Download file" aria-label="Download file">
                <IconDownload size={14} />
              </button>
              <button
                type="button"
                className="fp-icon-btn"
                onClick={() => void copy()}
                disabled={!current || current.binary}
                title={copied ? "Copied" : "Copy contents"}
                aria-label="Copy contents"
              >
                {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
              </button>
            </>
          )}
        </div>
        {current && !editing && (
          <div className="fp-meta">
            <span>{formatBytes(current.size)}</span>
            <span className="fp-meta-sep" aria-hidden>·</span>
            <span>{lang}</span>
            {lineCount > 0 && (
              <>
                <span className="fp-meta-sep" aria-hidden>·</span>
                <span>{lineCount.toLocaleString()} lines</span>
              </>
            )}
            {diff && (
              <>
                <span className="fp-meta-sep" aria-hidden>·</span>
                <span className="fp-meta-add">+{diff.additions}</span>
                <span className="fp-meta-del">−{diff.deletions}</span>
              </>
            )}
          </div>
        )}
        {editing && (
          <div className="fp-meta">
            <span>{lang}</span>
            <span className="fp-meta-sep" aria-hidden>·</span>
            <span>{lineCount.toLocaleString()} lines</span>
            <span className="fp-meta-sep" aria-hidden>·</span>
            <span>Tab inserts 2 spaces · Ctrl+S saves · Esc cancels</span>
          </div>
        )}
      </div>
      {!editing && banner && (
        <div className="ws-edit-err" role="alert">
          <span>{banner.text}</span>
        </div>
      )}
      <div className="ws-preview-scroll fp-scroll" data-editing={editing || undefined}>
        {body}
      </div>
    </div>
  );
});

/** Compact, read-only inline preview used in the dock's Problems tab etc. */
export function PreviewBadge({ status }: { status: string }) {
  return (
    <span className="ws-status" data-status={status}>
      {status === "added" ? "A" : status === "deleted" ? "D" : "M"}
    </span>
  );
}
