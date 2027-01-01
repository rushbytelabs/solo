import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { fuzzyMatch, highlightRuns, type FuzzyHit } from "../lib/fuzzy";
import { IconCommand, IconSearch } from "./icons";

export type PaletteCategory =
  | "Conversations"
  | "Files"
  | "Layout"
  | "Panels"
  | "Navigate"
  | "Actions"
  | "Recent activity";

export const COMMAND_CATEGORIES: readonly PaletteCategory[] = ["Layout", "Panels", "Navigate", "Actions"];

const CATEGORY_ORDER: readonly PaletteCategory[] = [
  "Conversations",
  "Files",
  "Layout",
  "Panels",
  "Navigate",
  "Actions",
  "Recent activity",
];

export interface CommandItem {
  id: string;
  category: PaletteCategory;
  title: string;
  subtitle?: string;
  /** Right-aligned key cap / hint. */
  hint?: string;
  icon?: ReactNode;
  keywords?: string;
  perform: () => void;
}

export type PaletteMode = "all" | "commands" | "files";

interface CommandPaletteProps {
  open: boolean;
  mode: PaletteMode;
  initialQuery?: string;
  items: CommandItem[];
  onClose: () => void;
  /** When true the seed text stays in the box after opening (e.g. preselected filter). */
  keepSeed?: boolean;
}

interface Row {
  item: CommandItem;
  hit: FuzzyHit;
}

interface Group {
  category: PaletteCategory;
  best: number;
  rows: Row[];
}

const MAX_PER_GROUP = 12;

function buildGroups(items: CommandItem[], rawQuery: string, mode: PaletteMode): { groups: Group[]; flat: Row[]; commandOnly: boolean } {
  const commandOnly = mode === "commands" || rawQuery.startsWith(">");
  const query = rawQuery.startsWith(">") ? rawQuery.slice(1).trimStart() : rawQuery.trim();
  const searchText = mode === "files" ? query : rawQuery.startsWith(">") ? query : query;

  const ranked: Row[] = [];
  for (const item of items) {
    if (mode === "files" && item.category !== "Files") continue;
    if (commandOnly && !(COMMAND_CATEGORIES as readonly string[]).includes(item.category)) continue;
    const isCommand = (COMMAND_CATEGORIES as readonly string[]).includes(item.category);
    // A bare word first searches everything; a leading ">" means commands only.
    const haystack = `${item.title}${item.subtitle ? ` ${item.subtitle}` : ""}${item.keywords ? ` ${item.keywords}` : ""}`;
    const hit = fuzzyMatch(searchText, item.title) ?? (isCommand || mode === "files" ? fuzzyMatch(searchText, haystack) : null);
    if (!hit && searchText) {
      // For commands, allow matching the keyword tail without highlighting the title.
      if (isCommand && item.keywords) {
        const kw = fuzzyMatch(searchText, item.keywords);
        if (kw) {
          ranked.push({ item, hit: { score: kw.score - 8, positions: [] } });
          continue;
        }
      }
      if (item.category === "Recent activity" || item.category === "Files" || item.category === "Conversations") continue;
      if (mode === "files") continue;
      // Commands still match on subtitle/category words like "layout", "settings".
      const sub = fuzzyMatch(searchText, `${item.category} ${item.subtitle ?? ""} ${item.keywords ?? ""}`);
      if (!sub) continue;
      ranked.push({ item, hit: { score: sub.score * 0.6, positions: [] } });
    } else if (hit) {
      ranked.push({ item, hit });
    }
  }

  const byCat = new Map<PaletteCategory, Row[]>();
  for (const row of ranked) {
    const list = byCat.get(row.item.category) ?? [];
    list.push(row);
    byCat.set(row.item.category, list);
  }

  const groups: Group[] = [];
  let flat: Row[] = [];
  for (const category of CATEGORY_ORDER) {
    const rows = byCat.get(category);
    if (!rows || rows.length === 0) continue;
    rows.sort((a, b) => b.hit.score - a.hit.score);
    const kept = rows.slice(0, MAX_PER_GROUP);
    groups.push({ category, best: kept[0].hit.score, rows: kept });
  }
  if (searchText) groups.sort((a, b) => b.best - a.best);
  flat = groups.flatMap((g) => g.rows);
  return { groups, flat, commandOnly };
}

function Tinted({ text, positions }: { text: string; positions: readonly number[] }) {
  const runs = highlightRuns(text, positions);
  return (
    <>
      {runs.map((run, i) => (run.hit ? <mark key={i}>{run.text}</mark> : <span key={i}>{run.text}</span>))}
    </>
  );
}

