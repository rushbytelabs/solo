import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { APP_VERSION } from "../../../shared/protocol";
import {
  notificationPermission,
  playChime,
  requestNotificationPermission,
  type PermissionState,
} from "../lib/feedback";
import {
  ACCENTS,
  DEFAULT_PREFS,
  isDefaultPrefs,
  resetPrefs,
  setPref,
  type Prefs,
} from "../lib/prefs";
import { IconBell, IconCheck, IconSettings, IconVolume, IconX } from "./icons";

interface Props {
  prefs: Prefs;
  onClose: () => void;
  /** Clears the active conversation and starts a fresh agent session. */
  onResetSession: () => void;
  /** Deletes every stored chat and opens a fresh one. */
  onClearChats: () => void;
  /** Saves the active chat as a Markdown transcript. */
  onExportChat: () => void;
  /** Number of stored chats (sidebar). */
  chatCount: number;
  /** Workspace directory shown in the About block (read-only). */
  workspaceDir?: string;
  mock: boolean;
}

const SHORTCUTS: Array<{ keys: string; action: string }> = [
  { keys: "Ctrl+K", action: "Command palette" },
  { keys: "Ctrl+P", action: "Quick open a file" },
  { keys: "Ctrl+W", action: "Close the active editor tab" },
  { keys: "Ctrl+Tab", action: "Switch editor tabs" },
  { keys: "Alt+1…5", action: "Layout presets: Chat, Code, Review, Debug, Focus" },
  { keys: "Alt+Shift+N", action: "New chat" },
  { keys: "Alt+Shift+B", action: "Toggle sidebar" },
  { keys: "Alt+Shift+W", action: "Toggle workbench (C also works)" },
  { keys: "Alt+Shift+E", action: "Toggle the editor pane" },
  { keys: "Alt+Shift+J", action: "Toggle the bottom dock" },
  { keys: "Alt+Shift+L", action: "Focus the composer" },
  { keys: "Alt+Shift+R", action: "Reconnect" },
  { keys: "Alt+Shift+S", action: "Settings" },
];

function Toggle({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className="set-switch"
      data-on={checked || undefined}
      onClick={() => onChange(!checked)}
    >
      <span className="set-switch-knob" />
    </button>
  );
}

function Row({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="set-row">
      <div className="set-row-text">
        <span className="set-row-title">{title}</span>
        {hint && <span className="set-row-hint">{hint}</span>}
      </div>
      <div className="set-row-control">{children}</div>
    </div>
  );
}

