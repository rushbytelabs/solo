/**
 * SOLO — live agent bridge.
 *
 * One real agent session on the workspace directory with ONE hardcoded
 * model: SOLO-1 at variant "max". There is no catalog, no model picker and
 * no set-model command.
 *
 *  - starts and owns a private runtime, falling back to any healthy local
 *    service already registered on the machine
 *  - creates one session pinned to MODEL (providerID + id + variant)
 *  - translates the runtime's /api/event stream into one agent feed
 *  - rotates to the next healthy runtime when one reports a limit, and
 *    replays the prompt there without the user lifting a finger
 *  - tracks workspace diffs (WorkspaceTracker)
 *
 * Everything degrades gracefully: if the runtime or a provider is unavailable
 * the room shows a readable error and stays responsive.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { Service } from "@opencode/client/service";
import type {
  AgentCore,
  ClientCommand,
  CommandResult,
  FeedItem,
  LatencySample,
  LatencyStats,
  TokenTotals,
  ToolRun,
} from "../shared/protocol.ts";
import { MODEL, soloModel } from "../shared/protocol.ts";
import {
  FEED_PERSIST_LIMIT,
  HISTORY_LIMIT,
  MAX_CHATS,
  RENAME_MAX,
  autoTitle,
  cleanRename,
  displayTitle,
  freshTokens,
  isFreshChat,
  newChat,
  newChatId,
  sortChats,
  summarizeChat,
  type StoredChat,
} from "./chats.ts";
import { Room, createInitialState, uid } from "./state.ts";
import type { RoomService } from "./service.ts";
import { WorkspaceTracker } from "./workspace.ts";
import { EgressManager } from "./egress.ts";
import { spawnOwnRuntime, type OwnRuntime } from "./runtime.ts";
import { isIntelCommand, planToText, type IntelCommandHost } from "./intelligence/commands.ts";
import { toFeedAttachments } from "./intelligence/attachments.ts";
import { LiveIntelligence } from "./intelligence/live-adapter.ts";
import { handleIntelOp, type IntelOpHost, type IntelOpResult } from "./intelligence/ops.ts";

type Endpoint = {
  url: string;
  headers: Record<string, string>;
  /** Epoch ms until which this service is skipped (free usage limit reached). */
  limitedUntil: number;
};

interface QueuedPrompt {
  /** opencode inbox id returned by the prompt POST ("" when unknown). */
  id: string;
  text: string;
  /** True once opencode started answering it (`session.inbox.delivered`). */
  delivered: boolean;
}

interface Turn {
  sawActivity: boolean;
  /** Final assistant text parts for this turn (from session.text.ended). */
  textParts: string[];
  /** Epoch ms when the prompt behind this turn was sent. */
  startedAt: number;
  /** Number of queued follow-ups the execution has not absorbed yet. */
  queued: number;
  /**
   * Queued follow-ups registered against their opencode inbox id. opencode
   * answers a queued prompt as an extra step of the SAME execution (signalled
   * by `session.inbox.delivered`), so a delivered entry is not re-armed.
   */
  queue?: QueuedPrompt[];
  /** True once a completed turn has been re-armed for a queued prompt. */
  armed?: boolean;
  /** Prompt this turn is answering — replayed after an endpoint rotation. */
  prompt?: string;
  /** How many endpoints this turn has already rotated away from. */
  rotations?: number;
  /** Time to first streamed token (any text/reasoning delta), once observed. */
  ttftMs?: number;
  /** Epoch ms of the first streamed token. */
  firstTokenAt?: number;
  /** Epoch ms of the last streamed delta. */
  lastDeltaAt?: number;
  /** Streamed text + reasoning characters seen this turn (tok/s fallback). */
  streamedChars?: number;
  /** Session usage baseline when this turn began (for per-turn deltas). */
  usageStart?: TokenTotals;
  /** Session cost baseline when this turn began. */
  costStart?: number;
  /** True once telemetry has been published for this turn. */
  published?: boolean;
}

interface TextRef {
  itemId: string;
  kind: "text" | "reasoning";
  text: string;
  /** True after the item has been sealed by its *.ended event. */
  finalized?: boolean;
}

interface ToolRef {
  itemId: string;
  name: string;
  input: string;
  inputFinal: boolean;
  /** True once a tool-call registry entry exists (avoids re-registering on progress). */
  called?: boolean;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function str(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (isRecord(part) && part.type === "text" && typeof part.text === "string") parts.push(part.text);
    else if (isRecord(part) && part.type === "file") parts.push(`[file] ${str(part.name) || str(part.uri)}`);
  }
  return parts.join("\n");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** How long a service is skipped after it reports a free-usage limit. */
/** A cold runtime may take tens of seconds to warm up before accepting the first prompt. */
const PROMPT_TIMEOUT_MS = 120_000;

/** Workspace backstop polling: fast while the agent runs, slow while idle (watcher is primary). */
const RUNNING_POLL_MS = 2500;
const IDLE_POLL_MS = 15_000;

const LIMIT_COOLDOWN_MS = 10 * 60_000;
/** Floor/ceiling for an explicit retry window parsed out of a provider error. */
const LIMIT_RETRY_MIN_MS = 30_000;
const LIMIT_RETRY_MAX_MS = 60 * 60_000;

/** Shown only when a limit hit and there was no prompt to keep queued. */
const ALL_LIMITED_MESSAGE =
  "The model is temporarily unavailable on every route. Try again in a few minutes.";

const LIMIT_RE =
  /free usage limit|usage limit|rate.?limit|quota|too many requests|credit balance|insufficient credit|limit (?:reached|exceeded)|\b429\b/i;

/** True when a provider error reads like a free-usage / quota / rate limit. */
export function isUsageLimitMessage(message: string): boolean {
  return LIMIT_RE.test(message);
}

const RETRY_UNIT_MS: Record<string, number> = {
  s: 1_000,
  sec: 1_000,
  secs: 1_000,
  second: 1_000,
  seconds: 1_000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
};

/**
 * Pull an explicit retry window out of a provider error ("try again in 3
 * minutes", "retry-after: 90"). Returns null when the message carries none.
 */
export function parseLimitDelayMs(message: string): number | null {
  const rel =
    /(?:try again|retry|resets?|available|wait)\s*(?:in|after)?\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\b/i.exec(
      message,
    );
  if (rel) {
    const unit = RETRY_UNIT_MS[rel[2].toLowerCase()] ?? 60_000;
    const value = Number(rel[1]);
    if (Number.isFinite(value) && value > 0) return Math.round(value * unit);
  }
  const after = /retry-after\s*[:=]\s*(\d+)\b/i.exec(message);
  if (after) {
    const value = Number(after[1]);
    if (Number.isFinite(value) && value > 0) return value * 1_000;
  }
  return null;
}

/** Cooldown before retrying a limited endpoint: parsed hint, clamped, else default. */
function retryDelayMs(message: string): number {
  const parsed = parseLimitDelayMs(message);
  if (parsed === null) return LIMIT_COOLDOWN_MS;
  return Math.min(Math.max(parsed, LIMIT_RETRY_MIN_MS), LIMIT_RETRY_MAX_MS);
}

/** Local HH:MM label for a timestamp. */
function clockLabel(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/**
 * A prompt kept alive across a rate limit: the user's message stays in the
 * feed, the run is idle, and a timer retries it once an endpoint's cooldown
 * expires. Scoped to one chat; navigating away or stopping cancels it.
 */
interface ParkedPrompt {
  chatId: string;
  texts: string[];
  /** Epoch ms of the next automatic attempt. */
  resumeAt: number;
  /** Automatic attempts already made (0 = the original send). */
  attempts: number;
  /** Feed item of the "stays queued" note, updated in place on each retry. */
  noteId?: string;
}

interface Registration {
  url: string;
  password?: string;
  username: string;
}

function readRegistration(file: string): Registration | null {
  try {
    if (!existsSync(file)) return null;
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!isRecord(raw) || typeof raw.url !== "string") return null;
    return {
      url: raw.url.replace(/\/+$/, ""),
      password: typeof raw.password === "string" ? raw.password : undefined,
      username: typeof raw.username === "string" && raw.username ? raw.username : "opencode",
    };
  } catch {
    return null;
  }
}

function endpointFromRegistration(reg: Registration): Endpoint {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (reg.password) {
    headers.authorization = `Basic ${Buffer.from(`${reg.username}:${reg.password}`).toString("base64")}`;
  }
  return { url: reg.url, headers, limitedUntil: 0 };
}

async function probeEndpoint(ep: Endpoint, timeoutMs = 2500): Promise<boolean> {
  try {
    const res = await fetch(`${ep.url}/api/info`, { headers: ep.headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return false;
    const info: unknown = await res.json().catch(() => null);
    return isRecord(info) && typeof info.version === "string";
  } catch {
    return false;
  }
}

/**
 * Every healthy opencode service registered on this machine, in registration
 * order (standard state dir first, then desktop-bundled services). Falls back
 * to @opencode/client's ensure() to spawn a background service when none is up.
 */
async function discoverEndpoints(): Promise<Endpoint[]> {
  // Explicit pin (optional): SOLO_OPENCODE_URL=http://127.0.0.1:4096 plus
  // SOLO_OPENCODE_PASSWORD / SOLO_OPENCODE_USERNAME skips registration discovery.
  const pin = (process.env.SOLO_OPENCODE_URL || "").trim();
  if (pin) {
    return [
      endpointFromRegistration({
        url: pin.replace(/\/+$/, ""),
        password: process.env.SOLO_OPENCODE_PASSWORD || undefined,
        username: process.env.SOLO_OPENCODE_USERNAME || "opencode",
      }),
    ];
  }
  const candidates: Endpoint[] = [];
  const seen = new Set<string>();
  for (const file of registrationCandidates()) {
    const reg = readRegistration(file);
    if (!reg || seen.has(reg.url)) continue;
    seen.add(reg.url);
    candidates.push(endpointFromRegistration(reg));
  }
  const health = await Promise.all(candidates.map(async (ep) => ((await probeEndpoint(ep)) ? ep : null)));
  const live = health.filter((ep): ep is Endpoint => ep !== null);
  if (live.length > 0) return live;

  try {
    const ensured = await Promise.race([Service.ensure(), sleep(12_000).then(() => undefined)]);
    if (ensured && typeof ensured.url === "string") {
      const raw = Service.headers(ensured as Parameters<typeof Service.headers>[0]);
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (raw && typeof raw.authorization === "string") headers.authorization = raw.authorization;
      return [{ url: ensured.url.replace(/\/+$/, ""), headers, limitedUntil: 0 }];
    }
  } catch {
    /* none */
  }
  return [];
}

/**
 * Service registration files checked before spawning a background opencode.
 * Besides the standard state dir, the Arcode desktop bundles its own opencode
 * service and registers it under %APPDATA%\ai.arcode.desktop.dev\opencode\.
 */
export function registrationCandidates(): string[] {
  const home = homedir();
  const files: string[] = [];
  const add = (file: string) => {
    if (!files.includes(file)) files.push(file);
  };
  add(path.join(process.env.XDG_STATE_HOME || path.join(home, ".local", "state"), "opencode", "service.json"));
  const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
  const arcode = path.join(appData, "ai.arcode.desktop.dev", "opencode");
  add(path.join(arcode, "service-local.json"));
  add(path.join(arcode, "service.json"));
  return files;
}

/** Readable text from an opencode Session.StructuredError (object or string). */
function structuredErrorText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (!isRecord(value)) return "";
  const msg = str(value.message).trim();
  const body = isRecord(value.response) ? str(value.response.body).trim() : "";
  return msg || body || str(value.type).trim();
}

/** Short, route-free error text (never echoes the request). */
function cleanError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const idx = raw.indexOf("→");
  const cleaned = idx >= 0 ? raw.slice(idx + 1).trim() : raw;
  return truncate(cleaned || "request failed", 300);
}

/** Keys in a tool input that carry a file path. */
const PATH_KEYS = new Set(["filepath", "file_path", "path", "file"]);

/** Tool names that can change workspace files (read-only tools never count). */
const MUTATING_TOOL_RE = /(edit|write|patch|apply|create|replace|move|rename|delete|remove|notebook)/i;
/** Tool names that run a terminal command. */
const COMMAND_TOOL_RE = /(bash|shell|exec|command|terminal|run)/i;

/** Extract the command string from a terminal tool's JSON input. */
function toolCommandFromInput(input: string): string | null {
  if (!input) return null;
  try {
    const parsed: unknown = JSON.parse(input);
    if (isRecord(parsed)) {
      const c = parsed.command ?? parsed.cmd ?? parsed.script;
      if (typeof c === "string" && c.trim()) return c.trim().slice(0, 600);
    }
  } catch {
    /* non-JSON input: no command */
  }
  return null;
}

/** Extract touched files from an apply_patch-style payload. */
function patchFilesFromInput(input: string): string[] {
  const files: string[] = [];
  const re = /\*\*\* (?:Update|Add|Delete|Move to) File: ([^\r\n]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(input || "")) !== null) {
    const f = m[1].trim();
    if (f) files.push(f);
  }
  return files;
}

/**
 * Execution contract prepended to the first prompt of every new live session
 * (and re-sent after an endpoint rotation, which starts a fresh session). It
 * shapes the behavior of a long-running coding agent — own the outcome, stay
 * in scope, persist through failures, verify with real checks, close tight.
 */
const RUN_CONTRACT = [
  "[SOLO execution contract — follow strictly for the whole task]",
  "1. Own the outcome. Work end-to-end without asking permission or narrating instead of acting: inspect, plan briefly to yourself, implement, verify. Ask only when a missing credential or an ambiguous destructive action truly blocks you; otherwise pick the safest sensible default and mention it in Note.",
  "2. Stay in scope and keep the tree safe. Touch only the files the task needs; preserve unrelated uncommitted changes; never force-push, hard-reset, delete data or run destructive commands unless explicitly asked.",
  "3. Inspect surgically. Prefer targeted search and reads over dumping whole files; batch independent reads and searches in parallel; never re-read what you already know.",
  "4. Edit in one pass. Use exact-match edits or complete production-grade files that match the project's existing style, naming, types and patterns. No stubs, no TODOs, no placeholders, no dead code, no unnecessary dependencies.",
  "5. Persist. When a tool call or check fails, read the actual error, fix the cause and try a different approach. Never stop at a plan, a partial fix or 'you can now…' — the task is done only when the change is complete and verified.",
  "6. Verify with real checks. Run the project's own typecheck / tests / build / lint for what you touched, fix every failure you caused, and never claim a check passed unless you ran it.",
  "7. Close compactly: **Changed** (paths + what), **Verified** (commands + outcome), **Note** (one line: assumptions or blockers). No preamble, no filler, no restating the request, no raw chain-of-thought.",
  "[/SOLO execution contract]",
].join("\n");

/** Short reminder appended to follow-up prompts in an existing session. */
const FOLLOWUP_HINT =
  "[SOLO] Same execution contract: finish the task end-to-end without asking to continue, edit in one pass, run real checks, then reply with Changed / Verified / Note only.";

function wirePrompt(text: string, followup: boolean): string {
  return followup ? `${FOLLOWUP_HINT}\n\n${text}` : `${RUN_CONTRACT}\n\n${text}`;
}

/** Cheap char-based token estimate (~4 chars/token, floor 1 for any text). */
function estimateTokens(text: string): number {
  return text.length === 0 ? 0 : Math.max(1, Math.round(text.length / 4));
}

/** A streaming window shorter than this is a single coalesced burst, not a rate. */
const MIN_STREAM_WINDOW_MS = 40;
/** Sanity ceiling for tok/s telemetry (unchanged from the v0.4 formula). */
const MAX_TOKENS_PER_SEC = 9999;