export function CommandPalette({ open, mode, initialQuery = "", keepSeed = false, items, onClose }: CommandPaletteProps) {
  const [query, setQuery] = useState(initialQuery);
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const restoreRef = useRef<HTMLElement | null>(null);

  // (Re)initialise whenever the palette opens.
  useEffect(() => {
    if (!open) return;
    restoreRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setQuery(keepSeed ? initialQuery : "");
    setActive(0);
    const t = window.setTimeout(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      if (keepSeed && initialQuery) el.setSelectionRange(initialQuery.length, initialQuery.length);
    }, 10);
    return () => {
      window.clearTimeout(t);
      const prev = restoreRef.current;
      restoreRef.current = null;
      if (prev && document.contains(prev)) prev.focus();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const { groups, flat, commandOnly } = useMemo(() => buildGroups(items, query, mode), [items, query, mode]);

  useEffect(() => {
    setActive(0);
  }, [query]);

  // Keep the active row in view.
  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-idx="${active}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  if (!open) return null;

  const total = flat.length;
  const clamped = total === 0 ? 0 : Math.min(active, total - 1);
  const activeRow = flat[clamped];

  const run = (row: Row | undefined) => {
    if (!row) return;
    onClose();
    // Let the palette close before the action runs (focus restore + layout settle).
    window.setTimeout(() => row.item.perform(), 0);
  };

  const placeholder =
    mode === "files"
      ? "Search files by name…"
      : mode === "commands"
        ? "Search commands…"
        : "Search files, chats and commands — type > for commands only";

  return (
    <div className="cmdk-layer" role="presentation">
      <div className="cmdk-scrim" onPointerDown={onClose} />
      <div className="cmdk" role="dialog" aria-modal="true" aria-label="Command palette">
        <div className="cmdk-input">
          <span className="cmdk-input-glyph" aria-hidden>
            {mode === "files" || query.startsWith(">") ? <IconSearch size={15} /> : <IconCommand size={15} />}
          </span>
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={placeholder}
            spellCheck={false}
            autoComplete="off"
            aria-label="Command palette search"
            aria-controls="cmdk-results"
            aria-activedescendant={activeRow ? `cmdk-opt-${activeRow.item.id}` : undefined}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActive((i) => (total === 0 ? 0 : (Math.min(i, total - 1) + 1) % total));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActive((i) => (total === 0 ? 0 : (Math.min(i, total - 1) - 1 + total) % total));
              } else if (e.key === "Enter") {
                e.preventDefault();
                if (e.shiftKey) run(flat[clamped]);
                else run(activeRow);
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                onClose();
              } else if (e.key === "Home" && e.ctrlKey) {
                setActive(0);
              } else if (e.key === "End" && e.ctrlKey) {
                setActive(Math.max(0, total - 1));
              }
            }}
          />
          {mode === "files" && <span className="cmdk-mode-chip">Quick open</span>}
          {mode === "commands" && <span className="cmdk-mode-chip">Commands</span>}
          {mode === "all" && commandOnly && <span className="cmdk-mode-chip">Commands</span>}
          <button type="button" className="cmdk-close" onClick={onClose} aria-label="Close command palette">
            Esc
          </button>
        </div>

        <div className="cmdk-list" id="cmdk-results" role="listbox" aria-label="Results" ref={listRef}>
          {total === 0 ? (
            <div className="cmdk-empty">
              <span className="cmdk-empty-title">No matches for “{query.replace(/^>\s*/, "") || "…"}”</span>
              <span className="cmdk-empty-hint">
                {mode === "files" ? "Try part of the file name." : "Try a shorter term, or type > to search commands only."}
              </span>
            </div>
          ) : (
            (() => {
              let idx = -1;
              return groups.map((group) => (
                <div className="cmdk-group" key={group.category} role="group" aria-label={group.category}>
                  <div className="cmdk-group-label">
                    <span>{group.category}</span>
                    <span className="cmdk-group-count">{group.rows.length}</span>
                  </div>
                  {group.rows.map((row) => {
                    idx += 1;
                    const myIdx = idx;
                    const selected = myIdx === clamped;
                    return (
                      <div
                        key={row.item.id}
                        id={`cmdk-opt-${row.item.id}`}
                        data-idx={myIdx}
                        role="option"
                        aria-selected={selected}
                        className="cmdk-row"
                        data-selected={selected || undefined}
                        onPointerMove={() => {
                          if (!selected) setActive(myIdx);
                        }}
                        onClick={() => run(row)}
                      >
                        <span className="cmdk-row-icon" aria-hidden>
                          {row.item.icon ?? <IconSearch size={14} />}
                        </span>
                        <span className="cmdk-row-text">
                          <span className="cmdk-row-title">
                            <Tinted text={row.item.title} positions={row.hit.positions} />
                          </span>
                          {row.item.subtitle && <span className="cmdk-row-sub">{row.item.subtitle}</span>}
                        </span>
                        {row.item.hint && <kbd className="cmdk-row-hint">{row.item.hint}</kbd>}
                      </div>
                    );
                  })}
                </div>
              ));
            })()
          )}
        </div>

        <div className="cmdk-foot">
          <span className="cmdk-foot-keys">
            <kbd>↑</kbd>
            <kbd>↓</kbd> navigate
            <span className="cmdk-foot-sep" aria-hidden>·</span>
            <kbd>Enter</kbd> run
            <span className="cmdk-foot-sep" aria-hidden>·</span>
            <kbd>Esc</kbd> close
          </span>
          <span className="cmdk-foot-note">
            <kbd>&gt;</kbd> commands
            <span className="cmdk-foot-sep" aria-hidden>·</span>
            <kbd>Ctrl P</kbd> quick open
          </span>
        </div>
      </div>
    </div>
  );
}
