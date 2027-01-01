import { memo, useCallback, useMemo, useState } from "react";
import type { WorkspaceChange, WorkspaceTreeEntry } from "../../../shared/protocol";
import type { WorkspaceTreeHandle } from "../lib/useWorkspace";
import {
  IconChevronDown,
  IconChevronRight,
  IconFile,
  IconFolder,
  IconFolderOpen,
  IconRefresh,
  IconSearch,
  IconX,
} from "./icons";

interface ChangesPaneProps {
  tree: WorkspaceTreeHandle;
  changes: WorkspaceChange[];
  /** Path currently open in the editor's primary pane. */
  selected: string | null;
  onOpenFile: (path: string, view?: "file" | "diff") => void;
}

interface DirNode {
  name: string;
  path: string;
  dirs: Map<string, DirNode>;
  files: WorkspaceTreeEntry[];
}

function buildTree(entries: WorkspaceTreeEntry[]): DirNode {
  const root: DirNode = { name: "", path: "", dirs: new Map(), files: [] };
  for (const entry of entries) {
    const parts = entry.path.split("/");
    let dir = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      const p = dir.path ? `${dir.path}/${seg}` : seg;
      let next = dir.dirs.get(seg);
      if (!next) {
        next = { name: seg, path: p, dirs: new Map(), files: [] };
        dir.dirs.set(seg, next);
      }
      dir = next;
    }
    dir.files.push(entry);
  }
  const sortDir = (d: DirNode) => {
    d.files.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: "base" }));
    for (const child of d.dirs.values()) sortDir(child);
  };
  sortDir(root);
  return root;
}

interface FlatRow {
  kind: "dir" | "file";
  depth: number;
  name: string;
  path: string;
  entry?: WorkspaceTreeEntry;
  hasChanged: boolean;
  collapsed?: boolean;
}

const BADGE: Record<string, { letter: string; label: string }> = {
  added: { letter: "A", label: "Added" },
  modified: { letter: "M", label: "Modified" },
  deleted: { letter: "D", label: "Deleted" },
};

