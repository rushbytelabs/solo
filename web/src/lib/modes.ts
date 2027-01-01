/**
 * SOLO — chat modes.
 *
 * The model stays pinned to SOLO; a mode only shapes the instruction
 * that accompanies each prompt and the composer's chrome. Chat mode sends the
 * prompt untouched.
 */
export type ChatMode = "chat" | "plan" | "build" | "review";

export interface ModeInfo {
  id: ChatMode;
  label: string;
  hint: string;
  placeholder: string;
  /** Short glyph shown on the mode chip. */
  glyph: string;
}

export const MODES: readonly ModeInfo[] = [
  {
    id: "chat",
    label: "Chat",
    hint: "Ordinary conversation — the prompt is sent as written",
    placeholder: "Message SOLO…",
    glyph: "C",
  },
  {
    id: "plan",
    label: "Plan",
    hint: "Analyse, then propose a step-by-step plan without editing files",
    placeholder: "Describe what to plan…",
    glyph: "P",
  },
  {
    id: "build",
    label: "Build",
    hint: "Implement the change in the workspace and verify it",
    placeholder: "Describe what to build…",
    glyph: "B",
  },
  {
    id: "review",
    label: "Review",
    hint: "Review code for bugs, regressions and missing tests",
    placeholder: "What should be reviewed?",
    glyph: "R",
  },
];

const PREFIX: Record<Exclude<ChatMode, "chat">, string> = {
  plan: "[Mode: Plan] Do not modify any files. Analyse the request and reply with a concise, ordered plan that names the files you would touch and the risks to check.\n\n",
  build: "[Mode: Build] Implement the request directly in the workspace. Keep the change focused, verify it if a check is available, and summarise what changed.\n\n",
  review: "[Mode: Review] Review the relevant code as a careful reviewer. Look for bugs, regressions, security problems and missing tests. Report findings first, most severe first, before proposing any edits.\n\n",
};

export function modeInfo(mode: ChatMode): ModeInfo {
  return MODES.find((m) => m.id === mode) ?? MODES[0];
}

/** Trailing guidance appended under [Context] so the typed text stays first (titles, previews). */
const SUFFIX: Record<Exclude<ChatMode, "chat">, string> = {
  plan: "Mode: Plan — do not modify any files. Analyse the request and reply with a concise, ordered plan naming the files you would touch and the risks to check.",
  build: "Mode: Build — implement the request directly in the workspace. Keep the change focused, verify it when a check is available, and summarise what changed.",
  review: "Mode: Review — review the relevant code as a careful reviewer. Look for bugs, regressions, security problems and missing tests. Report findings first, most severe first, before proposing any edits.",
};

/**
 * Build the outgoing prompt: typed text first, then an optional `[Context]`
 * block carrying the mode instruction. Attached files and notes are queued on
 * the server and appended there, never baked into the stored user message.
 * Chat mode sends the text untouched.
 */
export function composePrompt(text: string, mode: ChatMode): string {
  if (mode === "chat") return text;
  return `${text}${CONTEXT_MARKER}${SUFFIX[mode]}`;
}

/** Pull the original user text back out of a prefixed prompt (for display/export). */
export function stripModePrefix(text: string, mode?: ChatMode): string {
  const modes = mode ? [mode] : (["plan", "build", "review"] as const);
  for (const m of modes) {
    const prefix = PREFIX[m as Exclude<ChatMode, "chat">];
    if (prefix && text.startsWith(prefix)) return text.slice(prefix.length);
  }
  return text;
}

/** Marker that separates typed text from attached context in an outgoing prompt. */
export const CONTEXT_MARKER = "\n\n[Context]\n";

/**
 * Recover the text the user actually typed: mode instruction removed and the
 * attached-context block dropped. Used by the transcript and Markdown export so
 * internal scaffolding never shows up as if the user had typed it.
 */
export function cleanPromptForDisplay(text: string): string {
  const cut = text.indexOf(CONTEXT_MARKER);
  const body = cut >= 0 ? text.slice(0, cut) : text;
  return stripModePrefix(body);
}

const KEY = "solo.mode.v1";

export function loadMode(): ChatMode {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw === "chat" || raw === "plan" || raw === "build" || raw === "review") return raw;
  } catch {
    /* ignore */
  }
  return "chat";
}

export function saveMode(mode: ChatMode): void {
  try {
    localStorage.setItem(KEY, mode);
  } catch {
    /* ignore */
  }
}