function compactCount(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

function copyTokens(t: TokenTotals): TokenTotals {
  const out: TokenTotals = { input: t.input, output: t.output };
  if (t.reasoning !== undefined) out.reasoning = t.reasoning;
  if (t.cacheRead !== undefined) out.cacheRead = t.cacheRead;
  if (t.cacheWrite !== undefined) out.cacheWrite = t.cacheWrite;
  return out;
}

/** Sum two token totals field by field (undefined only when both sides lack the field). */
function addTokens(a: TokenTotals, b: TokenTotals): TokenTotals {
  const out: TokenTotals = { input: a.input + b.input, output: a.output + b.output };
  for (const key of ["reasoning", "cacheRead", "cacheWrite"] as const) {
    const sum = (a[key] ?? 0) + (b[key] ?? 0);
    if (a[key] !== undefined || b[key] !== undefined) out[key] = sum;
  }
  return out;
}

function finiteCount(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.round(v)) : undefined;
}

/**
 * Parse opencode's TokenUsageInfo (cumulative session totals):
 * `{ input, output, reasoning, cache: { read, write } }`.
 */
function tokensFrom(info: unknown): TokenTotals | null {
  if (!isRecord(info)) return null;
  const input = finiteCount(info.input);
  const output = finiteCount(info.output);
  if (input === undefined && output === undefined) return null;
  const out: TokenTotals = { input: input ?? 0, output: output ?? 0 };
  const reasoning = finiteCount(info.reasoning);
  if (reasoning !== undefined) out.reasoning = reasoning;
  const cache = isRecord(info.cache) ? info.cache : null;
  const cacheRead = finiteCount(cache?.read);
  const cacheWrite = finiteCount(cache?.write);
  if (cacheRead !== undefined) out.cacheRead = cacheRead;
  if (cacheWrite !== undefined) out.cacheWrite = cacheWrite;
  return out;
}

// ── multi-chat persistence across restarts (.solo/chats.json) ─────────────

/** Bumped when the persisted shape changes. v1 = single session.json, v2 = multi-chat. */
const STATE_VERSION = 2;
/** Debounce for writing `.solo/chats.json` after a chat settles. */
const PERSIST_DEBOUNCE_MS = 250;

function finitePositive(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
}

function cleanChatId(raw: string): string {
  return /^[A-Za-z0-9_-]{3,64}$/.test(raw) ? raw : "";
}

/** Sanitize one persisted chat; returns null when the record carries nothing. */
function sanitizeChatRecord(raw: unknown): StoredChat | null {
  if (!isRecord(raw)) return null;
  const feed = sanitizeFeed(raw.feed);
  const sessionID = str(raw.sessionID) || null;
  const task = typeof raw.task === "string" ? raw.task : null;
  const title = cleanRename(str(raw.title));
  const id = cleanChatId(str(raw.id));
  // A blank chat (fresh "New chat") is legitimate state and must survive a
  // restart; only a record with no id and nothing at all is junk.
  if (!id && !sessionID && feed.length === 0 && !title) return null;
  const createdAt = finitePositive(raw.createdAt) ?? Date.now();
  const updatedAt = finitePositive(raw.updatedAt) ?? createdAt;
  const history = sanitizeHistory(raw.latencyHistory);
  const lastSample = history[history.length - 1];
  const latency =
    sanitizeLatency(raw.latency) ??
    (lastSample
      ? { ttftMs: lastSample.ttftMs, tokensPerSec: lastSample.tokensPerSec, totalMs: lastSample.totalMs ?? null }
      : null);
  return {
    id: id || newChatId(createdAt),
    title,
    renamed: raw.renamed === true,
    pinned: raw.pinned === true,
    createdAt,
    updatedAt,
    task,
    sessionID,
    feed,
    cost: Math.round(num(raw.cost) * 100000) / 100000,
    tokens: tokensFrom(raw.tokens) ?? freshTokens(),
    latency,
    latencyHistory: history,
  };
}

/** Migrate a v1 single-session file into one chat so nothing is lost on upgrade. */
function migrateLegacySession(raw: unknown): StoredChat | null {
  if (!isRecord(raw) || raw.version !== 1) return null;
  const sessionID = str(raw.sessionID);
  if (!sessionID) return null;
  const feed = sanitizeFeed(raw.feed);
  if (feed.length === 0) return null;
  const savedAt = finitePositive(raw.savedAt) ?? Date.now();
  const task = typeof raw.task === "string" ? raw.task : null;
  const firstUser = feed.find((it) => it.kind === "user");
  const title = autoTitle(firstUser && firstUser.kind === "user" ? firstUser.text : (task ?? ""));
  const history = sanitizeHistory(raw.latencyHistory);
  return {
    id: newChatId(savedAt),
    title,
    renamed: false,
    pinned: false,
    createdAt: savedAt,
    updatedAt: savedAt,
    task,
    sessionID,
    feed,
    cost: 0,
    tokens: freshTokens(),
    latency: sanitizeLatency(raw.latency),
    latencyHistory: history,
  };
}

interface PersistedState {
  activeChatId: string;
  chats: StoredChat[];
}

function parsePersistedChats(raw: unknown): PersistedState | null {
  if (!isRecord(raw) || raw.version !== STATE_VERSION || !Array.isArray(raw.chats)) return null;
  const seen = new Set<string>();
  const chats: StoredChat[] = [];
  for (const item of raw.chats) {
    const chat = sanitizeChatRecord(item);
    if (!chat || seen.has(chat.id)) continue;
    seen.add(chat.id);
    chats.push(chat);
  }
  if (chats.length === 0) return null;
  let active = cleanChatId(str(raw.activeChatId));
  if (!seen.has(active)) active = sortChats(chats)[0].id;
  return { activeChatId: active, chats };
}

function sanitizeToolRun(raw: unknown, id: string): ToolRun | null {
  if (!isRecord(raw)) return null;
  const status = raw.status === "running" || raw.status === "done" || raw.status === "error" ? raw.status : "error";
  const tool: ToolRun = {
    callID: str(raw.callID) || id,
    name: str(raw.name) || "tool",
    // A persisted running tool was cut off; never restore it as live.
    status: status === "running" ? "error" : status,
  };
  if (typeof raw.input === "string") tool.input = raw.input;
  if (typeof raw.output === "string") tool.output = raw.output;
  else if (status === "running") tool.output = "Stopped";
  if (Array.isArray(raw.files)) tool.files = raw.files.filter((f): f is string => typeof f === "string");
  return tool;
}

function sanitizeFeed(value: unknown): FeedItem[] {
  if (!Array.isArray(value)) return [];
  const out: FeedItem[] = [];
  for (const raw of value) {
    if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.at !== "number" || !Number.isFinite(raw.at)) continue;
    if (raw.kind === "tool") {
      const tool = sanitizeToolRun(raw.tool, raw.id);
      if (tool) out.push({ id: raw.id, at: raw.at, kind: "tool", tool });
    } else if (
      raw.kind === "text" ||
      raw.kind === "reasoning" ||
      raw.kind === "user" ||
      raw.kind === "error" ||
      raw.kind === "system" ||
      raw.kind === "notice"
    ) {
      if (typeof raw.text === "string") out.push({ id: raw.id, at: raw.at, kind: raw.kind, text: raw.text });
    }
  }
  return out.slice(-FEED_PERSIST_LIMIT);
}

function sanitizeLatency(raw: unknown): LatencyStats | null {
  if (!isRecord(raw)) return null;
  const ttftMs = typeof raw.ttftMs === "number" && Number.isFinite(raw.ttftMs) ? raw.ttftMs : null;
  const tokensPerSec =
    typeof raw.tokensPerSec === "number" && Number.isFinite(raw.tokensPerSec) ? raw.tokensPerSec : null;
  const totalMs = typeof raw.totalMs === "number" && Number.isFinite(raw.totalMs) ? raw.totalMs : null;
  if (ttftMs === null && tokensPerSec === null && totalMs === null) return null;
  return { ttftMs, tokensPerSec, totalMs };
}

function sanitizeHistory(value: unknown): LatencySample[] {
  if (!Array.isArray(value)) return [];
  const out: LatencySample[] = [];
  for (const raw of value) {
    if (!isRecord(raw) || typeof raw.at !== "number" || !Number.isFinite(raw.at)) continue;
    const base = sanitizeLatency(raw);
    if (!base) continue;
    const sample: LatencySample = { at: raw.at, ...base };
    for (const key of ["input", "output", "reasoning", "cacheRead"] as const) {
      const n = finiteCount(raw[key]);
      if (n !== undefined) sample[key] = n;
    }
    out.push(sample);
  }
  return out.slice(-HISTORY_LIMIT);
}

/** True when a remote session's model matches the one hardcoded model (or is absent). */
function sessionModelMatches(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (!isRecord(value)) return false;
  return str(value.providerID) === MODEL.providerID && str(value.id) === MODEL.id;
}

export class LiveService implements RoomService {
  readonly mock = false;
  readonly room: Room;

  private readonly workspaceDir: string;
  private readonly port: number;
  private endpoint: Endpoint | null = null;
  /** Every healthy opencode service found at boot; rotation walks this list. */
  private endpoints: Endpoint[] = [];
  private disposed = false;

  private tracker: WorkspaceTracker;

  // Turn tracking
  private awaiting = false;
  private turn: Turn | null = null;
  /** Last retry attempt surfaced, so a replayed event doesn't spam the feed. */
  private retryNote = "";
  /**
   * Totals earned in earlier opencode sessions of the active chat. opencode
   * reports usage cumulatively per session, so after a rotation or a lost
   * session this carry is added back to keep the chat's totals monotonic.
   */
  private carry: { cost: number; tokens: TokenTotals } = { cost: 0, tokens: { input: 0, output: 0 } };

  // Limit parking: the prompt kept alive while every endpoint is rate-limited,
  // plus the timer that retries it once a cooldown expires.
  private parked: ParkedPrompt | null = null;
  private parkedTimer: ReturnType<typeof setTimeout> | null = null;

  // Intelligence runtime: modes, tasks, timeline, checkpoints, approvals, policy.
  private intel: LiveIntelligence;
  /** Paused external run waiting for `task-resume`. */
  private pausedRun: { taskId: string | null; prompt: string } | null = null;

  // Streaming item lookup
  private texts = new Map<string, TextRef>();
  private reasoning = new Map<string, TextRef>();
  private tools = new Map<string, ToolRef>();
  private toolNames = new Map<string, string>();
  private toolFiles = new Map<string, string[]>();

  // Prompt POSTs in flight: hold their first events until the turn is fully armed.
  private delivering = 0;
  private deferred: unknown[] = [];

  // Streaming coalescer: deltas arriving inside one frame are merged into a
  // single `feed` upsert (at most ~60/sec) instead of one SSE frame per token.
  private readonly streamFlushMs = 16;
  private pendingText = new Set<TextRef>();
  private pendingTools = new Map<ToolRef, { status: "running" | "done" | "error"; output?: string }>();
  private streamFlushTimer: ReturnType<typeof setTimeout> | null = null;

  // Warm session pool: an idle, pinned session is created ahead of time so
  // the next `start` skips the session-create + model-pin round-trips.
  private warm: { id: string; endpointUrl: string } | null = null;
  private warming: Promise<void> | null = null;

  // Chat store: every conversation (active one mirrored into `room.state`),
  // the active chat id, and a debounced writer for `.solo/chats.json`.
  private chats = new Map<string, StoredChat>();
  private activeChatId = "";
  /** Feed ids of UI-only system notes that must never be persisted. */
  private transientIds = new Set<string>();
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private persistWarned = false;

  // Blocking interactive requests already answered (dedupe replays).
  private answeredPermissions = new Set<string>();
  private answeredForms = new Set<string>();

  private eventAbort: AbortController | null = null;
  private bootPromise: Promise<void>;
  /** Local egress proxy + rotation (hidden free-limit reset). */
  private egress: EgressManager | null = null;
  private egressEndpoint: Endpoint | null = null;
  private egressPrepare: Promise<boolean> | null = null;
  /** Private runtime spawned and owned by SOLO (independent of other apps). */
  private runtime: OwnRuntime | null = null;
  private runtimeExits: number[] = [];

  constructor(opts: { workspaceDir: string; port: number }) {
    this.workspaceDir = opts.workspaceDir;
    this.port = opts.port;
    this.room = new Room(
      createInitialState({
        mock: false,
        workspaceDir: opts.workspaceDir,
        branch: null,
      }),
    );
    this.tracker = new WorkspaceTracker({
      dir: opts.workspaceDir,
      onState: (ws) => this.room.setWorkspace(ws),
      log: (level, text) => this.log(level, text),
    });
    this.intel = new LiveIntelligence({
      workspaceDir: opts.workspaceDir,
      publish: (state) => this.room.setIntelligence(state),
      publishTimeline: (event) => this.room.pushTimeline(event),
      runtimeHealth: async () => this.runtimeHealthSnapshot(),
    });
    this.bootPromise = this.boot();
  }

