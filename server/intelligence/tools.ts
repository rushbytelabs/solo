/**
 * SOLO — tool execution framework.
 *
 * Tools are registered with a typed JSON schema, a permission class, the modes
 * that may use them and a bounded execution. Model-generated arguments are
 * always validated before any side effect. Permission policy and approval
 * gates are enforced here, independent of prompt text. Audit entries record
 * every decision and run.
 */
import type {
  AgentMode,
  ApprovalRequest,
  PermissionClass,
  PermissionDecision,
  PermissionPolicy,
} from "../../shared/intelligence.ts";
import { MODES } from "../../shared/intelligence.ts";
import type { ApprovalOutcome } from "./approvals.ts";
import { newId } from "./ids.ts";

// ── host contracts ─────────────────────────────────────────────────────────

export interface CommandResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  cancelled?: boolean;
}

export interface VerificationCheck {
  name: string;
  kind: "build" | "typecheck" | "test" | "lint" | "custom" | "none";
  command: string | null;
  status: "passed" | "failed" | "skipped" | "missing";
  exitCode: number | null;
  durationMs: number;
  output: string;
}

export interface VerificationReport {
  ok: boolean;
  ran: boolean;
  checks: VerificationCheck[];
  summary: string;
  /** True when no runnable verification command exists for the project. */
  noChecksConfigured?: boolean;
}

export interface GitStatusInfo {
  branch: string | null;
  files: Array<{ file: string; status: string }>;
  raw?: string;
}

export interface ProjectInspection {
  workspaceDir: string;
  profile: {
    stack: string[];
    languages: string[];
    instructions: string[];
    entryPoints: string[];
    topDirs: string[];
    fileCount: number;
    packageName?: string;
    scripts: Record<string, string>;
  };
  git: GitStatusInfo | null;
  memory: Array<{ kind: string; text: string }>;
}

export interface SearchMatch {
  file: string;
  line: number;
  text: string;
}

export type ReadFileResult = { content: string; size: number; truncated?: boolean } | null;

/** Workspace capabilities a tool host must provide. Agent 2's services back this in live mode. */
export interface ToolHost {
  workspaceDir(): string;
  readOnly: boolean;
  listFiles(input?: { prefix?: string; max?: number }): Promise<{ files: string[]; truncated: boolean }>;
  readFile(rel: string): Promise<ReadFileResult>;
  searchFiles(input: { query: string; regex?: boolean; caseSensitive?: boolean; path?: string; limit?: number }): Promise<{ matches: SearchMatch[]; truncated: boolean }>;
  writeFile(rel: string, content: string, opts?: { createOnly?: boolean }): Promise<{ bytes: number; created: boolean }>;
  deleteFile(rel: string): Promise<boolean>;
  runCommand(input: { command: string; cwd?: string; timeoutMs: number; signal?: AbortSignal }): Promise<CommandResult>;
  verify(input: { command?: string; checks?: string[]; signal?: AbortSignal }): Promise<VerificationReport>;
  gitStatus(): Promise<GitStatusInfo>;
  gitDiff?(input?: { path?: string }): Promise<string>;
  gitCommit?(message: string): Promise<{ commit: string; summary: string }>;
  inspectProject(): Promise<ProjectInspection>;
}

// ── validation ─────────────────────────────────────────────────────────────

export interface ValidationResult {
  ok: boolean;
  errors: string[];
}

type Schema = Record<string, unknown>;

/** Validate model-generated arguments against a (subset of) JSON Schema. Unknown keys are rejected. */
export function validateArguments(schema: Schema, value: unknown, pathName = "arguments"): ValidationResult {
  const errors: string[] = [];
  validateNode(schema, value, pathName, errors);
  return { ok: errors.length === 0, errors: errors.slice(0, 12) };
}

