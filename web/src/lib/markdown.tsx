import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { copyText } from "./format";

/**
 * Tiny, dependency-free markdown renderer for assistant replies.
 *
 * Supports the shapes a chat reply actually uses: paragraphs, headings,
 * bullet / numbered lists, fenced code blocks, blockquotes, rules, and inline
 * `code`, **bold**, *italic*, ~~strike~~ and [links](https://…). Everything is
 * rendered as React nodes — no HTML injection — and trims gracefully while a
 * reply is still streaming (unclosed fences / markers fall back to text).
 */

interface CodeBlock {
  type: "code";
  lang: string;
  text: string;
}
interface HeadingBlock {
  type: "heading";
  level: number;
  text: string;
}
interface ParagraphBlock {
  type: "paragraph";
  text: string;
}
interface ListBlock {
  type: "list";
  ordered: boolean;
  items: string[];
}
interface QuoteBlock {
  type: "quote";
  text: string;
}
interface RuleBlock {
  type: "rule";
}

type Block = CodeBlock | HeadingBlock | ParagraphBlock | ListBlock | QuoteBlock | RuleBlock;

const FENCE_RE = /^\s{0,3}(```+|~~~+)\s*([\w+#.-]*)\s*$/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE_RE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE_RE = /^\s{0,3}>\s?(.*)$/;
const LIST_RE = /^\s{0,3}(?:([-*+])|(\d+)[.)])\s+(.*)$/;

function isBlockStart(line: string): boolean {
  return (
    FENCE_RE.test(line) ||
    HEADING_RE.test(line) ||
    RULE_RE.test(line) ||
    QUOTE_RE.test(line) ||
    LIST_RE.test(line)
  );
}

function parseBlocks(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block (an unclosed fence while streaming still renders as code).
    const fence = FENCE_RE.exec(line);
    if (fence) {
      const marker = fence[1];
      const closeRe = new RegExp(`^\\s{0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}\\s*$`);
      const body: string[] = [];
      i++;
      while (i < lines.length && !closeRe.test(lines[i])) {
        body.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: "code", lang: fence[2] || "", text: body.join("\n") });
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      blocks.push({ type: "heading", level: heading[1].length, text: heading[2] });
      i++;
      continue;
    }

    if (RULE_RE.test(line)) {
      blocks.push({ type: "rule" });
      i++;
      continue;
    }

    const quote = QUOTE_RE.exec(line);
    if (quote) {
      const body: string[] = [quote[1]];
      i++;
      while (i < lines.length) {
        const next = QUOTE_RE.exec(lines[i]);
        if (!next) break;
        body.push(next[1]);
        i++;
      }
      blocks.push({ type: "quote", text: body.join("\n") });
      continue;
    }

    const list = LIST_RE.exec(line);
    if (list) {
      const ordered = Boolean(list[2]);
      const items: string[] = [list[3]];
      i++;
      while (i < lines.length) {
        const nextLine = lines[i];
        const nextItem = LIST_RE.exec(nextLine);
        if (nextItem) {
          if (Boolean(nextItem[2]) !== ordered) break;
          items.push(nextItem[3]);
          i++;
          continue;
        }
        // Continuation line for the previous item (indented, not a new block).
        if (nextLine.trim() && /^\s{2,}/.test(nextLine) && !isBlockStart(nextLine)) {
          items[items.length - 1] += `\n${nextLine.trim()}`;
          i++;
          continue;
        }
        break;
      }
      blocks.push({ type: "list", ordered, items });
      continue;
    }

    // Paragraph: swallow lines until a blank line or a new block construct.
    const para: string[] = [line];
    i++;
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) {
      para.push(lines[i]);
      i++;
    }
    blocks.push({ type: "paragraph", text: para.join("\n") });
  }

  return blocks;
}

function isSafeUrl(url: string): boolean {
  return /^(https?:|mailto:)/i.test(url);
}

function findClosing(text: string, marker: string, from: number): number {
  const end = text.indexOf(marker, from);
  if (end <= from) return -1;
  return end;
}

function findItalicClose(text: string, ch: string, from: number): number {
  for (let j = from + 1; j < text.length; j++) {
    if (text[j] !== ch) continue;
    const prev = text[j - 1];
    const next = text[j + 1] ?? "";
    if (!prev || /\s/.test(prev)) continue;
    if (ch === "_" && /[A-Za-z0-9]/.test(next)) continue;
    return j;
  }
  return -1;
}

function renderInline(text: string, keyBase: string): ReactNode[] {
  const out: ReactNode[] = [];
  let buf = "";
  let n = 0;
  const flush = () => {
    if (buf) {
      out.push(buf);
      buf = "";
    }
  };
  const push = (node: ReactNode) => {
    flush();
    out.push(node);
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i];

    // `inline code`
    if (ch === "`") {
      let ticks = 1;
      while (text[i + ticks] === "`") ticks++;
      const fence = "`".repeat(ticks);
      const end = text.indexOf(fence, i + ticks);
      if (end !== -1) {
        const inner = text.slice(i + ticks, end);
        push(
          <code key={`${keyBase}-c${n++}`} className="md-code-inline">
            {inner}
          </code>,
        );
        i = end + ticks;
        continue;
      }
    }

    // **bold** / __bold__
    if ((ch === "*" || ch === "_") && text[i + 1] === ch) {
      const marker = ch + ch;
      const end = findClosing(text, marker, i + 2);
      // For underscores don't mangle words like __init__ inside identifiers.
      const prev = text[i - 1] ?? "";
      const ok = ch === "*" || !/[A-Za-z0-9]/.test(prev);
      if (end !== -1 && ok) {
        const inner = text.slice(i + 2, end);
        push(<strong key={`${keyBase}-b${n++}`}>{renderInline(inner, `${keyBase}-b${n}`)}</strong>);
        i = end + 2;
        continue;
      }
    }

    // ~~strike~~
    if (ch === "~" && text[i + 1] === "~") {
      const end = findClosing(text, "~~", i + 2);
      if (end !== -1) {
        const inner = text.slice(i + 2, end);
        push(<del key={`${keyBase}-s${n++}`}>{renderInline(inner, `${keyBase}-s${n}`)}</del>);
        i = end + 2;
        continue;
      }
    }

    // *italic* / _italic_
    if (ch === "*" || ch === "_") {
      const prev = text[i - 1] ?? "";
      const next = text[i + 1] ?? "";
      const ok = (ch === "*" || !/[A-Za-z0-9]/.test(prev)) && Boolean(next) && !/\s/.test(next);
      if (ok) {
        const end = findItalicClose(text, ch, i + 1);
        if (end !== -1) {
          const inner = text.slice(i + 1, end);
          push(<em key={`${keyBase}-i${n++}`}>{renderInline(inner, `${keyBase}-i${n}`)}</em>);
          i = end + 1;
          continue;
        }
      }
    }

    // [label](url)
    if (ch === "[") {
      const m = /^\[([^\]]+)\]\(([^)\s]+)\)/.exec(text.slice(i));
      if (m && isSafeUrl(m[2])) {
        push(
          <a key={`${keyBase}-a${n++}`} href={m[2]} target="_blank" rel="noreferrer noopener">
            {renderInline(m[1], `${keyBase}-a${n}`)}
          </a>,
        );
        i += m[0].length;
        continue;
      }
    }

    buf += ch;
    i++;
  }

  flush();
  return out;
}