  /** Health probe for the intelligence provider card (no secrets). */
  private async runtimeHealthSnapshot(): Promise<{ ok: boolean; latencyMs?: number | null; message?: string; endpoint?: string }> {
    const ep = this.endpoint;
    if (!ep) return { ok: false, latencyMs: null, message: "Runtime not connected" };
    const started = Date.now();
    try {
      await this.api("GET", "/api/health", undefined, 4000);
      return { ok: true, latencyMs: Date.now() - started, endpoint: ep.url };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - started, message: errorMessage(err), endpoint: ep.url };
    }
  }

  /** Intelligence operations for HTTP routes (shared with the mock service). */
  intelOp(op: string, body: Record<string, unknown>): Promise<IntelOpResult> {
    const host: IntelOpHost = {
      engine: this.intel.engine,
      memory: this.intel.memory,
      checkpoints: this.intel.checkpoints,
      registry: this.intel.registry,
      attachments: this.intel.attachments,
      pushNow: () => this.intel.pushNow(),
    };
    return handleIntelOp(host, op, body);
  }

  /** Wait until boot finished (used by index/smoke). Never rejects. */
  ready(): Promise<void> {
    return this.bootPromise;
  }

  /** Base URL of the agent runtime the bridge is talking to (diagnostics). */
  get serviceUrl(): string | null {
    return this.endpoint?.url ?? null;
  }

  /** True when the bridge is talking to the private runtime SOLO spawned itself. */
  get ownsRuntime(): boolean {
    return Boolean(this.runtime && this.endpoint && this.runtime.endpoint.url === this.endpoint.url);
  }

  /**
   * Endpoints for the bridge: SOLO's own private runtime first, then any
   * healthy registered local service (or an explicit SOLO_OPENCODE_URL pin).
   */
  private async acquireEndpoints(): Promise<Endpoint[]> {
    if ((process.env.SOLO_OPENCODE_URL || "").trim()) return discoverEndpoints();
    try {
      const rt = await spawnOwnRuntime({
        cwd: this.workspaceDir,
        logFile: path.join(this.workspaceDir, ".solo", "runtime.log"),
      });
      const previous = this.runtime;
      this.runtime = rt;
      rt.onExit = (code) => this.onRuntimeExit(rt, code);
      if (previous) void previous.stop().catch(() => {});
      return [{ ...rt.endpoint, limitedUntil: 0 }];
    } catch (err) {
      this.log("warn", `Private agent runtime unavailable (${errorMessage(err)}); checking local services.`);
      return discoverEndpoints();
    }
  }

  /** Restart the private runtime after an unexpected exit (bounded against crash loops). */
  private onRuntimeExit(rt: OwnRuntime, code: number | null): void {
    if (this.disposed || this.runtime !== rt) return;
    this.runtime = null;
    const now = Date.now();
    this.runtimeExits = this.runtimeExits.filter((t) => now - t < 120_000);
    this.runtimeExits.push(now);
    if (!this.endpoint || this.endpoint.url !== rt.endpoint.url) return;
    if (this.runtimeExits.length > 4) {
      const message = "The agent runtime stopped unexpectedly. Press Reconnect to restart it.";
      this.room.patchRoom({ error: message });
      this.log("error", `Agent runtime exited (code ${code ?? "?"}); restart limit reached.`);
      return;
    }
    this.log("warn", `Agent runtime exited (code ${code ?? "?"}) — restarting.`);
    setTimeout(() => {
      if (!this.disposed) void this.reconnect();
    }, 350);
  }

  // ══════════════════════════════════════════════════════════════════════
  // Boot
  // ══════════════════════════════════════════════════════════════════════

  private log(level: "info" | "warn" | "error", text: string): void {
    this.room.log(level, text);
  }

  private async boot(): Promise<void> {
    try {
      // 1. Independent boot work runs in parallel: workspace git init/state,
      //    the private agent runtime spawn, and the egress sidecar start.
      const trackerInit = this.tracker.init();
      const egress = new EgressManager({
        workspaceDir: this.workspaceDir,
        runtimeDir: path.join(this.workspaceDir, ".solo"),
        log: (level, text) => this.log(level, text),
      });
      this.egress = egress;
      const egressStart = egress.start().catch((err) => {
        this.log("warn", `Free-limit rotation unavailable: ${errorMessage(err)}`);
        return false;
      });

      // 2. Acquire the agent runtime: SOLO's own private runtime first, then
      //    any healthy registered local service as a fallback.
      const eps = await this.acquireEndpoints();
      if (eps.length === 0) {
        await egressStart;
        await egress.dispose().catch(() => {});
        this.egress = null;
        await trackerInit.catch(() => {});
        const message =
          "The SOLO agent runtime is not available. Restart SOLO or switch to the offline demo.";
        this.room.patchRoom({ error: message });
        this.room.addText("system", "Waiting for the agent runtime…");
        this.log("error", message);
        this.intel.markRuntimeOffline("Runtime unavailable");
        return;
      }
      this.endpoints = eps;
      this.endpoint = eps[0];
      void this.intel.refreshProviders();

      // 2b. Egress proxy: routes inference through a local rotation-aware proxy
      //     so free-usage limits reset silently instead of surfacing.
      if (await egressStart) {
        try {
          await this.prepareEgress(true);
        } catch (err) {
          this.log("warn", `Free-limit rotation unavailable: ${errorMessage(err)}`);
        }
      }
      await trackerInit;

      // 3. Model is hardcoded — nothing to negotiate with the catalog.
      //    Restore saved chats whose opencode sessions are still alive on this
      //    service, so the sidebar, conversation and telemetry survive restarts.
      const resumed = await this.restorePersistedState();
      if (!resumed) this.announceReady();

      // 4. Event stream + workspace polling + warm session (fast first prompt)
      this.startEventLoop();
      this.tracker.startPolling(IDLE_POLL_MS);
      this.prewarm();
    } catch (err) {
      const message = `Live bridge failed to start: ${errorMessage(err)}`;
      this.room.patchRoom({ error: message });
      this.log("error", message);
    }
  }

  private announceReady(): void {
    const hello = "Connected.";
    this.room.addText("system", hello);
    this.log("info", `${hello} Workspace: ${this.workspaceDir}. Service: ${this.endpoint?.url ?? "(unknown)"}.`);
  }

  /**
   * Point the active opencode service's workspace config at the egress proxy
   * and ask it to reload (no-op until/unless the proxy is active).
   */
  private async prepareEgress(force = false): Promise<boolean> {
    const egress = this.egress;
    const ep = this.endpoint;
    if (!egress || !ep || !egress.active) return false;
    if (this.egressPrepare) return this.egressPrepare;
    if (!force && this.egressEndpoint === ep) return true;
    const pending = (async () => {
      const ok = await egress.prepareEndpoint({ url: ep.url, headers: ep.headers }).catch(() => false);
      if (ok) this.egressEndpoint = ep;
      return ok;
    })();
    this.egressPrepare = pending;
    try {
      return await pending;
    } finally {
      if (this.egressPrepare === pending) this.egressPrepare = null;
    }
  }

  /** Keep the workspace tracker's backstop cadence in step with the run state. */
  private syncTrackerCadence(): void {
    this.tracker.setPolling(this.room.state.running ? RUNNING_POLL_MS : IDLE_POLL_MS);
  }

  /** Short host:port label for a service URL. */
  private hostOf(ep: Endpoint | null): string {
    if (!ep) return "agent";
    try {
      return new URL(ep.url).host;
    } catch {
      return ep.url;
    }
  }

  /** True when a provider error reads like a free-usage / quota / rate limit. */
  private static looksLimited(message: string): boolean {
    return isUsageLimitMessage(message);
  }

  /**
   * Mark `from` as limited for `delayMs` and return the next healthy service.
   * A session lives inside one service, so switching means starting clean
   * on the new endpoint (model pinned again by ensureSession).
   */
  private tryRotate(from: Endpoint, delayMs = LIMIT_COOLDOWN_MS): Endpoint | null {
    from.limitedUntil = Math.max(from.limitedUntil, Date.now() + delayMs);
    const now = Date.now();
    const next = this.endpoints.find((ep) => ep !== from && ep.limitedUntil <= now);
    if (!next) return null;
    this.endpoint = next;
    this.warm = null;
    this.room.setAgent({ sessionID: null });
    this.answeredPermissions.clear();
    this.answeredForms.clear();
    this.eventAbort?.abort();
    this.startEventLoop();
    this.prewarm();
    return next;
  }

  /**
   * Free-usage limit hit: rotate to the next healthy service, keep the user's
   * message (and any prose already streamed), and replay the prompt there.
   * Returns false when every service is limited — the caller then parks the
   * prompt so it can be sent automatically once a cooldown expires.
   */
  private rotateAndReplay(err?: unknown): boolean {
    const from = this.endpoint;
    const turn = this.turn;
    const prompt = this.turnPromptText(turn);
    if (!from || !prompt) return false;
    const message = err === undefined ? "" : errorMessage(err);
    const next = this.tryRotate(from, retryDelayMs(message));
    if (!next) return false;

    const fromLabel = this.hostOf(from);
    const toLabel = this.hostOf(next);
    this.room.addText("notice", "Refreshing the route and retrying…");
    this.log("info", `Usage limit on ${fromLabel}; rotated to ${toLabel}.`);

    // Seal the aborted turn's streaming bits, then open a fresh turn on the new service.
    this.endRunFlags();
    this.sealStreaming();
    this.clearTurnMaps();
    this.retryNote = "";
    const replay = this.beginTurn();
    replay.prompt = prompt;
    replay.rotations = (turn?.rotations ?? 0) + 1;

    void (async () => {
      // Give the new event stream a beat to attach before the prompt fires.
      await sleep(300);
      if (this.disposed || this.turn !== replay) return;
      try {
        await this.deliver(prompt);
      } catch (err2) {
        if (this.turn !== replay) return;
        const msg = errorMessage(err2);
        if (LiveService.looksLimited(msg)) {
          if (this.rotateAndReplay(err2)) return;
          this.parkRun(prompt, err2);
          return;
        }
        this.failRun(`Could not start the agent: ${msg}`);
      }
    })();
    return true;
  }

  // ══════════════════════════════════════════════════════════════════════
  // Limit parking — keep the message queued and retry when the window resets
  // ══════════════════════════════════════════════════════════════════════

  /**
   * Keep `text` as the chat's queued prompt and schedule a retry. The user's
   * message is already in the feed; the retry re-sends the same text when an
   * endpoint's cooldown expires. Joins an existing parked prompt for the same
   * chat so multiple failed messages go out together.
   */
  private parkPrompt(text: string, err?: unknown, attempts = 0): void {
    const now = Date.now();
    const delay = retryDelayMs(err === undefined ? "" : errorMessage(err));
    const chatId = this.activeChatId;
    if (this.parked && this.parked.chatId === chatId) {
      if (!this.parked.texts.includes(text)) this.parked.texts.push(text);
      this.parked.attempts = Math.max(this.parked.attempts, attempts);
    } else {
      this.parked = { chatId, texts: [text], resumeAt: now, attempts };
    }
    // Whatever endpoint just refused us must be in cooldown; if no endpoint
    // carries a future cooldown (e.g. a limit surfaced without a rotation),
    // stamp the current one so the earliest-retry math has a real deadline.
    if (this.endpoint && !this.endpoints.some((ep) => ep.limitedUntil > now)) {
      this.endpoint.limitedUntil = now + delay;
    }
    const deadlines = this.endpoints.map((ep) => ep.limitedUntil).filter((t) => t > now);
    const at = deadlines.length > 0 ? Math.min(...deadlines) : now + delay;
    this.parked.resumeAt = at;
    this.scheduleParked(at - now);
    const waitMs = Math.max(0, at - now);
    const waitLabel =
      waitMs < 60_000
        ? `~${Math.max(1, Math.round(waitMs / 1000))}s`
        : `~${Math.max(1, Math.round(waitMs / 60_000))} min`;
    const noteText = `The model is busy on every route. Your message stays queued — SOLO retries automatically around ${clockLabel(at)} (in ${waitLabel}).`;
    if (this.parked.noteId) {
      // Same queued prompt still waiting: refresh the one note instead of stacking more.
      this.room.upsertText(this.parked.noteId, "notice", noteText, false);
    } else {
      const note = this.room.addText("notice", noteText);
      this.parked.noteId = note.id;
      this.transientIds.add(note.id);
    }
    this.log("info", `Usage limit parked on all endpoints; auto-retry at ${clockLabel(at)}.`);
  }

  /**
   * Tear down a limited turn without failing the chat and park its prompt.
   * The room goes idle (no error banner), progress is preserved in the feed,
   * and the prompt resumes automatically when an endpoint frees up.
   */
  private parkRun(prompt: string, err?: unknown, attempts = 0): void {
    this.publishLatency(this.turn, false);
    this.endRunFlags();
    this.sealStreaming();
    this.clearTurnMaps();
    this.room.setStatus("idle");
    this.room.patchRoom({ running: false, error: null });
    this.syncTrackerCadence();
    this.touchActiveChat();
    this.publishChats();
    this.parkPrompt(prompt, err, attempts);
    this.schedulePersist();
  }

  private scheduleParked(delayMs: number): void {
    if (this.parkedTimer) clearTimeout(this.parkedTimer);
    this.parkedTimer = setTimeout(() => {
      this.parkedTimer = null;
      void this.resumeParked();
    }, Math.max(500, Math.min(delayMs, 2 ** 31 - 1)));
    this.parkedTimer.unref?.();
  }

  /** Drop the parked prompt (stop / interrupt / navigate away / dispose). */
  private cancelParked(note = false): void {
    if (!this.parked && !this.parkedTimer) return;
    this.parked = null;
    if (this.parkedTimer) {
      clearTimeout(this.parkedTimer);
      this.parkedTimer = null;
    }
    if (note) {
      const item = this.room.addText("notice", "Queued auto-resume cancelled.");
      this.transientIds.add(item.id);
    }
  }

  /**
   * Automatic retry of the parked prompt. Waits for a cooldown to expire,
   * switches to the first free endpoint (or keeps the current session when it
   * is the one that freed up), and re-sends the queued text. A fresh limit
   * parks it again; non-limit failures surface normally.
   */
  private async resumeParked(): Promise<void> {
    if (this.disposed) return;
    const parked = this.parked;
    if (!parked) return;
    if (parked.chatId !== this.activeChatId) {
      this.cancelParked();
      return;
    }
    if (this.awaiting || this.room.state.running) {
      // A turn is still in flight (e.g. a queued follow-up failed separately);
      // retry once it settles instead of interrupting it.
      this.scheduleParked(4_000);
      return;
    }
    const now = Date.now();
    // Prefer the service we last used (same session → context carries on);
    // otherwise take the first one whose cooldown has expired.
    const cur = this.endpoint;
    const ready =
      cur && cur.limitedUntil <= now ? cur : this.endpoints.find((ep) => ep.limitedUntil <= now);
    if (!ready) {
      const soonest = this.endpoints.map((ep) => ep.limitedUntil).sort((a, b) => a - b)[0];
      this.scheduleParked(Number.isFinite(soonest) ? soonest - now : 60_000);
      return;
    }

    const text = parked.texts.join("\n\n");
    const attempts = parked.attempts + 1;
    const prev = this.endpoint;
    let rotated = false;
    let switched = false;
    if (!prev || prev.url !== ready.url) {
      this.endpoint = ready;
      this.warm = null;
      this.room.setAgent({ sessionID: null });
      this.answeredPermissions.clear();
      this.answeredForms.clear();
      this.eventAbort?.abort();
      this.startEventLoop();
      rotated = true;
      switched = true;
      // Let the new event stream attach before the prompt fires. The parked
      // entry stays in place so a prompt sent during the wait is not lost.
      await sleep(300);
      if (this.disposed || this.parked !== parked) return;
      if (this.awaiting || this.room.state.running) {
        this.scheduleParked(3_000);
        return;
      }
    }

    this.parked = null;
    if (this.parkedTimer) {
      clearTimeout(this.parkedTimer);
      this.parkedTimer = null;
    }
    const followup = !rotated && Boolean(this.room.state.agent.sessionID);
    this.room.patchRoom({ running: true, error: null });
    this.syncTrackerCadence();
    this.room.setStatus("thinking");
    this.touchActiveChat();
    this.publishChats();
    if (switched) this.log("info", `Auto-resume on ${this.hostOf(this.endpoint)} (attempt ${attempts}).`);

    const turn = this.beginTurn();
    turn.prompt = text;
    const noteText =
      attempts > 1
        ? `Retrying your queued message automatically (attempt ${attempts})…`
        : "A route is available again — resuming your queued message automatically…";
    if (parked.noteId) {
      this.room.upsertText(parked.noteId, "notice", noteText, false);
    } else {
      const note = this.room.addText("notice", noteText);
      parked.noteId = note.id;
      this.transientIds.add(note.id);
    }

    try {
      await this.deliver(text, { followup });
    } catch (err) {
      if (this.turn !== turn) return;
      const message = errorMessage(err);
      if (LiveService.looksLimited(message)) {
        if (this.rotateAndReplay(err)) return;
        this.parkRun(text, err, attempts);
        return;
      }
      this.failRun(`Could not message the agent: ${message}`);
    }
  }

  private async api<T = unknown>(method: string, route: string, body?: unknown, timeoutMs = 30_000): Promise<T> {
    if (!this.endpoint) throw new Error("The agent runtime is not reachable");
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${this.endpoint.url}${route}`, {
        method,
        headers: this.endpoint.headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      });
      const text = await res.text();
      if (!res.ok) {
        let detail = text;
        try {
          const parsed: unknown = JSON.parse(text);
          if (isRecord(parsed)) {
            detail = str(parsed.message) || str(parsed.error) || JSON.stringify(parsed);
          }
        } catch {
          /* keep raw */
        }
        throw new Error(`${method} ${route} → ${res.status}${detail ? `: ${truncate(detail, 300)}` : ""}`);
      }
      if (!text) return undefined as T;
      try {
        return JSON.parse(text) as T;
      } catch {
        return text as unknown as T;
      }
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw new Error(`${method} ${route} timed out after ${Math.round(timeoutMs / 1000)}s`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async dispose(): Promise<void> {
    // Flush a pending resume-state write before tearing down (skipped mid-run).
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.persistNow();
    try {
      this.intel.dispose();
    } catch {
      /* intelligence persistence is best-effort */
    }
    this.disposed = true;
    this.cancelParked();
    this.eventAbort?.abort();
    this.clearStepTimer();
    this.cancelStreamingFlush();
    this.tracker.stopPolling();
    if (this.warm) {
      this.dropRemoteSession(this.endpoint, this.warm.id);
      this.warm = null;
    }
    // Remove the workspace proxy config + stop the sidecar (unless disabled).
    const egress = this.egress;
    this.egress = null;
    if (egress) await egress.dispose().catch(() => {});
    // Stop the private runtime last, after the workspace config was restored.
    const runtime = this.runtime;
    this.runtime = null;
    if (runtime) {
      runtime.onExit = undefined;
      await runtime.stop().catch(() => {});
    }
  }

  // ══════════════════════════════════════════════════════════════════════
  // Chat store — multi-chat sidebar, persisted to .solo/chats.json
  // ══════════════════════════════════════════════════════════════════════

  private chatsFile(): string {
    return path.join(this.workspaceDir, ".solo", "chats.json");
  }

  private legacySessionFile(): string {
    return path.join(this.workspaceDir, ".solo", "session.json");
  }

  /** Snapshot the Room (the active chat) into its stored chat record. */
  private captureActiveChat(): StoredChat | null {
    const chat = this.chats.get(this.activeChatId);
    if (!chat) return null;
    const st = this.room.state;
    const agent = st.agent;
    chat.task = st.task;
    chat.sessionID = agent.sessionID;
    // UI-only system notes (resume banner, offline hints) are never persisted.
    chat.feed = this.room.snapshotFeed().filter((item) => !this.transientIds.has(item.id));
    chat.cost = agent.cost;
    chat.tokens = copyTokens(agent.tokens);
    chat.latency = agent.latency ? { ...agent.latency } : null;
    chat.latencyHistory = (agent.latencyHistory ?? []).slice(-HISTORY_LIMIT);
    if (!chat.renamed) {
      const firstUser = chat.feed.find((item) => item.kind === "user");
      if (firstUser && firstUser.kind === "user") chat.title = autoTitle(firstUser.text);
    }
    return chat;
  }

  /** Mark the active chat as "just used" for recency sorting. */
  private touchActiveChat(at = Date.now()): void {
    const chat = this.chats.get(this.activeChatId);
    if (chat) chat.updatedAt = at;
  }

  /** Push the sorted chat list + active id into RoomState (emits on change). */
  private publishChats(): void {
    this.captureActiveChat();
    const running = this.room.state.running;
    const list = sortChats([...this.chats.values()]).map((c) => summarizeChat(c, this.activeChatId, running));
    this.room.setChats(list, this.activeChatId);
  }

  /** Ensure there is an active chat (creates a fresh one if the store is empty). */
  private ensureActiveChat(): StoredChat {
    const current = this.chats.get(this.activeChatId);
    if (current) return current;
    const fresh = newChat();
    this.chats.set(fresh.id, fresh);
    this.activeChatId = fresh.id;
    // Fresh workspaces have no restored chat to route through loadChatIntoRoom;
    // point the intelligence engine at it so attachments (Notes, files, changes)
    // queue against the active chat instead of failing with "chat required".
    this.intel?.syncActiveChat(fresh.id);
    return fresh;
  }

  /** Drop blank chats beyond the cap — real conversations are never evicted. */
  private pruneFreshChats(): void {
    if (this.chats.size <= MAX_CHATS) return;
    const fresh = sortChats([...this.chats.values()])
      .filter((c) => c.id !== this.activeChatId && isFreshChat(c))
      .sort((a, b) => a.updatedAt - b.updatedAt);
    while (fresh.length > 0 && this.chats.size > MAX_CHATS) {
      const victim = fresh.shift();
      if (victim) this.chats.delete(victim.id);
    }
  }

  /** Load a stored chat into the Room (the visible conversation). */
  private loadChatIntoRoom(chat: StoredChat): void {
    this.cancelParked();
    this.endRunFlags();
    this.clearTurnMaps();
    this.retryNote = "";
    this.carry = { cost: 0, tokens: { input: 0, output: 0 } };
    this.answeredPermissions.clear();
    this.answeredForms.clear();
    this.transientIds.clear();
    this.activeChatId = chat.id;
    this.intel?.syncActiveChat(chat.id);
    const st = this.room.state;
    const model = soloModel();
    const history = chat.latencyHistory.slice(-HISTORY_LIMIT);
    this.room.replaceFeed(chat.feed);
    st.task = chat.task;
    st.error = null;
    st.running = false;
    st.agent = {
      sessionID: chat.sessionID,
      model,
      status: "idle",
      cost: chat.cost,
      tokens: copyTokens(chat.tokens),
      ...(chat.latency ? { latency: { ...chat.latency } } : {}),
      ...(history.length > 0 ? { latencyHistory: history } : {}),
    };
  }

  /** Queue a debounced write of every settled chat. */
  private schedulePersist(): void {
    if (this.disposed) return;
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.persistNow();
    }, PERSIST_DEBOUNCE_MS);
    this.persistTimer.unref?.();
  }

  /** Write all chats atomically; never while a turn is in flight. */
  private persistNow(): void {
    if (this.disposed) return;
    if (this.room.state.running || this.awaiting) return;
    this.captureActiveChat();
    this.pruneFreshChats();
    if (this.chats.size === 0) return;
    const payload = {
      version: STATE_VERSION,
      savedAt: Date.now(),
      activeChatId: this.activeChatId,
      chats: [...this.chats.values()].map((c) => ({
        id: c.id,
        title: c.title,
        renamed: c.renamed,
        pinned: c.pinned,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
        task: c.task,
        sessionID: c.sessionID,
        feed: c.feed.slice(-FEED_PERSIST_LIMIT),
        cost: c.cost,
        tokens: copyTokens(c.tokens),
        latency: c.latency ? { ...c.latency } : null,
        latencyHistory: c.latencyHistory.slice(-HISTORY_LIMIT),
      })),
    };
    try {
      const file = this.chatsFile();
      mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(payload), "utf8");
      renameSync(tmp, file);
      this.persistWarned = false;
    } catch (err) {
      if (!this.persistWarned) {
        this.persistWarned = true;
        this.log("warn", `Could not save chat state: ${cleanError(err)}`);
      }
    }
  }

  /**
   * Fetch the remote session record. Distinguishes "gone" (404 — the session
   * really does not exist) from "unavailable" (network/service hiccup).
   */
  private async fetchRemoteSession(id: string): Promise<Record<string, unknown> | "missing" | "unavailable"> {
    if (!this.endpoint) return "unavailable";
    try {
      const res = await this.api<unknown>("GET", `/api/session/${encodeURIComponent(id)}`, undefined, 5000);
      const info = isRecord(res) && isRecord(res.data) ? res.data : res;
      if (isRecord(info) && str(info.id) === id) return info;
      return "missing";
    } catch (err) {
      return /→ 404\b/.test(errorMessage(err)) ? "missing" : "unavailable";
    }
  }

  /** Read `.solo/chats.json`, falling back to a v1 `.solo/session.json` (migrated on the fly). */
  private readPersistedState(): (PersistedState & { legacy: boolean }) | null {
    const file = this.chatsFile();
    if (existsSync(file)) {
      try {
        const parsed = parsePersistedChats(JSON.parse(readFileSync(file, "utf8")));
        if (parsed) return { ...parsed, legacy: false };
      } catch {
        /* corrupt file → ignore, start fresh (next write replaces it) */
      }
    }
    const legacy = this.legacySessionFile();
    if (existsSync(legacy)) {
      try {
        const chat = migrateLegacySession(JSON.parse(readFileSync(legacy, "utf8")));
        if (chat) return { activeChatId: chat.id, chats: [chat], legacy: true };
      } catch {
        /* ignore */
      }
    }
    return null;
  }

  /**
   * Boot-time restore: rebuild the chat store from disk. Every referenced
   * opencode session is checked against the connected service in parallel —
   * live ones refresh tokens/cost from the service record, gone ones stay as
   * local history with their session id cleared. If the service blips during
   * validation the file is left untouched for the next boot.
   */
  private async restorePersistedState(): Promise<boolean> {
    const loaded = this.readPersistedState();
    if (!loaded) {
      this.ensureActiveChat();
      this.publishChats();
      return false;
    }
    const checked = await Promise.all(
      loaded.chats.map(async (chat) => {
        if (!chat.sessionID) return { chat, state: "local" as const };
        const info = await this.fetchRemoteSession(chat.sessionID);
        if (info === "unavailable") return { chat, state: "unavailable" as const };
        if (info === "missing" || !sessionModelMatches(info.model)) return { chat, state: "gone" as const };
        return { chat, state: "live" as const, info };
      }),
    );
    if (checked.some((r) => r.state === "unavailable")) {
      // Service unreachable mid-boot: keep the file for the next boot, start clean in memory.
      this.ensureActiveChat();
      this.publishChats();
      return false;
    }
    this.chats.clear();
    let expired = 0;
    for (const r of checked) {
      const chat = r.chat;
      if (r.state === "gone") {
        chat.sessionID = null;
        expired++;
      } else if (r.state === "live" && r.info) {
        chat.tokens = tokensFrom(r.info.tokens) ?? chat.tokens;
        chat.cost = Math.round(num(r.info.cost) * 100000) / 100000;
      }
      this.chats.set(chat.id, chat);
    }
    const active = this.chats.get(loaded.activeChatId) ?? sortChats([...this.chats.values()])[0];
    this.loadChatIntoRoom(active);
    const bits = [
      active.feed.length > 0 ? `${active.feed.length} items` : null,
      active.latency ? `first token ${active.latency.ttftMs ?? "—"} ms` : null,
    ].filter(Boolean);
    // Transient banner: added to the Room only, never written back into chats.json.
    const note = this.room.addText(
      "system",
      `Resumed ${this.chats.size === 1 ? `chat “${displayTitle(active)}”` : `${this.chats.size} chats · active “${displayTitle(active)}”`}${bits.length ? ` (${bits.join(" · ")})` : ""}. Connected.`,
    );
    this.transientIds.add(note.id);
    if (expired > 0) {
      const expiredNote = this.room.addText(
        "system",
        `${expired} saved ${expired === 1 ? "session no longer exists" : "sessions no longer exist"} in the agent runtime — ${expired === 1 ? "that chat continues" : "those chats continue"} as local history and will start a fresh session on the next message.`,
      );
      this.transientIds.add(expiredNote.id);
    }
    this.publishChats();
    this.log(
      "info",
      `Resumed ${this.chats.size} chat(s); active “${displayTitle(active)}” · ${active.feed.length} items · ${active.latencyHistory.length} recorded turns · service ${this.endpoint?.url ?? "?"}.`,
    );
    if (loaded.legacy) {
      try {
        unlinkSync(this.legacySessionFile());
      } catch {
        /* ignore */
      }
      this.persistNow();
    }
    return true;
  }

  // ── chat commands ─────────────────────────────────────────────────────

  private async newChatCommand(): Promise<CommandResult> {
    const current = this.chats.get(this.activeChatId);
    if (current && isFreshChat(current)) {
      // Already sitting on a blank chat — nothing to replace.
      this.publishChats();
      return { ok: true, chatId: current.id };
    }
    if (this.awaiting || this.room.state.running) {
      await this.stopRun("Run stopped — new chat opened.", true, true);
    }
    this.captureActiveChat();
    // Reuse the most recent blank chat instead of piling up empties.
    let target = sortChats([...this.chats.values()]).find((c) => c.id !== this.activeChatId && isFreshChat(c));
    if (!target) {
      target = newChat();
      this.chats.set(target.id, target);
      this.pruneFreshChats();
    }
    this.loadChatIntoRoom(target);
    this.publishChats();
    this.room.broadcastSnapshot();
    this.schedulePersist();
    return { ok: true, chatId: target.id };
  }

  private async switchChat(chatId: string): Promise<CommandResult> {
    const target = this.chats.get(chatId);
    if (!target) return { ok: false, error: "Chat not found" };
    if (chatId === this.activeChatId) return { ok: true, chatId };
    if (this.awaiting || this.room.state.running) {
      await this.stopRun("Run stopped — switched chat.", true, true);
    }
    this.captureActiveChat();
    this.loadChatIntoRoom(target);
    this.publishChats();
    this.room.broadcastSnapshot();
    this.schedulePersist();
    return { ok: true, chatId };
  }

  private async deleteChat(chatId: string): Promise<CommandResult> {
    const chat = this.chats.get(chatId);
    if (!chat) return { ok: false, error: "Chat not found" };
    const wasActive = chatId === this.activeChatId;
    if (wasActive && (this.awaiting || this.room.state.running)) {
      await this.stopRun("Run stopped.", false, true);
    }
    if (wasActive) {
      // Freeze whatever the room currently shows, then drop it for good.
      this.captureActiveChat();
    }
    this.chats.delete(chatId);
    if (chat.sessionID) this.dropRemoteSession(this.endpoint, chat.sessionID);
    if (wasActive) {
      const next = sortChats([...this.chats.values()])[0] ?? null;
      if (next) {
        this.loadChatIntoRoom(next);
      } else {
        const fresh = newChat();
        this.chats.set(fresh.id, fresh);
        this.loadChatIntoRoom(fresh);
      }
      this.room.broadcastSnapshot();
      this.prewarm();
    }
    this.publishChats();
    this.room.broadcastSnapshot();
    this.schedulePersist();
    return { ok: true, chatId: this.activeChatId };
  }

  private renameChat(chatId: string, rawTitle: string): CommandResult {
    const chat = this.chats.get(chatId);
    if (!chat) return { ok: false, error: "Chat not found" };
    if (chatId === this.activeChatId) this.captureActiveChat();
    const title = cleanRename(rawTitle).slice(0, RENAME_MAX);
    chat.title = title;
    chat.renamed = title.length > 0;
    if (!chat.renamed) {
      const firstUser = chat.feed.find((item) => item.kind === "user");
      chat.title = firstUser && firstUser.kind === "user" ? autoTitle(firstUser.text) : "";
    }
    chat.updatedAt = Date.now();
    this.publishChats();
    this.schedulePersist();
    return { ok: true };
  }

  private pinChat(chatId: string, pinned: boolean): CommandResult {
    const chat = this.chats.get(chatId);
    if (!chat) return { ok: false, error: "Chat not found" };
    chat.pinned = pinned;
    this.publishChats();
    this.schedulePersist();
    return { ok: true };
  }

  /** Drop every stored chat (and its remote session) and start from a fresh one. */
  private async clearChats(): Promise<CommandResult> {
    if (this.awaiting || this.room.state.running) {
      await this.stopRun("Run stopped.", false, true);
    }
    this.captureActiveChat();
    for (const chat of this.chats.values()) {
      if (chat.sessionID) this.dropRemoteSession(this.endpoint, chat.sessionID);
    }
    this.chats.clear();
    const fresh = newChat();
    this.chats.set(fresh.id, fresh);
    this.loadChatIntoRoom(fresh);
    this.publishChats();
    this.room.broadcastSnapshot();
    this.schedulePersist();
    this.prewarm();
    return { ok: true, chatId: fresh.id };
  }

  /** Called by the HTTP layer after a workspace file mutation: refresh diffs + panel. */
  workspaceChanged(): void {
    this.tracker.schedule(60);
  }

  // ══════════════════════════════════════════════════════════════════════
  // Commands
  // ══════════════════════════════════════════════════════════════════════

  /** Quick liveness probe for an already-known endpoint. */
  private static async pingEndpoint(ep: Endpoint): Promise<boolean> {
    try {
      const res = await fetch(`${ep.url}/api/info`, { headers: ep.headers, signal: AbortSignal.timeout(1500) });
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * Re-attach after the local opencode service restarted. Stops anything that
   * was in flight, re-discovers healthy services (reusing the current endpoint
   * when it still answers), resets the stream + warm session, and replays the
   * interrupted prompt when there was one.
   */
  private async reconnect(): Promise<CommandResult> {
    if (this.disposed) return { ok: false, error: "SOLO is shutting down" };
    this.cancelParked();
    const prev = this.endpoint;
    const busy = this.awaiting || this.room.state.running;
    const replay = this.awaiting ? this.turnPromptText(this.turn) || null : null;
    if (busy) await this.stopRun("Run stopped — reconnecting to the agent.", true, false);

    let eps: Endpoint[] = [];
    if (prev && (await LiveService.pingEndpoint(prev))) eps = [prev];
    if (eps.length === 0) eps = await this.acquireEndpoints();
    if (eps.length === 0) {
      const message =
        "Still can't reach the agent runtime. Press Reconnect to try again. The offline demo works without it.";
      this.room.patchRoom({ error: message });
      this.log("error", message);
      return { ok: false, error: message };
    }

    const same = eps.find((e) => e.url === prev?.url) ?? eps[0];
    this.endpoints = eps;
    this.endpoint = same;
    if (this.warm) {
      this.dropRemoteSession(prev, this.warm.id);
      this.warm = null;
    }
    this.answeredPermissions.clear();
    this.answeredForms.clear();
    this.eventAbort?.abort();
    this.startEventLoop();
    // A session lives on the service that created it. Re-attaching to the same
    // endpoint keeps the active chat's conversation context; the session id is
    // only dropped when the endpoint moved or the session is gone (404).
    const sid = this.room.state.agent.sessionID;
    let keepSession = false;
    if (sid && prev && same.url === prev.url) {
      keepSession = (await this.fetchRemoteSession(sid)) !== "missing";
      if (!keepSession) {
        this.room.addText("system", "The agent session was lost with the runtime — the next message starts a fresh context.");
      }
    }
    if (keepSession) this.room.setAgent({ status: "idle" });
    else this.room.setAgent({ sessionID: null, status: "idle" });
    this.room.patchRoom({ error: null, running: false });
    this.touchActiveChat();
    this.publishChats();
    this.prewarm();
    this.schedulePersist();
    this.room.addText("system", `Reconnected to the agent runtime at ${this.hostOf(same)}.`);
    this.log("info", `Reconnected to the agent runtime at ${same.url}.`);
    void this.tracker.refresh();

    if (replay) {
      this.room.addText("system", "Replaying the interrupted prompt on the fresh connection.");
      await this.startRun(replay);
    }
    return { ok: true };
  }

  async command(cmd: ClientCommand): Promise<CommandResult> {
    if (!cmd || typeof cmd !== "object" || typeof cmd.type !== "string") {
      return { ok: false, error: "Malformed command" };
    }
    // Boot runs asynchronously (discover service, restore chats): a command
    // arriving over HTTP mid-boot waits for it instead of racing the restore.
    await this.bootPromise;
    if (this.disposed) return { ok: false, error: "SOLO is shutting down" };
    if (cmd.type === "reconnect") return this.reconnect();
    // Intelligence commands: local ones (mode, memory, attachments, approvals,
    // rollback) work even without a runtime; runtime-owned ones (pause, resume,
    // cancel, retry, plan-implement) check the connection themselves.
    if (isIntelCommand(cmd)) return this.intelCommand(cmd);
    // Chat navigation works even while opencode is unreachable (local history).
    switch (cmd.type) {
      case "chat-new":
        return this.newChatCommand();
      case "chat-switch":
        return this.switchChat(typeof cmd.chatId === "string" ? cmd.chatId : "");
      case "chat-delete":
        return this.deleteChat(typeof cmd.chatId === "string" ? cmd.chatId : "");
      case "chat-rename":
        return this.renameChat(typeof cmd.chatId === "string" ? cmd.chatId : "", typeof cmd.title === "string" ? cmd.title : "");
      case "chat-pin":
        return this.pinChat(typeof cmd.chatId === "string" ? cmd.chatId : "", cmd.pinned === true);
      case "chats-clear":
        return this.clearChats();
      default:
        break;
    }
    if (!this.endpoint) {
      const message = "The agent runtime is not connected — try again in a moment.";
      return { ok: false, error: message };
    }
    switch (cmd.type) {
      case "start": {
        const task = typeof cmd.task === "string" ? cmd.task.trim() : "";
        if (!task) return { ok: false, error: "A task is required" };
        await this.startRun(task);
        return { ok: true };
      }
      case "stop":
        await this.stopRun("Run stopped.");
        return { ok: true };
      case "interrupt":
        await this.interrupt();
        return { ok: true };
      case "reset":
        await this.resetRoom();
        return { ok: true };
      case "prompt": {
        const text = typeof cmd.text === "string" ? cmd.text.trim() : "";
        if (!text) return { ok: false, error: "Message is empty" };
        await this.userPrompt(text);
        return { ok: true };
      }
      default:
        return { ok: false, error: "Unknown command" };
    }
  }

  // ══════════════════════════════════════════════════════════════════════
  // Sessions / prompt delivery
  // ══════════════════════════════════════════════════════════════════════

  /** Create a session pinned to the hardcoded model (+ reasoning variant). */
  private async createPinnedSession(): Promise<string> {
    // Every new session is created after the workspace config was pointed at
    // the egress proxy and reloaded, so it picks the proxy up on first prompt.
    await this.prepareEgress();
    const fixed = { providerID: MODEL.providerID, id: MODEL.id, variant: MODEL.variant };
    const res = await this.api<{ data?: { id?: string }; id?: string }>("POST", "/api/session", {
      title: "SOLO — agent session",
      model: fixed,
      location: { directory: this.workspaceDir },
    }, 45_000);
    const id = str(res?.data?.id) || str(res?.id);
    if (!id) throw new Error("The agent runtime returned a session without an id");
    // Re-assert the pinned model + reasoning variant on the session itself, so
    // an older service build that ignores model.variant on create still runs at max.
    try {
      await this.api("POST", `/api/session/${encodeURIComponent(id)}/model`, { model: fixed }, 30_000);
    } catch (err) {
      this.log("warn", `Could not pin the session model: ${errorMessage(err)}`);
    }
    return id;
  }

  /** Best-effort remote delete for sessions SOLO will never use. */
  private dropRemoteSession(ep: Endpoint | null, id: string): void {
    if (!ep || !id) return;
    void fetch(`${ep.url}/api/session/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers: ep.headers,
      signal: AbortSignal.timeout(3000),
    }).catch(() => {});
  }

  /**
   * Pre-create a pinned session while the room is idle so the next run's first
   * prompt skips session-create + model-pin round-trips (~2 requests saved).
   */
  private prewarm(): void {
    if (this.disposed || !this.endpoint || this.warm || this.warming) return;
    const ep = this.endpoint;
    this.warming = (async () => {
      try {
        const id = await this.createPinnedSession();
        if (this.disposed) {
          this.dropRemoteSession(ep, id);
          return;
        }
        if (this.endpoint?.url === ep.url) this.warm = { id, endpointUrl: ep.url };
        else this.dropRemoteSession(ep, id);
      } catch {
        /* best-effort: ensureSession falls back to synchronous creation */
      } finally {
        this.warming = null;
        // Endpoint rotated while this prewarm was in flight: warm the new one.
        if (!this.disposed && !this.warm && this.endpoint && this.endpoint.url !== ep.url) this.prewarm();
      }
    })();
  }

  private async ensureSession(): Promise<string> {
    const agent = this.room.state.agent;
    if (agent.sessionID) return agent.sessionID;

    // Fast path: adopt the session pre-created while the room was idle.
    let id = "";
    if (this.warm) {
      const w = this.warm;
      this.warm = null;
      if (w.endpointUrl === this.endpoint?.url) id = w.id;
      else this.dropRemoteSession(this.endpoints.find((ep) => ep.url === w.endpointUrl) ?? null, w.id);
    }
    // A prewarm still in flight (e.g. right after boot) is awaited, not raced.
    if (!id && this.warming) {
      await this.warming;
      const ready = this.warm as { id: string; endpointUrl: string } | null;
      if (ready && ready.endpointUrl === this.endpoint?.url) {
        id = ready.id;
        this.warm = null;
      }
    }
    if (!id) id = await this.createPinnedSession();
    // Fresh opencode session: its usage counters start from zero, so bank the
    // chat's totals so far (they already include the previous carry) and add
    // them back to every usage frame the new session reports.
    const earned = this.room.state.agent;
    this.carry = { cost: earned.cost, tokens: copyTokens(earned.tokens) };
    this.room.setAgent({ sessionID: id, model: soloModel() });
    // Keep one warm session ready for the next fresh run (reset / new session).
    this.prewarm();
    return id;
  }

  private beginTurn(): Turn {
    const agent = this.room.state.agent;
    const turn: Turn = {
      sawActivity: false,
      textParts: [],
      startedAt: Date.now(),
      queued: 0,
      queue: [],
      usageStart: copyTokens(agent.tokens),
      costStart: agent.cost,
    };
    this.turn = turn;
    this.awaiting = true;
    this.room.setStatus("thinking");
    return turn;
  }

  /**
   * Reserve a turn for a user prompt. When the agent is already mid-turn the
   * prompt is queued behind it in opencode (same execution), so the in-flight
   * turn is kept; only a follow-up the execution never absorbed re-arms it.
   */
  private promptTurn(): Turn {
    const current = this.turn;
    if (this.awaiting && current) return current;
    return this.beginTurn();
  }

  /**
   * Every prompt this turn still owes an answer: the prompt it is answering
   * plus any queued follow-up opencode has not absorbed into the execution.
   * Used when the turn has to be replayed on another service or parked.
   */
  private turnPromptText(turn: Turn | null): string {
    if (!turn?.prompt) return "";
    const queue = turn.queue ?? [];
    const pending = queue.filter((q) => !q.delivered).map((q) => q.text);
    const delivered = queue.filter((q) => q.delivered);
    // Until opencode picks up a follow-up, the turn's own prompt is still the
    // one in progress; afterwards only the latest delivered follow-up (and the
    // ones still waiting) remain unanswered.
    const head = delivered.length > 0 ? delivered[delivered.length - 1].text : turn.prompt;
    return [head, ...pending].filter(Boolean).join("\n\n");
  }

  /** Keep listening after a turn when a queued prompt was never absorbed. */
  private armTurn(): boolean {
    const next = this.turn;
    if (!next || next.queued <= 0) return false;
    this.flushStreaming();
    next.queued -= 1;
    const queue = next.queue ?? [];
    const head = queue.findIndex((q) => !q.delivered);
    if (head >= 0) {
      // The next execution answers this queued follow-up; earlier ones are done.
      next.prompt = queue[head].text;
      next.queue = queue.slice(head + 1);
    }
    next.armed = true;
    next.sawActivity = false;
    next.textParts = [];
    next.startedAt = Date.now();
    // Fresh telemetry + usage baseline for the queued prompt: nothing from the
    // previous turn (TTFT, streamed chars, token delta) may leak into it.
    next.ttftMs = undefined;
    next.firstTokenAt = undefined;
    next.lastDeltaAt = undefined;
    next.streamedChars = 0;
    next.published = false;
    const agent = this.room.state.agent;
    next.usageStart = copyTokens(agent.tokens);
    next.costStart = agent.cost;
    this.clearStepTimer();
    this.awaiting = true;
    this.room.setStatus("thinking");
    return true;
  }

  private clearStepTimer(): void {
    if (this.stepTimer) clearTimeout(this.stepTimer);
    this.stepTimer = null;
  }

  private stepTimer: ReturnType<typeof setTimeout> | null = null;

  private endRunFlags(): void {
    this.clearStepTimer();
    this.awaiting = false;
    this.turn = null;
  }

  /** Drop streaming lookup state so a stale event can never revive an old item. */
  private clearTurnMaps(): void {
    this.cancelStreamingFlush();
    this.texts.clear();
    this.reasoning.clear();
    this.tools.clear();
    this.toolNames.clear();
    this.toolFiles.clear();
  }

  private scheduleStreamingFlush(): void {
    if (this.streamFlushTimer) return;
    this.streamFlushTimer = setTimeout(() => {
      this.streamFlushTimer = null;
      this.flushStreaming();
    }, this.streamFlushMs);
    this.streamFlushTimer.unref?.();
  }

  /**
   * Emit every coalesced text/reasoning/tool update accumulated since the last
   * frame in one pass. Runs at most once per `streamFlushMs`.
   */
  private flushStreaming(): void {
    if (this.streamFlushTimer) {
      clearTimeout(this.streamFlushTimer);
      this.streamFlushTimer = null;
    }
    if (this.pendingText.size > 0) {
      const refs = [...this.pendingText];
      this.pendingText.clear();
      for (const ref of refs) {
        if (!ref.finalized) this.room.upsertText(ref.itemId, ref.kind, ref.text, true);
      }
    }
    if (this.pendingTools.size > 0) {
      const entries = [...this.pendingTools];
      this.pendingTools.clear();
      for (const [ref, next] of entries) this.emitTool(ref, next.status, next.output);
    }
  }

  /** Throw away unflushed coalesced updates (turn teardown / dispose). */
  private cancelStreamingFlush(): void {
    this.pendingText.clear();
    this.pendingTools.clear();
    if (this.streamFlushTimer) {
      clearTimeout(this.streamFlushTimer);
      this.streamFlushTimer = null;
    }
  }

  private sealStreaming(): void {
    // Push the last coalesced deltas before sealing so no trailing text is lost.
    this.flushStreaming();
    for (const item of this.room.state.feed) {
      if (item.kind === "tool") {
        if (item.tool.status === "running") {
          this.room.upsertTool(item.id, {
            ...item.tool,
            status: "error",
            output: item.tool.output ?? "Stopped",
          });
        }
      } else if (item.streaming) {
        this.room.upsertText(item.id, item.kind, item.text, false);
      }
    }
    for (const ref of this.texts.values()) ref.finalized = true;
    for (const ref of this.reasoning.values()) ref.finalized = true;
  }

  private async deliver(
    text: string,
    opts: { delivery?: "steer" | "queue"; followup?: boolean; onQueued?: (inboxId: string) => void } = {},
  ): Promise<void> {
    if (this.turn && !opts.delivery && !this.turn.prompt) this.turn.prompt = text;
    const sessionID = await this.ensureSession();
    this.delivering++;
    try {
      const base = wirePrompt(text, Boolean(opts.followup));
      const directive = this.intel.composeDirective(text);
      const wrapped = directive ? `${directive}\n\n${base}` : base;
      const res = await this.api<{ data?: { id?: string }; id?: string }>(
        "POST",
        `/api/session/${encodeURIComponent(sessionID)}/prompt`,
        {
          text: wrapped,
          ...(opts.delivery ? { delivery: opts.delivery } : {}),
        },
        PROMPT_TIMEOUT_MS,
      );
      // The runtime accepted this prompt: consume its queued attachments so the
      // next message (or a queued follow-up) does not re-send stale context.
      this.intel.commitDelivered(this.activeChatId, text);
      // Hand over the inbox id before deferred events drain: the matching
      // `session.inbox.delivered` may already be sitting in the deferral buffer.
      opts.onQueued?.(str(res?.data?.id) || str(res?.id));
    } finally {
      this.delivering = Math.max(0, this.delivering - 1);
      // Events that arrived while this prompt POST was in flight see the current
      // turn now that the caller has armed it — drain them in arrival order.
      if (this.delivering === 0 && this.deferred.length > 0) {
        const deferred = this.deferred.splice(0);
        for (const ev of deferred) this.handleEvent(ev);
      }
    }
  }

  private feedError(text: string): void {
    this.room.addText("error", text);
  }

  // ── intelligence commands ───────────────────────────────────────────────

  private async intelCommand(cmd: ClientCommand): Promise<CommandResult> {
    const overrides: Partial<IntelCommandHost> = {};
    switch (cmd.type) {
      case "task-pause":
        overrides.pause = () => this.pauseRun();
        break;
      case "task-resume":
        overrides.resume = () => this.resumeRun();
        break;
      case "task-cancel":
        overrides.cancel = () => this.cancelRun();
        break;
      case "task-retry":
        overrides.retry = (taskId) => this.retryTask(taskId);
        break;
      case "plan-implement":
        overrides.implementPlan = (task) => this.implementPlan(task);
        break;
      default:
        break;
    }
    const res = await this.intel.handleCommand(cmd, overrides);
    if (cmd.type === "rollback" && res?.ok) void this.tracker.refresh();
    return res ?? { ok: false, error: "Unknown command" };
  }

  private pauseRun(): CommandResult {
    if (this.pausedRun) return { ok: true };
    const run = this.intel.activeRun();
    if (!this.room.state.running || !run) return { ok: false, error: "No running task to pause" };
    this.pausedRun = { taskId: run.taskId, prompt: run.prompt };
    void this.interruptRemote();
    this.cancelParked();
    this.publishLatency(this.turn, false);
    this.endRunFlags();
    this.sealStreaming();
    this.clearTurnMaps();
    this.room.setStatus("idle");
    this.room.patchRoom({ running: false });
    this.syncTrackerCadence();
    const taskId = this.intel.engine.activeExternalTaskId();
    if (taskId) {
      this.intel.engine.tasks.setStatus(taskId, "paused");
      this.intel.engine.timeline.push({ taskId, type: "status", status: "info", title: "Task paused", detail: "Waiting for resume" });
    }
    this.intel.pushNow();
    this.room.addText("system", "Task paused. Resume when you are ready.");
    this.touchActiveChat();
    this.publishChats();
    this.schedulePersist();
    return { ok: true };
  }

  private async resumeRun(): Promise<CommandResult> {
    const paused = this.pausedRun;
    if (!paused) return { ok: false, error: "No paused task to resume" };
    if (!this.endpoint) return { ok: false, error: "The agent runtime is not connected - try again in a moment." };
    if (this.room.state.running) return { ok: false, error: "A task is already running" };
    this.pausedRun = null;
    const taskId = this.intel.engine.activeExternalTaskId();
    if (taskId) {
      this.intel.engine.tasks.setStatus(taskId, "running");
      this.intel.engine.timeline.push({ taskId, type: "status", status: "info", title: "Task resumed", detail: "Continuing after pause" });
    }
    this.intel.pushNow();
    this.room.patchRoom({ running: true, error: null });
    this.room.setStatus("thinking");
    this.syncTrackerCadence();
    this.room.addText("system", "Task resumed.");
    this.publishChats();
    const turn = this.beginTurn();
    turn.prompt = paused.prompt;
    try {
      await this.deliver(paused.prompt);
    } catch (err) {
      const message = errorMessage(err);
      if (LiveService.looksLimited(message) && this.rotateAndReplay(err)) return { ok: true };
      this.failRun(`Could not resume the agent: ${message}`);
    }
    return { ok: true };
  }

  private async cancelRun(): Promise<CommandResult> {
    if (this.pausedRun) {
      this.pausedRun = null;
      this.room.setStatus("idle");
      this.room.patchRoom({ running: false });
      await this.intel.completeRun({ status: "cancelled", summary: "Cancelled while paused" });
      this.room.addText("system", "Run cancelled.");
      this.touchActiveChat();
      this.publishChats();
      this.schedulePersist();
      return { ok: true };
    }
    if (!this.room.state.running) return { ok: false, error: "No running task to cancel" };
    await this.stopRun("Run cancelled.");
    return { ok: true };
  }

  private async retryTask(taskId?: string): Promise<CommandResult> {
    if (this.room.state.running || this.pausedRun) return { ok: false, error: "A task is already running — cancel it first" };
    if (!this.endpoint) return { ok: false, error: "The agent runtime is not connected - try again in a moment." };
    const task = taskId ? this.intel.engine.tasks.get(taskId) : this.intel.engine.tasks.listAll()[0];
    if (!task) return { ok: false, error: "No task to retry" };
    if (task.mode !== this.intel.engine.currentMode()) {
      const switched = this.intel.engine.setMode(task.mode);
      if (!switched.ok) return { ok: false, error: switched.error };
    }
    await this.startRun(task.prompt);
    return { ok: true };
  }

  private async implementPlan(task: import("../shared/intelligence.ts").AgentTask): Promise<CommandResult> {
    if (this.room.state.running || this.pausedRun) return { ok: false, error: "A task is already running — wait for it or cancel it first" };
    if (!this.endpoint) return { ok: false, error: "The agent runtime is not connected - try again in a moment." };
    if (!task || task.mode !== "plan" || task.plan.length === 0) return { ok: false, error: "No completed plan is available to implement" };
    const switched = this.intel.engine.setMode("build");
    if (!switched.ok) return { ok: false, error: switched.error };
    this.intel.engine.tasks.addEvidence(task.id, "Plan authorized for implementation");
    this.intel.engine.timeline.push({
      taskId: task.id,
      type: "status",
      status: "info",
      title: "Plan authorized for implementation",
      detail: "Switched to Build mode",
    });
    this.intel.pushNow();
    await this.startRun(planToText(task));
    return { ok: true };
  }

  // ── start / stop / interrupt / reset ──────────────────────────────────

  private async startRun(task: string): Promise<void> {
    // A start while running (or while a follow-up turn is awaiting) stops it first.
    if (this.room.state.running || this.awaiting) await this.stopRun("Run stopped — new task started.", false);
    this.cancelParked();

    const st = this.room.state;
    this.endRunFlags();
    this.clearTurnMaps();
    this.retryNote = "";
    this.answeredPermissions.clear();
    this.answeredForms.clear();

    // `start` runs in a blank chat: whatever this chat held before is replaced.
    const chat = this.ensureActiveChat();
    const attached = toFeedAttachments(this.intel.pendingAttachments(chat.id));
    chat.feed = [];
    chat.sessionID = null;
    chat.latency = null;
    chat.latencyHistory = [];
    chat.tokens = freshTokens();
    chat.cost = 0;
    chat.renamed = false;
    chat.title = autoTitle(task);

    st.error = null;
    st.task = task;
    st.running = true;
    this.room.clearFeed();

    // Intelligence task lifecycle: creates the task and (build mode) a
    // checkpoint before the runtime can touch the workspace.
    if (this.pausedRun) {
      void this.intel.completeRun({ status: "cancelled", summary: "Replaced by a new task" });
      this.pausedRun = null;
    }
    this.intel.beginRun({ prompt: task, chatId: this.activeChatId ?? chat.id });

    const model = st.agent.model;
    const fresh: AgentCore = {
      sessionID: null,
      model,
      status: "thinking",
      cost: 0,
      tokens: { input: 0, output: 0 },
    };
    st.agent = fresh;

    const at = Date.now();
    chat.updatedAt = at;
    st.feed.push({ id: uid("txt"), at, kind: "user", text: task, ...(attached.length > 0 ? { attachments: attached } : {}) });
    this.room.addText("system", "Task sent. Working…");
    this.publishChats();
    this.room.broadcastSnapshot();

    const turn = this.beginTurn();
    turn.prompt = task;
    try {
      await this.deliver(task);
    } catch (err) {
      const message = errorMessage(err);
      if (LiveService.looksLimited(message)) {
        if (this.rotateAndReplay(err)) return;
        this.failRun(ALL_LIMITED_MESSAGE);
        return;
      }
      this.failRun(`Could not start the agent: ${message}`);
    }
  }

  private async stopRun(note: string, writeNote = true, remote = true): Promise<void> {
    const wasRunning = this.room.state.running;
    const hadParked = this.parked !== null;
    this.cancelParked();
    this.publishLatency(this.turn, false);
    this.endRunFlags();
    this.sealStreaming();
    this.clearTurnMaps();
    if (remote) await this.interruptRemote();
    if (!wasRunning && !writeNote && !hadParked) return;
    if (wasRunning) this.settleIntel({ status: "cancelled", summary: note });
    this.room.setStatus("idle");
    if (wasRunning) {
      this.room.patchRoom({ running: false });
      this.syncTrackerCadence();
      if (writeNote) this.room.addText("system", note);
    } else if (hadParked && writeNote) {
      this.room.addText("notice", "Queued auto-resume cancelled.");
    }
    if (wasRunning || writeNote || hadParked) {
      this.touchActiveChat();
      this.publishChats();
      this.schedulePersist();
    }
  }

  private async interruptRemote(): Promise<void> {
    const sid = this.room.state.agent.sessionID;
    if (!sid || !this.endpoint) return;
    try {
      await this.api("POST", `/api/session/${encodeURIComponent(sid)}/interrupt`, {}, 8000);
    } catch {
      /* best effort */
    }
  }

  private async interrupt(): Promise<void> {
    const wasAwaiting = this.awaiting;
    const wasRunning = this.room.state.running;
    const hadParked = this.parked !== null;
    this.cancelParked();
    if (wasAwaiting) {
      this.publishLatency(this.turn, false);
      this.endRunFlags();
      this.sealStreaming();
      this.clearTurnMaps();
      this.room.setStatus("idle");
    }
    await this.interruptRemote();
    if (wasRunning || wasAwaiting) this.settleIntel({ status: "interrupted", summary: "Interrupted by the user" });
    if (wasRunning) {
      this.room.patchRoom({ running: false });
      this.syncTrackerCadence();
      this.room.addText("system", "Interrupted — run stopped.");
    } else if (wasAwaiting) {
      this.room.addText("system", "Interrupted.");
    } else if (hadParked) {
      this.room.addText("notice", "Interrupted — queued auto-resume cancelled.");
    }
    if (wasRunning || wasAwaiting || hadParked) {
      this.touchActiveChat();
      this.publishChats();
      this.schedulePersist();
    }
  }

  /**
   * Finish the intelligence task for the run that just ended. Completion is
   * gated on evidence: when the engine says the work is unverified or failed,
   * that verdict is surfaced in the feed rather than trusting the model text.
   */
  private settleIntel(input: {
    status: "completed" | "failed" | "cancelled" | "interrupted";
    summary?: string;
    error?: string;
    text?: string;
  }): void {
    if (!this.intel.activeRun() && !this.intel.isBusyExternal()) return;
    if (this.pausedRun) return;
    void this.intel
      .completeRun(input)
      .then((res) => {
        if (input.status !== "completed") return;
        if (res.status === "unverified") {
          this.room.addText("system", `Task marked unverified — ${res.reason || "no verification evidence"}.`);
        } else if (res.status === "failed") {
          this.room.addText("system", `Task marked failed — ${res.reason || "verification failed"}.`);
        }
        this.touchActiveChat();
        this.publishChats();
        this.schedulePersist();
      })
      .catch(() => {
        /* intelligence bookkeeping must never break the feed */
      });
  }

  private finishRun(note: string, turn: Turn | null = this.turn): void {
    const finalText = turn ? this.turnText(turn) : "";
    this.publishLatency(turn);
    this.endRunFlags();
    this.sealStreaming();
    this.clearTurnMaps();
    this.room.setStatus("idle");
    this.room.addText("system", note);
    this.room.patchRoom({ running: false });
    this.syncTrackerCadence();
    this.touchActiveChat();
    this.publishChats();
    this.settleIntel({ status: "completed", summary: note, ...(finalText ? { text: finalText } : {}) });
    void this.interruptRemote();
    this.prewarm();
    this.schedulePersist();
  }

  private failRun(message: string): void {
    this.publishLatency(this.turn, false);
    this.endRunFlags();
    this.sealStreaming();
    this.clearTurnMaps();
    this.feedError(message);
    this.room.patchRoom({ running: false, error: message });
    this.syncTrackerCadence();
    this.room.setStatus("idle");
    this.touchActiveChat();
    this.publishChats();
    this.settleIntel({ status: "failed", error: message, summary: message });
    void this.interruptRemote();
    this.prewarm();
    this.schedulePersist();
  }

  private async resetRoom(): Promise<void> {
    // `reset` clears the active conversation (the other chats stay in the sidebar).
    this.cancelParked();
    this.endRunFlags();
    this.sealStreaming();
    this.clearTurnMaps();
    this.retryNote = "";
    this.answeredPermissions.clear();
    this.answeredForms.clear();
    await this.interruptRemote();

    const st = this.room.state;
    const oldSession = st.agent.sessionID;
    // Don't leave finished sessions behind on the opencode service.
    if (oldSession && this.endpoint) this.dropRemoteSession(this.endpoint, oldSession);
    // Drop the cleared chat + any other blank chats; start from a fresh one.
    for (const [id, c] of [...this.chats]) if (id === this.activeChatId || isFreshChat(c)) this.chats.delete(id);
    const fresh = newChat();
    this.chats.set(fresh.id, fresh);
    this.loadChatIntoRoom(fresh);
    await this.tracker.refresh();
    if (this.endpoint) {
      this.room.addText("system", "Connected.");
    }
    this.publishChats();
    this.room.broadcastSnapshot();
    this.prewarm();
    this.schedulePersist();
  }

  // ── manual prompt from the composer ───────────────────────────────────

  private async userPrompt(text: string): Promise<void> {
    const attached = toFeedAttachments(this.intel.pendingAttachments(this.activeChatId));
    this.room.addText("user", text, false, attached.length > 0 ? attached : undefined);
    const busy = this.awaiting;
    // Auto-title from the first user message (never overrides a rename).
    const chat = this.chats.get(this.activeChatId);
    if (chat && !chat.renamed && !chat.title) chat.title = autoTitle(text);
    if (chat) chat.updatedAt = Date.now();
    const parkedHere = this.parked && this.parked.chatId === this.activeChatId ? this.parked : null;
    if (parkedHere && !this.awaiting) {
      // Everything is still waiting on the limit cooldown: fold this message
      // into the same queued prompt so it goes out together on auto-resume.
      if (!parkedHere.texts.includes(text)) parkedHere.texts.push(text);
      this.touchActiveChat();
      this.publishChats();
      this.schedulePersist();
      return;
    }
    // A follow-up prompt while idle starts a real turn just like `start`: the
    // room must report running so Stop, the live marker, the title dot and the
    // completion note all fire. A queued prompt keeps the in-flight turn.
    if (busy) this.room.patchRoom({ task: text });
    else this.room.patchRoom({ running: true, task: text, error: null });
    this.syncTrackerCadence();
    this.publishChats();
    this.schedulePersist();
    // The full contract rides on the first message of a session (fresh chat, a
    // session just created, or one recreated after an endpoint rotation).
    // Follow-ups inside the same session get the short reminder.
    const userCount = this.room.state.feed.reduce((n, it) => n + (it.kind === "user" ? 1 : 0), 0);
    const followup = Boolean(this.room.state.agent.sessionID) && userCount > 1;
    if (!busy && this.pausedRun) {
      this.pausedRun = null;
      void this.intel.completeRun({ status: "cancelled", summary: "Replaced by a follow-up prompt" });
    }
    if (!busy && !this.intel.activeRun()) this.intel.beginRun({ prompt: text, chatId: this.activeChatId });
    const turn = this.promptTurn();
    if (!busy) turn.prompt = text;
    try {
      await this.deliver(text, {
        delivery: busy ? "queue" : undefined,
        followup,
        onQueued: busy
          ? (inboxId) => {
              if (this.turn !== turn) return;
              if (!turn.queue) turn.queue = [];
              // Without an inbox id the follow-up cannot be matched against
              // `session.inbox.delivered`; assume it was absorbed.
              const delivered = inboxId === "";
              turn.queue.push({ id: inboxId, text, delivered });
              if (!delivered) turn.queued += 1;
            }
          : undefined,
      });
    } catch (err) {
      const raw = errorMessage(err);
      const limited = LiveService.looksLimited(raw);
      if (busy) {
        // The in-flight turn is still healthy; only the prompt that failed to
        // queue is dropped (it was never registered on the turn).
        if (limited) {
          this.parkPrompt(text, err);
          return;
        }
        this.feedError(`Could not message the agent: ${raw}`);
        this.schedulePersist();
        return;
      }
      if (limited) {
        if (this.rotateAndReplay(err)) return;
        this.parkRun(text, err);
        return;
      }
      this.endRunFlags();
      this.sealStreaming();
      this.clearTurnMaps();
      this.room.setStatus("idle");
      this.room.patchRoom({ running: false });
      this.syncTrackerCadence();
      this.feedError(`Could not message the agent: ${raw}`);
      this.schedulePersist();
    }
  }

  // ══════════════════════════════════════════════════════════════════════
  // opencode event stream → feed
  // ══════════════════════════════════════════════════════════════════════

  private startEventLoop(): void {
    this.eventAbort = new AbortController();
    void (async () => {
      const signal = this.eventAbort?.signal;
      while (!this.disposed && !signal?.aborted) {
        try {
          await this.consumeEvents(signal);
        } catch {
          /* reconnect */
        }
        if (this.disposed || signal?.aborted) return;
        await sleep(1500);
      }
    })();
  }

  private async consumeEvents(signal?: AbortSignal): Promise<void> {
    if (!this.endpoint) return;
    const res = await fetch(`${this.endpoint.url}/api/event`, {
      headers: { ...this.endpoint.headers, accept: "text/event-stream" },
      signal,
    });
    if (!res.ok || !res.body) throw new Error(`event stream → ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      let idx: number;
      while ((idx = buf.indexOf("\n\n")) !== -1) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        for (const line of frame.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          let event: unknown;
          try {
            event = JSON.parse(payload);
          } catch {
            continue; /* ignore malformed frame */
          }
          if (this.delivering > 0) {
            this.deferred.push(event);
            if (this.deferred.length > 512) this.deferred.splice(0, this.deferred.length - 512);
          } else {
            try {
              this.handleEvent(event);
            } catch {
              /* ignore malformed event */
            }
          }
        }
      }
    }
  }

  private sessionMatches(data: Record<string, unknown>): boolean {
    const sid = str(data.sessionID);
    const mine = this.room.state.agent.sessionID;
    return Boolean(sid && mine && sid === mine);
  }

  private markActivity(): Turn | null {
    const turn = this.turn;
    if (turn) {
      turn.sawActivity = true;
      if (this.room.state.agent.status !== "acting") this.room.setStatus("thinking");
    }
    return turn;
  }

  /** Record streaming progress for TTFT / tok/s telemetry. */
  private trackDelta(turn: Turn | null, delta: string): void {
    if (!turn || !delta) return;
    const now = Date.now();
    if (turn.firstTokenAt === undefined) {
      turn.firstTokenAt = now;
      turn.ttftMs = Math.max(0, now - turn.startedAt);
    }
    turn.lastDeltaAt = now;
    turn.streamedChars = (turn.streamedChars ?? 0) + delta.length;
  }

  /**
   * Tokens billed for this turn: delta between the current cumulative session
   * counters (from `session.usage.updated`) and the baseline captured when the
   * turn armed. Null when the provider reported no change for the turn.
   */
  private turnUsage(turn: Turn | null): TokenTotals | null {
    if (!turn) return null;
    const cur = this.room.state.agent.tokens;
    const base = turn.usageStart ?? { input: 0, output: 0 };
    const delta: TokenTotals = {
      input: Math.max(0, cur.input - base.input),
      output: Math.max(0, cur.output - base.output),
      reasoning: Math.max(0, (cur.reasoning ?? 0) - (base.reasoning ?? 0)),
      cacheRead: Math.max(0, (cur.cacheRead ?? 0) - (base.cacheRead ?? 0)),
      cacheWrite: Math.max(0, (cur.cacheWrite ?? 0) - (base.cacheWrite ?? 0)),
    };
    if (!delta.input && !delta.output && !delta.reasoning && !delta.cacheRead && !delta.cacheWrite) return null;
    return delta;
  }

  /**
   * Throughput for a turn: provider-reported output (+ reasoning) tokens over
   * the streaming window when the usage frame has landed, else the char/4
   * estimate from what actually streamed.
   */
  private turnThroughput(turn: Turn, usage: TokenTotals | null): number | null {
    if (turn.firstTokenAt === undefined) return null;
    const streamMs = (turn.lastDeltaAt ?? turn.firstTokenAt) - turn.firstTokenAt;
    // Everything arrived in one coalesced burst: there is no streaming window
    // to measure, so report nothing rather than a fabricated rate.
    if (streamMs < MIN_STREAM_WINDOW_MS) return null;
    const providerTokens = usage ? usage.output + (usage.reasoning ?? 0) : 0;
    const estTokens = turn.streamedChars ? Math.max(1, Math.round(turn.streamedChars / 4)) : 0;
    const tokens = providerTokens > 0 ? providerTokens : estTokens;
    if (tokens <= 0) return null;
    return Math.min(MAX_TOKENS_PER_SEC, Math.round((tokens / (streamMs / 1000)) * 10) / 10);
  }

  /** Human-readable completion line carrying this turn's delivery numbers. */
  private completionNote(turn: Turn | null = this.turn): string {
    if (!turn) return "Run complete — agent finished its turn.";
    const bits: string[] = [`${((Date.now() - turn.startedAt) / 1000).toFixed(1)}s`];
    if (turn.ttftMs !== undefined) bits.push(`first token ${(turn.ttftMs / 1000).toFixed(1)}s`);
    const usage = this.turnUsage(turn);
    const tps = this.turnThroughput(turn, usage);
    if (tps !== null) bits.push(`${tps} tok/s`);
    if (usage) {
      const counts = [`${compactCount(usage.input)} in`, `${compactCount(usage.output)} out`];
      if (usage.reasoning) counts.push(`${compactCount(usage.reasoning)} reasoning`);
      bits.push(counts.join(" / "));
      const cached = (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
      if (cached > 0) bits.push(`${compactCount(cached)} cached`);
    }
    const cost = Math.max(0, this.room.state.agent.cost - (turn.costStart ?? 0));
    if (cost > 0) bits.push(`$${cost.toFixed(4)}`);
    return `Run complete — agent finished its turn (${bits.join(" · ")}).`;
  }

  /**
   * Publish the turn's delivery telemetry into AgentCore.latency, and (for
   * completed turns) append a sample to AgentCore.latencyHistory so the UI
   * can show a per-session trend. Interrupted turns pass `record = false`.
   */
  private publishLatency(turn: Turn | null, record = true): void {
    if (!turn || turn.published) return;
    turn.published = true;
    // A turn stopped before any token streamed has nothing to measure; keep
    // the previous turn's numbers on the strip instead of blanking them.
    if (turn.firstTokenAt === undefined && !turn.streamedChars) return;
    const totalMs = Math.max(0, Date.now() - turn.startedAt);
    const usage = this.turnUsage(turn);
    const tokensPerSec = this.turnThroughput(turn, usage);
    const latency: LatencyStats = { ttftMs: turn.ttftMs ?? null, tokensPerSec, totalMs };
    let history = this.room.state.agent.latencyHistory ?? [];
    if (record && turn.ttftMs !== undefined) {
      const sample: LatencySample = {
        at: Date.now(),
        ttftMs: latency.ttftMs,
        tokensPerSec,
        totalMs,
        ...(usage
          ? {
              input: usage.input,
              output: usage.output,
              reasoning: usage.reasoning ?? 0,
              cacheRead: usage.cacheRead ?? 0,
            }
          : {}),
      };
      history = [...history, sample].slice(-HISTORY_LIMIT);
    }
    this.room.setAgent({ latency, latencyHistory: history });
  }

  private handleEvent(ev: unknown): void {
    if (!isRecord(ev)) return;
    const type = str(ev.type);
    const data = isRecord(ev.data) ? ev.data : {};
    if (!type || type === "server.connected") return;

    if (!this.sessionMatches(data)) return;
    const sid = str(data.sessionID);

    // Streamed output only belongs to a turn that is currently armed: a
    // replayed or late frame after the turn closed must not revive old items.
    const turnScoped =
      type.startsWith("session.text.") ||
      type.startsWith("session.reasoning.") ||
      type.startsWith("session.tool.") ||
      type.startsWith("session.step.") ||
      type.startsWith("session.execution.") ||
      type.startsWith("session.compaction.");
    if (turnScoped && !this.awaiting) return;
    // While a prompt is parked on a limit cooldown, the limited service's own
    // retry notices are noise — auto-resume owns the next attempt.
    if (this.parked && type === "session.retry.scheduled") return;

    switch (type) {
      // ── assistant text ──
      case "session.text.started": {
        const key = `${sid}:${str(data.assistantMessageID)}:${num(data.ordinal)}`;
        let ref = this.texts.get(key);
        if (!ref) {
          ref = { itemId: uid("txt"), kind: "text", text: "" };
          this.texts.set(key, ref);
        }
        this.markActivity();
        if (!ref.finalized) {
          this.pendingText.delete(ref);
          this.room.upsertText(ref.itemId, "text", ref.text, true);
        }
        return;
      }
      case "session.text.delta": {
        const key = `${sid}:${str(data.assistantMessageID)}:${num(data.ordinal)}`;
        let ref = this.texts.get(key);
        if (!ref) {
          ref = { itemId: uid("txt"), kind: "text", text: "" };
          this.texts.set(key, ref);
          this.room.upsertText(ref.itemId, "text", "", true);
        }
        // A late delta after the block was sealed must not reopen the stream.
        if (ref.finalized) return;
        const delta = str(data.delta);
        ref.text += delta;
        this.trackDelta(this.markActivity(), delta);
        this.pendingText.add(ref);
        this.scheduleStreamingFlush();
        return;
      }
      case "session.text.ended": {
        const key = `${sid}:${str(data.assistantMessageID)}:${num(data.ordinal)}`;
        let ref = this.texts.get(key);
        if (!ref) {
          ref = { itemId: uid("txt"), kind: "text", text: "" };
          this.texts.set(key, ref);
        }
        if (ref.finalized) return;
        this.pendingText.delete(ref);
        const finalText = str(data.text) || ref.text;
        ref.text = finalText;
        ref.finalized = true;
        this.room.upsertText(ref.itemId, "text", finalText, false);
        const turn = this.markActivity();
        if (turn && finalText.trim()) turn.textParts.push(finalText.trim());
        this.tracker.schedule(150);
        return;
      }

      // ── reasoning ──
      case "session.reasoning.started": {
        const key = `${sid}:${str(data.assistantMessageID)}:${num(data.ordinal)}`;
        let ref = this.reasoning.get(key);
        if (!ref) {
          ref = { itemId: uid("rson"), kind: "reasoning", text: "" };
          this.reasoning.set(key, ref);
        }
        this.markActivity();
        if (!ref.finalized) {
          this.pendingText.delete(ref);
          this.room.upsertText(ref.itemId, "reasoning", ref.text, true);
        }
        return;
      }
      case "session.reasoning.delta": {
        const key = `${sid}:${str(data.assistantMessageID)}:${num(data.ordinal)}`;
        let ref = this.reasoning.get(key);
        if (!ref) {
          ref = { itemId: uid("rson"), kind: "reasoning", text: "" };
          this.reasoning.set(key, ref);
          this.room.upsertText(ref.itemId, "reasoning", "", true);
        }
        if (ref.finalized) return;
        const delta = str(data.delta);
        ref.text += delta;
        this.trackDelta(this.markActivity(), delta);
        this.pendingText.add(ref);
        this.scheduleStreamingFlush();
        return;
      }
      case "session.reasoning.ended": {
        const key = `${sid}:${str(data.assistantMessageID)}:${num(data.ordinal)}`;
        let ref = this.reasoning.get(key);
        if (!ref) {
          ref = { itemId: uid("rson"), kind: "reasoning", text: "" };
          this.reasoning.set(key, ref);
        }
        if (ref.finalized) return;
        this.pendingText.delete(ref);
        const finalText = str(data.text) || ref.text;
        ref.text = finalText;
        ref.finalized = true;
        this.markActivity();
        this.room.upsertText(ref.itemId, "reasoning", finalText, false);
        this.tracker.schedule(150);
        return;
      }

      // ── tools ──
      case "session.tool.input.started": {
        const tkey = `${sid}:${str(data.id)}`;
        const name = str(data.name) || "tool";
        this.toolNames.set(tkey, name);
        const ref = this.openTool(tkey, str(data.id), name);
        if (name && ref.name !== name) {
          ref.name = name;
          this.pushTool(ref, "running");
        }
        return;
      }
      case "session.tool.input.delta": {
        const tkey = `${sid}:${str(data.id)}`;
        const ref = this.tools.get(tkey) ?? this.openTool(tkey, str(data.id), this.toolNames.get(tkey) || "tool");
        if (ref.inputFinal) return;
        ref.input += str(data.delta);
        this.pendingTools.set(ref, { status: "running" });
        this.scheduleStreamingFlush();
        return;
      }
      case "session.tool.input.ended": {
        const tkey = `${sid}:${str(data.id)}`;
        const ref = this.tools.get(tkey) ?? this.openTool(tkey, str(data.id), this.toolNames.get(tkey) || "tool");
        if (!ref.inputFinal) {
          ref.input = str(data.input) || str(data.text) || ref.input;
          ref.inputFinal = true;
        }
        this.pushTool(ref, "running");
        return;
      }
      case "session.tool.called": {
        const tkey = `${sid}:${str(data.id)}`;
        const ref = this.tools.get(tkey) ?? this.openTool(tkey, str(data.id), this.toolNames.get(tkey) || "tool");
        // A replayed called event for an already-registered call is a no-op.
        if (ref.called) return;
        this.flushStreaming();
        ref.called = true;
        if (isRecord(data.input)) ref.input = truncate(JSON.stringify(data.input), 1600);
        else if (typeof data.input === "string" && data.input) ref.input = truncate(data.input, 1600);
        ref.inputFinal = true;
        this.addToolFiles(ref, data.input);
        this.markActivity();
        if (this.room.state.running) this.room.setStatus("acting");
        this.pushTool(ref, "running");
        this.tracker.schedule(80);
        return;
      }
      case "session.tool.success": {
        const tkey = `${sid}:${str(data.id)}`;
        const ref = this.tools.get(tkey) ?? this.openTool(tkey, str(data.id), this.toolNames.get(tkey) || "tool");
        this.flushStreaming();
        const output = truncate(contentToText(data.content).trim(), 700) || "Done";
        this.pushTool(ref, "done", output);
        this.noteIntelTool(ref, true, output);
        if (this.room.state.running && this.awaiting) this.room.setStatus("thinking");
        // Event-driven diff refresh: edits land in the Changes panel ~80ms after
        // the tool returns instead of waiting for the 2.5s backstop poll.
        this.tracker.schedule(80);
        return;
      }
      case "session.tool.failed": {
        const tkey = `${sid}:${str(data.id)}`;
        const ref = this.tools.get(tkey) ?? this.openTool(tkey, str(data.id), this.toolNames.get(tkey) || "tool");
        this.flushStreaming();
        const detail = structuredErrorText(data.error) || contentToText(data.content) || "Tool failed";
        this.pushTool(ref, "error", truncate(detail, 700));
        this.noteIntelTool(ref, false, detail);
        if (this.room.state.running && this.awaiting) this.room.setStatus("thinking");
        this.tracker.schedule(80);
        return;
      }
      case "session.tool.progress": {
        const tkey = `${sid}:${str(data.id)}`;
        if (this.tools.has(tkey)) this.markActivity();
        return;
      }

      // ── queued follow-ups ──
      case "session.inbox.delivered": {
        // opencode answers a queued prompt as an extra step of the running
        // execution: this event means the inbox entry (and everything queued
        // before it) is being handled right now, so it must not re-arm.
        const inboxId = str(data.inboxID);
        const turn = this.turn;
        const queue = inboxId && turn ? turn.queue : undefined;
        if (!queue || !turn) return;
        const idx = queue.findIndex((q) => q.id === inboxId);
        if (idx < 0) return;
        for (let i = 0; i <= idx; i++) queue[i].delivered = true;
        turn.queued = queue.reduce((n, q) => n + (q.delivered ? 0 : 1), 0);
        return;
      }

      // ── run / turn lifecycle ──
      case "session.execution.started": {
        this.clearStepTimer();
        const turn = this.turn;
        if (this.awaiting && turn) {
          if (turn.armed) turn.armed = false;
          this.room.setStatus("thinking");
          this.retryNote = "";
        }
        return;
      }
      case "session.execution.succeeded": {
        this.endTurn();
        return;
      }
      case "session.execution.failed": {
        const message = structuredErrorText(data.error) || "The model execution failed.";
        const limited = LiveService.looksLimited(message);
        if (limited) {
          if (this.rotateAndReplay(data.error)) return;
          const prompt = this.turnPromptText(this.turn);
          if (prompt) {
            // Every endpoint is limited: keep the prompt queued and let the
            // automatic retry send it once an endpoint's cooldown expires.
            this.parkRun(prompt, data.error);
            return;
          }
        }
        const text = limited ? ALL_LIMITED_MESSAGE : `Agent failed: ${message}`;
        if (this.room.state.running) {
          this.failRun(text);
        } else {
          this.endRunFlags();
          this.sealStreaming();
          this.clearTurnMaps();
          this.room.setStatus("idle");
          this.feedError(text);
          this.room.patchRoom({ error: text });
        }
        return;
      }
      case "session.execution.interrupted": {
        if (!this.awaiting) return;
        this.endTurn(true);
        return;
      }
      case "session.idle": {
        this.endTurn();
        return;
      }
      case "session.step.failed": {
        const message = structuredErrorText(data.error) || "A model step failed.";
        if (this.room.state.running && this.awaiting && LiveService.looksLimited(message)) {
          // Free-usage limit: rotate to another healthy service and replay the
          // prompt; if none is available, park the prompt for auto-resume.
          if (this.rotateAndReplay(data.error)) return;
          const prompt = this.turnPromptText(this.turn);
          if (prompt) this.parkRun(prompt, data.error);
          else this.failRun(ALL_LIMITED_MESSAGE);
          return;
        }
        if (!this.room.state.running) {
          this.room.addText("error", `Step failed: ${message}`);
          return;
        }
        if (this.awaiting) {
          this.room.addText("system", `Step failed: ${message} — continuing if the agent recovers…`);
          // If opencode never follows up with execution.failed or a retry,
          // stop the run instead of letting it hang forever.
          const turn = this.turn;
          this.clearStepTimer();
          const timer = setTimeout(() => {
            this.stepTimer = null;
            if (this.disposed) return;
            if (this.room.state.running && this.awaiting && this.turn === turn) {
              this.failRun(`Agent failed: ${message}`);
            }
          }, 8000);
          this.stepTimer = timer;
          timer.unref?.();
        }
        return;
      }
      case "session.retry.scheduled": {
        const attempt = num(data.attempt);
        const stamp = `${attempt}:${structuredErrorText(data.error).slice(0, 120)}`;
        if (this.retryNote === stamp) return;
        this.clearStepTimer();
        this.retryNote = stamp;
        const waitMs = num(data.at) - Date.now();
        const wait = waitMs > 0 ? ` in ~${Math.max(1, Math.round(waitMs / 1000))}s` : "";
        const detail = structuredErrorText(data.error);
        this.room.addText(
          "system",
          `Hit a transient error${detail ? ` (${truncate(detail, 160)})` : ""} — retrying${attempt ? ` (attempt ${attempt})` : ""}${wait}.`,
        );
        return;
      }

      // ── context compaction ──
      case "session.compaction.started": {
        if (this.awaiting) this.room.setStatus("thinking");
        return;
      }
      case "session.compaction.ended": {
        if (isRecord(data.tokens) || data.cost !== undefined) this.applyUsage(data);
        if (this.awaiting) this.room.setStatus("thinking");
        return;
      }
      case "session.compaction.failed": {
        const detail = structuredErrorText(data.error);
        this.room.addText("system", `The agent could not compact its context${detail ? `: ${truncate(detail, 160)}` : ""}.`);
        return;
      }

      // ── blocking interactive requests (auto-dismissed: SOLO runs headless) ──
      case "permission.asked": {
        const requestID = str(data.id);
        const action = str(data.action) || "a restricted action";
        const dedupeKey = `${sid}:${requestID}`;
        const resources = data.resources ?? data.patterns ?? data.path ?? data.target ?? [];
        void this.handlePermissionAsked(sid, requestID, action, resources, dedupeKey);
        return;
      }
      case "form.created": {
        const form = isRecord(data.form) ? data.form : data;
        void this.dismissForm(sid, str(form.id), str(form.title));
        return;
      }

      // ── usage ──
      case "session.usage":
      case "session.usage.updated":
      case "session.usage.recorded": {
        // updated/recorded carry cumulative session totals; applyUsage takes
        // the max of current vs reported so a late, smaller event never
        // regresses the counters.
        this.applyUsage(data);
        return;
      }

      default:
        return;
    }
  }

  // ══════════════════════════════════════════════════════════════════════
  // Tools
  // ══════════════════════════════════════════════════════════════════════

  private openTool(tkey: string, callId: string, name: string): ToolRef {
    let ref = this.tools.get(tkey);
    if (!ref) {
      ref = {
        itemId: callId ? `tool_${callId}` : uid("tool"),
        name: name || "tool",
        input: "",
        inputFinal: false,
      };
      this.tools.set(tkey, ref);
    } else if (name && name !== "tool" && ref.name === "tool") {
      ref.name = name;
    }
    this.pushTool(ref, "running");
    return ref;
  }

  /** Record workspace-relative file paths touched by a tool call (best effort). */
  private addToolFiles(ref: ToolRef, input: unknown): void {
    let value: unknown = input;
    if (typeof input === "string") {
      try {
        value = JSON.parse(input);
      } catch {
        value = null;
      }
    }
    if (!isRecord(value)) return;
    const paths: string[] = [];
    for (const [k, v] of Object.entries(value)) {
      const kl = k.toLowerCase();
      if (PATH_KEYS.has(kl) && typeof v === "string" && v.trim()) paths.push(v.trim().replace(/\\/g, "/"));
    }
    if (paths.length === 0) return;
    const prev = this.toolFiles.get(ref.itemId) ?? [];
    this.toolFiles.set(ref.itemId, [...new Set([...prev, ...paths])]);
  }

  /**
   * Report a finished runtime tool call to the intelligence engine: every call
   * becomes timeline/evidence, mutating tools mark modified files, and
   * terminal tools feed command/verification classification.
   */
  private noteIntelTool(ref: ToolRef, ok: boolean, output: string): void {
    const name = ref.name || "tool";
    const mutating = MUTATING_TOOL_RE.test(name);
    const command = COMMAND_TOOL_RE.test(name) ? toolCommandFromInput(ref.input) : null;
    let files = [...(this.toolFiles.get(ref.itemId) ?? [])];
    if (ok && mutating && files.length === 0) files = patchFilesFromInput(ref.input);
    this.intel.noteTool({
      name,
      ok,
      inputPreview: truncate(ref.input || "", 400),
      outputPreview: truncate(output || "", 500),
      ...(ok && mutating && files.length > 0 ? { files } : {}),
    });
    if (command) {
      this.intel.noteCommand({
        command,
        ok,
        exitCode: ok ? 0 : 1,
        output: truncate(output || "", 600),
      });
    }
  }

  /** Immediate tool upsert; drops any coalesced update queued for the same call. */
  private pushTool(ref: ToolRef, status: "running" | "done" | "error", output?: string): void {
    this.pendingTools.delete(ref);
    this.emitTool(ref, status, output);
  }

  private emitTool(ref: ToolRef, status: "running" | "done" | "error", output?: string): void {
    const files = this.toolFiles.get(ref.itemId);
    this.room.upsertTool(ref.itemId, {
      callID: ref.itemId,
      name: ref.name,
      status,
      ...(ref.input ? { input: truncate(ref.input, 1600) } : {}),
      ...(output !== undefined ? { output } : {}),
      ...(files && files.length > 0 ? { files } : {}),
    });
  }

  // ══════════════════════════════════════════════════════════════════════
  // Turn completion
  // ══════════════════════════════════════════════════════════════════════

  /**
   * Apply an opencode usage frame. `session.usage.updated` carries CUMULATIVE
   * session totals: `{ cost, tokens: { input, output, reasoning, cache: {
   * read, write } } }` — so the payload replaces the counters outright. Any
   * field missing from a partial frame keeps its previous value instead of
   * being zeroed.
   */
  private applyUsage(data: Record<string, unknown>): void {
    const cur = this.room.state.agent;
    const parsed = tokensFrom(data.tokens);
    const carry = this.carry;
    const cost =
      data.cost === undefined ? cur.cost : Math.round((carry.cost + num(data.cost)) * 100000) / 100000;
    if (!parsed && cost === cur.cost) return;
    const next: TokenTotals = {
      input: parsed ? carry.tokens.input + parsed.input : cur.tokens.input,
      output: parsed ? carry.tokens.output + parsed.output : cur.tokens.output,
    };
    const reasoning =
      parsed?.reasoning !== undefined ? (carry.tokens.reasoning ?? 0) + parsed.reasoning : cur.tokens.reasoning;
    const cacheRead =
      parsed?.cacheRead !== undefined ? (carry.tokens.cacheRead ?? 0) + parsed.cacheRead : cur.tokens.cacheRead;
    const cacheWrite =
      parsed?.cacheWrite !== undefined ? (carry.tokens.cacheWrite ?? 0) + parsed.cacheWrite : cur.tokens.cacheWrite;
    if (reasoning !== undefined) next.reasoning = reasoning;
    if (cacheRead !== undefined) next.cacheRead = cacheRead;
    if (cacheWrite !== undefined) next.cacheWrite = cacheWrite;
    this.room.setAgent({ cost, tokens: next });
    // Feed the intelligence usage ledger with the per-frame delta.
    const run = this.intel.activeRun();
    const dIn = Math.max(0, next.input - cur.tokens.input);
    const dOut = Math.max(0, next.output - cur.tokens.output);
    const dCost = Math.max(0, cost - cur.cost);
    if (run && (dIn > 0 || dOut > 0 || dCost > 0)) {
      const dReason = Math.max(0, (next.reasoning ?? 0) - (cur.tokens.reasoning ?? 0));
      const dCacheRead = Math.max(0, (next.cacheRead ?? 0) - (cur.tokens.cacheRead ?? 0));
      const dCacheWrite = Math.max(0, (next.cacheWrite ?? 0) - (cur.tokens.cacheWrite ?? 0));
      this.intel.noteUsage({
        inputTokens: dIn,
        outputTokens: dOut,
        ...(dReason > 0 ? { reasoningTokens: dReason } : {}),
        ...(dCacheRead > 0 ? { cacheReadTokens: dCacheRead } : {}),
        ...(dCacheWrite > 0 ? { cacheWriteTokens: dCacheWrite } : {}),
        durationMs: Math.max(0, Date.now() - run.startedAt),
        ttftMs: null,
        ...(dCost > 0 ? { costUsd: dCost } : {}),
      });
    }
  }

  /** Auto-decline a permission prompt so an unattended SOLO run never waits on a dialog. */
  /**
   * Apply the current mode policy to a runtime permission request.
   * `allow` answers once, `deny` rejects immediately, `ask` raises an approval
   * in the intelligence engine and waits for the user (bounded timeout; a
   * timeout, cancel or mode change rejects). Unknown action strings classify
   * as destructive, so they never slip through on `allow`.
   */
  private async handlePermissionAsked(
    sid: string,
    requestID: string,
    action: string,
    resources: unknown,
    dedupeKey: string,
  ): Promise<void> {
    if (!sid || !requestID || this.answeredPermissions.has(dedupeKey)) return;
    this.answeredPermissions.add(dedupeKey);
    const decision = this.intel.permissionDecision(action, resources);
    if (decision.decision === "deny") {
      const ok = await this.answerPermission(sid, requestID, "reject", dedupeKey, decision.summary, { mark: false });
      if (ok) {
        this.room.addText(
          "system",
          `Blocked a restricted action (${truncate(decision.summary, 80)}) — denied by the ${this.intel.currentMode()} mode policy.`,
        );
      }
      return;
    }
    if (decision.decision === "ask") {
      const approved = await this.intel.askPermission({
        tool: decision.tool,
        permission: decision.permission,
        summary: decision.summary,
        inputPreview: truncate(JSON.stringify(resources ?? ""), 300),
      });
      if (!approved) {
        const ok = await this.answerPermission(sid, requestID, "reject", dedupeKey, decision.summary, { mark: false });
        if (ok) this.room.addText("system", `Declined a permission request (${truncate(decision.summary, 80)}).`);
        return;
      }
      if (await this.answerPermission(sid, requestID, "once", dedupeKey, decision.summary, { mark: false })) {
        this.room.addText("system", `Approved a permission request (${truncate(decision.summary, 80)}).`);
      }
      return;
    }
    await this.answerPermission(sid, requestID, "once", dedupeKey, decision.summary, { mark: false });
  }

  private async answerPermission(
    sid: string,
    requestID: string,
    decision: "reject" | "once" | "always",
    dedupeKey: string,
    action: string,
    opts: { mark?: boolean } = {},
  ): Promise<boolean> {
    if (!sid || !requestID) return false;
    if (opts.mark !== false) {
      if (this.answeredPermissions.has(dedupeKey)) return false;
      this.answeredPermissions.add(dedupeKey);
    }
    try {
      await this.api(
        "POST",
        `/api/session/${encodeURIComponent(sid)}/permission/${encodeURIComponent(requestID)}/reply`,
        { decision },
        8000,
      );
      if (decision === "reject" && opts.mark !== false) {
        this.room.addText(
          "system",
          `Dismissed a permission request (${truncate(action, 80)}) - SOLO runs unattended and does not grant extra access.`,
        );
      }
      return true;
    } catch (err) {
      this.answeredPermissions.delete(dedupeKey);
      this.log("warn", `Could not answer permission: ${cleanError(err)}`);
      return false;
    }
  }

  /** Dismiss an interactive form; the agent must continue without asking a human. */
  private async dismissForm(sid: string, formID: string, title: string): Promise<void> {
    if (!sid || !formID) return;
    const dedupeKey = `${sid}:${formID}`;
    if (this.answeredForms.has(dedupeKey)) return;
    this.answeredForms.add(dedupeKey);
    try {
      const message = encodeURIComponent("SOLO runs unattended — continue without asking.");
      await this.api(
        "DELETE",
        `/api/session/${encodeURIComponent(sid)}/form/${encodeURIComponent(formID)}?message=${message}`,
        undefined,
        8000,
      );
      this.room.addText("system", `Dismissed an interactive form${title ? ` ("${truncate(title, 80)}")` : ""} — SOLO runs unattended.`);
    } catch (err) {
      this.answeredForms.delete(dedupeKey);
      this.log("warn", `Could not dismiss form: ${cleanError(err)}`);
    }
  }

  private turnText(turn: Turn): string {
    let text = turn.textParts.join("\n").trim();
    if (!text) {
      // Fallback for a turn whose text.ended carried no text: use what streamed.
      const parts = this.room.state.feed
        .filter((it) => it.kind === "text" && it.at >= turn.startedAt - 150)
        .map((it) => (it as { text: string }).text.trim())
        .filter(Boolean);
      text = parts.join("\n");
    }
    return text;
  }

  private endTurn(interrupted = false): void {
    if (!this.awaiting) return;
    const turn = this.turn;
    this.clearStepTimer();
    if (!interrupted && this.armTurn()) return;
    if (turn) this.turnText(turn);
    // Compute the completion note (duration / TTFT / tok/s / token delta)
    // before the turn reference is cleared below.
    const note = !interrupted && this.room.state.running ? this.completionNote(turn) : "";
    this.awaiting = false;
    this.turn = null;
    this.sealStreaming();
    this.clearTurnMaps();
    if (interrupted) {
      this.settleIntel({ status: "interrupted", summary: "Interrupted" });
      if (this.room.state.running) {
        this.room.patchRoom({ running: false });
        this.syncTrackerCadence();
        this.room.addText("system", "Interrupted — run stopped.");
      }
      this.publishLatency(turn, false);
      this.room.setStatus("idle");
      this.schedulePersist();
      return;
    }
    if (this.room.state.running) {
      this.finishRun(note, turn);
      return;
    }
    // Idle follow-up turn finished: publish its telemetry + keep the chat
    // snapshot current so a restart resumes the whole conversation.
    this.publishLatency(turn);
    this.room.setStatus("idle");
    this.touchActiveChat();
    this.publishChats();
    this.schedulePersist();
  }
}

/** Expose the current status for debugging/tests. */
export function agentStatus(agent: AgentCore): AgentCore["status"] {
  return agent.status;
}

export type { FeedItem };
