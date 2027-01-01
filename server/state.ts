/**
 * SOLO — in-memory room state + event emission helpers.
 *
 * Single source of truth for RoomState. Every mutation goes through a helper
 * here so the matching ServerEvent is always emitted. The HTTP/SSE layer plugs
 * in a sink via `room.setSink(...)`.
 */
import { initialIntelligenceState, type FeedAttachment, type IntelligenceState } from "../shared/intelligence.ts";
import {
  soloModel,
  type AgentCore,
  type AgentStatus,
  type ChatSummary,
  type FeedItem,
  type LatencySample,
  type LatencyStats,
  type Level,
  type RoomPatch,
  type RoomState,
  type ServerEvent,
  type TextFeedItem,
  type TokenTotals,
  type ToolFeedItem,
  type WorkspaceState,
} from "../shared/protocol.ts";

let seq = 0;

/** Short unique id for feed items. */
export function uid(prefix: string): string {
  seq = (seq + 1) % 0xffffff;
  return `${prefix}_${Date.now().toString(36)}_${seq.toString(36)}`;
}

export function createInitialState(opts: {
  mock: boolean;
  workspaceDir: string;
  branch?: string | null;
}): RoomState {
  return {
    running: false,
    mock: opts.mock,
    error: null,
    task: null,
    agent: {
      sessionID: null,
      model: soloModel(),
      status: "idle",
      cost: 0,
      tokens: { input: 0, output: 0 },
    },
    feed: [],
    workspace: { directory: opts.workspaceDir, branch: opts.branch ?? null, files: [] },
    chats: [],
    activeChatId: "",
    intelligence: initialIntelligenceState("build"),
  };
}

export type Sink = (event: ServerEvent) => void;

export class Room {
  state: RoomState;
  private sink: Sink | null = null;
  /** id → index in state.feed, kept in sync by every feed mutation. */
  private feedIndex = new Map<string, number>();

  constructor(state: RoomState) {
    this.state = state;
  }

  setSink(sink: Sink | null): void {
    this.sink = sink;
  }

  emit(event: ServerEvent): void {
    try {
      this.sink?.(event);
    } catch (err) {
      console.error("[solo] sink error", err);
    }
  }

  snapshot(): RoomState {
    return this.state;
  }

  broadcastSnapshot(): void {
    this.emit({ type: "snapshot", state: this.state });
  }

  /** Replace the intelligence snapshot (mode, tasks, timeline, approvals, usage, memory, attachments). */
  setIntelligence(intelligence: IntelligenceState): void {
    this.state.intelligence = intelligence;
    this.emit({ type: "intelligence", intelligence });
  }

  /** Push one structured timeline event to subscribers. */
  pushTimeline(event: import("../shared/intelligence.ts").TimelineEvent): void {
    this.emit({ type: "timeline", event });
  }

  log(level: Level, text: string): void {
    this.emit({ type: "log", level, text });
  }

  // ── room fields ─────────────────────────────────────────────────────────

  patchRoom(partial: RoomPatch): boolean {
    const changed: RoomPatch = {};
    let any = false;
    if (partial.error !== undefined && partial.error !== this.state.error) {
      this.state.error = partial.error;
      changed.error = partial.error;
      any = true;
    }
    if (partial.running !== undefined && partial.running !== this.state.running) {
      this.state.running = partial.running;
      changed.running = partial.running;
      any = true;
    }
    if (partial.task !== undefined && partial.task !== this.state.task) {
      this.state.task = partial.task;
      changed.task = partial.task;
      any = true;
    }
    if (any) this.emit({ type: "room", patch: changed });
    return any;
  }

  // ── agent ───────────────────────────────────────────────────────────────

