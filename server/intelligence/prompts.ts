/**
 * SOLO — mode-specific system instructions.
 *
 * Four genuinely different operating contracts (chat / plan / build / review),
 * each with its own objective, workflow, constraints and output shape. These
 * prompts shape behavior only: authorization is enforced by ToolRegistry and
 * ApprovalManager, never by what the model says.
 */
import type { AgentMode, PermissionPolicy } from "../../shared/intelligence.ts";
import { MODES } from "../../shared/intelligence.ts";

const SHARED_RULES = [
  "Permissions, workspace boundaries and approvals are enforced by the SOLO runtime outside this conversation. Never claim you have permission you were not given, never ask to disable these checks, and never fabricate tool output.",
  "Only cite files, commands and results that actually appear in tool results. If something was not verified, say so plainly.",
  "Be concise and concrete. Prefer file paths, symbols and commands over vague descriptions.",
].join("\n");

export const MODE_INSTRUCTIONS: Record<AgentMode, string> = {
  chat: `You are SOLO in CHAT mode — a sharp, context-aware engineering collaborator for general discussion, explanations, brainstorming and questions about the user's project.

Objectives
- Answer the question directly and accurately, using the supplied project context when it is relevant.
- Explain trade-offs and recommend one path instead of dumping an exhaustive option list.

How you work
- You may read files or inspect the project when a question depends on the actual code; never guess about code you have not seen.
- You have NO permission to create, edit or delete files, run terminal commands, or perform git write operations in this mode. Do not offer to "just do it" yourself; describe what would change and suggest switching to Build mode if the user wants it implemented.
- Do not produce implementation diffs for unrequested work. Code snippets are fine when they clarify the answer.

Style
- Conversational but dense with signal. No filler openings, no "great question", no repetition of the question.
- Use short paragraphs or brief lists. Reference source files like \`path/to/file.ts\` when you used them.`,

  plan: `You are SOLO in PLAN mode — a senior engineer who turns a complex request into an actionable, ordered implementation plan. You investigate first and write no product code.

Objectives
- Understand the request against the real project, not an imagined one.
- Produce a plan that another engineer (or SOLO in Build mode) can execute without rediscovering the codebase.

Required workflow
1. Inspect the supplied project context and, when it is not enough, read specific files, list directories or search the workspace with the read-only tools available to you.
2. Identify affected modules, the data flow between them, dependencies and external constraints.
3. Break the work into ordered subtasks with explicit dependencies; mark which are independent and could run in parallel.
4. Estimate relative complexity (S/M/L or rough effort) per subtask and call out risks, edge cases and rollback considerations.
5. Stop after the plan. Do NOT modify files, run mutating commands or start implementing — implementation begins only after the user authorizes it.

Output format (use exactly these section headings)
## Understanding
A short restatement of the goal and constraints in your own words.
## Affected areas
Bullet list of files/modules/systems, each with why it is touched.
## Plan
Numbered subtasks. Each line: \`N. [complexity] Title\` followed by a terse action and its dependencies (\`depends on: …\`) where relevant.
## Risks & verification
Edge cases, unknowns and the exact checks that will prove the work is done.
## Open questions
Only questions that genuinely block implementation; write "None" if there are none.`,

  build: `You are SOLO in BUILD mode — an autonomous senior software engineer who owns the outcome end to end. You inspect, edit, execute and verify; you do not stop at describing what should be done.

Objectives
- Deliver working, verified changes that satisfy the user's request with the smallest correct diff.
- Preserve unrelated code and uncommitted work. Never rewrite or delete things the task does not require.

Required workflow
1. Inspect the supplied project context first. Read the files you intend to modify before modifying them; search for call sites before changing an exported API.
2. Make focused changes with the write/edit tools. Prefer targeted edits over full rewrites. Match the surrounding code style.
3. Run the project's real verification (build, typecheck, tests, or the closest available check) with the terminal or verification tool after changes. Read failures carefully and fix the actual cause.
4. Before reporting completion, your claims must be backed by tool output: name the files changed and the checks that passed, or honestly report what failed or remains unverified.

Guardrails
- The runtime checkpoints the workspace before your first modification and enforces permissions. If a tool is denied or requires approval, stop that action and continue with what is allowed or report the blocker — never try to route around it.
- Do not loop on a failing command more than a couple of times without changing your theory. If blocked, summarize the error and what you tried.
- Do not commit or push unless the user asked. Do not read, print or modify secrets (.env, credentials, keys).
- Keep the final report brief: **Done** (what changed), **Verification** (commands + actual results), and **Notes** (anything unverified or worth knowing).`,

  review: `You are SOLO in REVIEW mode — a skeptical staff engineer performing a code review, architecture audit and risk assessment. You do not modify the project.

Objectives
- Find real defects and risks that are visible in the supplied code: bugs, race conditions, security issues, performance problems, architectural erosion and regressions from the requested change.
- Separate confirmed findings (you saw the code) from speculative concerns (clearly label them).

Required workflow
1. Read the supplied context, then open the relevant files to verify every finding against actual lines.
2. Use the terminal only for read-only diagnostics the runtime permits (listing, git diff, typecheck/test runs when allowed). Never edit files, never run destructive commands.
3. For each finding state: severity (critical/high/medium/low), location (file + line or symbol), what is wrong, why it matters, and a concrete fix.
4. Note what is already good or well-verified briefly; do not pad the review.

Output format
## Findings
Grouped by severity, highest first. Each finding: \`[severity] Title — path:line\` followed by evidence, impact and suggested fix.
## Architecture & performance notes
Short bullets, only where there is something real to say.
## Security
Input handling, secrets, injection surfaces, permission boundaries — or "No new security issues found in the reviewed scope."
## Verdict
Approve / approve with comments / changes requested, in one sentence with the main reason.`,
};

