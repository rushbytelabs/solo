import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type {
  ClientCommand,
  CommandResult,
  FeedItem,
  RoomState,
  ServerEvent,
} from "../../../shared/protocol";
import { pushLog } from "./logStore";

export type ConnectionState = "connecting" | "open" | "reconnecting";

interface RoomStore {
  state: RoomState | null;
  connection: ConnectionState;
}

type Action =
  | { type: "connection"; connection: ConnectionState }
  | { type: "batch"; events: ServerEvent[] };

/**
 * Apply every `feed` event in a batch with one array copy and one id→index
 * map, preserving object references for untouched items so memoized rows skip
 * re-rendering.
 */
function applyFeedEvents(feed: FeedItem[], events: ServerEvent[], from = 0): FeedItem[] {
  let next: FeedItem[] | null = null;
  let index: Map<string, number> | null = null;
  for (let i = from; i < events.length; i++) {
    const event = events[i];
    if (event.type !== "feed") continue;
    if (!next) {
      next = feed.slice();
      index = new Map();
      for (let i = 0; i < next.length; i++) index.set(next[i].id, i);
    }
    const at = index!.get(event.item.id);
    if (at === undefined) {
      index!.set(event.item.id, next!.length);
      next!.push(event.item);
    } else {
      next![at] = event.item;
    }
  }
  return next ?? feed;
}

/** Fold a batch of server events into the room state in one pass. */
function applyEvents(state: RoomState | null, events: ServerEvent[]): RoomState | null {
  let cur = state;
  let start = 0;

  // A snapshot replaces everything; anything queued before the newest snapshot is stale.
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type === "snapshot") {
      cur = event.state;
      start = i + 1;
      break;
    }
  }

  let next: RoomState | null = cur;
  let copied = false;
  const copy = () => {
    if (!copied && next) {
      next = { ...next };
      copied = true;
    }
  };

  for (let i = start; i < events.length; i++) {
    const event = events[i];
    switch (event.type) {
      case "room":
        if (next) {
          copy();
          next = { ...next!, ...event.patch };
        }
        break;
      case "agent":
        if (next) {
          copy();
          next!.agent = event.agent;
        }
        break;
      case "workspace":
        if (next) {
          copy();
          next!.workspace = event.workspace;
        }
        break;
      case "chats":
        if (next) {
          copy();
          next!.chats = event.chats;
          next!.activeChatId = event.activeChatId;
        }
        break;
      case "intelligence":
        if (next) {
          copy();
          next!.intelligence = event.intelligence;
        }
        break;
      case "timeline":
        if (next?.intelligence) {
          copy();
          const intel = next!.intelligence!;
          const list = intel.timeline;
          // Append immediately (dedupe by id); the next intelligence snapshot
          // replaces this with the authoritative, bounded list.
          if (!list.some((e) => e.id === event.event.id)) {
            next!.intelligence = { ...intel, timeline: [...list, event.event].slice(-200) };
          }
        }
        break;
      case "feed":
        // Applied together below.
        break;
      default:
        break;
    }
  }

  if (next) {
    // Only events after the newest snapshot apply; earlier feed frames are stale.
    const feed = applyFeedEvents(next.feed, events, start);
    if (feed !== next.feed) {
      copy();
      next!.feed = feed;
    }
  }
  return next;
}

function reducer(store: RoomStore, action: Action): RoomStore {
  if (action.type === "connection") {
    if (store.connection === action.connection) return store;
    return { ...store, connection: action.connection };
  }
  const state = applyEvents(store.state, action.events);
  if (state === store.state) return store;
  return { ...store, state };
}

export interface RoomClient {
  state: RoomState | null;
  connection: ConnectionState;
  notice: string | null;
  dismissNotice: () => void;
  send: (command: ClientCommand) => Promise<CommandResult>;
}

export function useRoom(): RoomClient {
  const [store, dispatch] = useReducer(reducer, { state: null, connection: "connecting" });
  const [notice, setNotice] = useState<string | null>(null);
  const flashTimer = useRef<number | null>(null);

  const flash = useCallback((message: string) => {
    setNotice(message);
    if (flashTimer.current !== null) window.clearTimeout(flashTimer.current);
    flashTimer.current = window.setTimeout(() => setNotice(null), 5000);
  }, []);

  useEffect(
    () => () => {
      if (flashTimer.current !== null) window.clearTimeout(flashTimer.current);
    },
    [],
  );

  useEffect(() => {
    const source = new EventSource("/api/stream");
    const queue: ServerEvent[] = [];
    let frame: number | null = null;
    let timer: number | null = null;

    const flush = () => {
      if (frame !== null) {
        window.cancelAnimationFrame(frame);
        frame = null;
      }
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      if (queue.length === 0) return;
      const events = queue.splice(0);
      for (const ev of events) {
        if (ev.type === "log") pushLog(ev.level, ev.text);
      }
      dispatch({ type: "batch", events });
    };

    // Coalesce everything that arrives within one frame into a single reducer
    // pass (and a single React render). The timeout keeps updates flowing when
    // requestAnimationFrame is throttled in a background tab.
    const schedule = () => {
      if (frame === null) frame = window.requestAnimationFrame(flush);
      if (timer === null) timer = window.setTimeout(flush, 32);
    };

    source.onopen = () => dispatch({ type: "connection", connection: "open" });
    source.onmessage = (msg) => {
      try {
        queue.push(JSON.parse(msg.data) as ServerEvent);
        schedule();
      } catch {
        /* ignore malformed frame */
      }
    };
    source.onerror = () => dispatch({ type: "connection", connection: "reconnecting" });
    // A hidden tab throttles rAF; flush anything queued the moment it returns.
    const onVisibility = () => {
      if (!document.hidden) flush();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      source.close();
      if (frame !== null) window.cancelAnimationFrame(frame);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, []);

  const send = useCallback(
    async (command: ClientCommand): Promise<CommandResult> => {
      try {
        const res = await fetch("/api/command", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(command),
        });
        const body = (await res.json().catch(() => null)) as CommandResult | null;
        if (!res.ok || !body?.ok) {
          const error = body?.error ?? `Request failed (${res.status})`;
          flash(error);
          return { ok: false, error };
        }
        return body;
      } catch (err) {
        const error = err instanceof Error ? err.message : "Server unreachable";
        flash(error);
        return { ok: false, error };
      }
    },
    [flash],
  );

  const dismissNotice = useCallback(() => setNotice(null), []);

  return {
    state: store.state,
    connection: store.connection,
    notice,
    dismissNotice,
    send,
  };
}
