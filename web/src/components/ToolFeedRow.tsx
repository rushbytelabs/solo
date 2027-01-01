import { memo, useState } from "react";
import type { ToolFeedItem, ToolRun } from "../../../shared/protocol";
import {
  IconAlert,
  IconChevronDown,
  IconCompass,
  IconEye,
  IconFilePlus,
  IconList,
  IconPencil,
  IconSearch,
  IconTerminal,
  IconTrash,
  IconWrench,
} from "./icons";

/**
 * Compact inline tool call card for the chat transcript.
 *
 * File mutations read like SOLO: a single row per call ("Created
 * src/app.ts +42") that expands into the diff / output and can open the
 * touched file in the preview pane. Everything is derived from the tool
 * item's persisted input/output, so old chats render the same way.
 */
type ToolKind = "create" | "edit" | "delete" | "read" | "search" | "shell" | "list" | "web" | "other";

interface EditPair {
  oldText: string;
  newText: string;
}

interface ToolInput {
  path?: string;
  content?: string;
  command?: string;
  pattern?: string;
  url?: string;
  edits: EditPair[];
  raw: string;
  parsed: boolean;
}

const CREATE_NAMES = new Set([
  "write",
  "create",
  "createfile",
  "writefile",
  "newfile",
  "savefile",
  "mkdir",
  "makedir",
  "touch",
  "filewrite",
  "writefilecontent",
]);
const EDIT_NAMES = new Set([
  "edit",
  "patch",
  "applypatch",
  "multiedit",
  "editfile",
  "strreplace",
  "strreplaceeditor",
  "replace",
  "insert",
  "replacefile",
  "fileedit",
  "patchfile",
  "applydiff",
  "updatefile",
]);
const DELETE_NAMES = new Set(["delete", "deletefile", "removefile", "rm", "unlink", "trash", "filedelete"]);
const READ_NAMES = new Set(["read", "readfile", "view", "viewfile", "cat", "openfile", "getfile"]);
const SEARCH_NAMES = new Set([
  "glob",
  "grep",
  "search",
  "searchfiles",
  "findfiles",
  "ripgrep",
  "rg",
  "find",
  "grepsearch",
  "codebasesearch",
  "grepfiles",
]);
const SHELL_NAMES = new Set([
  "shell",
  "bash",
  "sh",
  "powershell",
  "pwsh",
  "cmd",
  "terminal",
  "exec",
  "execute",
  "runcommand",
  "run",
  "process",
]);
const LIST_NAMES = new Set(["ls", "list", "listdir", "listfiles", "dir", "tree", "readdir"]);
const WEB_NAMES = new Set(["webfetch", "fetch", "websearch", "browser", "http", "httprequest", "curl"]);

const DONE_VERB: Record<ToolKind, string> = {
  create: "Created",
  edit: "Edited",
  delete: "Deleted",
  read: "Read",
  search: "Searched",
  shell: "Ran",
  list: "Listed",
  web: "Fetched",
  other: "",
};
const RUNNING_VERB: Record<ToolKind, string> = {
  create: "Creating",
  edit: "Editing",
  delete: "Deleting",
  read: "Reading",
  search: "Searching",
  shell: "Running",
  list: "Listing",
  web: "Fetching",
  other: "",
};

function classifyTool(name: string): ToolKind {
  const n = name.toLowerCase().replace(/[^a-z]/g, "");
  if (CREATE_NAMES.has(n)) return "create";
  if (EDIT_NAMES.has(n)) return "edit";
  if (DELETE_NAMES.has(n)) return "delete";
  if (READ_NAMES.has(n)) return "read";
  if (SEARCH_NAMES.has(n)) return "search";
  if (SHELL_NAMES.has(n)) return "shell";
  if (LIST_NAMES.has(n)) return "list";
  if (WEB_NAMES.has(n)) return "web";
  if (n.startsWith("write") || n.startsWith("create")) return "create";
  if (n.startsWith("edit") || n.startsWith("patch")) return "edit";
  if (n.startsWith("delete") || n.startsWith("remove")) return "delete";
  if (n.startsWith("read")) return "read";
  if (n.startsWith("search") || n.startsWith("grep") || n.startsWith("glob")) return "search";
  if (n.startsWith("shell") || n.startsWith("bash")) return "shell";
  if (n.startsWith("list")) return "list";
  if (n.startsWith("web") || n.startsWith("fetch")) return "web";
  return "other";
}

function normalizeKeys(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) out[k.toLowerCase().replace(/[_\-\s]/g, "")] = v;
  return out;
}