function validateNode(schema: Schema, value: unknown, at: string, errors: string[]): void {
  const type = schema.type;
  if (Array.isArray(type)) {
    const ok = type.some((t) => checkType(String(t), value));
    if (!ok) {
      errors.push(`${at}: expected ${type.join(" or ")}`);
      return;
    }
  } else if (typeof type === "string") {
    if (!checkType(type, value)) {
      errors.push(`${at}: expected ${type}`);
      return;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => e === value)) {
    errors.push(`${at}: must be one of ${schema.enum.map(String).join(", ")}`);
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) errors.push(`${at}: must be at least ${schema.minLength} characters`);
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) errors.push(`${at}: must be at most ${schema.maxLength} characters`);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) errors.push(`${at}: must be finite`);
    if (typeof schema.minimum === "number" && value < schema.minimum) errors.push(`${at}: must be >= ${schema.minimum}`);
    if (typeof schema.maximum === "number" && value > schema.maximum) errors.push(`${at}: must be <= ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) errors.push(`${at}: must have at least ${schema.minItems} items`);
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) errors.push(`${at}: must have at most ${schema.maxItems} items`);
    if (schema.items && typeof schema.items === "object") {
      value.forEach((item, i) => validateNode(schema.items as Schema, item, `${at}[${i}]`, errors));
    }
  }
  if (type === "object" && value !== null && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const props = (schema.properties ?? {}) as Record<string, Schema>;
    const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
    for (const key of required) {
      if (!(key in obj) || obj[key] === undefined) errors.push(`${at}.${key}: is required`);
    }
    for (const key of Object.keys(obj)) {
      if (!(key in props)) {
        if (schema.additionalProperties === false) errors.push(`${at}.${key}: is not allowed`);
        continue;
      }
      validateNode(props[key], obj[key], `${at}.${key}`, errors);
    }
  }
}

function checkType(type: string, value: unknown): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
    case "null":
      return value === null;
    default:
      return true;
  }
}

// ── tool definitions ───────────────────────────────────────────────────────

export class ToolError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ToolError";
    this.code = code;
  }
}

export interface ToolContext {
  taskId: string | null;
  chatId?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Extra notes the handler can attach (never trust the model to fill these). */
  mode?: AgentMode;
}

export interface ToolOutcome {
  output: string;
  ok?: boolean;
  changedFiles?: string[];
  metadata?: Record<string, unknown>;
  /** Structured verification result from verify_project. */
  verification?: VerificationReport;
  /** Terminal command details from run_command. */
  command?: CommandResult;
  /** A memory proposal the handler wants persisted as *proposed*. */
  memoryProposal?: { kind: string; text: string; tags?: string[] };
}

export interface ToolDefinition {
  name: string;
  description: string;
  permission: PermissionClass;
  /** Modes allowed to use this tool. */
  modes: AgentMode[];
  parameters: Schema;
  timeoutMs?: number;
  execute(input: Record<string, unknown>, ctx: ToolContext, host: ToolHost): Promise<ToolOutcome>;
}

export interface ToolAuditEntry {
  id: string;
  ts: number;
  taskId: string | null;
  tool: string;
  permission: PermissionClass | null;
  decision: PermissionDecision | "unknown";
  approvedBy?: string;
  ok: boolean;
  durationMs: number;
  error?: string;
  argsPreview: string;
}

export interface ToolExecution {
  ok: boolean;
  tool: string;
  permission: PermissionClass | null;
  decision: PermissionDecision | "unknown";
  output: string;
  error?: { code: string; message: string };
  durationMs: number;
  changedFiles: string[];
  metadata?: Record<string, unknown>;
  verification?: VerificationReport;
  command?: CommandResult;
  memoryProposal?: ToolOutcome["memoryProposal"];
  approval?: ApprovalRequest;
}

export interface ToolInvokeInput {
  name: string;
  args: unknown;
  mode: AgentMode;
  policy: PermissionPolicy;
  ctx?: ToolContext;
  /** Called when policy says "ask". Must resolve with the user's decision. */
  onApproval?: (req: { tool: string; permission: PermissionClass; summary: string; inputPreview: string }) => Promise<ApprovalOutcome>;
  /** Human-readable summary override for the approval prompt. */
  approvalSummary?: string;
}

export type ToolAvailability = {
  name: string;
  description: string;
  permission: PermissionClass;
  decision: PermissionDecision;
  parameters: Schema;
};

export interface ToolRegistryOptions {
  host: ToolHost;
  auditLimit?: number;
  onAudit?: (entry: ToolAuditEntry) => void;
}

const AUDIT_LIMIT_DEFAULT = 200;

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();
  private readonly host: ToolHost;
  private readonly auditLog: ToolAuditEntry[] = [];
  private readonly auditLimit: number;
  private readonly onAudit?: (entry: ToolAuditEntry) => void;

  constructor(opts: ToolRegistryOptions) {
    this.host = opts.host;
    this.auditLimit = opts.auditLimit ?? AUDIT_LIMIT_DEFAULT;
    this.onAudit = opts.onAudit;
  }

  register(def: ToolDefinition): void {
    if (!/^[a-z][a-z0-9_]{1,40}$/.test(def.name)) throw new Error(`Invalid tool name: ${def.name}`);
    this.tools.set(def.name, def);
  }

  unregister(name: string): void {
    this.tools.delete(name);
  }

  get(name: string): ToolDefinition | null {
    return this.tools.get(name) ?? null;
  }

  list(): ToolDefinition[] {
    return [...this.tools.values()];
  }

  /** Tools visible in a mode under a policy, with their effective decision. */
  availability(mode: AgentMode, policy: PermissionPolicy): ToolAvailability[] {
    const out: ToolAvailability[] = [];
    for (const def of this.tools.values()) {
      if (!def.modes.includes(mode)) continue;
      const decision = policy[def.permission] ?? "deny";
      if (decision === "deny") continue;
      out.push({ name: def.name, description: def.description, permission: def.permission, decision, parameters: def.parameters });
    }
    return out;
  }

  /** Model-facing tool schemas for providers that support native tool calling. */
  providerSchemas(mode: AgentMode, policy: PermissionPolicy): Array<{ name: string; description: string; parameters: Record<string, unknown> }> {
    return this.availability(mode, policy).map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
  }

  /** Pure permission check — no side effects. Mode allow-list + policy + host read-only. */
  check(name: string, mode: AgentMode, policy: PermissionPolicy):
    | { allowed: boolean; decision: PermissionDecision; permission: PermissionClass | null; reason: string; definition: ToolDefinition | null } {
    const def = this.tools.get(name);
    if (!def) return { allowed: false, decision: "deny", permission: null, reason: `Unknown tool: ${name}`, definition: null };
    if (!def.modes.includes(mode)) {
      return { allowed: false, decision: "deny", permission: def.permission, reason: `${def.name} is not permitted in ${mode} mode`, definition: def };
    }
    const policyDecision: PermissionDecision = policy[def.permission] ?? "deny";
    if (policyDecision === "deny") {
      return { allowed: false, decision: "deny", permission: def.permission, reason: `${def.permission} operations are denied by the current policy`, definition: def };
    }
    if (this.host.readOnly && def.permission !== "read") {
      return { allowed: false, decision: "deny", permission: def.permission, reason: "Workspace is mounted read-only", definition: def };
    }
    return { allowed: true, decision: policyDecision, permission: def.permission, reason: policyDecision === "allow" ? "allowed by policy" : "requires approval", definition: def };
  }

  audit(): ToolAuditEntry[] {
    return this.auditLog.map((e) => ({ ...e }));
  }

  private record(entry: ToolAuditEntry): void {
    this.auditLog.push(entry);
    if (this.auditLog.length > this.auditLimit) this.auditLog.shift();
    this.onAudit?.(entry);
  }

  async execute(invoke: ToolInvokeInput): Promise<ToolExecution> {
    const started = Date.now();
    const { name, mode, policy } = invoke;
    const ctx: ToolContext = invoke.ctx ?? { taskId: null };
    const argsPreview = previewArgs(invoke.args);
    const fail = (
      code: string,
      message: string,
      extra: Partial<ToolExecution> = {},
      def: ToolDefinition | null = null,
      decision: ToolExecution["decision"] = "unknown",
    ): ToolExecution => {
      const durationMs = Date.now() - started;
      const out: ToolExecution = {
        ok: false,
        tool: name,
        permission: def?.permission ?? null,
        decision,
        output: "",
        error: { code, message },
        durationMs,
        changedFiles: [],
        ...extra,
      };
      this.record({ id: newId("aud"), ts: Date.now(), taskId: ctx.taskId, tool: name, permission: out.permission, decision, ok: false, durationMs, error: `${code}: ${message}`.slice(0, 300), argsPreview });
      return out;
    };

    const check = this.check(name, mode, policy);
    if (!check.allowed || !check.definition) {
      const code = check.permission === null ? "unknown_tool" : "permission_denied";
      return fail(code, check.reason, {}, check.definition, check.decision);
    }
    const def = check.definition;

    // 1. Validate arguments before approval or any side effect.
    if (invoke.args === null || typeof invoke.args !== "object" || Array.isArray(invoke.args)) {
      return fail("invalid_arguments", "Tool arguments must be a JSON object", {}, def, check.decision);
    }
    const validation = validateArguments(def.parameters, invoke.args);
    if (!validation.ok) {
      return fail("invalid_arguments", validation.errors.join("; "), {}, def, check.decision);
    }
    const args = invoke.args as Record<string, unknown>;

    // 2. Approval gate for "ask" policy. A model can never self-approve.
    let approval: ApprovalRequest | undefined;
    let approvedBy: string | undefined;
    if (check.decision === "ask") {
      if (!invoke.onApproval) {
        return fail("approval_required", `${def.name} (${def.permission}) requires user approval, but no approval channel is available`, {}, def, check.decision);
      }
      let outcome: ApprovalOutcome;
      try {
        outcome = await invoke.onApproval({
          tool: def.name,
          permission: def.permission,
          summary: invoke.approvalSummary ?? defaultApprovalSummary(def, args),
          inputPreview: argsPreview,
        });
      } catch (err) {
        return fail("approval_failed", err instanceof Error ? err.message : "Approval channel failed", {}, def, check.decision);
      }
      approval = outcome.request;
      if (!outcome.approved) {
        return fail(
          outcome.by === "timeout" ? "approval_timeout" : "approval_denied",
          `User did not approve ${def.name} (${outcome.by})`,
          { approval },
          def,
          check.decision,
        );
      }
      approvedBy = outcome.by;
    }

    // 3. Execute with timeout + cancellation. Handlers receive a validated args copy.
    const timeoutMs = Math.max(100, Math.min(ctx.timeoutMs ?? def.timeoutMs ?? 15_000, 180_000));
    const ctrl = new AbortController();
    const onOuterAbort = () => ctrl.abort();
    if (ctx.signal?.aborted) ctrl.abort();
    else ctx.signal?.addEventListener("abort", onOuterAbort, { once: true });
    let timer: ReturnType<typeof setTimeout> | null = null;
    let timedOut = false;
    try {
      const result = await new Promise<ToolOutcome>((resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          ctrl.abort();
          reject(new ToolError("timeout", `${def.name} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        Promise.resolve()
          .then(() => def.execute(args, { ...ctx, signal: ctrl.signal, timeoutMs }, this.host))
          .then(resolve, reject);
      });
      const durationMs = Date.now() - started;
      const ok = result.ok !== false;
      const changedFiles = result.changedFiles ?? [];
      const out: ToolExecution = {
        ok,
        tool: name,
        permission: def.permission,
        decision: check.decision,
        output: result.output,
        durationMs,
        changedFiles,
        ...(result.metadata ? { metadata: result.metadata } : {}),
        ...(result.verification ? { verification: result.verification } : {}),
        ...(result.command ? { command: result.command } : {}),
        ...(result.memoryProposal ? { memoryProposal: result.memoryProposal } : {}),
        ...(approval ? { approval } : {}),
      };
      if (!ok) out.error = { code: "tool_failed", message: result.output.slice(0, 300) || `${def.name} failed` };
      this.record({
        id: newId("aud"),
        ts: Date.now(),
        taskId: ctx.taskId,
        tool: name,
        permission: def.permission,
        decision: check.decision,
        approvedBy,
        ok,
        durationMs,
        ...(out.error ? { error: `${out.error.code}: ${out.error.message}`.slice(0, 300) } : {}),
        argsPreview,
      });
      return out;
    } catch (err) {
      const durationMs = Date.now() - started;
      let code = "tool_error";
      let message = err instanceof Error ? err.message : "Tool execution failed";
      if (err instanceof ToolError) code = err.code;
      else if (timedOut) code = "timeout";
      else if (ctrl.signal.aborted || ctx.signal?.aborted) code = "cancelled";
      if (ctx.signal?.aborted && !timedOut) code = "cancelled";
      return fail(code, message, approval ? { approval } : {}, def, check.decision);
    } finally {
      if (timer) clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", onOuterAbort);
    }
  }
}

