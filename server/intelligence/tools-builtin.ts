/**
 * SOLO — built-in tool definitions.
 * Each tool validates paths, calls the host (never the filesystem directly)
 * and returns a normalized outcome. Authorization/validation happen in
 * ToolRegistry before `execute` runs.
 */
import type { AgentMode } from "../../shared/intelligence.ts";
import { ToolError, type ToolDefinition, type ToolHost, type ToolOutcome } from "./tools.ts";
import { truncateChars } from "./text.ts";

const ALL_MODES: AgentMode[] = ["chat", "plan", "build", "review"];

const TEXT_OUT = 12_000;
const FILE_READ_MAX = 40_000;

// Secret files are never exposed to the model through tools.
const SECRET_BASENAMES = new Set([
  ".env",
  "id_rsa",
  "id_ed25519",
  "id_dsa",
  "id_ecdsa",
  ".npmrc",
  ".pypirc",
  ".netrc",
  "credentials",
  "credentials.json",
  "secrets.json",
  ".htpasswd",
]);
const SECRET_EXT = /\.(pem|key|p12|pfx|jks|keystore|kdbx)$/i;
const SECRET_ALLOW = /^\.env\.(example|sample|template|defaults?)$/i;

export function isSecretPath(rel: string): boolean {
  const norm = rel.replace(/\\/g, "/").toLowerCase();
  const base = norm.split("/").pop() ?? norm;
  if (SECRET_ALLOW.test(base)) return false;
  if (SECRET_BASENAMES.has(base)) return true;
  if (/^\.env\./.test(base)) return true;
  if (SECRET_EXT.test(base)) return true;
  if (/(^|\/)(\.ssh|\.aws|\.gnupg|\.kube|secrets?|credentials?)\//.test(norm)) return true;
  return false;
}

function cleanRel(raw: unknown, allowRoot = false): string {
  if (typeof raw !== "string") throw new ToolError("invalid_arguments", "path must be a string");
  let rel = raw.trim().replace(/\\/g, "/");
  if (rel === "" || rel === "." || rel === "./") {
    if (allowRoot) return "";
    throw new ToolError("invalid_arguments", "path is required");
  }
  if (/^[A-Za-z]:/.test(rel) || rel.startsWith("/") || rel.startsWith("//")) {
    throw new ToolError("path_outside_workspace", "Path must be relative to the workspace");
  }
  while (rel.startsWith("./")) rel = rel.slice(2);
  const parts = rel.split("/");
  if (parts.some((p) => p === ".." || p === "" || p === ".")) {
    throw new ToolError("path_outside_workspace", "Path must stay inside the workspace");
  }
  if (rel.includes("\u0000")) throw new ToolError("invalid_arguments", "Path contains an invalid character");
  if (rel === ".git" || rel.startsWith(".git/")) throw new ToolError("forbidden_path", "Git internals are not directly accessible");
  return rel;
}

function guardRead(rel: string): void {
  if (isSecretPath(rel)) throw new ToolError("forbidden_path", `Refusing to read sensitive file: ${rel}`);
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) return count;
    count++;
    from = at + needle.length;
    if (count > 500) return count;
  }
}

function lineSlice(content: string, startLine?: number, endLine?: number): { text: string; from: number; to: number; total: number } {
  const lines = content.split(/\r?\n/);
  const total = lines.length;
  const from = startLine !== undefined ? Math.max(1, Math.min(total, Math.floor(startLine))) : 1;
  const to = endLine !== undefined ? Math.max(from, Math.min(total, Math.floor(endLine))) : total;
  return { text: lines.slice(from - 1, to).join("\n"), from, to, total };
}