  /** Apply a partial to the agent; emits a full AgentCore when anything changed. */
  setAgent(partial: Partial<AgentCore>): boolean {
    const cur = this.state.agent;
    const next: AgentCore = { ...cur };
    let changed = false;

    if (partial.sessionID !== undefined && partial.sessionID !== cur.sessionID) {
      next.sessionID = partial.sessionID;
      changed = true;
    }
    if (partial.status !== undefined && partial.status !== cur.status) {
      next.status = partial.status;
      changed = true;
    }
    if (partial.cost !== undefined && partial.cost !== cur.cost) {
      next.cost = partial.cost;
      changed = true;
    }
    if (partial.tokens !== undefined) {
      const t = partial.tokens;
      if (!sameTokens(t, cur.tokens)) {
        next.tokens = copyTokens(t);
        changed = true;
      }
    }
    if (partial.model !== undefined) {
      const m = partial.model;
      if (
        m.id !== cur.model.id ||
        m.providerID !== cur.model.providerID ||
        m.name !== cur.model.name ||
        m.variant !== cur.model.variant
      ) {
        next.model = { id: m.id, providerID: m.providerID, name: m.name, variant: m.variant };
        changed = true;
      }
    }
    if (partial.latency !== undefined) {
      const l = partial.latency;
      const prev = cur.latency;
      if (
        !prev ||
        prev.ttftMs !== l.ttftMs ||
        prev.tokensPerSec !== l.tokensPerSec ||
        (prev.totalMs ?? null) !== (l.totalMs ?? null)
      ) {
        next.latency = { ttftMs: l.ttftMs, tokensPerSec: l.tokensPerSec, totalMs: l.totalMs ?? null };
        changed = true;
      }
    }
    if (partial.latencyHistory !== undefined && !sameHistory(cur.latencyHistory, partial.latencyHistory)) {
      next.latencyHistory = partial.latencyHistory.map(copySample);
      changed = true;
    }
    if (!changed) return false;
    this.state.agent = next;
    this.emit({ type: "agent", agent: next });
    return true;
  }

  setStatus(status: AgentStatus): boolean {
    return this.setAgent({ status });
  }

  // ── feed ────────────────────────────────────────────────────────────────

  /** Drop the whole feed (new run / reset) and clear the index. */
  clearFeed(): void {
    this.state.feed = [];
    this.feedIndex.clear();
  }

  /** Replace the whole feed (restored session) and rebuild the index. */
  replaceFeed(items: FeedItem[]): void {
    this.state.feed = items.slice();
    this.feedIndex.clear();
    for (let i = 0; i < this.state.feed.length; i++) this.feedIndex.set(this.state.feed[i].id, i);
  }

  /** Shallow copy of the current feed (items are treated as immutable). */
  snapshotFeed(): FeedItem[] {
    return this.state.feed.slice();
  }

  private indexOfFeed(id: string): number {
    const idx = this.feedIndex.get(id);
    if (idx !== undefined && this.state.feed[idx]?.id === id) return idx;
    // Re-sync if state.feed was replaced externally.
    const found = this.state.feed.findIndex((it) => it.id === id);
    if (found >= 0) this.feedIndex.set(id, found);
    else this.feedIndex.delete(id);
    return found;
  }

  private emitFeed(item: FeedItem): void {
    const idx = this.indexOfFeed(item.id);
    if (idx >= 0) this.state.feed[idx] = item;
    else {
      this.feedIndex.set(item.id, this.state.feed.length);
      this.state.feed.push(item);
    }
    this.emit({ type: "feed", item });
  }

  /** Append a finished text item (user / system / error / text). */
  addText(kind: TextFeedItem["kind"], text: string, streaming = false, attachments?: FeedAttachment[]): TextFeedItem {
    const item: TextFeedItem = {
      id: uid("txt"),
      at: Date.now(),
      kind,
      text,
      ...(streaming ? { streaming: true } : {}),
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
    };
    this.emitFeed(item);
    return item;
  }

  /** Insert or update a streamed text / reasoning item by id. */
  upsertText(id: string, kind: TextFeedItem["kind"], text: string, streaming: boolean): void {
    const idx = this.indexOfFeed(id);
    const prev = idx >= 0 ? this.state.feed[idx] : null;
    if (prev && prev.kind !== "tool" && prev.text === text && Boolean(prev.streaming) === streaming) return;
    const item: TextFeedItem = {
      id,
      at: prev?.at ?? Date.now(),
      kind,
      text,
      ...(streaming ? { streaming: true } : {}),
      ...(prev && prev.kind !== "tool" && prev.attachments ? { attachments: prev.attachments } : {}),
    };
    this.emitFeed(item);
  }