function previewArgs(args: unknown): string {
  let text: string;
  try {
    text = typeof args === "string" ? args : JSON.stringify(args ?? {});
  } catch {
    text = String(args);
  }
  // Keep approval previews short; secrets are the caller's responsibility.
  return text.length > 400 ? `${text.slice(0, 399)}…` : text;
}

function defaultApprovalSummary(def: ToolDefinition, args: Record<string, unknown>): string {
  switch (def.name) {
    case "run_command":
      return `Run terminal command: ${String(args.command ?? "").slice(0, 180)}`;
    case "git_commit":
      return `Create git commit: ${String(args.message ?? "").slice(0, 120)}`;
    case "delete_file":
      return `Delete workspace file: ${String(args.path ?? "")}`;
    case "write_file":
      return `Write file: ${String(args.path ?? "")}`;
    case "edit_file":
      return `Edit file: ${String(args.path ?? "")}`;
    case "verify_project":
      return `Run verification: ${String(args.command ?? (Array.isArray(args.checks) ? args.checks.join(", ") : "auto"))}`;
    default:
      return `Allow ${def.name} (${def.permission})`;
  }
}

/** Build the list of tool names a mode may use when everything is allowed. */
export function modeToolNames(mode: AgentMode): string[] {
  return [...MODES[mode].tools];
}