const READ_FILE: ToolDefinition = {
  name: "read_file",
  description:
    "Read a UTF-8 text file from the workspace. Use startLine/endLine for large files. Returns content with a truncation notice when the file is too large. Sensitive files (.env, keys) are refused.",
  permission: "read",
  modes: ALL_MODES,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", minLength: 1, maxLength: 400, description: "Workspace-relative file path (forward slashes)." },
      startLine: { type: "integer", minimum: 1, description: "1-based first line to return." },
      endLine: { type: "integer", minimum: 1, description: "1-based last line to return (inclusive)." },
    },
    required: ["path"],
    additionalProperties: false,
  },
  async execute(input, _ctx, host) {
    const rel = cleanRel(input.path);
    guardRead(rel);
    const file = await host.readFile(rel);
    if (!file) throw new ToolError("not_found", `File not found or unreadable: ${rel}`);
    const start = typeof input.startLine === "number" ? input.startLine : undefined;
    const end = typeof input.endLine === "number" ? input.endLine : undefined;
    const slice = lineSlice(file.content, start, end);
    let body = slice.text;
    let truncated = Boolean(file.truncated);
    if (body.length > FILE_READ_MAX) {
      body = truncateChars(body, FILE_READ_MAX);
      truncated = true;
    }
    const numbered = start !== undefined || end !== undefined;
    const rendered = numbered
      ? body
          .split("\n")
          .map((line, i) => `${slice.from + i}: ${line}`)
          .join("\n")
      : body;
    return {
      output: `${rel} (${slice.from}–${slice.to} of ${slice.total} lines${truncated ? ", truncated" : ""})\n${rendered}`,
      metadata: { path: rel, lines: slice.total, shown: [slice.from, slice.to], bytes: file.size, truncated },
    };
  },
};

const LIST_FILES: ToolDefinition = {
  name: "list_files",
  description: "List workspace files (relative paths), optionally limited to a subdirectory prefix and capped by max.",
  permission: "read",
  modes: ALL_MODES,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", maxLength: 300, description: "Optional subdirectory prefix relative to the workspace root." },
      max: { type: "integer", minimum: 1, maximum: 500, description: "Maximum number of paths to return (default 200)." },
    },
    additionalProperties: false,
  },
  async execute(input, _ctx, host) {
    const prefix = input.path !== undefined ? cleanRel(input.path, true) : "";
    if (prefix && isSecretPath(prefix)) throw new ToolError("forbidden_path", "That directory is not accessible");
    const max = typeof input.max === "number" ? Math.min(500, Math.max(1, input.max)) : 200;
    const res = await host.listFiles({ prefix: prefix || undefined, max });
    const files = res.files.filter((f) => !isSecretPath(f));
    return {
      output: files.length ? `${files.join("\n")}${res.truncated ? `\n… (truncated at ${max})` : ""}` : "(no files)",
      metadata: { count: files.length, truncated: res.truncated, prefix: prefix || "." },
    };
  },
};

const SEARCH_FILES: ToolDefinition = {
  name: "search_files",
  description: "Search workspace file contents for a literal string or regular expression. Returns file:line: text matches.",
  permission: "read",
  modes: ALL_MODES,
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", minLength: 1, maxLength: 300 },
      regex: { type: "boolean" },
      caseSensitive: { type: "boolean" },
      path: { type: "string", maxLength: 300, description: "Optional subdirectory prefix to narrow the search." },
      limit: { type: "integer", minimum: 1, maximum: 120 },
    },
    required: ["query"],
    additionalProperties: false,
  },
  async execute(input, _ctx, host) {
    const query = String(input.query);
    if (input.regex === true) {
      try {
        new RegExp(query);
      } catch {
        throw new ToolError("invalid_arguments", "Invalid regular expression");
      }
    }
    const prefix = input.path !== undefined ? cleanRel(input.path, true) : "";
    if (prefix && isSecretPath(prefix)) throw new ToolError("forbidden_path", "That directory is not accessible");
    const limit = typeof input.limit === "number" ? Math.min(120, Math.max(1, input.limit)) : 60;
    const res = await host.searchFiles({
      query,
      regex: input.regex === true,
      caseSensitive: input.caseSensitive === true,
      ...(prefix ? { path: prefix } : {}),
      limit: limit + 40, // over-fetch so secret files can be filtered out
    });
    const matches = res.matches.filter((m) => !isSecretPath(m.file)).slice(0, limit);
    const lines = matches.map((m) => `${m.file}:${m.line}: ${truncateChars(m.text.trim(), 200)}`);
    return {
      output: matches.length
        ? `${lines.join("\n")}${res.truncated || matches.length >= limit ? `\n… (showing ${matches.length} matches)` : ""}`
        : "No matches.",
      metadata: { count: matches.length, truncated: res.truncated || matches.length >= limit },
    };
  },
};