function sameBlock(a: Block, b: Block): boolean {
  if (a.type !== b.type) return false;
  switch (a.type) {
    case "code":
      return b.type === "code" && a.lang === b.lang && a.text === b.text;
    case "heading":
      return b.type === "heading" && a.level === b.level && a.text === b.text;
    case "paragraph":
      return b.type === "paragraph" && a.text === b.text;
    case "quote":
      return b.type === "quote" && a.text === b.text;
    case "list":
      return (
        b.type === "list" &&
        a.ordered === b.ordered &&
        a.items.length === b.items.length &&
        a.items.every((item, i) => item === b.items[i])
      );
    case "rule":
      return true;
  }
}

interface BlockViewProps {
  block: Block;
  blockKey: string;
  atEnd: boolean;
  cursor: ReactNode;
}

function sameBlockView(prev: BlockViewProps, next: BlockViewProps): boolean {
  if (prev.atEnd !== next.atEnd) return false;
  if (Boolean(prev.cursor) !== Boolean(next.cursor)) return false;
  return sameBlock(prev.block, next.block);
}

const CodeBlockView = memo(function CodeBlockView({ lang, text }: { lang: string; text: string }) {
  const [copied, setCopied] = useState(false);
  const [wrap, setWrap] = useState(false);
  const timer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  const copy = async () => {
    if (!(await copyText(text))) return;
    setCopied(true);
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1400);
  };

  const lines = useMemo(() => text.split("\n").length, [text]);

  return (
    <div className="md-code" data-wrap={wrap ? "on" : "off"}>
      <div className="md-code-head">
        <span className="md-code-lang">
          {lang || "code"}
          <span className="md-code-lines">{lines} {lines === 1 ? "line" : "lines"}</span>
        </span>
        <span className="md-code-actions">
          <button
            type="button"
            className="md-code-copy"
            onClick={() => setWrap((w) => !w)}
            aria-pressed={wrap}
            title="Toggle soft wrap"
          >
            {wrap ? "No wrap" : "Wrap"}
          </button>
          <button type="button" className="md-code-copy" onClick={() => void copy()} aria-label="Copy code block">
            {copied ? "Copied ✓" : "Copy"}
          </button>
        </span>
      </div>
      <pre>
        <code>{text}</code>
      </pre>
    </div>
  );
});

