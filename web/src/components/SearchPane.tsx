import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FsSearchResponse } from "../../../shared/protocol";
import { fs } from "../lib/fs";
import { fuzzyRank } from "../lib/fuzzy";
import type { WorkspaceTreeHandle } from "../lib/useWorkspace";
import { IconFile, IconSearch, IconX } from "./icons";

interface SearchPaneProps {
  directory: string;
  tree: WorkspaceTreeHandle;
  /** Bump after mutations so an active query re-runs. */
  refreshKey: number;
  onOpenFile: (path: string) => void;
}

interface ResultState {
  query: string;
  res: FsSearchResponse | null;
  error: string | null;
  busy: boolean;
}

type Scope = "content" | "names";

/**
 * Search tool: content search over workspace files (server-side literal or
 * regex) or file-name search over the workspace tree. Results group by file;
 * clicking a hit opens it in the editor.
 */
export function SearchPane({ directory, tree, refreshKey, onOpenFile }: SearchPaneProps) {
  const [scope, setScope] = useState<Scope>("content");
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [regex, setRegex] = useState(false);
  const [result, setResult] = useState<ResultState>({ query: "", res: null, error: null, busy: false });
  const inputRef = useRef<HTMLInputElement>(null);

  // Reset when the project changes.
  useEffect(() => {
    setQuery("");
    setResult({ query: "", res: null, error: null, busy: false });
  }, [directory]);

  useEffect(() => {
    const t = window.setTimeout(() => inputRef.current?.focus(), 30);
    return () => window.clearTimeout(t);
  }, []);

  // Debounced content search.
  useEffect(() => {
    if (scope !== "content") return;
    const q = query.trim();
    if (!q) {
      setResult({ query: "", res: null, error: null, busy: false });
      return;
    }
    let alive = true;
    setResult((r) => ({ ...r, busy: true, error: null }));
    const t = window.setTimeout(() => {
      void fs.search(q, regex, caseSensitive).then((res) => {
        if (!alive) return;
        if (res.ok) setResult({ query: q, res: res.data, error: null, busy: false });
        else setResult({ query: q, res: null, error: res.error, busy: false });
      });
    }, 280);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [query, caseSensitive, regex, scope, refreshKey]);

  const nameHits = useMemo(() => {
    if (scope !== "names") return [];
    const q = query.trim();
    const entries = tree.data?.entries ?? [];
    if (!q) return entries.filter((e) => !e.path.includes("/")).slice(0, 80);
    return fuzzyRank(q, entries, (e) => e.path, 80).map((r) => r.item);
  }, [scope, query, tree.data]);

  // Group content hits by file, preserving server order.
  const grouped = useMemo(() => {
    const res = result.res;
    if (!res) return [];
    const map = new Map<string, FsSearchResponse["hits"]>();
    for (const hit of res.hits) {
      const list = map.get(hit.path);
      if (list) list.push(hit);
      else map.set(hit.path, [hit]);
    }
    return Array.from(map.entries());
  }, [result.res]);

  const clear = useCallback(() => {
    setQuery("");
    inputRef.current?.focus();
  }, []);

  const q = query.trim();
  const showEmpty = !q;
  const contentBusy = scope === "content" && result.busy;
  const current = scope === "content" && result.query === q;

  return (
    <div className="wb-pane search-pane">
      <div className="wb-search-head">
        <div className="wb-seg" role="tablist" aria-label="Search scope">
          <button
            type="button"
            role="tab"
            aria-selected={scope === "content"}
            className="wb-seg-btn"
            data-active={scope === "content" || undefined}
            onClick={() => setScope("content")}
          >
            Content
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={scope === "names"}
            className="wb-seg-btn"
            data-active={scope === "names" || undefined}
            onClick={() => setScope("names")}
          >
            File names
          </button>
        </div>
        <div className="wb-search-box">
          <IconSearch size={13} />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={scope === "content" ? "Search file contents…" : "Find files by name…"}
            aria-label={scope === "content" ? "Search file contents" : "Search file names"}
            spellCheck={false}
            autoComplete="off"
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                if (query) clear();
                else inputRef.current?.blur();
              }
            }}
          />
          {query && (
            <button type="button" className="wb-search-clear" onClick={clear} aria-label="Clear search">
              <IconX size={12} />
            </button>
          )}
        </div>
        {scope === "content" && (
          <div className="wb-search-opts">
            <button
              type="button"
              className="wb-toggle-chip"
              data-active={caseSensitive || undefined}
              aria-pressed={caseSensitive}
              onClick={() => setCaseSensitive((v) => !v)}
              title="Match case"
            >
              Aa
            </button>
            <button
              type="button"
              className="wb-toggle-chip"
              data-active={regex || undefined}
              aria-pressed={regex}
              onClick={() => setRegex((v) => !v)}
              title="Use a regular expression"
            >
              .*
            </button>
            <span className="wb-search-sum" role="status">
              {showEmpty
                ? "Type to search inside workspace files"
                : contentBusy
                  ? "Searching…"
                  : result.error
                    ? ""
                    : current && result.res
                      ? `${result.res.hits.length} ${result.res.hits.length === 1 ? "match" : "matches"} in ${result.res.files} ${result.res.files === 1 ? "file" : "files"}${result.res.truncated ? " · capped" : ""}`
                      : ""}
            </span>
          </div>
        )}
      </div>

      <div className="wb-pane-scroll">
        {scope === "content" ? (
          showEmpty ? (
            <div className="wb-empty">
              <span className="wb-empty-glyph" aria-hidden>
                <IconSearch size={20} />
              </span>
              <span className="wb-empty-title">Search the workspace</span>
              <span className="wb-empty-text">
                Literal text by default. Toggle <code>Aa</code> for case and <code>.*</code> for a regular expression.
                Searches run on the server and skip binaries and very large files.
              </span>
            </div>
          ) : result.error ? (
            <div className="wb-empty wb-empty-error" role="alert">
              <span className="wb-empty-title">Search failed</span>
              <span className="wb-empty-text">{result.error}</span>
            </div>
          ) : !current ? (
            <div className="wb-empty">
              <span className="spinner" aria-hidden />
              <span className="wb-empty-text">Searching…</span>
            </div>
          ) : grouped.length === 0 ? (
            <div className="wb-empty">
              <span className="wb-empty-title">No matches</span>
              <span className="wb-empty-text">
                Nothing in the workspace contains “{result.query}”.
              </span>
            </div>
          ) : (
            <div className="search-groups">
              {grouped.map(([path, hits]) => (
                <section className="search-group" key={path}>
                  <button type="button" className="search-group-head" onClick={() => onOpenFile(path)} title={`Open ${path}`}>
                    <IconFile size={13} />
                    <span className="search-group-path">{path}</span>
                    <span className="search-group-count">{hits.length}</span>
                  </button>
                  <ul className="search-hits">
                    {hits.map((hit, i) => (
                      <li key={`${hit.line}:${hit.column}:${i}`}>
                        <button type="button" className="search-hit" onClick={() => onOpenFile(hit.path)} title={`Open ${hit.path} at ${hit.line}:${hit.column}`}>
                          <span className="search-hit-pos">
                            {hit.line}:{hit.column}
                          </span>
                          <code className="search-hit-text">{hit.preview}</code>
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          )
        ) : nameHits.length === 0 ? (
          <div className="wb-empty">
            <span className="wb-empty-title">{tree.loading ? "Loading files…" : q ? "No files match" : "No files yet"}</span>
            <span className="wb-empty-text">
              {q ? "Try a shorter fragment of the file name." : "Files appear here once the workspace has content."}
            </span>
          </div>
        ) : (
          <ul className="name-hits">
            {nameHits.map((entry) => (
              <li key={entry.path}>
                <button type="button" className="name-hit" onClick={() => onOpenFile(entry.path)} title={entry.path}>
                  <IconFile size={13} />
                  <span className="name-hit-name">{entry.path.slice(entry.path.lastIndexOf("/") + 1)}</span>
                  <span className="name-hit-dir">{entry.path.includes("/") ? entry.path.slice(0, entry.path.lastIndexOf("/")) : ""}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
