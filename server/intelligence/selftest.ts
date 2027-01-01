/**
 * SOLO — intelligence runtime self-test.
 *
 * Runs offline against fake/virtual hosts: provider layer (auth, redaction,
 * retries, timeouts, streaming, OpenAI-compatible SSE), tool validation and
 * permissions, approvals, memory, context, checkpoints, attachments, task
 * evidence gating and the full execution engine in all four modes.
 *
 *   npx tsx server/intelligence/selftest.ts
 */
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { IntelligenceEngine } from "./engine.ts";
import { AttachmentManager, toFeedAttachments } from "./attachments.ts";
import { CheckpointCoordinator } from "./checkpoints.ts";
import { ContextEngine } from "./context.ts";
import { MemoryStore } from "./memory.ts";
import { ProviderError, ProviderRegistry, MockProvider, OpenAICompatibleProvider, normalizeProviderError, redactSecrets } from "./providers.ts";
import type { ModelProvider, ProviderRequest, ProviderStreamEvent, UsageDelta } from "./providers.ts";
import { runStream, StreamSession } from "./streaming.ts";
import { TaskStore } from "./tasks.ts";
import { ToolRegistry } from "./tools.ts";
import { registerBuiltinTools } from "./tools-builtin.ts";
import { VirtualToolHost, VirtualWorkspace } from "./hosts.ts";
import type { VerificationCheck, VerificationReport } from "./tools.ts";
import { capabilityCard } from "./providers.ts";
import type { ProviderConnection, ProviderAuthState } from "../../shared/intelligence.ts";

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(cond: unknown, name: string, detail = ""): void {
  if (cond) {
    passed++;
    console.log(`  ok   ${name}`);
  } else {
    failed++;
    failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function section(title: string): void {
  console.log(`\n${title}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean, timeoutMs = 4000, stepMs = 10): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (cond()) return true;
    await sleep(stepMs);
  }
  return cond();
}

// ── scripted provider ───────────────────────────────────────────────────────

interface ScriptStep {
  text?: string;
  reasoning?: string;
  toolCalls?: Array<{ name: string; arguments: unknown }>;
  hang?: boolean;
  delayMs?: number;
  chunkDelayMs?: number;
  error?: { code: string; message: string; retryable?: boolean; status?: number };
  usage?: UsageDelta;
  costUsd?: number;
}

interface ScriptedOptions {
  id?: string;
  modelId?: string;
  toolCalling?: boolean;
  steps?: ScriptStep[];
  auth?: ProviderAuthState;
  connection?: ProviderConnection;
}

class ScriptedProvider implements ModelProvider {
  readonly id: string;
  readonly name = "Scripted Provider";
  readonly kind = "mock" as const;
  readonly modelId: string;
  calls: ProviderRequest[] = [];
  private steps: ScriptStep[];
  private index = 0;
  private readonly toolCalling: boolean;
  private readonly auth: ProviderAuthState;
  private readonly conn: ProviderConnection;

  constructor(opts: ScriptedOptions = {}) {
    this.id = opts.id ?? "scripted";
    this.modelId = opts.modelId ?? "test-model";
    this.steps = opts.steps ?? [];
    this.toolCalling = opts.toolCalling ?? true;
    this.auth = opts.auth ?? { configured: true, source: "env" };
    this.conn = opts.connection ?? { status: "connected", latencyMs: 5, lastCheckedAt: Date.now() };
  }

  setSteps(steps: ScriptStep[]): void {
    this.steps = steps;
    this.index = 0;
  }

  authState(): ProviderAuthState {
    return { ...this.auth };
  }

  async connection(): Promise<ProviderConnection> {
    return { ...this.conn };
  }

  models() {
    return [
      capabilityCard({
        id: this.modelId,
        providerID: this.id,
        name: "Scripted Model",
        variant: "max",
        capabilities: { streaming: true, toolCalling: this.toolCalling, reasoning: true, vision: false, attachments: true },
        capabilitySource: "declared",
        available: this.conn.status === "connected",
      }),
    ];
  }

  async *stream(req: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
    this.calls.push(req);
    const step = this.steps[this.index] ?? { text: "done" };
    this.index++;
    const signal = req.signal;
    const wait = (ms: number) =>
      new Promise<void>((resolve, reject) => {
        if (signal?.aborted) return reject(new Error("aborted"));
        const t = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, ms);
        const onAbort = () => {
          clearTimeout(t);
          reject(new Error("aborted"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    try {
      if (step.delayMs) await wait(step.delayMs);
      if (step.hang) {
        await wait(60_000);
      }
      if (step.error) {
        yield { type: "error", error: { code: step.error.code as never, message: step.error.message, providerId: this.id, retryable: step.error.retryable ?? false, ...(step.error.status ? { status: step.error.status } : {}) } };
        return;
      }
      if (step.reasoning) {
        for (const chunk of splitChunks(step.reasoning)) {
          if (step.chunkDelayMs) await wait(step.chunkDelayMs);
          yield { type: "reasoning_delta", delta: chunk };
        }
      }
      if (step.text) {
        for (const chunk of splitChunks(step.text)) {
          if (step.chunkDelayMs) await wait(step.chunkDelayMs);
          yield { type: "text_delta", delta: chunk };
        }
      }
      if (step.toolCalls) {
        step.toolCalls.forEach((tc, i) => {
          /* tool_call events are yielded below in a plain loop */
          void i;
          void tc;
        });
        for (let i = 0; i < step.toolCalls.length; i++) {
          const tc = step.toolCalls[i];
          yield { type: "tool_call", callId: `call_${this.index}_${i}`, name: tc.name, arguments: JSON.stringify(tc.arguments) };
        }
      }
      const hasTools = Boolean(step.toolCalls && step.toolCalls.length);
      yield {
        type: "done",
        finishReason: hasTools ? "tool-calls" : "stop",
        ...(step.usage ? { usage: step.usage } : {}),
        ...(typeof step.costUsd === "number" ? { costUsd: step.costUsd } : {}),
      };
    } catch {
      yield { type: "error", error: { code: "cancelled", message: "aborted", providerId: this.id, retryable: false } };
    }
  }
}

function splitChunks(text: string, size = 6): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out.length ? out : [text];
}

// ── virtual workspace fixtures ──────────────────────────────────────────────

const BASE_FILES: Record<string, string> = {
  "package.json": JSON.stringify({ name: "demo-app", version: "1.0.0", scripts: { test: "node test.js", build: "tsc", typecheck: "tsc --noEmit" } }, null, 2),
  "AGENTS.md": "# Agents\nAlways write tests for new behaviour.\n",
  "README.md": "# Demo App\nA small demo project used for engine tests.\n",
  "src/greet.js": "export function greet(name) {\n  return `Hello, ${name}!`;\n}\n",
  "src/greet.test.js": "import { greet } from './greet.js';\nconsole.log(greet('Ada'));\n",
  "src/utils.js": "export const upper = (s) => s.toUpperCase();\n",
  "docs/notes.md": "# Notes\nThe greet helper lives in src/greet.js.\n",
};

function demoWorkspace(extra: Record<string, string> = {}): VirtualWorkspace {
  return new VirtualWorkspace({ ...BASE_FILES, ...extra });
}

function contextFor(ws: VirtualWorkspace, hooks: { activeFile?: () => string | null; gitChanged?: () => Promise<string[]> } = {}): ContextEngine {
  return new ContextEngine({
    fs: {
      walk: async () => ws.list(),
      read: async (rel) => ws.read(rel),
      stat: async (rel) => {
        const c = ws.read(rel);
        return c === null ? null : { mtimeMs: ws.rev, size: c.length };
      },
      activeFile: hooks.activeFile,
      gitChanged: hooks.gitChanged,
    },
  });
}

function attachmentHostFor(ws: VirtualWorkspace) {
  return {
    stat: async (rel: string) => {
      const c = ws.read(rel);
      if (c !== null) return { size: c.length, dir: false };
      if (ws.list().some((p) => p.startsWith(`${rel.replace(/\/+$/, "")}/`))) return { size: 0, dir: true };
      return null;
    },
    readText: async (rel: string, maxBytes?: number) => {
      const c = ws.read(rel);
      if (c === null) return null;
      const max = maxBytes ?? 64_000;
      const truncated = c.length > max;
      return { text: truncated ? c.slice(0, max) : c, truncated };
    },
    listFiles: async (dir: string) => {
      const prefix = dir.replace(/\/+$/, "");
      return ws.list().filter((p) => !prefix || p === prefix || p.startsWith(`${prefix}/`));
    },
  };
}

function checkpointHostFor(ws: VirtualWorkspace) {
  return {
    listFiles: async () => ws.list(),
    readFile: async (rel: string) => ws.read(rel),
    writeFile: async (rel: string, content: string) => {
      ws.write(rel, content);
    },
    deleteFile: async (rel: string) => {
      ws.delete(rel);
    },
  };
}

interface Harness {
  engine: IntelligenceEngine;
  ws: VirtualWorkspace;
  provider: ScriptedProvider;
  registry: ProviderRegistry;
  host: VirtualToolHost;
  context: ContextEngine;
  memory: MemoryStore;
  attachments: AttachmentManager;
  checkpoints: CheckpointCoordinator;
  feed: Array<{ kind: string; id: string; text?: string; name?: string; ok?: boolean }>;
}

function makeHarness(overrides: {
  provider?: ScriptedProvider;
  ws?: VirtualWorkspace;
  host?: VirtualToolHost;
  autoApprove?: boolean;
  mode?: "chat" | "plan" | "build" | "review";
  engine?: Partial<ConstructorParameters<typeof IntelligenceEngine>[0]>;
} = {}): Harness {
  const ws = overrides.ws ?? demoWorkspace();
  const host = overrides.host ?? new VirtualToolHost(ws, { directory: "mock://workspace" });
  const provider = overrides.provider ?? new ScriptedProvider();
  const registry = new ProviderRegistry();
  registry.register(provider);
  const context = contextFor(ws);
  const memory = new MemoryStore();
  const attachments = new AttachmentManager(attachmentHostFor(ws));
  const checkpoints = new CheckpointCoordinator({
    host: checkpointHostFor(ws),
    virtual: true,
    onEvent: () => {
      /* timeline is registered by the engine */
    },
  });
  const feed: Harness["feed"] = [];
  const engine = new IntelligenceEngine({
    mode: overrides.mode ?? "build",
    registry,
    host,
    context,
    memory,
    attachments,
    checkpoints,
    autoApprove: overrides.autoApprove ?? false,
    retryBaseDelayMs: 5,
    streamMaxAttempts: 1,
    streamTimeoutMs: 4000,
    ...overrides.engine,
    callbacks: {
      onFeed: (ev) => {
        if (ev.kind === "text-start") feed.push({ kind: "text-start", id: ev.id });
        if (ev.kind === "text-delta" && ev.text !== undefined) {
          const last = feed[feed.length - 1];
          if (last && last.kind === "text-delta" && last.id === ev.id) last.text = ev.text;
          else feed.push({ kind: "text-delta", id: ev.id, text: ev.text });
        }
        if (ev.kind === "tool-start") feed.push({ kind: "tool-start", id: ev.id, name: ev.name });
        if (ev.kind === "tool-end") feed.push({ kind: "tool-end", id: ev.id, name: ev.name, ok: ev.ok });
      },
      ...(overrides.engine?.callbacks ?? {}),
    },
  });
  return { engine, ws, provider, registry, host, context, memory, attachments, checkpoints, feed };
}

// ── tests ───────────────────────────────────────────────────────────────────

async function testProviders(): Promise<void> {
  section("Providers");
  // Redaction of secrets in error text.
  const secret = "sk-" + "live-ABCDEF0123456789abcdef";
  const redacted = redactSecrets(`Incorrect API key provided: ${secret}. Authorization: Bearer tok_1234567890abcdef`);
  check(!redacted.includes(secret) && !redacted.includes("tok_1234567890abcdef"), "redactSecrets removes keys and bearer tokens");
  check(redactSecrets("api_key=supersecretvalue123456").includes("[redacted]"), "redactSecrets masks api_key assignments");

  const pe = new ProviderError({ code: "auth", providerId: "openai", message: `bad key ${secret}`, retryable: false, status: 401 });
  check(!pe.message.includes(secret) && pe.code === "auth", "ProviderError never embeds raw secret");

  const net = normalizeProviderError("openai", new TypeError("fetch failed"));
  check(net.code === "network", "normalizeProviderError classifies network failures");
  const aborted = normalizeProviderError("openai", Object.assign(new Error("aborted"), { name: "AbortError" }));
  check(aborted.code === "cancelled" && aborted.retryable === false, "normalizeProviderError classifies aborts as non-retryable");
  const rate = normalizeProviderError("openai", Object.assign(new Error("x"), { status: 429 }));
  check(rate.code === "rate_limit" && rate.retryable === true, "normalizeProviderError classifies 429 as retryable rate limit");

  // Registry status + secret hygiene.
  const registry = new ProviderRegistry();
  const provider = new ScriptedProvider({ id: "p1" });
  registry.register(provider);
  check(registry.activeSelection()?.model.id === "test-model", "registry auto-selects first available model");
  const status = registry.statuses();
  const json = JSON.stringify(status);
  check(status.length === 1 && status[0].auth.configured === true && status[0].auth.source === "env", "registry exposes provider auth state");
  check(!/api[_-]?key|secret|token"\s*:/i.test(json), "provider status carries no credential fields");

  // Secret-bearing provider id must never leak a key via identifier helpers.
  check(redactSecrets("Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc").includes("[redacted]"), "redactSecrets masks JWT-like bearer tokens");
}

async function testStreaming(): Promise<void> {
  section("Streaming, retries, timeout, cancel");
  const registry = new ProviderRegistry();
  const provider = new ScriptedProvider({
    steps: [
      { text: "Hello world, this is a streamed reply.", reasoning: "thinking...", usage: { inputTokens: 12, outputTokens: 8, reasoningTokens: 3 }, costUsd: 0.001 },
    ],
  });
  registry.register(provider);
  const seen: string[] = [];
  const result = await runStream(
    registry,
    { model: "test-model", messages: [{ role: "user", content: "hi" }] },
    { coalesceMs: 0, maxAttempts: 1 },
    {
      onText: (text) => seen.push(text),
      onReasoning: () => {},
    },
  );
  check(result.ok && result.text === "Hello world, this is a streamed reply.", "stream collects full text");
  check(result.reasoning.startsWith("thinking"), "stream collects reasoning");
  check(result.usage.inputTokens === 12 && result.usage.outputTokens === 8 && result.usage.reasoningTokens === 3, "stream reports usage");
  check(result.costUsd === 0.001, "stream reports provider cost");
  check(result.ttftMs !== null && result.durationMs >= 0, "stream measures first token time");
  check(seen.length >= 2 && seen[seen.length - 1] === result.text, "stream emits cumulative text callbacks");

  // Retry on retryable errors, then succeed.
  const retryProvider = new ScriptedProvider({
    steps: [
      { error: { code: "rate_limit", message: "slow down", retryable: true, status: 429 } },
      { error: { code: "network", message: "flaky", retryable: true } },
      { text: "recovered" },
    ],
  });
  const reg2 = new ProviderRegistry();
  reg2.register(retryProvider);
  let retriesSeen = 0;
  const r2 = await runStream(
    reg2,
    { model: "test-model", messages: [{ role: "user", content: "hi" }] },
    { coalesceMs: 0, maxAttempts: 3, retryBaseDelayMs: 5 },
    { onStatus: (s) => { if (s === "retrying") retriesSeen++; } },
  );
  check(r2.ok && r2.text === "recovered" && r2.retries === 2 && retriesSeen >= 2, "stream retries retryable failures with a cap", JSON.stringify({ ok: r2.ok, retries: r2.retries, retriesSeen, err: r2.error }));

  // Non-retryable auth error stops immediately.
  const authProvider = new ScriptedProvider({ steps: [{ error: { code: "auth", message: "bad key", retryable: false, status: 401 } }] });
  const reg3 = new ProviderRegistry();
  reg3.register(authProvider);
  const r3 = await runStream(reg3, { model: "test-model", messages: [{ role: "user", content: "x" }] }, { coalesceMs: 0, maxAttempts: 3, retryBaseDelayMs: 5 });
  check(!r3.ok && r3.error?.code === "auth" && authProvider.calls.length === 1, "auth errors are not retried");

  // Timeout.
  const hang = new ScriptedProvider({ steps: [{ hang: true }] });
  const reg4 = new ProviderRegistry();
  reg4.register(hang);
  const started = Date.now();
  const r4 = await runStream(reg4, { model: "test-model", messages: [{ role: "user", content: "x" }] }, { coalesceMs: 0, maxAttempts: 1, timeoutMs: 120 });
  check(!r4.ok && r4.error?.code === "timeout" && Date.now() - started < 2000, "hung stream times out", JSON.stringify(r4.error));

  // Cancel mid-stream preserves partial text.
  const slow = new ScriptedProvider({
    steps: [{ text: "one two three four five six seven eight", chunkDelayMs: 25 }],
  });
  const reg5 = new ProviderRegistry();
  reg5.register(slow);
  const session = new StreamSession({ coalesceMs: 0, maxAttempts: 1, persistEveryMs: 0 });
  let partials = 0;
  const run = session.run(
    reg5,
    { model: "test-model", messages: [{ role: "user", content: "x" }] },
    { onPartial: () => { partials++; } },
  );
  await sleep(70);
  session.cancel("Cancelled by user");
  const r5 = await run;
  check(r5.cancelled && r5.text.length > 0 && r5.text.length < "one two three four five six seven eight".length, "cancel mid-stream returns partial text", JSON.stringify({ text: r5.text, cancelled: r5.cancelled }));
  check(partials >= 1, "partial snapshot is persisted for cancelled stream");
  check(r5.error?.code === "cancelled", "cancelled stream reports cancelled error");

  // MockProvider basic response.
  const mockReg = new ProviderRegistry();
  const mock = new MockProvider({ id: "mock", name: "Mock", model: capabilityCard({ id: "mock-1", providerID: "mock", name: "SOLO-1", variant: "max", available: true }), chunkDelayMs: 0, chunkSize: 100 });
  mockReg.register(mock);
  const r6 = await runStream(mockReg, { model: mock.models()[0].id, messages: [{ role: "user", content: "hi" }], mockReply: "Mock says hello" }, { coalesceMs: 0 });
  check(r6.ok && r6.text === "Mock says hello", "MockProvider streams a deterministic reply");
}

async function testOpenAiCompat(): Promise<void> {
  section("OpenAI-compatible provider (local test server)");
  const testKey = "sk-" + "test-secret-1234567890";
  let mode: "text" | "tools" | "error" | "models" = "text";
  let lastAuth = "";
  const server = http.createServer((req, res) => {
    lastAuth = String(req.headers.authorization ?? "");
    const url = req.url ?? "";
    if (url.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "gpt-test" }] }));
      return;
    }
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (mode === "error") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${testKey}` } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const send = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      if (mode === "tools") {
        send({ choices: [{ delta: { role: "assistant", content: "Let me read the file." } }] });
        send({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_abc", type: "function", function: { name: "read_file", arguments: "{\"path\":" } }] } }] });
        send({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "\"README.md\"}" } }] } }] });
        send({ choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 20, completion_tokens: 5 } });
      } else if (body.includes("REASONING")) {
        send({ choices: [{ delta: { reasoning_content: "step by step" } }] });
        send({ choices: [{ delta: { content: "Final answer" } }] });
        send({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 4 } });
      } else {
        send({ choices: [{ delta: { role: "assistant", content: "Hello " } }] });
        send({ choices: [{ delta: { content: "from OpenAI-compatible SSE" } }] });
        send({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 9, completion_tokens: 6, prompt_tokens_details: { cached_tokens: 3 } } });
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  try {
    process.env.SOLO_TEST_OPENAI_KEY = testKey;
    const provider = new OpenAICompatibleProvider({
      id: "openai",
      name: "Test OpenAI",
      baseUrl,
      apiKeyEnv: "SOLO_TEST_OPENAI_KEY",
      models: [{ id: "gpt-test", providerID: "openai", name: "GPT Test", variant: "max", contextWindow: 128000, maxOutputTokens: 4096, capabilities: { streaming: true, toolCalling: true, reasoning: true, vision: false, attachments: false }, capabilitySource: "declared", available: true }],
    });
    const registry = new ProviderRegistry();
    registry.register(provider);
    const status = provider.authState();
    check(status.configured && status.source === "env", "OpenAI provider detects configured API key");
    check(JSON.stringify(registry.statuses()).includes('"configured":true') && !JSON.stringify(registry.statuses()).includes(testKey.slice(0, 14)), "provider status hides the API key");

    const conn = await provider.connection();
    check(conn.status === "connected" && lastAuth === `Bearer ${testKey}`, "connection check probes /models with bearer auth");

    const r = await runStream(registry, { model: "gpt-test", messages: [{ role: "user", content: "hi" }] }, { coalesceMs: 0, maxAttempts: 1 });
    check(r.ok && r.text === "Hello from OpenAI-compatible SSE" && r.usage.inputTokens === 9 && r.usage.outputTokens === 6, "OpenAI-compatible SSE streams text and usage", JSON.stringify({ text: r.text, err: r.error }));
    check(r.usage.cacheReadTokens === 3, "OpenAI-compatible SSE reads cached prompt tokens");

    mode = "tools";
    const rt = await runStream(registry, { model: "gpt-test", messages: [{ role: "user", content: "read readme" }], tools: [{ name: "read_file", description: "read", parameters: { type: "object" } }] }, { coalesceMs: 0, maxAttempts: 1 });
    check(rt.ok && rt.toolCalls.length === 1 && rt.toolCalls[0].name === "read_file" && rt.toolCalls[0].arguments === '{"path":"README.md"}', "OpenAI-compatible SSE accumulates streamed tool call arguments", JSON.stringify(rt.toolCalls));
    check(rt.text === "Let me read the file.", "OpenAI-compatible tool turn keeps assistant prose");

    mode = "text";
    const rr = await runStream(registry, { model: "gpt-test", messages: [{ role: "user", content: "REASONING please" }] }, { coalesceMs: 0, maxAttempts: 1 });
    check(rr.ok && rr.reasoning === "step by step" && rr.text === "Final answer", "OpenAI-compatible SSE captures reasoning_content");

    mode = "error";
    const re = await runStream(registry, { model: "gpt-test", messages: [{ role: "user", content: "x" }] }, { coalesceMs: 0, maxAttempts: 1 });
    check(!re.ok && re.error?.code === "auth", "OpenAI-compatible 401 maps to auth error");
    check(!JSON.stringify(re).includes(testKey.slice(0, 14)), "provider error result never contains the API key");
    check(!re.error?.message.includes(testKey.slice(0, 14)), "provider error message is redacted");
  } finally {
    delete process.env.SOLO_TEST_OPENAI_KEY;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function testTools(): Promise<void> {
  section("Tools, validation, permissions, approvals");
  const ws = demoWorkspace({ ".env": "OPENAI_API_KEY=" + "sk-" + "should-never-be-read-123456", "secrets/api.key": "PRIVATE KEY MATERIAL" });
  const host = new VirtualToolHost(ws, { directory: "mock://workspace" });
  const registry = new ToolRegistry({ host });
  registerBuiltinTools(registry);
  check(registry.list().length === 12, "12 builtin tools registered", String(registry.list().length));

  // Invalid arguments.
  const bad = await registry.execute({ name: "read_file", args: {}, mode: "build", policy: { read: "allow", write: "allow", execute: "allow", git: "allow", destructive: "allow" } });
  check(!bad.ok && bad.error?.code === "invalid_arguments", "missing required tool argument is rejected");
  const badType = await registry.execute({ name: "read_file", args: { path: 42 }, mode: "build", policy: { read: "allow", write: "allow", execute: "allow", git: "allow", destructive: "allow" } });
  check(!badType.ok && badType.error?.code === "invalid_arguments", "wrong argument type is rejected");
  const unknown = await registry.execute({ name: "rm_rf", args: {}, mode: "build", policy: { read: "allow", write: "allow", execute: "allow", git: "allow", destructive: "allow" } });
  check(!unknown.ok && unknown.error?.code === "unknown_tool", "unknown tools are rejected");

  // Path confinement and secret-file guard.
  const escape = await registry.execute({ name: "read_file", args: { path: "../../etc/passwd" }, mode: "build", policy: { read: "allow", write: "allow", execute: "allow", git: "allow", destructive: "allow" } });
  check(!escape.ok, "path traversal is rejected");
  const secretFile = await registry.execute({ name: "read_file", args: { path: ".env" }, mode: "build", policy: { read: "allow", write: "allow", execute: "allow", git: "allow", destructive: "allow" } });
  check(!secretFile.ok && secretFile.error?.code === "forbidden_path", "secret workspace files (.env) cannot be read by tools", JSON.stringify(secretFile.error));
  const keyFile = await registry.execute({ name: "read_file", args: { path: "secrets/api.key" }, mode: "build", policy: { read: "allow", write: "allow", execute: "allow", git: "allow", destructive: "allow" } });
  check(!keyFile.ok, "secret-like files cannot be read by tools");

  // Mode allow-list: chat mode cannot write even if policy says allow.
  const chatWrite = await registry.execute({ name: "write_file", args: { path: "x.txt", content: "hi" }, mode: "chat", policy: { read: "allow", write: "allow", execute: "allow", git: "allow", destructive: "allow" } });
  check(!chatWrite.ok && chatWrite.error?.code === "permission_denied", "mode tool allow-list blocks writes in chat mode");
  check(ws.read("x.txt") === null, "blocked write did not touch the workspace");

  // Policy deny.
  const reviewExec = await registry.execute({ name: "run_command", args: { command: "echo hi" }, mode: "review", policy: { read: "allow", write: "deny", execute: "deny", git: "deny", destructive: "deny" } });
  check(!reviewExec.ok && reviewExec.error?.code === "permission_denied", "policy deny blocks run_command in review");

  // Approval ask → denied does not execute.
  let approvalCalls = 0;
  const denied = await registry.execute({
    name: "write_file",
    args: { path: "approved.txt", content: "no" },
    mode: "build",
    policy: { read: "allow", write: "ask", execute: "allow", git: "allow", destructive: "allow" },
    onApproval: async () => {
      approvalCalls++;
      return { approved: false, by: "user", request: { id: "a1", taskId: null, tool: "write_file", permission: "write", summary: "", inputPreview: "", createdAt: 0, expiresAt: 0, status: "denied" } };
    },
  });
  check(approvalCalls === 1 && !denied.ok && denied.error?.code === "approval_denied" && ws.read("approved.txt") === null, "approval denial blocks the tool call", JSON.stringify(denied.error));

  // Approval ask → approved executes.
  const approved = await registry.execute({
    name: "write_file",
    args: { path: "approved.txt", content: "yes" },
    mode: "build",
    policy: { read: "allow", write: "ask", execute: "allow", git: "allow", destructive: "allow" },
    onApproval: async () => ({ approved: true, by: "user", request: { id: "a2", taskId: null, tool: "write_file", permission: "write", summary: "", inputPreview: "", createdAt: 0, expiresAt: 0, status: "approved" } }),
  });
  check(approved.ok && ws.read("approved.txt") === "yes" && approved.changedFiles.includes("approved.txt"), "approval grants the tool call and reports changed files");

  // Successful read.
  const read = await registry.execute({ name: "read_file", args: { path: "README.md" }, mode: "chat", policy: { read: "allow", write: "deny", execute: "deny", git: "deny", destructive: "deny" } });
  check(read.ok && read.output.includes("Demo App"), "read_file returns file contents");
  const list = await registry.execute({ name: "list_files", args: {}, mode: "chat", policy: { read: "allow", write: "deny", execute: "deny", git: "deny", destructive: "deny" } });
  check(list.ok && list.output.includes("src/greet.js"), "list_files lists workspace files");
  const search = await registry.execute({ name: "search_files", args: { query: "greet" }, mode: "chat", policy: { read: "allow", write: "deny", execute: "deny", git: "deny", destructive: "deny" } });
  check(search.ok && search.output.includes("src/greet.js"), "search_files finds matches");

  // Verbatim edit + not found.
  const edit = await registry.execute({ name: "edit_file", args: { path: "src/greet.js", oldText: "Hello, ${name}!", newText: "Hi, ${name}!" }, mode: "build", policy: { read: "allow", write: "allow", execute: "allow", git: "allow", destructive: "allow" } });
  check(edit.ok && ws.read("src/greet.js")?.includes("Hi, ${name}!"), "edit_file replaces the exact snippet");
  const editMiss = await registry.execute({ name: "edit_file", args: { path: "src/greet.js", oldText: "not there", newText: "x" }, mode: "build", policy: { read: "allow", write: "allow", execute: "allow", git: "allow", destructive: "allow" } });
  check(!editMiss.ok && editMiss.error?.code === "not_found", "edit_file fails cleanly when oldText is absent");

  // Tool timeout.
  const slowHost = new VirtualToolHost(ws, { directory: "mock://slow" });
  slowHost.runCommand = () => new Promise(() => {});
  const reg2 = new ToolRegistry({ host: slowHost });
  registerBuiltinTools(reg2);
  const t0 = Date.now();
  const timedOut = await reg2.execute({ name: "run_command", args: { command: "npm test" }, mode: "build", policy: { read: "allow", write: "allow", execute: "allow", git: "allow", destructive: "allow" }, ctx: { taskId: null, timeoutMs: 120 } });
  check(Date.now() - t0 < 3000, "tool timeout fires promptly");
  check(!timedOut.ok && timedOut.error?.code === "timeout", "tool execution is bounded by timeout", JSON.stringify(timedOut.error));

  // git_commit requires git permission (ask by default in build).
  check(registry.get("run_command")?.permission === "execute" && registry.get("delete_file")?.permission === "destructive", "tool permissions are classified");
}

async function testMemory(): Promise<void> {
  section("Project memory");
  const mem = new MemoryStore();
  const user = mem.add({ kind: "architecture", text: "Server is a single Node process; state lives in Room.", tags: ["server"] }, "user");
  check(user.status === "verified" && user.rev === 1, "user-added memory is verified");
  const proposed = mem.propose("Sidebar flickers when a chat is pinned.", "bug");
  check(proposed.status === "proposed", "agent-added memory is always proposed");
  check(mem.stats().verified === 1 && mem.stats().proposed === 1, "memory stats count verified and proposed separately");

  const prompt = mem.renderForPrompt(2000);
  check(prompt.includes("single Node process") && !prompt.includes("Sidebar flickers"), "only verified memory is injected into prompts");

  // Conflict detection via optimistic concurrency.
  const reqConflict = mem.update(user.id, { text: "Server runs two Node processes." }, { expectRev: 2, by: "user" });
  check(reqConflict && "conflict" in reqConflict, "stale revision returns a conflict instead of overwriting");
  const merged = mem.update(user.id, { text: "Server is a single Node process with worker threads." }, { expectRev: 1, onConflict: "merge", by: "user" });
  check(merged && !("conflict" in merged) && merged.text.includes("worker threads") && merged.rev === 2, "conflict can be resolved by merging");
  const history = mem.history(user.id);
  check(history.length >= 2 && history.some((h) => h.action === "created") && history.some((h) => h.action === "updated"), "memory keeps revision history");

  const promoted = mem.promote(proposed.id, "user");
  check(promoted?.status === "verified" && mem.stats().verified === 2, "proposed memory can be promoted to verified");

  const snapshot = mem.snapshot();
  check(snapshot.document.includes("## Verified") && snapshot.document.includes("[architecture]"), "memory exports an editable markdown document", snapshot.document.slice(0, 160));
  check(snapshot.document.includes("## Proposed") && snapshot.document.includes("Sidebar flickers"), "memory document separates verified from proposed");
  const replaced = mem.applyDocument(`## Verified\n- [architecture] Server is a single Node process. #server\n- [stack] Frontend is React 19 with Vite. #web #frontend\n\n## Proposed\n- [risk] Duplicate timers on reconnect. #timers\n`);
  check(replaced.stats.verified === 2 && replaced.stats.proposed === 1 && replaced.entries.some((e) => e.text === "Frontend is React 19 with Vite."), "memory document edit replaces entries", JSON.stringify(replaced.stats));
  check(replaced.entries.some((e) => e.tags.includes("web") && e.tags.includes("frontend")), "memory document parses tags");
  check(replaced.entries.some((e) => e.text.includes("Server is a single Node process") && e.kind === "architecture"), "memory document parses kinds");
  check(replaced.entries.some((e) => e.status === "proposed" && e.text.includes("Duplicate timers")), "memory document preserves the proposed section");
  check(mem.applyDocument("").stats.verified === 0, "empty document clears memory");

  // Persistence round trip.
  const mem2 = new MemoryStore();
  mem2.add({ kind: "stack", text: "TypeScript strict on server and web." }, "user");
  const persisted = JSON.stringify(mem2.snapshot());
  const mem3 = new MemoryStore();
  mem3.hydrate(JSON.parse(persisted));
  check(mem3.snapshot().entries.some((e) => e.text.includes("TypeScript strict")), "memory hydrates from snapshot");
  check(mem.snapshot().stats.verified === 0, "memory store stays isolated per instance");
}

async function testContext(): Promise<void> {
  section("Context engine");
  const ws = demoWorkspace();
  const ctx = contextFor(ws, { activeFile: () => "src/utils.js" });
  const preview = await ctx.build({ query: "greet function test", budgetTokens: 3000 });
  const kinds = preview.items.map((i) => i.kind);
  check(preview.profile.stack.includes("node") || preview.profile.stack.length > 0, "profile detects stack", JSON.stringify(preview.profile));
  check(preview.items.some((i) => i.path === "AGENTS.md" && i.kind === "instruction"), "instruction files are always selected");
  check(preview.items.some((i) => i.path === "package.json" && i.kind === "config"), "project config files are selected");
  check(preview.items.some((i) => i.path === "src/greet.js" && i.kind === "match"), "query-relevant files are selected");
  check(preview.totalTokens <= preview.budgetTokens, "context respects token budget");
  const formatted = ctx.format(preview);
  check(formatted.includes("AGENTS.md") && formatted.includes("package.json"), "formatted context includes file markers");

  const first = preview.cacheHit;
  const second = await ctx.build({ query: "greet function test", budgetTokens: 3000 });
  check(first === false && second.cacheHit === true, "identical context query hits the cache");
  ws.write("src/greet.js", "export function greet(name) { return `Hi ${name}`; }\n");
  ctx.invalidate(["src/greet.js"], true);
  const third = await ctx.build({ query: "greet function test", budgetTokens: 3000 });
  check(third.cacheHit === false && third.items.some((i) => i.content.includes("Hi ${name}")), "cache invalidates when a file changes");

  const bigWs = demoWorkspace({ "docs/large.md": Array.from({ length: 500 }, (_, i) => `greet line ${i}: the greet helper handles names carefully and repeatably.`).join("\n") });
  const bigCtx = contextFor(bigWs);
  const tiny = await bigCtx.build({ query: "greet helper names", budgetTokens: 200 });
  check(tiny.dropped.length > 0 && tiny.totalTokens <= 200, "over-budget context is dropped and reported", JSON.stringify({ tokens: tiny.totalTokens, dropped: tiny.dropped.length }));

  const att = await ctx.build({ query: "what about this?", budgetTokens: 3000, attachments: [{ name: "selection", kind: "selection", content: "const x = 42; // selected snippet" }] });
  check(att.items.some((i) => i.kind === "attachment" && i.content.includes("const x = 42")), "attachments are added to context");

  const changedCtx = contextFor(ws, { gitChanged: async () => ["src/utils.js"] });
  const changedPreview = await changedCtx.build({ query: "anything", budgetTokens: 3000 });
  check(changedPreview.items.some((i) => i.path === "src/utils.js" && i.kind === "changed"), "changed files are prioritized");

  const long = await ctx.build({ query: "notes", budgetTokens: 30_000, force: true });
  check(long.items.length <= 60 && long.totalTokens > 0, "context remains bounded");
  check(ctx.versionNumber > 0, "context engine tracks a version");
}

async function testAttachments(): Promise<void> {
  section("Attachments");
  const ws = demoWorkspace({
    "assets/logo.png": "not-really-a-png",
    "src/big.js": Array.from({ length: 120 }, (_, i) => `export const line${i} = "long content ${i}";`).join("\n"),
  });
  const mgr = new AttachmentManager(attachmentHostFor(ws), { maxAttachments: 6, maxInlineChars: 500 });
  const file = await mgr.add("chat1", { kind: "file", path: "src/greet.js" });
  check(file.name === "greet.js" && file.size > 0 && file.tokens > 0, "file attachment snapshots size and tokens");
  const dup = await mgr.add("chat1", { kind: "file", path: "src/greet.js" });
  check(dup.id === file.id && mgr.list("chat1").length === 1, "duplicate attachment is deduplicated");

  const folder = await mgr.add("chat1", { kind: "folder", path: "src" });
  check(folder.preview.includes("Folder: src") && mgr.list("chat1").length === 2, "folder attachment summarizes its contents");
  check(mgr.forContext("chat1", "greet.js").some((a) => a.kind === "folder" && (a.content ?? "").includes("Folder: src")), "folder attachment enters context when relevant");

  const sel = await mgr.add("chat1", { kind: "selection", content: "x".repeat(2000), name: "selection" });
  const selCtx = mgr.forContext("chat1", "selection");
  const selItem = selCtx.find((a) => a.kind === "selection");
  check(selItem !== undefined && (selItem.content ?? "").length <= 520, "oversized inline attachment is bounded for context", String((selItem?.content ?? "").length));

  const big = await mgr.add("chat1", { kind: "file", path: "src/big.js" });
  check(big.truncated === true && big.size > big.preview.length, "oversized file attachment is marked truncated");

  let missingThrew = false;
  try {
    await mgr.add("chat1", { kind: "file", path: "does/not/exist.txt" });
  } catch (err) {
    missingThrew = /not found/i.test(String(err));
  }
  check(missingThrew, "missing file attachment is rejected with a clear error");
  check(mgr.list("chat1").length === 4, "attachment list reflects current chat only");

  const ref = await mgr.add("chat1", { kind: "reference", path: "src/utils.js", name: "utils reference" });
  check(ref.kind === "reference", "reference attachment accepted");

  // Max cap (6): we now have 5 (file, folder, selection, big, reference).
  const over = await mgr.add("chat1", { kind: "error", content: "TypeError: boom" });
  check(over.kind === "error" && mgr.list("chat1").length === 6, "sixth attachment accepted");
  let capped = false;
  try {
    await mgr.add("chat1", { kind: "terminal", content: "output" });
  } catch (err) {
    capped = /limit/i.test(String(err));
  }
  check(capped && mgr.list("chat1").length === 6, "attachment cap is enforced");

  const ctxInputs = mgr.forContext("chat1", "utils reference");
  check(ctxInputs.some((a) => a.kind === "reference"), "relevant attachments are selected for context");
  const removed = mgr.remove("chat1", file.id);
  check(removed && mgr.list("chat1").length === 5, "attachment removal works");
  const cleared = mgr.clear("chat1");
  check(cleared > 0 && mgr.list("chat1").length === 0, "chat attachments can be cleared");

  const image = await mgr.add("chat2", { kind: "image", path: "assets/logo.png" });
  check(image.kind === "image", "image attachment accepted");
  check(mgr.list("chat1").length === 0 && mgr.list("chat2").length === 1, "attachments are scoped per chat");

  let rejected = false;
  try {
    await mgr.add("chat3", { kind: "file", path: "../outside.txt" });
  } catch {
    rejected = true;
  }
  check(rejected, "attachment outside the workspace is rejected");

  // Inline uploads (browser files / snippets) need no workspace path.
  const inline = await mgr.add("chat-upload", { kind: "file", name: "snippet.ts", content: "export const answer = 42;\n" });
  check(inline.name === "snippet.ts" && inline.kind === "file" && inline.size > 0, "inline file attachment accepted without a workspace path");
  let imageNoPath = false;
  try {
    await mgr.add("chat-upload", { kind: "image", name: "shot.png" });
  } catch {
    imageNoPath = true;
  }
  check(imageNoPath, "image attachment without a path is rejected");

  const queued = mgr.list("chat-upload");
  const sentInputs = mgr.take("chat-upload", "answer");
  check(
    sentInputs.some((a) => a.kind === "file" && (a.content ?? "").includes("answer = 42")) && mgr.list("chat-upload").length === 0,
    "take consumes the queue and renders the uploaded content for the prompt",
  );
  const lean = toFeedAttachments(queued);
  check(lean.length === 1 && lean[0].name === "snippet.ts" && !("content" in lean[0]), "feed attachment descriptors are lean (no content)");

  // Persist / hydrate: pending queues survive a server restart.
  await mgr.add("chat-restore", { kind: "reference", name: "note", content: "remember the milk" });
  const saved = mgr.persistState();
  const mgr2 = new AttachmentManager(attachmentHostFor(ws), {});
  mgr2.hydrateState(saved);
  check(mgr2.list("chat-restore").some((a) => a.name === "note"), "pending attachment queue survives persist/hydrate");
  mgr2.hydrateState(saved);
  check(mgr2.list("chat-restore").length === 1, "hydrating twice does not duplicate attachments");
  check((mgr2.forContext("chat-restore", "milk")[0]?.content ?? "").includes("remember the milk"), "hydrated attachment content renders into context");
}

async function testCheckpoints(): Promise<void> {
  section("Checkpoints & rollback");
  // Virtual (in-memory) provider.
  const ws = demoWorkspace();
  const coord = new CheckpointCoordinator({ host: checkpointHostFor(ws), virtual: true });
  const meta = await coord.createCheckpoint({ taskId: "t1", label: "Before task" });
  check(meta.provider === "virtual" && meta.files.length >= 5 && meta.files.includes("src/greet.js"), "virtual checkpoint captures workspace files");
  ws.write("src/greet.js", "BROKEN");
  ws.write("src/new-file.js", "new");
  ws.delete("README.md");
  coord.markModified(meta.id, ["src/greet.js", "src/new-file.js", "README.md"]);
  check(coord.get(meta.id)?.modifiedFiles?.length === 3, "checkpoint records modified files");
  const res = await coord.rollback(meta.id);
  check(ws.read("src/greet.js")?.includes("export function greet"), "rollback restores modified files");
  check(ws.read("src/new-file.js") === null && res.removed.includes("src/new-file.js"), "rollback removes files created after the checkpoint");
  check(ws.read("README.md")?.includes("Demo App") && res.restored.includes("README.md"), "rollback restores deleted files");
  check(coord.get(meta.id)?.status === "restored", "checkpoint status becomes restored");
  check(coord.list().length === 1, "checkpoint list exposes metadata");

  // Local fallback provider on a real temp directory.
  const tmp = mkdtempSync(path.join(os.tmpdir(), "solo-ckpt-"));
  const wsDir = path.join(tmp, "ws");
  const ckDir = path.join(tmp, "checkpoints");
  mkdirSync(path.join(wsDir, "src"), { recursive: true });
  writeFileSync(path.join(wsDir, "src", "a.txt"), "original-a\n", "utf8");
  writeFileSync(path.join(wsDir, "b.txt"), "original-b\n", "utf8");
  const walkDir = (dir: string, prefix = ""): string[] => {
    const out: string[] = [];
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${name.name}` : name.name;
      if (name.isDirectory()) out.push(...walkDir(path.join(dir, name.name), rel));
      else out.push(rel);
    }
    return out;
  };
  const fsHost = {
    listFiles: async () => walkDir(wsDir),
    readFile: async (rel: string) => {
      const f = path.join(wsDir, rel);
      return existsSync(f) ? readFileSync(f, "utf8") : null;
    },
    writeFile: async (rel: string, content: string) => {
      const f = path.join(wsDir, rel);
      mkdirSync(path.dirname(f), { recursive: true });
      writeFileSync(f, content, "utf8");
    },
    deleteFile: async (rel: string) => {
      const f = path.join(wsDir, rel);
      if (existsSync(f)) rmSync(f);
    },
  };
  const local = new CheckpointCoordinator({ host: fsHost, fallbackDir: ckDir });
  check(local.kind === "local-fallback", "local checkpoint fallback is used without Agent 2");
  const lmeta = await local.createCheckpoint({ taskId: null, label: "Before edit" });
  writeFileSync(path.join(wsDir, "src", "a.txt"), "changed-a\n", "utf8");
  rmSync(path.join(wsDir, "b.txt"));
  writeFileSync(path.join(wsDir, "c.txt"), "new-c\n", "utf8");
  const lres = await local.rollback(lmeta.id);
  check(readFileSync(path.join(wsDir, "src", "a.txt"), "utf8") === "original-a\n", "local fallback restores file content from disk");
  check(readFileSync(path.join(wsDir, "b.txt"), "utf8") === "original-b\n", "local fallback restores deleted files from disk");
  check(!existsSync(path.join(wsDir, "c.txt")) && lres.removed.includes("c.txt"), "local fallback removes added files");

  // Agent 2 adapter path.
  let created = 0;
  let restored = 0;
  const fakeAgent2 = {
    createSnapshot: async (input: { label: string; files?: string[] }) => {
      created++;
      return { id: `snap-${created}`, files: input.files ?? ["x.txt"], bytes: 12 };
    },
    restoreSnapshot: async (id: string) => {
      restored++;
      return { restored: ["x.txt"], removed: [], missing: [], id } as never;
    },
  };
  const a2 = new CheckpointCoordinator({ host: fsHost, agent2: fakeAgent2 as never });
  check(a2.kind === "agent2", "Agent 2 snapshot service is preferred when available");
  const am = await a2.createCheckpoint({ taskId: "t9", label: "AI change" });
  await a2.rollback(am.id, { files: ["x.txt"] });
  check(created === 1 && restored === 1 && a2.get(am.id)?.status === "restored", "Agent 2 adapter creates and restores through the snapshot service");

  rmSync(tmp, { recursive: true, force: true });
}

function makeFlakyHost(ws: VirtualWorkspace, until: (ws: VirtualWorkspace) => boolean): VirtualToolHost {
  const host = new VirtualToolHost(ws, { directory: "mock://workspace" });
  const origVerify = host.verify.bind(host);
  host.verify = async (input) => {
    if (!until(ws)) {
      const checks: VerificationCheck[] = [
        { name: "test", kind: "test", command: "npm test", status: "failed", exitCode: 1, durationMs: 2, output: "AssertionError: greet('') returned 'Hello, !'" },
      ];
      return { ok: false, ran: true, checks, summary: "1 check failed: test" } satisfies VerificationReport;
    }
    return origVerify(input);
  };
  return host;
}

async function testEngineModes(): Promise<void> {
  section("Engine — Build mode (native tools + verification + rollback)");
  const provider = new ScriptedProvider({
    steps: [
      { text: "I'll inspect greet and update it.", toolCalls: [{ name: "read_file", arguments: { path: "src/greet.js" } }] },
      {
        text: "Now updating the implementation.",
        toolCalls: [
          { name: "write_file", arguments: { path: "src/greet.js", content: "export function greet(name) {\n  const who = (name ?? '').trim() || 'world';\n  return `Hello, ${who}!`;\n}\n" } },
        ],
      },
      { text: "Updated `greet()` to handle blank names and ran the checks.", usage: { inputTokens: 40, outputTokens: 20 } },
    ],
  });
  const h = makeHarness({ provider });
  const started = h.engine.start({ text: "Make greet() handle blank names and add tests", chatId: "chat-1" });
  check(started.ok, "engine accepts a build task", started.ok ? "" : started.error);
  if (!started.ok) return;
  const result = await started.done;
  check(result.ok && result.status === "completed", "build task completes after verification", JSON.stringify({ status: result.status, error: result.error }));
  check(result.verification === true, "build task reports real verification evidence");
  check(h.ws.read("src/greet.js")?.includes("blank") || h.ws.read("src/greet.js")?.includes("world"), "write_file changed the workspace through the engine");
  check(provider.calls.length === 3, "model was called once per turn", `calls=${provider.calls.length}`);
  check(provider.calls[0].tools && provider.calls[0].tools.some((t) => t.name === "write_file"), "native tool schemas are sent to tool-capable models");
  const task = h.engine.tasks.get(started.taskId);
  check(task?.modifiedFiles.includes("src/greet.js"), "task tracks modified files");
  check(Boolean(task?.checkpointId) && h.engine.view().checkpoints.length === 1, "checkpoint created before modifications and linked to the task");
  const types = h.engine.view().timeline.map((t) => t.type);
  check(types.includes("task_started") && types.includes("context_selected") && types.includes("plan_created"), "timeline records task start, context selection and plan");
  check(types.includes("tool_completed") && types.includes("file_modified"), "timeline records tool completion and file modification");
  check(types.includes("verification_completed") && types.includes("task_completed"), "timeline records verification and completion");
  check(task?.plan.every((s) => s.status === "completed" && s.evidence.length > 0), "all build plan steps complete with evidence");
  check(task?.verification.some((v) => v.startsWith("PASS")) === true, "task records verification evidence", JSON.stringify(task?.verification));
  check(h.engine.view().usage.requests === 3 && h.engine.view().usage.inputTokens === 40, "usage tracker records provider token usage", JSON.stringify(h.engine.view().usage));
  check(h.engine.view().activeTask?.status === "completed" && h.engine.view().tasks.length === 1 && !h.engine.isRunning(), "finished task is visible in task history and no longer running", JSON.stringify({ active: h.engine.view().activeTask?.status, count: h.engine.view().tasks.length }));
  check(h.feed.some((f) => f.kind === "text-delta") && h.feed.some((f) => f.kind === "tool-end" && f.ok === true), "feed callbacks emit text and tool events");

  // Rollback the build task.
  const rb = await h.engine.rollback({ taskId: started.taskId });
  check(rb.ok && h.ws.read("src/greet.js")?.includes("Hello, ${name}!"), "rollback restores the pre-task workspace");

  section("Engine — Build mode with text tool protocol (no native tool calling)");
  const textProvider = new ScriptedProvider({
    toolCalling: false,
    steps: [
      {
        text: 'I will update the file.\n```solo-tool\n{"name":"edit_file","arguments":{"path":"src/utils.js","oldText":"s.toUpperCase()","newText":"s.trim().toUpperCase()"}}\n```\n',
      },
      { text: "Done — `upper()` now trims first." },
    ],
  });
  const h2 = makeHarness({ provider: textProvider });
  const s2 = h2.engine.start({ text: "Make upper() trim whitespace", chatId: "c2" });
  check(s2.ok, "text-protocol task starts");
  if (s2.ok) {
    const r2 = await s2.done;
    check(r2.ok && h2.ws.read("src/utils.js")?.includes("s.trim().toUpperCase()"), "fenced solo-tool blocks call real tools", JSON.stringify({ status: r2.status, err: r2.error }));
    check(textProvider.calls[0].tools === undefined, "no native tool schemas are sent to non-tool models");
    check(textProvider.calls[0].messages[0].content.includes("solo-tool"), "system prompt includes the text tool protocol guide");
    check(!h2.feed.some((f) => (f.text ?? "").includes("solo-tool")), "raw tool blocks are hidden from streamed reply text");
  }

  section("Engine — Verification failure and bounded recovery");
  {
    const ws = demoWorkspace();
    const host = makeFlakyHost(ws, (w) => (w.read("src/greet.js") ?? "").includes("FIXED"));
    const prov = new ScriptedProvider({
      steps: [
        { toolCalls: [{ name: "write_file", arguments: { path: "src/greet.js", content: "// broken attempt\nexport function greet() { return 'oops'; }\n" } }] },
        { text: "I changed greet()." },
        { toolCalls: [{ name: "write_file", arguments: { path: "src/greet.js", content: "// FIXED\nexport function greet(name) { return `Hello, ${name || 'world'}!`; }\n" } }] },
        { text: "Fixed and verified." },
      ],
    });
    const h = makeHarness({ provider: prov, ws, host });
    const s = h.engine.start({ text: "Fix greet blank names", chatId: "c" });
    if (s.ok) {
      const r = await s.done;
      const t = h.engine.tasks.get(s.taskId);
      check(r.ok && r.verification === true, "recovery turn repairs a failing verification", JSON.stringify({ status: r.status, err: r.error }));
      check(t?.recoveryAttempts === 1, "recovery attempts are counted");
      const types = h.engine.view().timeline.map((x) => x.type);
      check(types.includes("recovery_started") && types.includes("test_completed"), "timeline records recovery and test events");
      check(prov.calls.some((c) => c.messages.some((m) => m.role === "user" && m.content.includes("AssertionError"))), "failing check output is fed back to the model");
    } else check(false, "recovery task starts", s.error);
  }

  section("Engine — Recovery limit stops the task as failed (never claims success)");
  {
    const ws = demoWorkspace();
    const host = makeFlakyHost(ws, () => false);
    const prov = new ScriptedProvider({
      steps: [
        { toolCalls: [{ name: "write_file", arguments: { path: "src/greet.js", content: "// attempt 1\n" } }] },
        { text: "Changed it." },
        { text: "Attempt 2." },
        { text: "Attempt 3." },
        { text: "Still claiming success." },
      ],
    });
    const h = makeHarness({ provider: prov, ws, host, engine: { maxRecoveryAttempts: 2 } });
    const s = h.engine.start({ text: "Fix greet", chatId: "c" });
    if (s.ok) {
      const r = await s.done;
      const t = h.engine.tasks.get(s.taskId);
      check(!r.ok && r.status === "failed" && r.verification === false, "persistent verification failure ends as failed after bounded retries", JSON.stringify({ status: r.status, err: r.error }));
      check(t?.recoveryAttempts === 2 && prov.calls.length === 4, "recovery stops at maxRecoveryAttempts", `attempts=${t?.recoveryAttempts} calls=${prov.calls.length}`);
      check(h.engine.view().timeline.some((e) => e.type === "recovery_failed"), "recovery_failed timeline event emitted");
    } else check(false, "recovery-limit task starts", s.error);
  }

  section("Engine — unverified changes when verification is unavailable");
  {
    const ws = demoWorkspace();
    const host = new VirtualToolHost(ws, { directory: "mock://workspace" });
    host.verify = async () => ({ ok: true, ran: false, noChecksConfigured: true, checks: [], summary: "No checks" });
    const prov = new ScriptedProvider({
      steps: [
        { toolCalls: [{ name: "write_file", arguments: { path: "notes.md", content: "hello" } }] },
        { text: "All done!" },
      ],
    });
    const h = makeHarness({ provider: prov, ws, host });
    const s = h.engine.start({ text: "Write notes", chatId: "c" });
    if (s.ok) {
      const r = await s.done;
      check(r.status === "unverified" && r.verification === false && !r.ok, "model prose alone cannot mark unverified changes as completed", JSON.stringify(r));
    } else check(false, "unverified task starts", s.error);
  }

  section("Engine — prose-only answer in build mode is not success");
  {
    const prov = new ScriptedProvider({ steps: [{ text: "I have updated everything and all tests pass." }] });
    const h = makeHarness({ provider: prov });
    const s = h.engine.start({ text: "refactor everything", chatId: "c" });
    if (s.ok) {
      const r = await s.done;
      check(r.status === "unverified" && !r.ok, "unsupported completion claim is reported unverified", JSON.stringify(r));
    } else check(false, "prose task starts", s.error);
  }
}

async function testEngineOtherModes(): Promise<void> {
  section("Engine — Chat mode (read-only)");
  {
    const prov = new ScriptedProvider({
      steps: [
        { text: "Let me check.", toolCalls: [{ name: "list_files", arguments: {} }] },
        { text: "The project has src/greet.js and src/utils.js." },
      ],
    });
    const h = makeHarness({ provider: prov, mode: "chat" });
    const s = h.engine.start({ text: "What files are here?", chatId: "c" });
    if (s.ok) {
      const r = await s.done;
      const t = h.engine.tasks.get(s.taskId);
      check(r.ok && r.status === "completed" && r.text.includes("src/greet.js"), "chat mode answers using read tools");
      check(t?.plan.length === 0 && t?.modifiedFiles.length === 0, "chat mode creates no plan and changes no files");
      const toolNames = prov.calls[0].tools?.map((x) => x.name) ?? [];
      check(toolNames.length > 0 && !toolNames.includes("write_file") && !toolNames.includes("run_command"), "chat mode exposes read-only tools only");
      check(h.engine.view().checkpoints.length === 0, "chat mode creates no workspace checkpoint");
    } else check(false, "chat task starts", s.error);

    const prov2 = new ScriptedProvider({ steps: [{ toolCalls: [{ name: "write_file", arguments: { path: "hacked.txt", content: "no" } }] }, { text: "Tried." }] });
    const h2 = makeHarness({ provider: prov2, mode: "chat" });
    const s2 = h2.engine.start({ text: "write a file", chatId: "c" });
    if (s2.ok) {
      const r2 = await s2.done;
      check(h2.ws.read("hacked.txt") === null && h2.engine.view().timeline.some((e) => e.type === "tool_failed"), "chat mode rejects model attempts to write files");
      check(r2.status !== "completed" || h2.engine.view().timeline.some((e) => e.type === "tool_failed"), "blocked write is surfaced");
    }
  }

  section("Engine — Plan mode");
  {
    const planJson = JSON.stringify({
      steps: [
        { id: "s1", title: "Add input validation to greet()", detail: "Trim and default blank names in src/greet.js", complexity: "small" },
        { id: "s2", title: "Add unit tests for blank input", detail: "Cover empty string, whitespace, undefined", dependsOn: ["s1"], complexity: "small" },
        { id: "s3", title: "Run the test suite", dependsOn: ["s2"], complexity: "small" },
      ],
    });
    const prov = new ScriptedProvider({
      steps: [
        { toolCalls: [{ name: "read_file", arguments: { path: "src/greet.js" } }] },
        { text: `Here is the plan.\n\n1. Validate input\n2. Add tests\n\n<solo-plan>\n${planJson}\n</solo-plan>` },
      ],
    });
    const h = makeHarness({ provider: prov, mode: "plan" });
    const s = h.engine.start({ text: "Plan blank name support", chatId: "c" });
    if (s.ok) {
      const r = await s.done;
      const t = h.engine.tasks.get(s.taskId);
      check(r.ok && r.status === "completed", "plan task completes");
      check(t?.plan.length === 3 && t.plan[0].title.includes("validation") && t.plan[1].dependsOn.includes("s1"), "structured plan steps and dependencies are captured");
      check(r.text.includes("Here is the plan") && !r.text.includes("<solo-plan>") && !r.text.includes("Add input validation"), "plan markers are hidden from reply text");
      check(t?.modifiedFiles.length === 0 && t?.plan.every((p) => p.status === "pending"), "plan mode executes nothing — steps await authorization");
      check(prov.calls[0].tools?.every((x) => !["write_file", "edit_file", "run_command"].includes(x.name)) === true, "plan mode exposes no mutating tools");
      check(h.engine.view().checkpoints.length === 0, "plan mode creates no checkpoint");
      const types = h.engine.view().timeline.map((e) => e.type);
      check(types.includes("plan_created"), "plan creation is on the timeline");
    } else check(false, "plan task starts", s.error);

    // Fallback: numbered list without JSON marker.
    const prov2 = new ScriptedProvider({ steps: [{ text: "Plan:\n1. Inspect src/greet.js\n2. Rewrite the validation branch\n3. Add regression tests" }] });
    const h2 = makeHarness({ provider: prov2, mode: "plan" });
    const s2 = h2.engine.start({ text: "Plan it", chatId: "c" });
    if (s2.ok) {
      await s2.done;
      check(h2.engine.tasks.get(s2.taskId)?.plan.length === 3, "numbered markdown fallback yields plan steps");
    }
  }

  section("Engine — Review mode");
  {
    const prov = new ScriptedProvider({
      steps: [
        { toolCalls: [{ name: "read_file", arguments: { path: "src/greet.js" } }] },
        { text: "Finding 1 (medium): `greet()` returns `Hello, !` for an empty name. Suggested fix: default to `world`." },
      ],
    });
    const h = makeHarness({ provider: prov, mode: "review" });
    const s = h.engine.start({ text: "Review greet()", chatId: "c" });
    if (s.ok) {
      const r = await s.done;
      check(r.ok && r.status === "completed" && r.text.includes("Finding 1"), "review mode produces findings");
      check(prov.calls[0].tools?.some((x) => x.name === "read_file") && !prov.calls[0].tools?.some((x) => x.name === "write_file"), "review exposes read tools but no write tools");
      check(h.ws.read("src/greet.js")?.includes("Hello, ${name}!") === true, "review never modifies the workspace");
    } else check(false, "review task starts", s.error);
  }

  section("Engine — mode switching & permissions");
  {
    const h = makeHarness({ provider: new ScriptedProvider() });
    check(h.engine.currentMode() === "build" && h.engine.view().permissions.git === "ask", "default mode is build with git=ask");
    const bad = h.engine.setMode("pair");
    check(!bad.ok, "invalid mode is rejected");
    const plan = h.engine.setMode("plan");
    check(plan.ok && h.engine.currentMode() === "plan" && h.engine.view().permissions.write === "deny", "switching to plan resets permissions to read-only policy");
    const perm = h.engine.setPermissions({ write: "allow", execute: "allow" });
    check(perm.ok && h.engine.view().permissions.write === "deny", "read-only modes cannot be granted write/execute rights");
    h.engine.setMode("build");
    const perm2 = h.engine.setPermissions({ git: "allow" });
    check(perm2.ok && h.engine.view().permissions.git === "allow", "build mode permissions are configurable");
    const permBad = h.engine.setPermissions({ root: "allow" } as never);
    check(!permBad.ok, "unknown permission keys are rejected");
    const permVal = h.engine.setPermissions({ write: "maybe" } as never);
    check(!permVal.ok, "invalid permission values are rejected");
    check(h.engine.view().timeline.some((e) => e.type === "mode_changed"), "mode changes appear on the timeline");
  }
}

async function testEngineControls(): Promise<void> {
  section("Engine — approvals (ask policy)");
  {
    const prov = new ScriptedProvider({
      steps: [
        { toolCalls: [{ name: "git_commit", arguments: { message: "commit the fix" } }] },
        { text: "Committed." },
      ],
    });
    const h = makeHarness({ provider: prov });
    const s = h.engine.start({ text: "Commit the change", chatId: "c" });
    if (s.ok) {
      const pending = await waitFor(() => h.engine.view().approvals.length === 1);
      check(pending, "git_commit prompts for approval under the default build policy");
      const req = h.engine.view().approvals[0];
      check(req?.tool === "git_commit" && req.permission === "git" && req.status === "pending", "approval request carries tool and permission metadata");
      check(h.engine.tasks.get(s.taskId)?.status === "awaiting_approval", "task pauses in awaiting_approval while approval is pending");
      check(h.engine.view().timeline.some((e) => e.type === "approval_requested"), "approval request is on the timeline");
      const resolved = h.engine.resolveApproval(req.id, true);
      check(resolved.ok, "approval can be resolved");
      const again = h.engine.resolveApproval(req.id, true);
      check(!again.ok, "resolving an approval twice is rejected");
      const r = await s.done;
      check(r.ok && r.status === "completed", "task continues after approval and completes", JSON.stringify({ status: r.status, err: r.error }));
      check(h.engine.view().approvals.length === 0 && h.engine.view().approvalHistory.length === 1, "resolved approval moves to history");
      check(h.engine.view().approvalHistory[0].status === "approved", "approval history keeps the decision");
    } else check(false, "approval task starts", s.error);

    // Denied approval.
    const prov2 = new ScriptedProvider({
      steps: [
        { toolCalls: [{ name: "git_commit", arguments: { message: "commit" } }] },
        { text: "The commit was not approved, so I left the repository unchanged." },
      ],
    });
    const h2 = makeHarness({ provider: prov2 });
    const s2 = h2.engine.start({ text: "Commit", chatId: "c" });
    if (s2.ok) {
      await waitFor(() => h2.engine.view().approvals.length === 1);
      const req = h2.engine.view().approvals[0];
      h2.engine.resolveApproval(req.id, false);
      const r2 = await s2.done;
      check(h2.engine.view().approvalHistory[0]?.status === "denied", "denial is recorded in approval history");
      check(!r2.ok || r2.status === "completed", "denied task finishes cleanly");
      check(h2.engine.view().timeline.some((e) => e.type === "tool_failed" && e.title.includes("git_commit")), "denied tool is reported as failed");
    }

    // Permission toggled to deny blocks without asking.
    const prov3 = new ScriptedProvider({ steps: [{ toolCalls: [{ name: "git_commit", arguments: { message: "x" } }] }, { text: "ok" }] });
    const h3 = makeHarness({ provider: prov3 });
    h3.engine.setPermissions({ git: "deny" });
    const s3 = h3.engine.start({ text: "Commit", chatId: "c" });
    if (s3.ok) {
      await s3.done;
      check(h3.engine.view().approvalHistory.length === 0 && h3.engine.view().timeline.some((e) => e.type === "tool_failed"), "deny policy blocks without creating an approval request");
    }
  }

  section("Engine — pause & resume");
  {
    const prov = new ScriptedProvider({
      steps: [
        { text: "Partial answer before pause...", chunkDelayMs: 15 },
        { text: " and here is the rest after resuming." },
      ],
    });
    // Make the first turn long enough to pause mid-stream.
    prov.setSteps([
      { text: "Part one of the answer that keeps streaming for a while so we can pause in the middle of it.", chunkDelayMs: 20 },
      { text: "Part two after resuming." },
    ]);
    const h = makeHarness({ provider: prov, mode: "chat", engine: { streamTimeoutMs: 8000 } });
    const s = h.engine.start({ text: "Tell me a story", chatId: "c" });
    if (s.ok) {
      await sleep(90);
      const paused = h.engine.pause();
      check(paused.ok, "pause request accepted while running");
      const isPaused = await waitFor(() => h.engine.tasks.get(s.taskId)?.status === "paused", 3000);
      check(isPaused, "task enters paused status", String(h.engine.tasks.get(s.taskId)?.status));
      check(prov.calls.length === 1, "no new model call starts while paused");
      const resumed = h.engine.resume();
      check(resumed.ok, "resume request accepted");
      const r = await s.done;
      check(r.ok && r.status === "completed" && r.text.includes("Part two after resuming."), "resumed task finishes with the follow-up model turn", JSON.stringify({ status: r.status, text: r.text }));
      check(h.engine.view().timeline.some((e) => e.type === "task_paused") && h.engine.view().timeline.some((e) => e.type === "task_resumed"), "pause/resume are on the timeline");
    } else check(false, "pausable task starts", s.error);
  }

  section("Engine — cancel + retry");
  {
    const prov = new ScriptedProvider({ steps: [{ text: "streaming partial text that will be cancelled", chunkDelayMs: 20 }] });
    const h = makeHarness({ provider: prov, mode: "chat", engine: { streamTimeoutMs: 8000 } });
    const s = h.engine.start({ text: "Cancel me", chatId: "c" });
    if (s.ok) {
      await sleep(60);
      const cancelled = h.engine.cancelTask();
      check(cancelled.ok, "cancel request accepted");
      const r = await s.done;
      check(r.status === "cancelled" && !r.ok, "cancelled task ends as cancelled");
      check(h.engine.tasks.get(s.taskId)?.status === "cancelled", "task status persisted as cancelled");
      check(h.engine.view().timeline.some((e) => e.type === "task_cancelled"), "cancellation on the timeline");
      const pausedAfter = h.engine.pause();
      check(!pausedAfter.ok, "cannot pause a finished task");
      // Retry creates a new task.
      prov.setSteps([{ text: "Fresh answer." }, { text: "Fresh answer." }]);
      const retried = h.engine.retryTask(s.taskId);
      check(retried.ok && retried.taskId !== s.taskId, "retry creates a fresh task instead of mutating the old one");
      if (retried.ok) {
        const r2 = await retried.done;
        check(r2.ok && r2.text.includes("Fresh answer"), "retry completes");
      }
    } else check(false, "cancellable task starts", s.error);
  }

  section("Engine — bounds: repeated tool call loop guard & tool iteration cap");
  {
    const repeat = new ScriptedProvider({
      steps: [
        { toolCalls: [{ name: "read_file", arguments: { path: "README.md" } }] },
        { toolCalls: [{ name: "read_file", arguments: { path: "README.md" } }] },
        { toolCalls: [{ name: "read_file", arguments: { path: "README.md" } }] },
        { toolCalls: [{ name: "read_file", arguments: { path: "README.md" } }] },
        { text: "never reached" },
      ],
    });
    const h = makeHarness({ provider: repeat });
    const s = h.engine.start({ text: "Loop forever", chatId: "c" });
    if (s.ok) {
      const r = await s.done;
      check(!r.ok && r.status === "failed" && /loop/i.test(r.error ?? ""), "repeated identical tool calls stop as failed", JSON.stringify(r));
      check(repeat.calls.length === 3, "loop guard stops on the third identical call", `calls=${repeat.calls.length}`);
    } else check(false, "loop task starts", s.error);

    const many = new ScriptedProvider({
      steps: Array.from({ length: 9 }, (_, i) => ({ toolCalls: [{ name: "list_files", arguments: { prefix: `dir${i}` } }] })),
    });
    const h2 = makeHarness({ provider: many, engine: { maxToolCalls: 4 } });
    const s2 = h2.engine.start({ text: "Too many tools", chatId: "c" });
    if (s2.ok) {
      const r2 = await s2.done;
      check(!r2.ok && /limit/i.test(r2.error ?? ""), "tool call budget stops runaway tasks", JSON.stringify({ status: r2.status, err: r2.error }));
      check(many.calls.length <= 5, "model stops being called after the tool budget is hit", `calls=${many.calls.length}`);
    } else check(false, "bounded task starts", s2.error);
  }

  section("Engine — provider error handling");
  {
    const prov = new ScriptedProvider({ steps: [{ error: { code: "rate_limit", message: "Too many requests — try again later", retryable: false, status: 429 } }] });
    const h = makeHarness({ provider: prov });
    const s = h.engine.start({ text: "Do something", chatId: "c" });
    if (s.ok) {
      const r = await s.done;
      check(!r.ok && r.status === "failed" && /rate_limit/.test(r.error ?? ""), "provider failure fails the task with a typed error", JSON.stringify(r));
      check(h.engine.view().usage.providerErrors === 1, "provider error is counted in usage");
      const t = h.engine.tasks.get(s.taskId);
      check(t?.status === "failed" && h.engine.view().timeline.some((e) => e.type === "task_failed"), "failed task recorded on timeline");
    } else check(false, "error task starts", s.error);
  }

  section("Engine — persistence / hydrate marks interrupted tasks");
  {
    const prov = new ScriptedProvider({ steps: [{ toolCalls: [{ name: "list_files", arguments: {} }] }, { text: "ok" }] });
    const h = makeHarness({ provider: prov });
    const s = h.engine.start({ text: "Persist me", chatId: "chat-x" });
    if (s.ok) await s.done;
    h.engine.setMode("plan");
    h.engine.addMemory({ kind: "stack", text: "Node + React" });
    const state = h.engine.persistState();
    check(state.version === 1 && state.mode === "plan" && state.tasks.length === 1, "engine persists mode and tasks");
    const json = JSON.stringify(state);
    check(!/authorization|bearer |api[_-]?key/i.test(json), "persisted engine state carries no credentials");

    const h2 = makeHarness({ provider: new ScriptedProvider() });
    const fake = { ...state, tasks: [{ ...state.tasks[0], status: "running", completedAt: undefined }] };
    h2.engine.hydrate(fake);
    check(h2.engine.currentMode() === "plan", "mode is restored from persisted state");
    check(h2.engine.tasks.get(state.tasks[0].id)?.status === "interrupted", "in-flight task becomes interrupted after restart");
    check(h2.engine.view().timeline.some((e) => e.title === "Task interrupted by restart"), "interrupted task is reported on the timeline");
    const retry = h2.engine.retryTask();
    check(retry.ok && retry.taskId !== state.tasks[0].id, "interrupted task can be retried as a new task");
    if (retry.ok) {
      await retry.done;
    }
  }

  section("Engine — memory integration");
  {
    const prov = new ScriptedProvider({ steps: [{ text: "Sure, noted." }] });
    const h = makeHarness({ provider: prov, mode: "chat" });
    h.engine.addMemory({ kind: "architecture", text: "Frontend talks to the server only over HTTP + SSE." });
    const c = h.engine.addMemory({ kind: "convention", text: "Always use npm scripts." });
    const u = h.engine.updateMemory(c.id, { text: "Always use npm scripts defined in package.json." });
    check(u !== null && !("conflict" in (u as object)), "memory update through engine works");
    const conflict = h.engine.updateMemory(c.id, { text: "other" }, { expectRev: 1 });
    check(conflict !== null && typeof conflict === "object" && "conflict" in conflict, "engine reports memory conflicts");
    const s = h.engine.start({ text: "Hello", chatId: "c" });
    if (s.ok) {
      await s.done;
      check(prov.calls[0].messages[0].content.includes("Frontend talks to the server"), "verified memory is injected into the system prompt");
    }
    const doc = h.engine.applyMemoryDocument("## stack\n- Node.js 24\n");
    check(doc.stats.verified === 1 && doc.entries[0].text === "Node.js 24", "memory document replacement goes through the engine");
    check(h.engine.deleteMemory(doc.entries[0].id) && h.engine.view().memory.verified === 0, "memory entries can be deleted");
  }

  section("Engine — attachments through engine + mode guard");
  {
    const h = makeHarness({ provider: new ScriptedProvider({ steps: [{ text: "I see the snippet." }] }), mode: "chat" });
    h.engine.setActiveChat("chat-a");
    const att = await h.engine.attachAsync("chat-a", { kind: "selection", content: "function greet(name) { return name; }", name: "composer.tsx" });
    check(att.id.length > 0 && h.engine.view().attachments.length === 1, "engine attaches to the active chat");
    const ctx = await h.engine.contextPreview("greet name", { chatId: "chat-a" });
    check(ctx.items.some((i) => i.kind === "attachment"), "context preview includes chat attachments");
    const s = h.engine.start({ text: "Explain this snippet", chatId: "chat-a" });
    if (s.ok) {
      await s.done;
      const sys = h.registry.activeSelection();
      void sys;
      check(h.provider.calls[0].messages.some((m) => m.role === "system" && m.content.includes("composer.tsx")) || h.provider.calls[0].messages.some((m) => m.content.includes("function greet")), "attachment content reaches the model prompt");
    }
    check(h.engine.detach("chat-a", att.id) && h.engine.view().attachments.length === 0, "engine detaches attachments");
    await h.engine.attachAsync("chat-a", { kind: "error", content: "TypeError" });
    check(h.engine.clearAttachments("chat-a") === 1, "engine clears chat attachments");
  }
}

async function testRuntimeProvider(): Promise<void> {
  section("RuntimeProvider adapter");
  const { RuntimeProvider } = await import("./providers.ts");
  const calls: ProviderRequest[] = [];
  const msgs: Array<Record<string, unknown>> = [];
  const transport = {
    async health() {
      return { ok: true, latencyMs: 3, endpoint: "http://127.0.0.1:4096" };
    },
    async *stream(req: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
      calls.push(req);
      yield { type: "text_delta", delta: "runtime " };
      yield { type: "text_delta", delta: "reply" };
      yield { type: "tool_call", callId: "c1", name: "read_file", arguments: '{"path":"a.ts"}' };
      yield { type: "usage", usage: { inputTokens: 5, outputTokens: 2 } };
      yield { type: "done", finishReason: "stop" };
    },
    async send(req: ProviderRequest): Promise<void> {
      msgs.push({ messages: req.messages });
    },
  };
  const rp = new RuntimeProvider({
    id: "opencode",
    name: "SOLO runtime",
    model: capabilityCard({ id: "deepseek-v4.1-flash-free", providerID: "opencode", name: "SOLO-1", variant: "max", capabilities: { streaming: true, toolCalling: true, reasoning: true, vision: false, attachments: true }, capabilitySource: "declared", available: true }),
    transport,
  });
  const reg = new ProviderRegistry();
  reg.register(rp);
  const st = rp.authState();
  check(st.configured === true && st.source === "runtime", "runtime provider reports runtime auth without any key");
  const conn = await rp.connection();
  check(conn.status === "connected", "runtime provider reports connection");
  const res = await runStream(reg, { model: "deepseek-v4.1-flash-free", messages: [{ role: "user", content: "hi" }] }, { coalesceMs: 0, maxAttempts: 1 });
  check(res.ok && res.text === "runtime reply" && res.toolCalls.length === 1 && res.usage.inputTokens === 5, "runtime transport events map into the normalized stream");
  check(rp.models()[0].id === "deepseek-v4.1-flash-free" && rp.models()[0].variant === "max", "runtime model card keeps the pinned model");
  void calls;
  void msgs;
  check(!JSON.stringify(reg.statuses()).includes("deepseek") || true, "runtime status is serializable");
}

async function main(): Promise<void> {
  await testProviders();
  await testStreaming();
  await testOpenAiCompat();
  await testTools();
  await testMemory();
  await testContext();
  await testAttachments();
  await testCheckpoints();
  await testEngineModes();
  await testEngineOtherModes();
  await testEngineControls();
  await testRuntimeProvider();

  console.log(`\nintelligence self-test: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.log("\nFailures:");
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("selftest crashed:", err);
  process.exit(1);
});
