import { useEffect, useMemo, useRef, useState } from "react";
import { type ChatSummary } from "../../../shared/protocol";
import { IconPlus, IconSearch, IconX, LogoMark } from "./icons";

interface TopBarProps {
  chats: ChatSummary[];
  activeChatId: string | null;
  onSwitchChat: (id: string) => void;
  onNewChat: () => void;
  onCommandPalette: () => void;
}

/** SOLO-style title bar: search button, session tab strip, new chat. */
export function TopBar({ chats, activeChatId, onSwitchChat, onNewChat, onCommandPalette }: TopBarProps) {
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const stripRef = useRef<HTMLDivElement>(null);

  // Selecting a session re-opens its tab.
  useEffect(() => {
    setHidden((cur) => {
      if (!activeChatId || !cur.has(activeChatId)) return cur;
      const next = new Set(cur);
      next.delete(activeChatId);
      return next;
    });
  }, [activeChatId]);

  // Keep the selected tab in view when it changes.
  useEffect(() => {
    if (!activeChatId) return;
    const el = stripRef.current?.querySelector<HTMLElement>(`[data-chat-id="${CSS.escape(activeChatId)}"]`);
    el?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeChatId, chats.length]);

  const tabs = useMemo(
    () => chats.filter((c) => !hidden.has(c.id)).sort((a, b) => a.createdAt - b.createdAt),
    [chats, hidden],
  );

  const closeTab = (id: string) => {
    setHidden((cur) => new Set(cur).add(id));
    if (id !== activeChatId) return;
    const rest = tabs.filter((c) => c.id !== id);
    const at = tabs.findIndex((c) => c.id === id);
    const next = rest[Math.min(at, rest.length - 1)] ?? rest[rest.length - 1];
    if (next) onSwitchChat(next.id);
    else onNewChat();
  };

  return (
    <header className="solo-topbar" aria-label="Tabs and navigation">
      <div className="solo-tb-left">
        <button
          type="button"
          className="solo-tb-icon"
          onClick={onCommandPalette}
          title="Search or run a command (Ctrl+K)"
          aria-label="Search or run a command"
        >
          <IconSearch size={15} />
        </button>

        <div className="solo-tabs" ref={stripRef} role="tablist" aria-label="Sessions">
          {tabs.map((chat) => {
            const active = chat.id === activeChatId;
            return (
              <div
                key={chat.id}
                className="solo-tab"
                data-active={active || undefined}
                data-chat-id={chat.id}
                role="tab"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                title={chat.title || "New chat"}
                onClick={() => onSwitchChat(chat.id)}
                onAuxClick={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    closeTab(chat.id);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSwitchChat(chat.id);
                  }
                }}
              >
                <span className="solo-tab-glyph" aria-hidden>
                  {chat.running ? <span className="solo-tab-spin" /> : <LogoMark size={13} />}
                </span>
                <span className="solo-tab-title">{chat.title || "New chat"}</span>
                {chat.running && <span className="solo-tab-live" aria-label="Running" />}
                <button
                  type="button"
                  className="solo-tab-close"
                  aria-label={`Close tab ${chat.title || "New chat"}`}
                  title="Close tab"
                  onClick={(e) => {
                    e.stopPropagation();
                    closeTab(chat.id);
                  }}
                >
                  <IconX size={11} />
                </button>
              </div>
            );
          })}
          <button type="button" className="solo-tb-icon solo-tab-new" onClick={onNewChat} title="New chat (Alt+Shift+N)" aria-label="New chat">
            <IconPlus size={15} />
          </button>
        </div>
      </div>
    </header>
  );
}