function pickString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

/** Decode a JSON string body that may be cut off mid-escape (truncated tool input). */
function decodePartialJsonString(raw: string): string {
  return raw.replace(/\\(u[0-9a-fA-F]{4}|["\\/bfnrt])/g, (_, esc: string) => {
    if (esc[0] === "u") return String.fromCharCode(parseInt(esc.slice(1), 16));
    switch (esc) {
      case "n":
        return "\n";
      case "t":
        return "\t";
      case "r":
        return "\r";
      case "b":
        return "\b";
      case "f":
        return "\f";
      default:
        return esc;
    }
  });
}

/** Fallback for inputs truncated before the JSON closed: pull a quoted field out by key. */
function looseString(input: string, keys: string[]): string | undefined {
  for (const key of keys) {
    const re = new RegExp(`"${key}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`, "i");
    const m = input.match(re);
    if (!m) continue;
    try {
      return JSON.parse(`"${m[1]}"`) as string;
    } catch {
      return m[1];
    }
  }
  return undefined;
}

const PATH_KEYS = ["path", "filepath", "file", "filename", "target", "targetfile", "destination", "dest"];
const PATH_RAW_KEYS = ["path", "filePath", "file_path", "file", "filename", "target", "targetFile", "destination"];
const OLD_KEYS = ["oldstring", "oldtext", "oldstr", "old", "find", "search"];
const NEW_KEYS = ["newstring", "newtext", "newstr", "new", "replace", "replacement"];

function parseToolInput(raw: string | undefined, kind: ToolKind): ToolInput {
  const text = raw ?? "";
  const out: ToolInput = { edits: [], raw: text, parsed: false };
  if (!text.trim()) return out;

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }

  if (value && typeof value === "object" && !Array.isArray(value)) {
    const map = normalizeKeys(value as Record<string, unknown>);
    out.parsed = true;
    out.path = pickString(map, PATH_KEYS);
    out.content = pickString(map, ["content", "contents", "text", "body"]);
    out.command = pickString(map, ["command", "cmd", "script"]);
    out.pattern = pickString(map, ["pattern", "query", "regex", "glob", "include", "term"]);
    out.url = pickString(map, ["url", "uri", "link"]);

    const editsRaw = map["edits"];
    if (Array.isArray(editsRaw)) {
      for (const entry of editsRaw) {
        if (!entry || typeof entry !== "object") continue;
        const em = normalizeKeys(entry as Record<string, unknown>);
        const oldText = pickString(em, OLD_KEYS) ?? "";
        const newText = pickString(em, NEW_KEYS) ?? "";
        if (oldText || newText) out.edits.push({ oldText, newText });
      }
    }
    if (out.edits.length === 0) {
      const oldText = pickString(map, OLD_KEYS);
      const newText = pickString(map, NEW_KEYS);
      if (oldText !== undefined || newText !== undefined) {
        out.edits.push({ oldText: oldText ?? "", newText: newText ?? "" });
      }
    }
    return out;
  }

  // Truncated JSON: the path/command/pattern keys sit at the front of the payload.
  out.path = looseString(text, PATH_RAW_KEYS);
  if (kind === "create") {
    const content = text.match(/"content"\s*:\s*"((?:\\.|[^"\\])*)/);
    if (content) out.content = decodePartialJsonString(content[1]);
  }
  if (kind === "shell") out.command = looseString(text, ["command", "cmd"]);
  if (kind === "search") out.pattern = looseString(text, ["pattern", "query", "regex", "glob"]);
  if (kind === "web") out.url = looseString(text, ["url", "uri"]);
  return out;
}

const EMPTY_INPUT: ToolInput = { edits: [], raw: "", parsed: false };

function countLines(text: string): number {
  if (!text) return 0;
  return text.replace(/\r?\n$/, "").split(/\r?\n/).length;
}

/** Lines that actually changed between an edit's old and new text (context trimmed). */
function changedSegments(pair: EditPair): { removed: string[]; added: string[] } {
  const a = pair.oldText ? pair.oldText.split(/\r?\n/) : [];
  const b = pair.newText ? pair.newText.split(/\r?\n/) : [];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  return { removed: a.slice(start, endA), added: b.slice(start, endB) };
}

