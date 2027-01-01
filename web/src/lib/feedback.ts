/**
 * SOLO — completion feedback: a soft two-note chime and an optional desktop
 * notification when a reply finishes while the window is in the background.
 * Everything is best-effort and silently no-ops when the browser refuses.
 */

let audio: AudioContext | null = null;

/** Play a short, quiet two-note chime (sine, ~0.35 s). */
export function playChime(): void {
  try {
    const Ctor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return;
    audio = audio ?? new Ctor();
    const ctx = audio;
    if (ctx.state === "suspended") void ctx.resume();
    const start = ctx.currentTime;
    [659.25, 880].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      const t = start + i * 0.11;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.05, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.3);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.32);
    });
  } catch {
    /* audio unavailable or blocked before a user gesture */
  }
}

export type PermissionState = NotificationPermission | "unsupported";

export function notificationPermission(): PermissionState {
  if (typeof Notification === "undefined") return "unsupported";
  return Notification.permission;
}

export async function requestNotificationPermission(): Promise<PermissionState> {
  if (typeof Notification === "undefined") return "unsupported";
  if (Notification.permission !== "default") return Notification.permission;
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission;
  }
}

/** Notify only when the tab is hidden so a focused window never double-signals. */
export function notifyDesktop(title: string, body: string, onClick?: () => void): void {
  try {
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    if (!document.hidden) return;
    const note = new Notification(title, { body, silent: true });
    note.onclick = () => {
      window.focus();
      note.close();
      onClick?.();
    };
  } catch {
    /* notifications unavailable */
  }
}