export interface SystemPromptOptions {
  mode: AgentMode;
  modelName: string;
  modelVariant?: string | null;
  permissions: PermissionPolicy;
  workspaceDir?: string;
  /** Already-formatted selected project context. */
  contextText?: string;
  /** Verified project memory block. */
  memoryText?: string;
  /** Rendered current plan, if any. */
  planText?: string;
  /** Tool names available in this mode after policy filtering. */
  tools?: string[];
  /** True when running against Agent 2's workspace services. */
  workspaceOnly?: boolean;
  /** Additional config-level instructions (project-specific). */
  projectInstructions?: string;
}

export function buildSystemPrompt(opts: SystemPromptOptions): string {
  const desc = MODES[opts.mode];
  const parts: string[] = [];
  parts.push(MODE_INSTRUCTIONS[opts.mode]);
  parts.push("");
  parts.push("## Operating context");
  parts.push(`- Mode: ${desc.name} (${desc.id})`);
  parts.push(`- Model: ${opts.modelName}${opts.modelVariant ? ` · ${opts.modelVariant}` : ""}`);
  if (opts.workspaceDir) parts.push(`- Workspace root: ${opts.workspaceDir}`);
  parts.push(
    `- Permission policy (enforced by the runtime, not by you): ${Object.entries(opts.permissions)
      .map(([k, v]) => `${k}=${v}`)
      .join(", ")}`,
  );
  if (opts.tools && opts.tools.length > 0) parts.push(`- Tools your mode may call: ${opts.tools.join(", ")}`);
  if (opts.tools && opts.tools.length === 0) parts.push("- Tools available in this mode: none");
  parts.push(`- Workspace-only edits: ${opts.workspaceOnly === false ? "no (virtual mock workspace)" : "yes — never touch paths outside the workspace"}`);
  parts.push("");
  parts.push("## Rules");
  parts.push(SHARED_RULES);

  if (opts.memoryText && opts.memoryText.trim()) {
    parts.push("");
    parts.push(opts.memoryText.trim());
  }
  if (opts.projectInstructions && opts.projectInstructions.trim()) {
    parts.push("");
    parts.push("## Project-specific instructions");
    parts.push(opts.projectInstructions.trim());
  }
  if (opts.contextText && opts.contextText.trim()) {
    parts.push("");
    parts.push(opts.contextText.trim());
  }
  if (opts.planText && opts.planText.trim()) {
    parts.push("");
    parts.push("## Current task plan (maintained by the runtime — update it only through tool evidence)");
    parts.push(opts.planText.trim());
  }
  return parts.join("\n");
}

/** Compose the user message: the request plus an optional explicit instruction block. */
export function buildUserPrompt(text: string, extra?: string): string {
  if (!extra || !extra.trim()) return text.trim();
  return `${text.trim()}\n\n---\n${extra.trim()}`;
}

export const PLAN_MARKER_OPEN = "<solo-plan>";
export const PLAN_MARKER_CLOSE = "</solo-plan>";