/**
 * One rendered markdown block. Memoized by block content so a streaming reply
 * only re-renders the block that is actually growing — earlier finished
 * paragraphs, lists and code blocks stay untouched.
 */
const BlockView = memo(function BlockView({ block, blockKey, atEnd, cursor }: BlockViewProps) {
  switch (block.type) {
    case "code":
      return <CodeBlockView lang={block.lang} text={block.text} />;
    case "heading": {
      const level = Math.min(4, Math.max(1, block.level));
      const Tag = `h${level}` as "h1" | "h2" | "h3" | "h4";
      return <Tag>{renderInline(block.text, blockKey)}</Tag>;
    }
    case "rule":
      return <hr />;
    case "quote":
      return <blockquote>{renderInline(block.text, blockKey)}</blockquote>;
    case "list": {
      const Tag = block.ordered ? "ol" : "ul";
      return (
        <Tag>
          {block.items.map((item, itemIndex) => (
            <li key={`${blockKey}-${itemIndex}`}>{renderInline(item, `${blockKey}-${itemIndex}`)}</li>
          ))}
        </Tag>
      );
    }
    case "paragraph":
    default:
      return (
        <p>
          {renderInline(block.type === "paragraph" ? block.text : "", blockKey)}
          {atEnd ? cursor : null}
        </p>
      );
  }
}, sameBlockView);

interface MarkdownProps {
  text: string;
  /** Show the blinking cursor inside the last paragraph while streaming. */
  streaming?: boolean;
}

/**
 * Memoized on the two primitives it actually depends on, so finished replies
 * never re-parse and the streaming reply re-parses at most once per frame.
 */
export const Markdown = memo(function Markdown({ text, streaming }: MarkdownProps) {
  const cursor = streaming ? <span className="stream-cursor" aria-hidden /> : null;
  const blocks = parseBlocks(text);
  if (blocks.length === 0) {
    return cursor ? (
      <div className="md">
        <p>{cursor}</p>
      </div>
    ) : null;
  }

  return (
    <div className="md">
      {blocks.map((block, index) => {
        const key = `b${index}`;
        const atEnd = index === blocks.length - 1;
        return <BlockView key={key} block={block} blockKey={key} atEnd={atEnd} cursor={atEnd ? cursor : null} />;
      })}
      {cursor && blocks[blocks.length - 1].type !== "paragraph" ? <p>{cursor}</p> : null}
    </div>
  );
});
