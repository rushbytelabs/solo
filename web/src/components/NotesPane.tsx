import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { IconAt, IconCheck, IconNotes, IconTrash } from "./icons";

interface NotesPaneProps {
  /** Attach the current note to the composer as context. */
  onAttach: (text: string) => void;
}

const KEY = "solo.notes.v1";
const ATTACH_LIMIT = 4000;

function loadNote(): string {
  try {
    return localStorage.getItem(KEY) ?? "";
  } catch {
    return "";
  }
}

/** Scratchpad kept in localStorage. Notes survive reloads and can be attached to a prompt. */
export function NotesPane({ onAttach }: NotesPaneProps) {
  const [text, setText] = useState(loadNote);
  const [state, setState] = useState<"idle" | "dirty" | "saved">("idle");
  const timer = useRef<number | null>(null);

  const schedule = useCallback((value: string) => {
    setText(value);
    setState("dirty");
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      try {
        localStorage.setItem(KEY, value);
        setState("saved");
      } catch {
        setState("idle");
      }
      timer.current = null;
    }, 350);
  }, []);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  const stats = useMemo(() => {
    const trimmed = text.trim();
    return {
      words: trimmed ? trimmed.split(/\s+/).length : 0,
      lines: text ? text.split("\n").length : 0,
    };
  }, [text]);

  const clear = useCallback(() => {
    if (!text) return;
    if (!window.confirm("Clear the scratchpad?")) return;
    if (timer.current !== null) window.clearTimeout(timer.current);
    setText("");
    setState("idle");
    try {
      localStorage.removeItem(KEY);
    } catch {
      /* ignore */
    }
  }, [text]);

  const attach = useCallback(() => {
    const trimmed = text.trim();
    if (!trimmed) return;
    onAttach(trimmed.length > ATTACH_LIMIT ? `${trimmed.slice(0, ATTACH_LIMIT)}\n…` : trimmed);
  }, [onAttach, text]);

  return (
    <div className="wb-pane notes-pane">
      <div className="wb-notes-head">
        <span className="wb-notes-title">
          <IconNotes size={13} />
          Scratchpad
        </span>
        <span className="wb-notes-save" data-state={state} role="status">
          {state === "dirty" ? "Saving…" : state === "saved" ? (
            <>
              <IconCheck size={11} /> Saved locally
            </>
          ) : (
            "Local only"
          )}
        </span>
        <span className="wb-spacer" />
        <button type="button" className="wb-mini-btn" onClick={attach} disabled={!text.trim()} title="Add this note to the chat composer as context">
          <IconAt size={12} />
          <span>Attach to chat</span>
        </button>
        <button type="button" className="wb-mini-btn wb-mini-danger" onClick={clear} disabled={!text} title="Clear scratchpad" aria-label="Clear scratchpad">
          <IconTrash size={12} />
        </button>
      </div>
      <textarea
        className="wb-notes-body"
        value={text}
        onChange={(e) => schedule(e.target.value)}
        placeholder={"Notes, snippets, checklists…\n\nAttach the note to a prompt as context when you need SOLO to see it."}
        spellCheck={false}
        aria-label="Scratchpad"
      />
      <div className="wb-notes-foot">
        <span>{stats.words} words</span>
        <span className="fp-meta-sep" aria-hidden>·</span>
        <span>{stats.lines} lines</span>
        <span className="wb-spacer" />
        <span>Stored in this browser only</span>
      </div>
    </div>
  );
}