const INSPECT_PROJECT: ToolDefinition = {
  name: "inspect_project",
  description:
    "Summarize the workspace: stack, languages, project instructions, entry points, top-level directories, package scripts, git status and verified project memory.",
  permission: "read",
  modes: ALL_MODES,
  parameters: { type: "object", properties: {}, additionalProperties: false },
  async execute(_input, _ctx, host) {
    const info = await host.inspectProject();
    const p = info.profile;
    const lines: string[] = [
      `Workspace: ${info.workspaceDir}`,
      `Files: ${p.fileCount}`,
      `Stack: ${p.stack.length ? p.stack.join(", ") : "unknown"}`,
      `Languages: ${p.languages.length ? p.languages.join(", ") : "unknown"}`,
      `Instructions: ${p.instructions.length ? p.instructions.join(", ") : "none"}`,
      `Entry points: ${p.entryPoints.length ? p.entryPoints.join(", ") : "none detected"}`,
      `Top-level: ${p.topDirs.join(", ") || "—"}`,
    ];
    if (p.packageName) lines.push(`Package: ${p.packageName}`);
    if (Object.keys(p.scripts).length > 0) {
      lines.push("Scripts:", ...Object.entries(p.scripts).map(([k, v]) => `  ${k}: ${v}`));
    }
    if (info.git) {
      lines.push(`Git branch: ${info.git.branch ?? "(detached)"} — ${info.git.files.length} changed file(s)`);
      for (const f of info.git.files.slice(0, 20)) lines.push(`  ${f.status} ${f.file}`);
    } else {
      lines.push("Git: not a repository or unavailable");
    }
    if (info.memory.length > 0) {
      lines.push("Verified project memory:", ...info.memory.slice(0, 15).map((m) => `  [${m.kind}] ${m.text}`));
    }
    return { output: lines.join("\n"), metadata: { fileCount: p.fileCount, stack: p.stack } };
  },
};

const WRITE_FILE: ToolDefinition = {
  name: "write_file",
  description:
    "Create a new workspace file (or overwrite one) with UTF-8 text. Parent folders are created. Prefer edit_file for small changes to existing files.",
  permission: "write",
  modes: ["build"],
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", minLength: 1, maxLength: 400 },
      content: { type: "string", maxLength: 200_000 },
      createOnly: { type: "boolean", description: "Fail if the file already exists." },
    },
    required: ["path", "content"],
    additionalProperties: false,
  },
  async execute(input, _ctx, host) {
    const rel = cleanRel(input.path);
    guardRead(rel);
    const content = String(input.content);
    const res = await host.writeFile(rel, content, { createOnly: input.createOnly === true });
    return {
      output: `${res.created ? "Created" : "Wrote"} ${rel} (${res.bytes} bytes)`,
      changedFiles: [rel],
      metadata: { path: rel, bytes: res.bytes, created: res.created },
    };
  },
};

const EDIT_FILE: ToolDefinition = {
  name: "edit_file",
  description:
    "Edit an existing workspace file by replacing an exact text snippet. oldText must match exactly once unless replaceAll is true. Read the file first.",
  permission: "write",
  modes: ["build"],
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", minLength: 1, maxLength: 400 },
      oldText: { type: "string", minLength: 1, maxLength: 60_000 },
      newText: { type: "string", maxLength: 60_000 },
      replaceAll: { type: "boolean" },
    },
    required: ["path", "oldText", "newText"],
    additionalProperties: false,
  },
  async execute(input, _ctx, host) {
    const rel = cleanRel(input.path);
    guardRead(rel);
    const file = await host.readFile(rel);
    if (!file) throw new ToolError("not_found", `File not found: ${rel}`);
    let content = file.content;
    let oldText = String(input.oldText);
    let newText = String(input.newText);
    if (oldText === newText) throw new ToolError("invalid_arguments", "oldText and newText are identical");
    let matches = countOccurrences(content, oldText);
    if (matches === 0 && content.includes("\r\n") && !oldText.includes("\r\n")) {
      // Tolerate LF snippets against CRLF files.
      oldText = oldText.replace(/\r?\n/g, "\r\n");
      newText = newText.replace(/\r?\n/g, "\r\n");
      matches = countOccurrences(content, oldText);
    }
    if (matches === 0) throw new ToolError("not_found", `oldText was not found in ${rel}. Read the file and copy the exact text.`);
    const replaceAll = input.replaceAll === true;
    if (matches > 1 && !replaceAll) {
      throw new ToolError("ambiguous_edit", `oldText matches ${matches} locations in ${rel}. Provide more surrounding context or set replaceAll.`);
    }
    content = replaceAll ? content.split(oldText).join(newText) : content.replace(oldText, newText);
    const res = await host.writeFile(rel, content);
    const removedLines = oldText.split(/\r?\n/).length;
    const addedLines = newText.split(/\r?\n/).length;
    return {
      output: `Edited ${rel}: replaced ${matches} occurrence${matches === 1 ? "" : "s"} (-${removedLines} +${addedLines} lines)`,
      changedFiles: [rel],
      metadata: { path: rel, replacements: matches, bytes: res.bytes },
    };
  },
};