function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: Array<{ value: T; label: string; hint?: string }>;
  onChange: (next: T) => void;
  label: string;
}) {
  return (
    <div className="set-seg" role="radiogroup" aria-label={label}>
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          role="radio"
          aria-checked={value === opt.value}
          className="set-seg-item"
          data-on={value === opt.value || undefined}
          title={opt.hint}
          onClick={() => onChange(opt.value)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

export function SettingsDialog({
  prefs,
  onClose,
  onResetSession,
  onClearChats,
  onExportChat,
  chatCount,
  workspaceDir,
  mock,
}: Props) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  // Captured before the first effect moves focus into the dialog.
  const openerRef = useRef<HTMLElement | null>(document.activeElement as HTMLElement | null);
  const [permission, setPermission] = useState<PermissionState>(() => notificationPermission());
  const [note, setNote] = useState<string>("");
  const [confirmReset, setConfirmReset] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);

  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  // Escape closes, Tab stays inside the dialog, and focus returns to the opener.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key !== "Tab") return;
      const root = dialogRef.current;
      if (!root) return;
      const focusable = Array.from(
        root.querySelectorAll<HTMLElement>(
          'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (e.shiftKey) {
        if (!active || active === first || !root.contains(active)) {
          e.preventDefault();
          last.focus();
        }
      } else if (!active || active === last || !root.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      openerRef.current?.focus?.();
    };
  }, [onClose]);

  const toggleNotify = useCallback(async (next: boolean) => {
    if (!next) {
      setPref("notifyDone", false);
      setNote("");
      return;
    }
    const result = await requestNotificationPermission();
    setPermission(result);
    if (result === "granted") {
      setPref("notifyDone", true);
      setNote("Notifications are on — SOLO alerts you when a reply finishes in a background tab.");
    } else if (result === "unsupported") {
      setPref("notifyDone", false);
      setNote("This environment does not support desktop notifications.");
    } else {
      setPref("notifyDone", false);
      setNote("Notifications are blocked for this site — allow them in the browser's site settings, then try again.");
    }
  }, []);

  const toggleSound = useCallback((next: boolean) => {
    setPref("soundDone", next);
    if (next) playChime();
  }, []);

  const resetAll = useCallback(() => {
    resetPrefs();
    setNote("Preferences restored to defaults.");
  }, []);

  const defaults = isDefaultPrefs(prefs);
  const notifySupported = permission !== "unsupported";

  return (
    <div
      className="set-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="set-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="solo-settings-title"
      >
        <header className="set-head">
          <span className="set-head-icon" aria-hidden>
            <IconSettings size={15} />
          </span>
          <h2 id="solo-settings-title" className="set-title">
            Settings
          </h2>
          <span className="set-version">v{APP_VERSION}</span>
          <button
            ref={closeRef}
            type="button"
            className="icon-btn set-close"
            onClick={onClose}
            aria-label="Close settings"
            title="Close (Esc)"
          >
            <IconX size={15} />
          </button>
        </header>

        <div className="set-body">
          <section className="set-section" aria-label="Appearance">
            <h3 className="set-section-title">Appearance</h3>

            <Row title="Accent colour" hint="Buttons, focus rings and highlights">
              <div className="set-swatches" role="radiogroup" aria-label="Accent colour">
                {ACCENTS.map((accent) => (
                  <button
                    key={accent.id}
                    type="button"
                    role="radio"
                    aria-checked={prefs.accent === accent.id}
                    aria-label={accent.label}
                    title={accent.label}
                    className="set-swatch"
                    data-on={prefs.accent === accent.id || undefined}
                    style={{ "--swatch": accent.base } as React.CSSProperties}
                    onClick={() => setPref("accent", accent.id)}
                  >
                    {prefs.accent === accent.id && <IconCheck size={12} />}
                  </button>
                ))}
              </div>
            </Row>

            <Row title="Density" hint="Spacing in the conversation feed">
              <Segmented
                label="Density"
                value={prefs.density}
                onChange={(v) => setPref("density", v)}
                options={[
                  { value: "comfortable", label: "Comfortable" },
                  { value: "compact", label: "Compact" },
                ]}
              />
            </Row>

            <Row title="Show reasoning" hint="Display the assistant's thought process above replies">
              <Toggle checked={prefs.showReasoning} onChange={(v) => setPref("showReasoning", v)} label="Show reasoning" />
            </Row>

            <Row title="Show timestamps" hint="Time each message was sent">
              <Toggle checked={prefs.showStamps} onChange={(v) => setPref("showStamps", v)} label="Show timestamps" />
            </Row>
          </section>

          <section className="set-section" aria-label="Composer">
            <h3 className="set-section-title">Composer</h3>
            <Row title="Send with" hint="How Enter sends a message">
              <Segmented
                label="Send with"
                value={prefs.sendKey}
                onChange={(v) => setPref("sendKey", v)}
                options={[
                  { value: "enter", label: "Enter", hint: "Enter sends, Shift+Enter adds a newline" },
                  { value: "mod-enter", label: "Ctrl+Enter", hint: "Ctrl/Cmd+Enter sends, Enter adds a newline" },
                ]}
              />
            </Row>
            <Row title="Follow new output" hint="Keep the conversation scrolled to the newest message while the agent works">
              <Toggle checked={prefs.autoScroll} onChange={(v) => setPref("autoScroll", v)} label="Follow new output" />
            </Row>
          </section>

          <section className="set-section" aria-label="Notifications">
            <h3 className="set-section-title">Notifications</h3>
            <Row
              title="Reply alert"
              hint="Desktop notification when a reply finishes while SOLO is in the background"
            >
              <span className="set-row-badge" aria-hidden>
                <IconBell size={13} />
              </span>
              <Toggle
                checked={prefs.notifyDone && permission === "granted"}
                onChange={(v) => void toggleNotify(v)}
                label="Reply alert"
              />
            </Row>
            <Row title="Completion chime" hint="A soft two-note sound when a reply finishes">
              <span className="set-row-badge" aria-hidden>
                <IconVolume size={13} />
              </span>
              <Toggle checked={prefs.soundDone} onChange={toggleSound} label="Completion chime" />
            </Row>
            {!notifySupported && (
              <p className="set-note">Desktop notifications are not available in this environment.</p>
            )}
          </section>

          <section className="set-section" aria-label="Session">
            <h3 className="set-section-title">Session</h3>
            <div className="set-row">
              <div className="set-row-text">
                <span className="set-row-title">Restart session</span>
                <span className="set-row-hint">
                  Clears this conversation and starts a fresh agent session. Other chats stay in the sidebar.
                </span>
              </div>
              <div className="set-row-control">
                <button
                  type="button"
                  className="set-btn set-btn-danger"
                  data-armed={confirmReset || undefined}
                  onClick={() => {
                    if (!confirmReset) {
                      setConfirmReset(true);
                      return;
                    }
                    setConfirmReset(false);
                    onResetSession();
                    onClose();
                  }}
                >
                  {confirmReset ? "Click again to confirm" : "Restart session"}
                </button>
              </div>
            </div>
            <div className="set-row">
              <div className="set-row-text">
                <span className="set-row-title">Export current chat</span>
                <span className="set-row-hint">Saves the active conversation as a Markdown transcript.</span>
              </div>
              <div className="set-row-control">
                <button type="button" className="set-btn" onClick={onExportChat}>
                  Export .md
                </button>
              </div>
            </div>
            <div className="set-row">
              <div className="set-row-text">
                <span className="set-row-title">Delete all chats</span>
                <span className="set-row-hint">
                  Permanently removes {chatCount === 1 ? "the stored chat" : `all ${chatCount} stored chats`} and opens a
                  fresh one. This cannot be undone.
                </span>
              </div>
              <div className="set-row-control">
                <button
                  type="button"
                  className="set-btn set-btn-danger"
                  data-armed={confirmClear || undefined}
                  onClick={() => {
                    if (!confirmClear) {
                      setConfirmClear(true);
                      return;
                    }
                    setConfirmClear(false);
                    onClearChats();
                    onClose();
                  }}
                >
                  {confirmClear ? "Click again to delete all" : "Delete all chats"}
                </button>
              </div>
            </div>
          </section>

          <section className="set-section" aria-label="Keyboard shortcuts">
            <h3 className="set-section-title">Keyboard shortcuts</h3>
            <dl className="set-keys">
              {SHORTCUTS.map((s) => (
                <div key={s.keys} className="set-key-row">
                  <dt>
                    <kbd>{s.keys}</kbd>
                  </dt>
                  <dd>{s.action}</dd>
                </div>
              ))}
            </dl>
          </section>

          <section className="set-section" aria-label="About">
            <h3 className="set-section-title">About</h3>
            <div className="set-about">
              <div className="set-about-row">
                <span>Version</span>
                <code>SOLO v{APP_VERSION}</code>
              </div>
              <div className="set-about-row">
                <span>Mode</span>
                <code>{mock ? "Offline demo" : "Live · local runtime"}</code>
              </div>
              {workspaceDir && (
                <div className="set-about-row">
                  <span>Workspace</span>
                  <code title={workspaceDir}>{workspaceDir}</code>
                </div>
              )}
            </div>
          </section>

          {note && (
            <p className="set-note" role="status">
              {note}
            </p>
          )}
        </div>

        <footer className="set-foot">
          <button
            type="button"
            className="set-btn"
            onClick={resetAll}
            disabled={defaults}
            title={defaults ? "Already using the defaults" : `Restore ${Object.keys(DEFAULT_PREFS).length} defaults`}
          >
            Reset to defaults
          </button>
          <button type="button" className="set-btn set-btn-primary" onClick={onClose}>
            Done
          </button>
        </footer>
      </div>
    </div>
  );
}