  /** Insert or update a tool item by id. */
  upsertTool(id: string, tool: ToolFeedItem["tool"]): void {
    const idx = this.indexOfFeed(id);
    const prev = idx >= 0 ? this.state.feed[idx] : null;
    const item: ToolFeedItem = {
      id,
      at: prev?.at ?? Date.now(),
      kind: "tool",
      tool,
    };
    this.emitFeed(item);
  }

  // ── chats ───────────────────────────────────────────────────────────────

  /** Replace the chat list + active id; emits only when either actually changed. */
  setChats(chats: ChatSummary[], activeChatId: string): boolean {
    const prev = this.state.chats;
    let same = prev.length === chats.length && this.state.activeChatId === activeChatId;
    if (same) {
      for (let i = 0; i < chats.length; i++) {
        const a = prev[i];
        const b = chats[i];
        if (
          a.id !== b.id ||
          a.title !== b.title ||
          a.renamed !== b.renamed ||
          a.pinned !== b.pinned ||
          a.createdAt !== b.createdAt ||
          a.updatedAt !== b.updatedAt ||
          a.messageCount !== b.messageCount ||
          a.preview !== b.preview ||
          a.active !== b.active ||
          a.running !== b.running ||
          a.hasSession !== b.hasSession
        ) {
          same = false;
          break;
        }
      }
    }
    if (same) return false;
    this.state.activeChatId = activeChatId;
    this.state.chats = chats;
    this.emit({ type: "chats", chats, activeChatId });
    return true;
  }

  // ── workspace ───────────────────────────────────────────────────────────

  /** Replace the workspace state; emits only when the diff actually changed. */
  setWorkspace(ws: WorkspaceState): boolean {
    const clean: WorkspaceState = {
      directory: ws.directory,
      branch: ws.branch ?? null,
      files: ws.files.map((f) => ({
        file: f.file,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
      })),
    };
    if (serializeWorkspace(clean) === serializeWorkspace(this.state.workspace)) return false;
    this.state.workspace = clean;
    this.emit({ type: "workspace", workspace: clean });
    return true;
  }
}

function copyTokens(t: TokenTotals): TokenTotals {
  const out: TokenTotals = { input: t.input, output: t.output };
  if (t.reasoning !== undefined) out.reasoning = t.reasoning;
  if (t.cacheRead !== undefined) out.cacheRead = t.cacheRead;
  if (t.cacheWrite !== undefined) out.cacheWrite = t.cacheWrite;
  return out;
}

function sameTokens(a: TokenTotals, b: TokenTotals): boolean {
  return (
    a.input === b.input &&
    a.output === b.output &&
    (a.reasoning ?? 0) === (b.reasoning ?? 0) &&
    (a.cacheRead ?? 0) === (b.cacheRead ?? 0) &&
    (a.cacheWrite ?? 0) === (b.cacheWrite ?? 0)
  );
}

function copySample(s: LatencySample): LatencySample {
  const out: LatencySample = { at: s.at, ttftMs: s.ttftMs, tokensPerSec: s.tokensPerSec };
  if (s.totalMs !== undefined) out.totalMs = s.totalMs;
  if (s.input !== undefined) out.input = s.input;
  if (s.output !== undefined) out.output = s.output;
  if (s.reasoning !== undefined) out.reasoning = s.reasoning;
  if (s.cacheRead !== undefined) out.cacheRead = s.cacheRead;
  return out;
}

function sameSample(a: LatencySample, b: LatencySample): boolean {
  return (
    a.at === b.at &&
    a.ttftMs === b.ttftMs &&
    a.tokensPerSec === b.tokensPerSec &&
    (a.totalMs ?? null) === (b.totalMs ?? null) &&
    (a.input ?? null) === (b.input ?? null) &&
    (a.output ?? null) === (b.output ?? null) &&
    (a.reasoning ?? null) === (b.reasoning ?? null) &&
    (a.cacheRead ?? null) === (b.cacheRead ?? null)
  );
}

function sameHistory(a: LatencySample[] | undefined, b: LatencySample[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!sameSample(a[i], b[i])) return false;
  return true;
}

function serializeWorkspace(ws: WorkspaceState): string {
  return JSON.stringify({
    directory: ws.directory,
    branch: ws.branch ?? null,
    files: ws.files.map((f) => [f.file, f.status, f.additions, f.deletions]),
  });
}