const DELETE_FILE: ToolDefinition = {
  name: "delete_file",
  description: "Delete a single workspace file. Destructive: may require approval depending on the permission policy.",
  permission: "destructive",
  modes: ["build"],
  parameters: {
    type: "object",
    properties: { path: { type: "string", minLength: 1, maxLength: 400 } },
    required: ["path"],
    additionalProperties: false,
  },
  async execute(input, _ctx, host) {
    const rel = cleanRel(input.path);
    if (isSecretPath(rel)) throw new ToolError("forbidden_path", "Sensitive files cannot be deleted through tools");
    const deleted = await host.deleteFile(rel);
    if (!deleted) throw new ToolError("not_found", `File not found: ${rel}`);
    return { output: `Deleted ${rel}`, changedFiles: [rel], metadata: { path: rel, deleted: true } };
  },
};

const RUN_COMMAND: ToolDefinition = {
  name: "run_command",
  description:
    "Run a terminal command in the workspace and return exit code, stdout and stderr. Used for builds, tests, linters, git inspection and diagnostics. Avoid long-running interactive commands.",
  permission: "execute",
  modes: ["build", "review"],
  timeoutMs: 130_000,
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", minLength: 1, maxLength: 2000, description: "Shell command to run inside the workspace." },
      cwd: { type: "string", maxLength: 300, description: "Optional workspace-relative working directory." },
      timeoutMs: { type: "integer", minimum: 500, maximum: 120_000, description: "Command timeout (default 30000)." },
    },
    required: ["command"],
    additionalProperties: false,
  },
  async execute(input, ctx, host) {
    const cwd = input.cwd !== undefined ? cleanRel(input.cwd, true) : "";
    const requested = typeof input.timeoutMs === "number" ? Math.min(120_000, Math.max(500, input.timeoutMs)) : 30_000;
    const commandText = String(input.command).trim();
    const result = await host.runCommand({ command: commandText, cwd: cwd || undefined, timeoutMs: requested, signal: ctx.signal });
    const ok = result.ok && result.exitCode === 0 && !result.timedOut;
    const status = result.timedOut
      ? `timed out after ${requested}ms`
      : result.cancelled
        ? "cancelled"
        : `exit code ${result.exitCode ?? "none"}`;
    const parts = [`$ ${commandText}`, `(${status}, ${result.durationMs}ms)`];
    if (result.stdout.trim()) parts.push("stdout:", truncateChars(result.stdout.trimEnd(), TEXT_OUT));
    if (result.stderr.trim()) parts.push("stderr:", truncateChars(result.stderr.trimEnd(), 6000));
    if (!result.stdout.trim() && !result.stderr.trim()) parts.push("(no output)");
    return {
      ok,
      output: parts.join("\n"),
      metadata: { command: commandText, exitCode: result.exitCode, durationMs: result.durationMs, timedOut: result.timedOut },
      command: result,
    };
  },
};