function statsFor(input: ToolInput, kind: ToolKind): { add: number; del: number } | null {
  // Only trust line counts when the whole payload parsed; truncated inputs would undercount.
  if (!input.parsed) return null;
  if (kind === "create" && input.content !== undefined) {
    return { add: countLines(input.content), del: 0 };
  }
  if (kind === "edit" && input.edits.length > 0) {
    let add = 0;
    let del = 0;
    for (const pair of input.edits) {
      const seg = changedSegments(pair);
      add += seg.added.length;
      del += seg.removed.length;
    }
    return { add, del };
  }
  return null;
}

/** Normalize a tool path against the workspace root, keeping external paths readable. */
function describePath(raw: string | undefined, workspaceDir: string | undefined): { display: string; open: string | null; full: string } {
  const cleaned = (raw ?? "").trim();
  if (!cleaned) return { display: "", open: null, full: "" };
  const norm = (s: string) => s.replace(/\\/g, "/").replace(/\/+$/, "");
  const p = norm(cleaned);
  const base = norm((workspaceDir ?? "").trim());
  if (base) {
    const pl = p.toLowerCase();
    const bl = base.toLowerCase();
    if (pl === bl) return { display: ".", open: ".", full: cleaned };
    if (pl.startsWith(bl + "/")) {
      const rel = p.slice(base.length + 1);
      return { display: rel, open: rel, full: cleaned };
    }
  }
  const absolute = /^[A-Za-z]:\//.test(p) || p.startsWith("/") || p.startsWith("~/");
  if (!absolute) {
    const rel = p.replace(/^\.\//, "");
    return { display: rel, open: rel, full: cleaned };
  }
  const parts = p.split("/").filter(Boolean);
  const tail = parts.slice(-2).join("/");
  return { display: tail || p, open: null, full: cleaned };
}

function oneLine(text: string, max = 140): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function summarizeTarget(kind: ToolKind, input: ToolInput, tool: ToolRun): string {
  if (kind === "shell") return oneLine(input.command ?? "", 180);
  if (kind === "search") return input.pattern ? `“${oneLine(input.pattern, 80)}”` : "";
  if (kind === "web") return oneLine(input.url ?? "", 120);
  if (kind === "create" || kind === "edit" || kind === "delete" || kind === "read") {
    const file = input.path ?? tool.files?.[0] ?? "";
    return file;
  }
  const first = input.parsed
    ? Object.values(JSON.parse(input.raw) as Record<string, unknown>).find((v): v is string => typeof v === "string" && v.length > 0)
    : undefined;
  return oneLine(first ?? "", 100);
}

function ToolIcon({ kind }: { kind: ToolKind }) {
  switch (kind) {
    case "create":
      return <IconFilePlus size={13} />;
    case "edit":
      return <IconPencil size={13} />;
    case "delete":
      return <IconTrash size={13} />;
    case "read":
      return <IconEye size={13} />;
    case "search":
      return <IconSearch size={13} />;
    case "shell":
      return <IconTerminal size={13} />;
    case "list":
      return <IconList size={13} />;
    case "web":
      return <IconCompass size={13} />;
    default:
      return <IconWrench size={13} />;
  }
}

const MAX_DIFF_LINES = 60;

interface DiffLine {
  op: "add" | "del";
  text: string;
}

function buildDiffLines(input: ToolInput, kind: ToolKind): { lines: DiffLine[]; hidden: number } {
  const lines: DiffLine[] = [];
  let hidden = 0;
  const push = (op: "add" | "del", text: string) => {
    if (lines.length >= MAX_DIFF_LINES) {
      hidden++;
      return;
    }
    lines.push({ op, text });
  };

  if (kind === "create" && input.content !== undefined) {
    const rows = input.content ? input.content.split(/\r?\n/) : [];
    if (rows.length > 0 && rows[rows.length - 1] === "") rows.pop();
    for (const row of rows) push("add", row);
  } else if (kind === "edit") {
    for (const pair of input.edits) {
      const seg = changedSegments(pair);
      for (const row of seg.removed) push("del", row);
      for (const row of seg.added) push("add", row);
    }
  }
  return { lines, hidden };
}

export const ToolFeedRow = memo(function ToolFeedRow({
  item,
  workspaceDir,
  onOpenPath,
}: {
  item: ToolFeedItem;
  workspaceDir?: string;
  onOpenPath?: (path: string, view?: "file" | "diff") => void;
}) {
  const tool = item.tool;
  const status = tool.status;
  const [open, setOpen] = useState(status === "error");
  const kind = classifyTool(tool.name);
  const input = parseToolInput(tool.input, kind) ?? EMPTY_INPUT;

  const rawTarget = summarizeTarget(kind, input, tool);
  const isFileKind = kind === "create" || kind === "edit" || kind === "delete" || kind === "read";
  const described = isFileKind ? describePath(rawTarget, workspaceDir) : null;
  let target = described ? described.display : rawTarget;
  let targetTitle = described ? described.full || rawTarget : rawTarget;

  // Patch-style tools may touch several files: name the first and count the rest.
  if (isFileKind && !input.path) {
    const files = (tool.files ?? []).map((f) => describePath(f, workspaceDir)).filter((f) => f.display);
    if (files.length > 0) {
      target = files[0].display + (files.length > 1 ? ` +${files.length - 1}` : "");
      targetTitle = files.map((f) => f.full || f.display).join("\n");
    }
  }

  let verb: string;
  if (status === "error") verb = "Failed";
  else if (status === "running") verb = RUNNING_VERB[kind] || tool.name || "Running";
  else verb = DONE_VERB[kind] || tool.name || "Tool";

  // The write tool reports overwrites as "Wrote…"; label those as edits.
  if (kind === "create" && status === "done" && tool.output && !/created/i.test(tool.output) && /wrote|overwrote|updated/i.test(tool.output)) {
    verb = "Edited";
  }

  const stats = status === "done" ? statsFor(input, kind) : null;
  const diff = isFileKind ? buildDiffLines(input, kind) : { lines: [], hidden: 0 };

  const output = (tool.output ?? "").trim();
  const redundantOutput =
    status === "done" &&
    (kind === "create" || kind === "edit") &&
    diff.lines.length > 0 &&
    /^(created|wrote|edited|updated|patched|saved)\b/i.test(output);
  const showOutput = output.length > 0 && !redundantOutput;
  const showDiff = diff.lines.length > 0;
  const openPath = described?.open ?? null;
  const canOpen = Boolean(openPath && onOpenPath);

  const hasBody = showDiff || showOutput || (status === "running" && !output) || (!input.parsed && input.raw.trim().length > 0);

  return (
    <div className="feed-item tool-row" data-kind={kind} data-status={status} data-open={open || undefined}>
      <div className="tool-row-head">
        <button
          type="button"
          className="tool-row-toggle"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          title={targetTitle || tool.name}
        >
          <span className="tool-row-icon" aria-hidden>
            <ToolIcon kind={kind} />
          </span>
          <span className="tool-row-verb">{verb}</span>
          {target && <span className="tool-row-target">{target}</span>}
          {stats && (stats.add > 0 || stats.del > 0) && (
            <span className="tool-row-stats" aria-label={`${stats.add} lines added, ${stats.del} lines removed`}>
              {stats.add > 0 && <span className="tool-diff-add">+{stats.add}</span>}
              {stats.del > 0 && <span className="tool-diff-del">−{stats.del}</span>}
            </span>
          )}
          <span className="tool-row-spacer" />
          {status === "running" && <span className="tool-row-spin" aria-label="Running" />}
          {status === "error" && <IconAlert size={12} className="tool-row-error-icon" />}
          <IconChevronDown size={12} className="tool-row-chevron" />
        </button>
        {canOpen && (
          <button
            type="button"
            className="tool-row-open"
            onClick={() => onOpenPath?.(openPath!)}
            aria-label={`Open ${target}`}
            title={`Open ${targetTitle}`}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M7 17 17 7" />
              <path d="M9 7h8v8" />
            </svg>
          </button>
        )}
      </div>

      {open && hasBody && (
        <div className="tool-row-body">
          {showDiff && (
            <div className="tool-diff" role="group" aria-label="Diff preview">
              {diff.lines.map((line, i) => (
                <div key={i} className="tool-diff-line" data-op={line.op}>
                  <span className="tool-diff-sign" aria-hidden>
                    {line.op === "add" ? "+" : "−"}
                  </span>
                  <span>{line.text || " "}</span>
                </div>
              ))}
              {diff.hidden > 0 && <div className="tool-diff-more">… {diff.hidden} more line{diff.hidden === 1 ? "" : "s"}</div>}
            </div>
          )}
          {status === "running" && !output && <div className="tool-row-hint">Still running…</div>}
          {showOutput && (
            <pre className="tool-row-output" data-error={status === "error" || undefined}>
              {output}
            </pre>
          )}
          {!input.parsed && !showDiff && input.raw.trim().length > 0 && (
            <pre className="tool-row-output" data-raw="true">
              {input.raw}
            </pre>
          )}
        </div>
      )}
    </div>
  );
});
