/**
 * SOLO — multi-chat store helpers shared by the live bridge and mock mode.
 *
 * Every chat is a self-contained conversation: its feed, task/auto-title,
 * opencode session id, cumulative telemetry and latency history. Only ONE chat
 * is loaded into the single Room at a time (`activeChatId`); the rest sit in
 * the sidebar list with their session frozen. Switching swaps the Room state
 * and resumes the chat's opencode session on the next message.
 */
import type { ChatSummary, FeedItem, LatencySample, LatencyStats, TokenTotals } from "../shared/protocol.ts";

export const FEED_PERSIST_LIMIT = 400;
export const HISTORY_LIMIT = 24;
/** Soft cap: beyond this, blank (never-used) chats are pruned; real chats are kept. */
export const MAX_CHATS = 100;
export const TITLE_MAX = 44;
export const RENAME_MAX = 80;

export interface StoredChat {
  id: string;
  /** Auto title from the first user message, or the user's rename. "" = unnamed. */
  title: string;
  /** True once the user renamed it — auto-title never overwrites. */
  renamed: boolean;
  pinned: boolean;
  createdAt: number;
  /** Last message / settle time; drives "5m ago" labels and recency sort. */
  updatedAt: number;
  task: string | null;
  /** opencode session backing this chat, if one was ever created. */
  sessionID: string | null;
  feed: FeedItem[];
  cost: number;
  tokens: TokenTotals;
  latency: LatencyStats | null;
  latencyHistory: LatencySample[];
}

let chatSeq = 0;

/** Short unique chat id (process-unique + time-ordered). */
export function newChatId(now = Date.now()): string {
  chatSeq = (chatSeq + 1) % 0xffffff;
  return `chat_${now.toString(36)}_${chatSeq.toString(36)}`;
}

export function freshTokens(): TokenTotals {
  return { input: 0, output: 0 };
}

export function newChat(now = Date.now()): StoredChat {
  return {
    id: newChatId(now),
    title: "",
    renamed: false,
    pinned: false,
    createdAt: now,
    updatedAt: now,
    task: null,
    sessionID: null,
    feed: [],
    cost: 0,
    tokens: freshTokens(),
    latency: null,
    latencyHistory: [],
  };
}

export function displayTitle(chat: StoredChat): string {
  return chat.title.trim() || "New chat";
}

/** First meaningful line of a message, whitespace collapsed, capped at TITLE_MAX. */
export function autoTitle(text: string): string {
  const line =
    text
      .split(/\r?\n/)
      .map((part) => part.replace(/\s+/g, " ").trim())
      .find(Boolean) ?? "";
  if (!line) return "";
  if (line.length <= TITLE_MAX) return line;
  return `${line.slice(0, TITLE_MAX - 1).trimEnd()}…`;
}

/** Sanitize a user-supplied rename; "" clears back to the automatic title. */
export function cleanRename(raw: string): string {
  return raw.replace(/\s+/g, " ").trim().slice(0, RENAME_MAX);
}

/** A chat with nothing in it: no user message and no agent session yet. */
export function isFreshChat(chat: StoredChat): boolean {
  return !chat.sessionID && !chat.feed.some((item) => item.kind === "user");
}

/** User + agent text messages and the latest snippet, for sidebar summaries. */
export function feedCounts(feed: FeedItem[]): { messageCount: number; preview: string } {
  let messageCount = 0;
  let preview = "";
  for (const item of feed) {
    if (item.kind !== "user" && item.kind !== "text") continue;
    messageCount++;
    const text = item.text.replace(/\s+/g, " ").trim();
    if (text) preview = text;
  }
  if (preview.length > 140) preview = `${preview.slice(0, 139)}…`;
  return { messageCount, preview };
}

export function summarizeChat(chat: StoredChat, activeId: string, running: boolean): ChatSummary {
  const { messageCount, preview } = feedCounts(chat.feed);
  const active = chat.id === activeId;
  return {
    id: chat.id,
    title: displayTitle(chat),
    renamed: chat.renamed,
    pinned: chat.pinned,
    createdAt: chat.createdAt,
    updatedAt: chat.updatedAt,
    messageCount,
    preview,
    active,
    running: active && running,
    hasSession: Boolean(chat.sessionID),
  };
}

/** Pinned first, then most recently active. */
export function compareChats(a: StoredChat, b: StoredChat): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  return b.updatedAt - a.updatedAt || b.createdAt - a.createdAt;
}

export function sortChats(chats: StoredChat[]): StoredChat[] {
  return chats.slice().sort(compareChats);
}