const VERIFY_PROJECT: ToolDefinition = {
  name: "verify_project",
  description:
    "Run the project's real verification commands (detected build / typecheck / test scripts, or an explicit command) and return pass/fail per check. This is the evidence required before claiming a build task is done.",
  permission: "execute",
  modes: ["build", "review"],
  timeoutMs: 240_000,
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", maxLength: 500, description: "Override: a single command to run as the verification." },
      checks: {
        type: "array",
        maxItems: 6,
        items: { type: "string", enum: ["build", "typecheck", "test", "lint"] },
        description: "Subset of detected checks to run (default: all detected).",
      },
    },
    additionalProperties: false,
  },
  async execute(input, ctx, host) {
    const report = await host.verify({
      ...(typeof input.command === "string" && input.command.trim() ? { command: input.command.trim() } : {}),
      ...(Array.isArray(input.checks) ? { checks: input.checks.map(String) } : {}),
      signal: ctx.signal,
    });
    const lines = [report.summary];
    for (const c of report.checks) {
      lines.push(`• ${c.name}: ${c.status}${c.command ? ` — ${c.command}` : ""}${c.exitCode !== null ? ` (exit ${c.exitCode})` : ""} [${c.durationMs}ms]`);
      if (c.status === "failed" && c.output.trim()) lines.push("  output tail:", truncateChars(c.output.trim(), 1800));
    }
    return {
      ok: report.ok,
      output: lines.join("\n"),
      verification: report,
      metadata: { ran: report.ran, checks: report.checks.map((c) => ({ name: c.name, status: c.status })) },
    };
  },
};

const GIT_STATUS: ToolDefinition = {
  name: "git_status",
  description: "Show the current git branch and changed files.",
  permission: "read",
  modes: ALL_MODES,
  parameters: { type: "object", properties: {}, additionalProperties: false },
  async execute(_input, _ctx, host) {
    const info = await host.gitStatus();
    if (!info.branch && info.files.length === 0) return { output: info.raw?.trim() || "Not a git repository (or git is unavailable).", metadata: { branch: null, count: 0 } };
    const lines = [`Branch: ${info.branch ?? "(detached)"}`, ...info.files.map((f) => `${f.status} ${f.file}`)];
    if (info.files.length === 0) lines.push("Working tree clean.");
    return { output: lines.join("\n"), metadata: { branch: info.branch, count: info.files.length } };
  },
};

const GIT_DIFF: ToolDefinition = {
  name: "git_diff",
  description: "Show the unified diff of uncommitted changes, optionally for one path.",
  permission: "read",
  modes: ALL_MODES,
  parameters: {
    type: "object",
    properties: { path: { type: "string", maxLength: 400 } },
    additionalProperties: false,
  },
  async execute(input, _ctx, host) {
    if (!host.gitDiff) return { ok: false, output: "git diff is not available in this workspace." };
    const rel = input.path !== undefined ? cleanRel(input.path) : undefined;
    const diff = await host.gitDiff(rel ? { path: rel } : undefined);
    if (diff.length > 20_000) {
      return { output: `${truncateChars(diff, 20_000)}\n… (diff truncated)`, metadata: { truncated: true } };
    }
    return { output: diff.trim() || "No uncommitted changes.", metadata: { truncated: false } };
  },
};

const GIT_COMMIT: ToolDefinition = {
  name: "git_commit",
  description: "Stage all current changes and create a git commit with the given message. Only use when the user asked to commit.",
  permission: "git",
  modes: ["build"],
  parameters: {
    type: "object",
    properties: { message: { type: "string", minLength: 1, maxLength: 200 } },
    required: ["message"],
    additionalProperties: false,
  },
  timeoutMs: 60_000,
  async execute(input, _ctx, host) {
    if (!host.gitCommit) return { ok: false, output: "git commit is not available in this workspace." };
    const res = await host.gitCommit(String(input.message));
    return { output: `Committed ${res.commit}: ${res.summary}`, metadata: { commit: res.commit } };
  },
};

export const BUILTIN_TOOLS: ToolDefinition[] = [
  READ_FILE,
  LIST_FILES,
  SEARCH_FILES,
  INSPECT_PROJECT,
  WRITE_FILE,
  EDIT_FILE,
  DELETE_FILE,
  RUN_COMMAND,
  VERIFY_PROJECT,
  GIT_STATUS,
  GIT_DIFF,
  GIT_COMMIT,
];

export function registerBuiltinTools(registry: { register(def: ToolDefinition): void }): void {
  for (const def of BUILTIN_TOOLS) registry.register(def);
}

export type { ToolHost, ToolOutcome };
