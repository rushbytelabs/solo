/**
 * SOLO — export the active conversation as a clean Markdown transcript.
 */
import type { FeedItem } from "../../../shared/protocol";
import { cleanPromptForDisplay } from "./modes";

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function stamp(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function chatToMarkdown(opts: {
  title: string;
  feed: FeedItem[];
  exportedAt?: number;
}): string {
  const at = opts.exportedAt ?? Date.now();
  const title = opts.title.trim() || "Conversation";
  const lines: string[] = [`# ${title}`, "", `- Exported: ${stamp(at)}`, "", "---", ""];

  for (const item of opts.feed) {
    if (item.kind === "reasoning") continue;
    if (item.kind === "tool") {
      const { name, status } = item.tool;
      lines.push(`> Tool · \`${name}\` — ${status}`);
      lines.push("");
      continue;
    }
    const text = (item.kind === "user" ? cleanPromptForDisplay(item.text) : item.text).trim();
    const attached = item.kind === "user" ? item.attachments ?? [] : [];
    if (!text && attached.length === 0) continue;
    if (item.kind === "user") {
      lines.push("## You", "");
      if (attached.length > 0) {
        for (const a of attached) {
          const label = a.path ? `${a.name} (\`${a.path}\`)` : a.name;
          lines.push(`- Attached: ${label}${a.truncated ? " · truncated" : ""}`);
        }
        lines.push("");
      }
      if (text) lines.push(text, "");
    } else if (item.kind === "text") {
      lines.push("## SOLO", "", text, "");
    } else if (item.kind === "error") {
      lines.push("> **Error**", ">", ...text.split(/\r?\n/).map((l) => `> ${l}`), "");
    } else if (item.kind === "notice" || item.kind === "system") {
      lines.push(`> ${text.replace(/\r?\n/g, " ")}`, "");
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

/** File-system safe filename stem derived from the chat title. */
export function exportFileName(title: string): string {
  const stem = title
    .trim()
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\s+/g, " ")
    .replace(/^\.+|\.+$/g, "")
    .slice(0, 60)
    .trim();
  return `solo-${stem || "chat"}.md`;
}

/** Trigger a browser download for a text file. */
export function downloadTextFile(name: string, text: string, mime = "text/markdown;charset=utf-8"): void {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}