export function ChangesPane({ tree, changes, selected, onOpenFile }: ChangesPaneProps) {
  const [filter, setFilter] = useState("");
  const [onlyChanged, setOnlyChanged] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());

  const changeByPath = useMemo(() => {
    const map = new Map<string, WorkspaceChange>();
    for (const c of changes) map.set(c.file, c);
    return map;
  }, [changes]);

  const totals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const c of changes) {
      additions += c.additions;
      deletions += c.deletions;
    }
    return { additions, deletions };
  }, [changes]);

  const filteredEntries = useMemo(() => {
    const entries = tree.data?.entries ?? [];
    const q = filter.trim().toLowerCase();
    return entries.filter((e) => {
      if (onlyChanged && !e.status) return false;
      if (q && !e.path.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [tree.data, filter, onlyChanged]);

  const rows = useMemo(() => {
    const out: FlatRow[] = [];
    if (!tree.data) return out;
    const filtering = filter.trim().length > 0;
    // Prune the tree to filtered entries first so empty folders do not show.
    const keep = new Set(filteredEntries.map((e) => e.path));
    const full = buildTree(tree.data.entries);
    const prune = (d: DirNode): DirNode | null => {
      const files = d.files.filter((f) => keep.has(f.path));
      const dirs = new Map<string, DirNode>();
      for (const [name, child] of d.dirs) {
        if (filtering || onlyChanged) {
          const kept = prune(child);
          if (kept) {
            dirs.set(name, kept);
          }
        } else {
          dirs.set(name, child);
        }
      }
      if (files.length === 0 && dirs.size === 0 && d.path !== "") return null;
      return {
        name: d.name,
        path: d.path,
        files,
        dirs,
      };
    };
    const pruned = prune(full) ?? full;

    const allChanged = filteredEntries.filter((e) => e.status).length;
    const walk = (d: DirNode, depth: number) => {
      for (const child of d.dirs.values()) {
        const hasChanged = subtreeHasChange(child);
        const isCollapsed = collapsed.has(child.path) && !filtering;
        out.push({ kind: "dir", depth, name: child.name, path: child.path, hasChanged, collapsed: isCollapsed });
        if (!isCollapsed) walk(child, depth + 1);
      }
      for (const f of d.files) {
        out.push({ kind: "file", depth, name: f.path.slice(f.path.lastIndexOf("/") + 1), path: f.path, entry: f, hasChanged: Boolean(f.status) });
      }
    };
    const entryFilter = (e: WorkspaceTreeEntry) => keep.has(e.path);
    pruned.files = pruned.files.filter(entryFilter);
    walk(pruned, 0);
    if (onlyChanged && allChanged === 0) return [];
    return out;
  }, [tree.data, filteredEntries, collapsed, filter, onlyChanged]);

  const toggleDir = useCallback((path: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const expandAll = () => setCollapsed(new Set());
  const collapseAll = () => {
    const dirs = new Set<string>();
    for (const e of tree.data?.entries ?? []) {
      const parts = e.path.split("/");
      for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
    }
    setCollapsed(dirs);
  };

  return (
    <div className="wb-pane changes-pane">
      <div className="chg-head">
        <div className="chg-search">
          <IconSearch size={13} />
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter files…"
            aria-label="Filter workspace files"
            spellCheck={false}
            autoComplete="off"
          />
          {filter && (
            <button type="button" className="wb-search-clear" onClick={() => setFilter("")} aria-label="Clear filter">
              <IconX size={12} />
            </button>
          )}
        </div>
        <div className="chg-tools">
          <button
            type="button"
            className="wb-toggle-chip wb-toggle-text"
            data-active={onlyChanged || undefined}
            aria-pressed={onlyChanged}
            onClick={() => setOnlyChanged((v) => !v)}
            title="Show only files that differ from HEAD"
          >
            Changed only
          </button>
          <span className="wb-spacer" />
          {changes.length > 0 && (
            <span className="chg-totals" title="Total lines changed vs HEAD">
              <span className="fp-meta-add">+{totals.additions}</span>
              <span className="fp-meta-del">−{totals.deletions}</span>
            </span>
          )}
          <button type="button" className="wb-icon-btn" onClick={expandAll} title="Expand all folders" aria-label="Expand all folders" disabled={collapsed.size === 0}>
            <IconChevronDown size={13} />
          </button>
          <button type="button" className="wb-icon-btn" onClick={collapseAll} title="Collapse all folders" aria-label="Collapse all folders">
            <IconChevronRight size={13} />
          </button>
          <button
            type="button"
            className="wb-icon-btn"
            onClick={tree.reload}
            title="Refresh file tree"
            aria-label="Refresh file tree"
            data-spinning={tree.refreshing || undefined}
          >
            <IconRefresh size={13} />
          </button>
        </div>
      </div>

      <div className="wb-pane-scroll">
        {tree.error ? (
          <div className="wb-empty wb-empty-error" role="alert">
            <span className="wb-empty-title">Couldn&apos;t load the workspace</span>
            <span className="wb-empty-text">{tree.error}</span>
            <button type="button" className="btn-subtle" onClick={tree.reload}>
              Retry
            </button>
          </div>
        ) : tree.loading && !tree.data ? (
          <div className="wb-empty" role="status">
            <span className="spinner" aria-hidden />
            <span className="wb-empty-text">Reading workspace files…</span>
          </div>
        ) : rows.length === 0 ? (
          <div className="wb-empty">
            <span className="wb-empty-title">{onlyChanged ? "No changed files" : filter ? "No matching files" : "No files yet"}</span>
            <span className="wb-empty-text">
              {onlyChanged
                ? "The working tree matches HEAD."
                : filter
                  ? "Try a shorter filter."
                  : "Project files appear here as they are created in the workspace."}
            </span>
          </div>
        ) : (
          <ul className="chg-tree" role="tree" aria-label="Workspace files">
            {rows.map((row) =>
              row.kind === "dir" ? (
                <li key={`d:${row.path}`} role="treeitem" aria-expanded={!row.collapsed}>
                  <button
                    type="button"
                    className="chg-row chg-dir"
                    style={{ paddingLeft: 8 + row.depth * 14 }}
                    onClick={() => toggleDir(row.path)}
                    title={row.path}
                  >
                    <span className="chg-chev" aria-hidden>
                      {row.collapsed ? <IconChevronRight size={12} /> : <IconChevronDown size={12} />}
                    </span>
                    <span className="chg-icon" aria-hidden>
                      {row.collapsed ? <IconFolder size={14} /> : <IconFolderOpen size={14} />}
                    </span>
                    <span className="chg-name">{row.name}</span>
                  </button>
                </li>
              ) : (
                <li key={`f:${row.path}`} role="treeitem" aria-selected={selected === row.path}>
                  <ChgFileRow
                    row={row}
                    change={changeByPath.get(row.path)}
                    active={selected === row.path}
                    onOpen={onOpenFile}
                  />
                </li>
              ),
            )}
          </ul>
        )}
      </div>
      {tree.data?.truncated && (
        <div className="wb-foot-note">File list capped at {tree.data.entries.length.toLocaleString()} entries — some files may be omitted.</div>
      )}
    </div>
  );
}

function subtreeHasChange(d: DirNode): boolean {
  if (d.files.some((f) => f.status)) return true;
  for (const child of d.dirs.values()) if (subtreeHasChange(child)) return true;
  return false;
}

const ChgFileRow = memo(function ChgFileRow({
  row,
  change,
  active,
  onOpen,
}: {
  row: FlatRow;
  change: WorkspaceChange | undefined;
  active: boolean;
  onOpen: (path: string, view?: "file" | "diff") => void;
}) {
  const status = row.entry?.status;
  const badge = status ? BADGE[status] : null;
  return (
    <button
      type="button"
      className="chg-row chg-file"
      data-active={active || undefined}
      style={{ paddingLeft: 24 + row.depth * 14 }}
      onClick={() => onOpen(row.path, status ? "diff" : "file")}
      title={`${row.path}${change ? ` · +${change.additions} −${change.deletions}` : ""}`}
    >
      <span className="chg-icon" aria-hidden>
        <IconFile size={13} />
      </span>
      <span className="chg-name">{row.name}</span>
      {change && (change.additions > 0 || change.deletions > 0) && (
        <span className="chg-stat">
          {change.additions > 0 && <span className="fp-meta-add">+{change.additions}</span>}
          {change.deletions > 0 && <span className="fp-meta-del">−{change.deletions}</span>}
        </span>
      )}
      {badge && (
        <span className="ws-status" data-status={status} title={badge.label} aria-label={badge.label}>
          {badge.letter}
        </span>
      )}
    </button>
  );
});