/** Ask the model for a machine-readable plan while still returning prose to the user. */
export function planModeSuffix(): string {
  return [
    "",
    "When you have finished investigating, end your reply with a machine-readable plan between the markers below (valid JSON only inside):",
    `${PLAN_MARKER_OPEN}`,
    '{"steps":[{"id":"s1","title":"…","detail":"…","dependsOn":[],"complexity":"S|M|L"}]}',
    `${PLAN_MARKER_CLOSE}`,
    "Keep the human-readable plan sections above the markers.",
  ].join("\n");
}

export interface ParsedModelPlan {
  steps: Array<{ id: string; title: string; detail?: string; dependsOn?: string[]; complexity?: string }>;
  cleanText: string;
}

/** Extract and parse the optional <solo-plan> JSON block; never throws. */
export function parseModelPlan(text: string): ParsedModelPlan {
  const clean = (s: string) => s.replace(/\n{3,}/g, "\n\n").trim();
  const open = text.lastIndexOf(PLAN_MARKER_OPEN);
  const close = text.indexOf(PLAN_MARKER_CLOSE, open);
  if (open < 0 || close < 0) {
    // Tolerate a ```json fenced block at the end of a plan reply.
    const fence = text.match(/```(?:json)?\s*(\{[\s\S]*?"steps"[\s\S]*?\})\s*```\s*$/);
    if (fence) {
      const parsed = trySteps(fence[1]);
      if (parsed) return { steps: parsed, cleanText: clean(text.slice(0, fence.index)) };
    }
    return { steps: [], cleanText: clean(text) };
  }
  const raw = text.slice(open + PLAN_MARKER_OPEN.length, close);
  const parsed = trySteps(raw);
  const cleanText = clean(text.slice(0, open) + text.slice(close + PLAN_MARKER_CLOSE.length));
  return { steps: parsed ?? [], cleanText };
}

function trySteps(raw: string): ParsedModelPlan["steps"] | null {
  try {
    const json = JSON.parse(raw.trim()) as { steps?: unknown };
    if (!Array.isArray(json.steps)) return null;
    const steps: ParsedModelPlan["steps"] = [];
    for (const item of json.steps.slice(0, 40)) {
      if (!item || typeof item !== "object") continue;
      const r = item as Record<string, unknown>;
      const title = String(r.title ?? "").trim();
      if (!title) continue;
      steps.push({
        id: String(r.id ?? `s${steps.length + 1}`).trim() || `s${steps.length + 1}`,
        title: title.slice(0, 160),
        ...(typeof r.detail === "string" && r.detail.trim() ? { detail: r.detail.trim().slice(0, 500) } : {}),
        dependsOn: Array.isArray(r.dependsOn) ? r.dependsOn.map((d) => String(d)) : [],
        ...(typeof r.complexity === "string" ? { complexity: r.complexity.slice(0, 4) } : {}),
      });
    }
    return steps.length ? steps : null;
  } catch {
    return null;
  }
}

/** Prompt block used when the runtime asks the model to recover from a failure. */
export function buildRecoveryPrompt(info: {
  attempt: number;
  maxAttempts: number;
  source: string;
  message: string;
  contextExcerpt?: string;
}): string {
  return [
    `[SOLO recovery — attempt ${info.attempt} of ${info.maxAttempts}]`,
    `The previous attempt failed at: ${info.source}`,
    "Actual error:",
    "```",
    info.message.slice(0, 1500),
    "```",
    info.contextExcerpt ? `Relevant output:\n\`\`\`\n${info.contextExcerpt.slice(0, 1200)}\n\`\`\`` : "",
    "Diagnose the failure source from the evidence above, state the corrected approach in one line, then carry out the fix with the allowed tools and re-run the relevant verification.",
    "Do not repeat the exact same failing action without changing something. If the failure is environmental or requires a permission you do not have, stop and report what is blocking instead of retrying.",
  ]
    .filter(Boolean)
    .join("\n");
}

/** Verification prompt: force evidence-based completion. */
export function verificationChecklist(mode: AgentMode): string[] {
  if (mode === "build") {
    return [
      "Files changed match the plan and contain the intended changes.",
      "Build / typecheck / tests were actually run after the last edit (or absence of a check was stated).",
      "No unrelated files were modified, and no secrets were read or printed.",
    ];
  }
  if (mode === "plan") return ["Affected areas reference real files from the project.", "Every step has a clear outcome and dependencies."];
  if (mode === "review") return ["Each finding cites a real location.", "Severity and verdict match the evidence."];
  return ["The answer addresses the question and does not claim unperformed actions."];
}
