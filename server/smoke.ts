/**
 * SOLO — end-to-end smoke test against mock mode.
 *
 *   npx tsx server/smoke.ts
 *
 * Spawns `server/index.ts --mock` on a private port, exercises every endpoint,
 * the SSE stream, a full scripted single-agent run, stop, interrupt, prompt
 * and reset. Exits 0 only if every check passes.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import {
  APP_VERSION,
  MODEL,
  type CommandResult,
  type FsActionResult,
  type FsDataResponse,
  type FsListResponse,
  type FsSearchResponse,
  type FsWriteResponse,
  type HealthResponse,
  type RoomState,
  type ServerEvent,
  type WorkspaceFileResponse,
  type WorkspaceTreeResponse,
} from "../shared/protocol.ts";
import { EgressProxy, ipKey, mapUpstreamUrl, type EgressRequestInit, type EgressRotation } from "./egress-core.ts";
import { EgressManager, parseJsonLoose, withEgressBaseUrl } from "./egress.ts";
import { readWorkspaceFile, readWorkspaceTree } from "./files.ts";
import {
  deleteWorkspace,
  listWorkspaceDir,
  MAX_TEXT_WRITE,
  mkdirWorkspace,
  readWorkspaceDownload,
  renameWorkspace,
  searchWorkspace,
  writeWorkspaceFile,
} from "./fsops.ts";
import { isUsageLimitMessage, parseLimitDelayMs } from "./live.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const PORT = Number(process.env.SOLO_SMOKE_PORT) || 4399;
const BASE = `http://127.0.0.1:${PORT}`;

let passed = 0;
let failed = 0;
const failures: string[] = [];

function ok(cond: boolean, name: string, detail?: string): void {
  if (cond) {
    passed++;
    console.log(`  ok    ${name}`);
  } else {
    failed++;
    const msg = detail ? `${name} (${detail})` : name;
    failures.push(msg);
    console.log(`  FAIL  ${msg}`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function getJson<T>(pathname: string): Promise<{ status: number; body: T }> {
  const res = await fetch(`${BASE}${pathname}`);
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* non-json */
  }
  return { status: res.status, body: body as T };
}

async function command(body: unknown): Promise<{ status: number; body: CommandResult }> {
  const res = await fetch(`${BASE}/api/command`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* non-json */
  }
  return { status: res.status, body: parsed as CommandResult };
}

/** POST JSON to `/api/workspace/<op>` and return the parsed body + status. */
async function fsPost<T>(op: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: T }> {
  const res = await fetch(`${BASE}/api/workspace/${op}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* non-json */
  }
  return { status: res.status, body: parsed as T };
}

async function waitForHealth(timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    await sleep(120);
  }
  throw new Error("server did not become healthy in time");
}

interface SseWatcher {
  events: ServerEvent[];
  close: () => void;
  waitFor: (pred: (ev: ServerEvent, index: number) => boolean, timeoutMs?: number) => Promise<ServerEvent>;
}

async function openSse(): Promise<SseWatcher> {
  const ctrl = new AbortController();
  const res = await fetch(`${BASE}/api/stream`, { signal: ctrl.signal, headers: { accept: "text/event-stream" } });
  if (!res.ok || !res.body) throw new Error(`SSE failed: ${res.status}`);
  const events: ServerEvent[] = [];
  const waiters: Array<{ pred: (ev: ServerEvent, index: number) => boolean; resolve: (ev: ServerEvent) => void }> = [];
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let closed = false;
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
        let idx: number;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of frame.split("\n")) {
            if (!line.startsWith("data:")) continue;
            let ev: ServerEvent;
            try {
              ev = JSON.parse(line.slice(5).trim()) as ServerEvent;
            } catch {
              continue;
            }
            const index = events.length;
            events.push(ev);
            for (let i = waiters.length - 1; i >= 0; i--) {
              if (waiters[i].pred(ev, index)) {
                const w = waiters.splice(i, 1)[0];
                w.resolve(ev);
              }
            }
          }
        }
      }
    } catch {
      /* aborted */
    } finally {
      closed = true;
    }
  })();
  const waitFor = (pred: (ev: ServerEvent, index: number) => boolean, timeoutMs = 8_000): Promise<ServerEvent> => {
    const hitIdx = events.findIndex(pred);
    if (hitIdx >= 0) return Promise.resolve(events[hitIdx]);
    if (closed) return Promise.reject(new Error("SSE closed"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for SSE event")), timeoutMs);
      waiters.push({
        pred,
        resolve: (ev) => {
          clearTimeout(timer);
          resolve(ev);
        },
      });
    });
  };
  return { events, close: () => ctrl.abort(), waitFor };
}

function modelIsPinned(m: { providerID?: string; id?: string; name?: string; variant?: string } | undefined): boolean {
  return (
    Boolean(m) &&
    m!.providerID === MODEL.providerID &&
    m!.id === MODEL.id &&
    m!.name === MODEL.name &&
    m!.variant === MODEL.variant
  );
}

function freshState(state: RoomState): string[] {
  const problems: string[] = [];
  if (typeof state.running !== "boolean") problems.push("running");
  if (state.mock !== true) problems.push("mock");
  if (!state.agent || typeof state.agent !== "object") problems.push("agent");
  if (state.agent && state.agent.status !== "idle") problems.push("agent.status");
  if (state.agent && !modelIsPinned(state.agent.model)) problems.push("agent.model");
  if (!Array.isArray(state.feed)) problems.push("feed");
  if (!state.workspace || !Array.isArray(state.workspace.files)) problems.push("workspace");
  if ("agents" in state) problems.push("legacy agents");
  if ("peer" in state) problems.push("legacy peer");
  if ("mode" in state) problems.push("legacy mode");
  if ("models" in state) problems.push("legacy models");
  if (state.agent && "rounds" in (state.agent as object)) problems.push("legacy rounds");
  return problems;
}

async function main(): Promise<void> {
  console.log(`\nSOLO smoke · mock server on ${BASE}\n`);
  const distDir = path.join(ROOT, "dist", "web");
  const tsxCli = path.join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
  const proc = spawn(process.execPath, [tsxCli, "server/index.ts", "--mock", "--port", String(PORT)], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env },
  });
  let stderr = "";
  proc.stderr?.on("data", (d: Buffer) => {
    stderr += d.toString();
  });
  let sse: SseWatcher | null = null;
  const cleanup = () => {
    sse?.close();
    sse = null;
    try {
      proc.kill();
    } catch {
      /* ignore */
    }
  };

  try {
    await waitForHealth();

    // ── health / state ──
    const health = await getJson<HealthResponse>("/api/health");
    ok(health.status === 200 && health.body.ok === true && health.body.mock === true, "GET /api/health");
    ok(
      health.body.version === APP_VERSION && health.body.version === "1.0.0" && typeof health.body.uptimeSec === "number",
      "health reports the hardcoded v1.0.0 version and uptime",
    );

    // ── local-only API: no wildcard CORS, cross-origin writes refused ──
    const pingRes = await fetch(`${BASE}/api/ping`);
    ok(pingRes.status === 200 && pingRes.headers.get("cache-control") === "no-store" && !pingRes.headers.get("access-control-allow-origin"), "GET /api/ping is no-store and sends no CORS wildcard");
    const evilPost = await fetch(`${BASE}/api/command`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://evil.example" },
      body: JSON.stringify({ type: "reset" }),
    });
    ok(evilPost.status === 403, "cross-origin command is refused (403)");
    const evilRead = await fetch(`${BASE}/api/state`, { headers: { origin: "http://evil.example" } });
    ok(evilRead.status === 403, "cross-origin state read is refused (403)");
    const sitePost = await fetch(`${BASE}/api/command`, {
      method: "POST",
      headers: { "content-type": "application/json", "sec-fetch-site": "cross-site" },
      body: JSON.stringify({ type: "reset" }),
    });
    ok(sitePost.status === 403, "sec-fetch-site cross-site command is refused (403)");
    const localPost = await fetch(`${BASE}/api/command`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:5173" },
      body: JSON.stringify({ type: "reset" }),
    });
    ok(localPost.status === 200, "loopback dev origin (Vite :5173) is allowed");

    const state0 = await getJson<RoomState>("/api/state");
    const problems = freshState(state0.body);
    ok(
      state0.status === 200 && problems.length === 0,
      "GET /api/state carries the hardcoded SOLO-1 (max) model",
      problems.join(", "),
    );

    // ── removed surfaces ──
    const modelsRoute = await fetch(`${BASE}/api/models`);
    ok(modelsRoute.status === 404, "removed model catalog endpoint → 404");
    const integRoute = await fetch(`${BASE}/api/integrations`);
    ok(integRoute.status === 404, "removed integrations endpoint → 404");

    // ── SSE snapshot ──
    sse = await openSse();
    const snap = await sse.waitFor((e) => e.type === "snapshot");
    ok(snap.type === "snapshot" && freshState(snap.state).length === 0, "SSE opens with a single-agent snapshot");

    // ── validation ──
    const emptyStart = await command({ type: "start", task: "   " });
    ok(emptyStart.status === 400 && emptyStart.body.ok === false, "start rejects an empty task");
    const badCmd = await command({ type: "dance" });
    ok(badCmd.status === 400 && badCmd.body.ok === false, "unknown command is rejected");
    const legacy = await command({ type: "set-mode", mode: "pair" });
    ok(legacy.status === 400 && legacy.body.ok === false, "removed set-mode command is rejected");
    const setModel = await command({ type: "set-model", model: { id: "x", providerID: "y", name: "z", variant: "max" } });
    ok(setModel.status === 400 && setModel.body.ok === false, "removed set-model command is rejected");

    // ── full scripted run ──
    const start = await command({ type: "start", task: "Make greet() handle blank names and add tests" });
    ok(start.status === 200 && start.body.ok === true, "start begins a run");
    const runSnap = await getJson<RoomState>("/api/state");
    ok(runSnap.body.running === true && (runSnap.body.task ?? "").includes("greet()"), "state reflects the running task");

    await sse.waitFor((e) => e.type === "agent" && e.agent.status === "acting");
    ok(true, "agent transitions to acting");
    await sse.waitFor((e) => e.type === "feed" && e.item.kind === "tool" && e.item.tool.status === "done");
    ok(true, "tool item streams to done");
    await sse.waitFor((e) => e.type === "workspace" && e.workspace.files.length >= 1);
    ok(true, "workspace diff event arrives");
    await sse.waitFor((e) => e.type === "workspace" && e.workspace.files.length === 2);
    ok(true, "second file lands in the diff");
    const done = await sse.waitFor(
      (e) => e.type === "feed" && e.item.kind === "system" && /Run complete/.test(e.item.text),
      10_000,
    );
    ok(done.type === "feed", "run completion note arrives");
    await sse.waitFor((e) => e.type === "room" && e.patch.running === false);
    const after = await getJson<RoomState>("/api/state");
    ok(
      after.body.running === false && after.body.agent.status === "idle" && after.body.workspace.files.length === 2,
      "run ends idle with 2 changed files",
    );
    ok(modelIsPinned(after.body.agent.model), "agent model stays pinned to SOLO-1 · max");
    const hasUser = after.body.feed.some((f) => f.kind === "user" && f.text.includes("greet()"));
    const hasReply = after.body.feed.some((f) => f.kind === "text" && f.text.includes("Done."));
    const hasTool = after.body.feed.some((f) => f.kind === "tool" && f.tool.name === "bash" && f.tool.status === "done");
    ok(hasUser && hasReply && hasTool, "feed holds user task, streamed reply and completed tool");
    const byFields = after.body.workspace.files.some((f) => "by" in (f as object));
    ok(!byFields, "diff files carry no per-agent attribution");
    const summaryOnly = after.body.workspace.files.every(
      (f) =>
        !("patch" in (f as object)) &&
        typeof f.file === "string" &&
        typeof f.additions === "number" &&
        typeof f.deletions === "number",
    );
    ok(summaryOnly, "workspace state carries change summaries only (no diff hunks)");

    // ── workspace browser API (mock parity) ──
    const wsTree = await getJson<WorkspaceTreeResponse>("/api/workspace/tree");
    const wsPaths = wsTree.body.entries?.map((e) => e.path) ?? [];
    ok(
      wsTree.status === 200 &&
        wsTree.body.ok === true &&
        wsTree.body.branch === "mock/demo" &&
        wsPaths.includes("src/greeting.ts") &&
        wsPaths.includes("src/greeting.test.ts") &&
        wsPaths.includes("README.md"),
      "GET /api/workspace/tree lists project files with branch",
    );
    const wsGreeting = wsTree.body.entries.find((e) => e.path === "src/greeting.ts");
    const wsReadme = wsTree.body.entries.find((e) => e.path === "README.md");
    ok(
      wsGreeting?.status === "modified" && wsGreeting?.diff === true && wsReadme?.status === undefined,
      "workspace tree flags changed files only",
    );
    const wsFile = await getJson<WorkspaceFileResponse>("/api/workspace/file?path=src%2Fgreeting.ts");
    ok(
      wsFile.status === 200 &&
        wsFile.body.ok === true &&
        wsFile.body.content.includes('name.trim() || "world"') &&
        wsFile.body.diff?.status === "modified",
      "GET /api/workspace/file returns current content + diff",
    );
    ok(
      (wsFile.body.diff?.patch ?? "").includes("name.trim() || \"world\"") && (wsFile.body.diff?.additions ?? 0) > 0,
      "preview diff carries the unified patch on demand",
    );
    const wsClean = await getJson<WorkspaceFileResponse>("/api/workspace/file?path=README.md");
    ok(
      wsClean.status === 200 && wsClean.body.ok === true && wsClean.body.diff === null && wsClean.body.binary === false,
      "clean workspace file has no diff",
    );
    const wsMissing = await getJson<{ ok: boolean }>("/api/workspace/file?path=nope.txt");
    ok(wsMissing.status === 404 && wsMissing.body.ok === false, "unknown workspace file → 404");
    const wsNoPath = await getJson<{ ok: boolean }>("/api/workspace/file");
    ok(wsNoPath.status === 400 && wsNoPath.body.ok === false, "workspace file without path → 400");
    const wsTraversal = await getJson<{ ok: boolean }>("/api/workspace/file?path=..%2Fsecret.txt");
    ok(wsTraversal.status === 403 && wsTraversal.body.ok === false, "workspace file traversal → 403");
    const wsExcluded = await getJson<{ ok: boolean }>("/api/workspace/file?path=.git%2Fconfig");
    ok(wsExcluded.status === 403, "excluded workspace path → 403");
    const wsPostTree = await fetch(`${BASE}/api/workspace/tree`, { method: "POST" });
    ok(wsPostTree.status === 405, "workspace browser API is read-only (POST → 405)");

    // ── workspace file manager API (mock virtual filesystem) ──
    {
      const rootList = await fsPost<FsListResponse>("list", { path: "" });
      const names = rootList.body.entries?.map((e) => e.name) ?? [];
      ok(
        rootList.status === 200 &&
          rootList.body.ok === true &&
          rootList.body.parent === null &&
          rootList.body.entries[0]?.dir === true &&
          names.includes("src") &&
          names.includes("README.md"),
        "fs list returns the root folder, folders first",
      );
      const srcList = await fsPost<FsListResponse>("list", { path: "src" });
      ok(
        srcList.status === 200 &&
          srcList.body.parent === "" &&
          srcList.body.entries.some((e) => e.name === "greeting.ts" && e.dir === false),
        "fs list returns a subfolder with its parent",
      );
      const listTrav = await fsPost<{ ok: boolean }>("list", { path: "../" });
      const listExcluded = await fsPost<{ ok: boolean }>("list", { path: ".git" });
      const listMissing = await fsPost<{ ok: boolean }>("list", { path: "nope" });
      ok(
        listTrav.status === 403 && listExcluded.status === 403 && listMissing.status === 404,
        "fs list refuses escapes/scratch dirs and 404s missing folders",
      );
      const listGet = await fetch(`${BASE}/api/workspace/list`);
      ok(listGet.status === 405, "fs endpoints require POST (GET → 405)");
      const listUnknown = await fsPost<{ ok: boolean }>("frobnicate", {});
      ok(listUnknown.status === 404, "unknown fs operation → 404");
      const listCross = await fsPost<{ ok: boolean }>("list", { path: "" }, { origin: "https://evil.example" });
      const listSite = await fsPost<{ ok: boolean }>("list", { path: "" }, { "sec-fetch-site": "cross-site" });
      ok(listCross.status === 403 && listSite.status === 403, "cross-origin fs requests are refused (403)");
      const badJson = await fsPost<{ ok: boolean }>("list", "[1,2]");
      ok(badJson.status === 400, "fs body must be a JSON object");

      const mk = await fsPost<{ ok: boolean; path: string }>("mkdir", { path: "notes/archive" });
      ok(mk.status === 200 && mk.body.ok === true && mk.body.path === "notes/archive", "fs mkdir creates nested folders");
      const mkFile = await fsPost<{ ok: boolean }>("mkdir", { path: "README.md" });
      ok(mkFile.status === 409, "fs mkdir over an existing file → 409");

      const wr = await fsPost<FsWriteResponse>("write", {
        path: "notes/archive/hello.txt",
        content: "hello fs\nsecond line\n",
      });
      ok(
        wr.status === 200 && wr.body.ok === true && wr.body.size === 21 && wr.body.mtime > 0,
        "fs write creates a file with size + mtime",
      );
      const wrAgain = await fsPost<{ ok: boolean }>("write", {
        path: "notes/archive/hello.txt",
        content: "x",
        createOnly: true,
      });
      ok(wrAgain.status === 409, "createOnly write refuses to overwrite");
      const wrStale = await fsPost<{ ok: boolean; conflict?: boolean }>("write", {
        path: "notes/archive/hello.txt",
        content: "x",
        expectedMtime: wr.body.mtime - 60000,
      });
      ok(wrStale.status === 409 && wrStale.body.conflict === true, "stale expectedMtime write → 409 conflict");
      const wrFresh = await fsPost<FsWriteResponse>("write", {
        path: "notes/archive/hello.txt",
        content: "hello fs\nsecond line\n",
        expectedMtime: wr.body.mtime,
      });
      ok(wrFresh.status === 200 && wrFresh.body.ok === true, "fresh expectedMtime write succeeds");
      const wrEsc = await fsPost<{ ok: boolean }>("write", { path: "../evil.txt", content: "x" });
      const wrScratch = await fsPost<{ ok: boolean }>("write", { path: ".solo/evil.txt", content: "x" });
      ok(wrEsc.status === 403 && wrScratch.status === 403, "fs write refuses escapes and scratch dirs");
      const wrUnderFile = await fsPost<{ ok: boolean }>("write", { path: "README.md/child.txt", content: "x" });
      ok(wrUnderFile.status === 409, "fs write under a file path → 409");

      const dl = await fsPost<FsDataResponse>("download", { path: "notes/archive/hello.txt" });
      ok(
        dl.status === 200 &&
          dl.body.kind === "text" &&
          dl.body.mime === "text/plain" &&
          Buffer.from(dl.body.dataBase64, "base64").toString("utf8") === "hello fs\nsecond line\n",
        "fs download returns the exact bytes as base64",
      );
      const dlMissing = await fsPost<{ ok: boolean }>("download", { path: "notes/archive/none.txt" });
      const dlDir = await fsPost<{ ok: boolean }>("download", { path: "notes" });
      ok(dlMissing.status === 404 && dlDir.status === 400, "fs download 404s missing files and 400s folders");

      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
      const up = await fsPost<FsWriteResponse>("upload", { path: "notes/pixel.png", base64: png.toString("base64") });
      const upRead = await fsPost<FsDataResponse>("download", { path: "notes/pixel.png" });
      ok(
        up.status === 200 &&
          up.body.size === png.length &&
          upRead.body.kind === "image" &&
          upRead.body.mime === "image/png" &&
          Buffer.from(upRead.body.dataBase64, "base64").equals(png),
        "fs upload stores binary bytes and download reports image/png",
      );
      const upBad = await fsPost<{ ok: boolean }>("upload", { path: "notes/bad.bin", base64: "@@@not-base64@@@" });
      ok(upBad.status === 400, "fs upload rejects invalid base64");

      const search = await fsPost<FsSearchResponse>("search", { query: "hello fs" });
      ok(
        search.status === 200 &&
          search.body.hits.length === 1 &&
          search.body.hits[0].path === "notes/archive/hello.txt" &&
          search.body.hits[0].line === 1 &&
          search.body.hits[0].column === 1,
        "fs search finds literal text with path/line/column",
      );
      const searchRe = await fsPost<FsSearchResponse>("search", { query: "^export function", regex: true });
      ok(
        searchRe.status === 200 && searchRe.body.hits.some((h) => h.path === "src/greeting.ts"),
        "fs search supports regex",
      );
      const searchBad = await fsPost<{ ok: boolean }>("search", { query: "(", regex: true });
      ok(searchBad.status === 400, "fs search rejects an invalid regex");
      const searchEmpty = await fsPost<{ ok: boolean }>("search", { query: "   " });
      ok(searchEmpty.status === 400, "fs search requires a query");

      const rn = await fsPost<FsActionResult>("rename", {
        path: "notes/archive/hello.txt",
        to: "notes/greeting.txt",
      });
      const rnOld = await fsPost<{ ok: boolean }>("download", { path: "notes/archive/hello.txt" });
      const rnNew = await fsPost<FsDataResponse>("download", { path: "notes/greeting.txt" });
      ok(
        rn.status === 200 && rn.body.path === "notes/greeting.txt" && rnOld.status === 404 && rnNew.status === 200,
        "fs rename moves a file and clears the old path",
      );
      const rnDup = await fsPost<{ ok: boolean }>("rename", { path: "notes/greeting.txt", to: "README.md" });
      ok(rnDup.status === 409, "fs rename onto an existing file → 409");

      const delFile = await fsPost<FsActionResult>("delete", { path: "notes/greeting.txt" });
      ok(delFile.status === 200 && delFile.body.ok === true, "fs delete removes a file");
      const delDir = await fsPost<FsActionResult>("delete", { path: "notes" });
      const afterDel = await fsPost<{ ok: boolean }>("list", { path: "notes" });
      ok(delDir.status === 200 && afterDel.status === 404, "fs delete removes a folder recursively");
      const delMissing = await fsPost<{ ok: boolean }>("delete", { path: "notes" });
      ok(delMissing.status === 404, "fs delete on a missing path → 404");
      const treeAfter = await getJson<WorkspaceTreeResponse>("/api/workspace/tree");
      ok(
        treeAfter.body.entries.every((e) => !e.path.startsWith("notes/")),
        "fs mutations clean up: the tree has no leftover test files",
      );
    }
    ok(
      after.body.agent.latency?.ttftMs === 700 &&
        typeof after.body.agent.latency?.tokensPerSec === "number" &&
        (after.body.agent.latencyHistory?.length ?? 0) === 1,
      "completed run publishes latency telemetry + history sample",
    );

    // ── prompt when idle ──
    const promptBefore = sse.events.length;
    const prompt = await command({ type: "prompt", text: "thanks" });
    ok(prompt.status === 200 && prompt.body.ok === true, "prompt accepted when idle");
    const promptSnap = await getJson<RoomState>("/api/state");
    ok(
      promptSnap.body.running === true && promptSnap.body.task === "thanks",
      "follow-up prompt marks the room running",
    );
    await sse.waitFor(
      (e, i) => i >= promptBefore && e.type === "feed" && e.item.kind === "user" && e.item.text === "thanks",
    );
    ok(true, "user prompt lands in the feed");
    await sse.waitFor((e, i) => i >= promptBefore && e.type === "room" && e.patch.running === false, 4_000);
    const afterPrompt = await getJson<RoomState>("/api/state");
    ok(
      afterPrompt.body.running === false && afterPrompt.body.agent.status === "idle",
      "follow-up prompt ends idle after the reply",
    );
    ok(
      afterPrompt.body.feed.some((f) => f.kind === "text" && f.text.includes('Noted: "thanks"')),
      "follow-up reply streams into the feed",
    );
    const promptHistory = afterPrompt.body.agent.latencyHistory ?? [];
    ok(
      promptHistory.length === 2 &&
        promptHistory[1].ttftMs === 520 &&
        afterPrompt.body.agent.latency?.ttftMs === 520,
      "follow-up prompt publishes its own latency sample",
      `history ${promptHistory.length}`,
    );
    ok(
      afterPrompt.body.feed.some((f) => f.kind === "system" && f.text.startsWith("Run complete")),
      "follow-up prompt ends with a completion note",
    );

    // ── stop mid-run ──
    const eventsBefore = sse.events.length;
    await command({ type: "start", task: "Second task" });
    await sse.waitFor((e, i) => i >= eventsBefore && e.type === "feed" && e.item.kind === "tool", 5_000);
    const stop = await command({ type: "stop" });
    ok(stop.status === 200 && stop.body.ok === true, "stop accepted mid-run");
    const stoppedSnap = await getJson<RoomState>("/api/state");
    ok(stoppedSnap.body.running === false && stoppedSnap.body.agent.status === "idle", "stop leaves room idle");
    const noRunningTools = stoppedSnap.body.feed.every((f) => f.kind !== "tool" || f.tool.status !== "running");
    ok(noRunningTools, "stop seals in-flight tool items");
    await sleep(350);
    const stillStopped = await getJson<RoomState>("/api/state");
    ok(stillStopped.body.feed.every((f) => f.kind !== "text" || !f.streaming), "no streaming item survives stop");

    // ── interrupt mid-run ──
    await command({ type: "start", task: "Third task" });
    await sleep(250);
    const intr = await command({ type: "interrupt" });
    ok(intr.status === 200 && intr.body.ok === true, "interrupt accepted");
    const intrSnap = await getJson<RoomState>("/api/state");
    ok(intrSnap.body.running === false && intrSnap.body.agent.status === "idle", "interrupt leaves room idle");
    ok(intrSnap.body.feed.some((f) => f.kind === "system" && /interrupted/i.test(f.text)), "interrupt note in feed");

    // ── reset ──
    const reset = await command({ type: "reset" });
    ok(reset.status === 200 && reset.body.ok === true, "reset accepted");
    const resetSnap = await getJson<RoomState>("/api/state");
    const rp = freshState(resetSnap.body);
    ok(
      rp.length === 0 && resetSnap.body.feed.length <= 1 && resetSnap.body.workspace.files.length === 0,
      "reset clears feed and diffs and keeps the hardcoded model",
      rp.join(", "),
    );
    ok(
      !resetSnap.body.agent.latency && (resetSnap.body.agent.latencyHistory?.length ?? 0) === 0,
      "reset clears latency telemetry and history",
    );
    const reconn = await command({ type: "reconnect" });
    const reconnSnap = await getJson<RoomState>("/api/state");
    ok(
      reconn.status === 200 &&
        reconn.body.ok === true &&
        reconnSnap.body.feed.some((f) => f.kind === "system" && /Reconnected/.test(f.text)),
      "reconnect command is accepted and noted in the feed",
    );

    // ── multi-chat sidebar store ──
    const firstId = resetSnap.body.activeChatId;
    ok(
      resetSnap.body.chats.length === 1 &&
        resetSnap.body.chats[0].id === firstId &&
        resetSnap.body.chats[0].active === true &&
        resetSnap.body.chats[0].title === "New chat",
      "reset leaves one active chat in the sidebar",
    );

    const dedupe = await command({ type: "chat-new" });
    const afterDedupe = (await getJson<RoomState>("/api/state")).body;
    ok(
      dedupe.body.chatId === firstId && afterDedupe.chats.length === 1,
      "new chat on an already blank chat reuses it",
    );

    await command({ type: "start", task: "Fix the sidebar layout" });
    const runningChats = (await getJson<RoomState>("/api/state")).body;
    ok(
      runningChats.activeChatId === firstId &&
        runningChats.chats.length === 1 &&
        runningChats.chats[0].title === "Fix the sidebar layout" &&
        runningChats.chats[0].running === true,
      "start auto-titles the active chat",
    );

    const chatEventsBefore = sse.events.length;
    const created = await command({ type: "chat-new" });
    const secondId = created.body.chatId ?? "";
    const afterNew = (await getJson<RoomState>("/api/state")).body;
    ok(
      created.status === 200 &&
        created.body.ok === true &&
        secondId !== "" &&
        secondId !== firstId &&
        afterNew.activeChatId === secondId &&
        afterNew.chats.length === 2 &&
        afterNew.running === false &&
        afterNew.feed.length === 0,
      "new chat while busy stops the run, keeps the previous chat and opens a blank one",
    );
    const kept = afterNew.chats.find((c) => c.id === firstId);
    ok(
      kept?.title === "Fix the sidebar layout" && kept?.running === false && (kept?.messageCount ?? 0) >= 1,
      "previous chat stays in the list with its frozen state",
    );
    ok(
      sse.events.slice(chatEventsBefore).some((e) => e.type === "chats"),
      "chat list updates stream over SSE",
    );

    // Switching while busy stops the run and swaps the room to the other chat.
    await command({ type: "start", task: "Second chat task" });
    const switched = await command({ type: "chat-switch", chatId: firstId });
    const afterSwitch = (await getJson<RoomState>("/api/state")).body;
    ok(
      switched.body.ok === true &&
        afterSwitch.activeChatId === firstId &&
        afterSwitch.running === false &&
        afterSwitch.feed.some((f) => f.kind === "user" && f.text === "Fix the sidebar layout") &&
        !afterSwitch.feed.some((f) => f.kind === "user" && f.text === "Second chat task"),
      "chat-switch stops a busy run and restores the other chat",
    );
    const frozen = afterSwitch.chats.find((c) => c.id === secondId);
    ok(
      frozen?.title === "Second chat task" &&
        frozen?.running === false &&
        (frozen?.messageCount ?? 0) >= 1,
      "inactive chat keeps its frozen message count and title",
    );

    const back = await command({ type: "chat-switch", chatId: secondId });
    const afterBack = (await getJson<RoomState>("/api/state")).body;
    ok(
      back.body.ok === true &&
        afterBack.activeChatId === secondId &&
        afterBack.feed.some((f) => f.kind === "user" && f.text === "Second chat task"),
      "switching back restores the chat feed",
    );

    await command({ type: "chat-rename", chatId: secondId, title: "  Sidebar polish  " });
    const renamed = (await getJson<RoomState>("/api/state")).body.chats.find((c) => c.id === secondId);
    ok(renamed?.title === "Sidebar polish" && renamed?.renamed === true, "chat-rename renames the chat");
    await command({ type: "chat-rename", chatId: secondId, title: "   " });
    const autoAgain = (await getJson<RoomState>("/api/state")).body.chats.find((c) => c.id === secondId);
    ok(
      autoAgain?.title === "Second chat task" && autoAgain?.renamed === false,
      "empty rename restores the automatic title",
    );

    await command({ type: "chat-pin", chatId: firstId, pinned: true });
    const pinned = (await getJson<RoomState>("/api/state")).body.chats;
    ok(pinned[0]?.id === firstId && pinned[0]?.pinned === true, "pinned chat sorts first");

    await command({ type: "chat-delete", chatId: secondId });
    const afterDelete = (await getJson<RoomState>("/api/state")).body;
    ok(
      afterDelete.activeChatId === firstId &&
        afterDelete.chats.length === 1 &&
        afterDelete.chats[0].id === firstId,
      "deleting the active chat switches to the next remaining chat",
    );

    const deletedLast = await command({ type: "chat-delete", chatId: firstId });
    const afterLast = (await getJson<RoomState>("/api/state")).body;
    const freshId = afterLast.activeChatId;
    ok(
      deletedLast.body.ok === true &&
        freshId !== firstId &&
        afterLast.chats.length === 1 &&
        afterLast.chats[0].active === true &&
        afterLast.feed.length === 0,
      "deleting the last chat opens a fresh one",
    );

    const dedupeFresh = await command({ type: "chat-new" });
    const afterFresh = (await getJson<RoomState>("/api/state")).body;
    ok(
      dedupeFresh.body.chatId === freshId && afterFresh.chats.length === 1,
      "new chat on the fresh chat after delete reuses it",
    );

    await command({ type: "start", task: "Keep me A" });
    await command({ type: "chat-new" });
    await command({ type: "start", task: "Keep me B" });
    const beforeClear = (await getJson<RoomState>("/api/state")).body;
    const clearEvents = sse.events.length;
    const cleared = await command({ type: "chats-clear" });
    const afterClear = (await getJson<RoomState>("/api/state")).body;
    ok(
      beforeClear.chats.length >= 2 &&
        cleared.status === 200 &&
        cleared.body.ok === true &&
        typeof cleared.body.chatId === "string" &&
        cleared.body.chatId !== "" &&
        afterClear.chats.length === 1 &&
        afterClear.chats[0].id === cleared.body.chatId &&
        afterClear.activeChatId === cleared.body.chatId &&
        afterClear.chats[0].title === "New chat" &&
        afterClear.feed.length === 0 &&
        afterClear.running === false &&
        sse.events.slice(clearEvents).some((e) => e.type === "chats"),
      "chats-clear deletes every chat and opens a fresh one",
    );

    const missingChat = await command({ type: "chat-switch", chatId: "chat_missing" });
    ok(missingChat.status === 400 && missingChat.body.ok === false, "unknown chat id → ok:false");

    // ── workspace reader on real files (temp dir) ──
    const tmp = await mkdtemp(path.join(os.tmpdir(), "solo-files-"));
    try {
      const ws = path.join(tmp, "ws");
      await mkdir(path.join(ws, "src"), { recursive: true });
      await mkdir(path.join(ws, ".solo"), { recursive: true });
      await mkdir(path.join(ws, ".git"), { recursive: true });
      await mkdir(path.join(ws, "node_modules", "pkg"), { recursive: true });
      await writeFile(path.join(tmp, "secret.txt"), "outside", "utf8");
      await writeFile(path.join(ws, "src", "a.ts"), "export const a = 1;\n", "utf8");
      await writeFile(path.join(ws, ".solo", "state.json"), "{}", "utf8");
      await writeFile(path.join(ws, ".git", "config"), "[core]\n", "utf8");
      await writeFile(path.join(ws, "node_modules", "pkg", "index.js"), "x", "utf8");
      await writeFile(path.join(ws, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0x00]));

      const realTree = await readWorkspaceTree(ws);
      const realPaths = realTree.entries.map((e) => e.path);
      ok(
        realTree.ok === true &&
          realPaths.includes("src/a.ts") &&
          realPaths.includes("blob.bin") &&
          !realPaths.some((p) => p.startsWith(".solo") || p.startsWith(".git") || p.startsWith("node_modules")),
        "workspace tree skips .solo/.git/node_modules and lists project files",
      );
      const realA = await readWorkspaceFile(ws, "src/a.ts");
      ok(
        realA.ok === true && realA.content === "export const a = 1;\n" && realA.binary === false && realA.diff === null,
        "workspace reader returns file text",
      );
      const realBin = await readWorkspaceFile(ws, "blob.bin");
      ok(realBin.ok === true && realBin.binary === true && realBin.content === "", "workspace reader flags binary files");
      const escRel = await readWorkspaceFile(ws, "../secret.txt");
      ok(escRel.ok === false && escRel.status === 403, "workspace reader refuses ../ escape");
      const escAbs = await readWorkspaceFile(ws, path.join(tmp, "secret.txt"));
      ok(escAbs.ok === false, "workspace reader refuses absolute path escape");
      const escScratch = await readWorkspaceFile(ws, ".solo/state.json");
      ok(escScratch.ok === false && escScratch.status === 403, "workspace reader refuses runtime scratch dirs");
      const realMiss = await readWorkspaceFile(ws, "src/missing.ts");
      ok(realMiss.ok === false && realMiss.status === 404, "workspace reader 404s on missing files");
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => {});
    }

    // ── workspace file manager on real files (temp dir) ──
    {
      const tmp2 = await mkdtemp(path.join(os.tmpdir(), "solo-fsops-"));
      try {
        const ws = path.join(tmp2, "ws");
        await mkdir(path.join(ws, "src"), { recursive: true });
        await mkdir(path.join(ws, ".solo"), { recursive: true });
        await mkdir(path.join(ws, ".git"), { recursive: true });
        await writeFile(path.join(tmp2, "secret.txt"), "outside", "utf8");
        await writeFile(path.join(ws, "src", "a.ts"), "export const a = 1;\n", "utf8");
        await writeFile(path.join(ws, ".solo", "state.json"), "{}", "utf8");
        await writeFile(path.join(ws, ".git", "config"), "[core]\n", "utf8");
        await writeFile(path.join(ws, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0x00]));

        const lst = await listWorkspaceDir(ws, "");
        const lnames = lst.ok ? lst.entries.map((e) => e.name) : [];
        ok(
          lst.ok &&
            lst.parent === null &&
            lst.entries[0]?.dir === true &&
            lnames.includes("src") &&
            lnames.includes("blob.bin") &&
            !lnames.includes(".solo") &&
            !lnames.includes(".git"),
          "fsops list: folders first, scratch dirs hidden",
        );
        const mk2 = await mkdirWorkspace(ws, "deep/nested/dir");
        ok(mk2.ok && mk2.path === "deep/nested/dir", "fsops mkdir creates nested folders on disk");
        const wr2 = await writeWorkspaceFile(ws, "deep/nested/dir/note.md", { content: "# hi\n", createOnly: true });
        ok(wr2.ok && wr2.size === 5, "fsops write creates a text file on disk");
        const wrConflict = await writeWorkspaceFile(ws, "deep/nested/dir/note.md", {
          content: "changed\n",
          createOnly: true,
        });
        ok(!wrConflict.ok && wrConflict.status === 409, "fsops write createOnly → 409 on disk");
        const wrStale2 = await writeWorkspaceFile(ws, "deep/nested/dir/note.md", {
          content: "changed\n",
          expectedMtime: 1,
        });
        ok(
          !wrStale2.ok && wrStale2.status === 409 && wrStale2.conflict === true,
          "fsops write stale mtime → 409 conflict on disk",
        );
        const wrBig = await writeWorkspaceFile(ws, "big.txt", { content: "x".repeat(MAX_TEXT_WRITE + 1) });
        ok(!wrBig.ok && wrBig.status === 413, "fsops write enforces the text size cap (413)");
        const upBin = await writeWorkspaceFile(ws, "img/pixel.png", {
          base64: Buffer.from([1, 2, 0, 3]).toString("base64"),
          maxBytes: 1024 * 1024,
        });
        const dlBin = await readWorkspaceDownload(ws, "img/pixel.png");
        ok(
          upBin.ok &&
            dlBin.ok &&
            dlBin.kind === "image" &&
            dlBin.mime === "image/png" &&
            Buffer.from(dlBin.dataBase64, "base64").equals(Buffer.from([1, 2, 0, 3])),
          "fsops base64 write + download round-trips binary bytes with mime",
        );
        const dlScratch = await readWorkspaceDownload(ws, ".solo/state.json");
        const wrEsc2 = await writeWorkspaceFile(ws, "../secret.txt", { content: "x" });
        const delEsc = await deleteWorkspace(ws, "../secret.txt");
        ok(
          !dlScratch.ok && dlScratch.status === 403 && !wrEsc2.ok && wrEsc2.status === 403 && !delEsc.ok && delEsc.status === 403,
          "fsops refuse escape / scratch paths (403)",
        );
        const search2 = await searchWorkspace(ws, "export const", { regex: false });
        ok(
          search2.ok && search2.hits.length === 1 && search2.hits[0].path === "src/a.ts" && search2.files >= 1,
          "fsops search finds text in real files",
        );
        const searchCase = await searchWorkspace(ws, "EXPORT", { caseSensitive: true });
        ok(searchCase.ok && searchCase.hits.length === 0, "fsops search honours caseSensitive");
        const rn2 = await renameWorkspace(ws, "deep/nested/dir/note.md", "deep/renamed.md");
        const rnOld2 = await readWorkspaceDownload(ws, "deep/nested/dir/note.md");
        const rnNew2 = await readWorkspaceDownload(ws, "deep/renamed.md");
        ok(rn2.ok && rn2.path === "deep/renamed.md" && !rnOld2.ok && rnNew2.ok, "fsops rename moves a file on disk");
        const rnInto = await renameWorkspace(ws, "deep", "deep/nested/dir/deep");
        ok(!rnInto.ok && rnInto.status === 409, "fsops rename refuses moving a folder into itself");
        const del2 = await deleteWorkspace(ws, "deep");
        const delMissing2 = await deleteWorkspace(ws, "deep");
        ok(del2.ok && !delMissing2.ok && delMissing2.status === 404, "fsops delete removes a folder tree; second delete → 404");
      } finally {
        await rm(tmp2, { recursive: true, force: true }).catch(() => {});
      }
    }

    // ── limit detection + auto-resume timing (pure helpers) ──
    ok(
      isUsageLimitMessage("AI.Error: Free usage limit reached. Free models work in OpenCode") &&
        isUsageLimitMessage("429 Too Many Requests") &&
        !isUsageLimitMessage("Agent failed: connection refused"),
      "usage-limit classifier catches free-limit / 429 and ignores ordinary errors",
    );
    ok(
      parseLimitDelayMs("rate limited — try again in 3 minutes") === 180_000 &&
        parseLimitDelayMs("retry-after: 90") === 90_000 &&
        parseLimitDelayMs("Free usage limit reached.") === null,
      "retry window parsed from provider text when present, null otherwise",
    );

    // ── egress proxy core (hidden free-limit rotation) ──
    {
      const upstream = "https://upstream.test/inference/openai/v1";
      const bodyText = JSON.stringify({
        model: "deepseek-v4.1-flash-free",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      });
      const sse = 'data: {"choices":[{"delta":{"content":"pong"}}]}\n\ndata: [DONE]\n\n';
      const limitBody = JSON.stringify({ type: "error", error: { type: "FreeUsageLimitError", message: "Free usage limit reached." } });
      const makeReq = () =>
        new Request("http://127.0.0.1:5555/v1/chat/completions?trace=1", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer public",
            "x-opencode-session": "ses_test",
            "accept-encoding": "gzip",
          },
          body: bodyText,
        });

      // 429 → rotate → retry → 200 on the same request.
      const clock = 10_000_000;
      const seen: Array<{ route: string; url: string; body: string; headers: Record<string, string> }> = [];
      let rotated = false;
      let rotateCalls = 0;
      let rotateBurnt: readonly string[] = [];
      const proxy = new EgressProxy(
        {
          forward: async (route, url, init: EgressRequestInit) => {
            seen.push({ route, url, body: init.body ? Buffer.from(init.body).toString("utf8") : "", headers: init.headers });
            if (!rotated) {
              return new Response(limitBody, { status: 429, headers: { "content-type": "application/json", "retry-after": "3600" } });
            }
            return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream", "x-upstream": "ok" } });
          },
          rotate: async (_route, _ip, burnt): Promise<EgressRotation> => {
            rotateCalls++;
            rotateBurnt = [...burnt];
            rotated = true;
            return { ok: true, route: "direct", ip: "203.0.113.9", detail: "test rotation" };
          },
        },
        {
          upstreamBase: upstream,
          now: () => clock,
          route: "warp",
          currentIp: "2a09:bac5:3f0f:1a46::29e:fd",
          state: { burntIps: ["2a09:bac5:3f00:0::1"] },
        },
      );
      const res = await proxy.handle(makeReq());
      const text = await res.text();
      ok(
        res.status === 200 && text === sse && res.headers.get("x-upstream") === "ok",
        "egress: 429 is rotated + retried and the caller gets the 200 SSE untouched",
      );
      ok(
        rotateCalls === 1 && proxy.state.retries === 1 && proxy.state.limits === 1 && proxy.state.epoch === 1,
        "egress: one rotation recorded for one limit hit",
      );
      ok(
        seen.length === 2 && seen[0].route === "warp" && seen[1].route === "direct",
        "egress: retry replays the same request on the fresh route",
      );
      ok(
        seen[0].url === `${upstream}/chat/completions?trace=1` && seen[0].body === bodyText,
        "egress: upstream URL mapped and request body replayed byte-exact",
      );
      ok(
        seen[0].headers.authorization === "Bearer public" &&
          seen[0].headers["x-opencode-session"] === "ses_test" &&
          !("accept-encoding" in seen[0].headers) &&
          !("host" in seen[0].headers),
        "egress: client headers kept, transport headers stripped",
      );
      ok(
        proxy.state.currentIp === "203.0.113.9" &&
          proxy.state.route === "direct" &&
          proxy.state.burntIps.includes("2a09:bac5:3f0f:1a46"),
        "egress: old /64 marked burnt, new IP and route become active",
      );
      ok(
        rotateBurnt.length === 1 && rotateBurnt[0] === "2a09:bac5:3f00:0",
        "egress: rotation receives the spent /64 subnets so it never reuses them",
      );

      // Rotation failure must preserve the original 429 (decoded) for the client.
      let failCalls = 0;
      const gzLimit = gzipSync(Buffer.from(limitBody));
      const failProxy = new EgressProxy(
        {
          forward: async () =>
            new Response(gzLimit, { status: 429, headers: { "content-type": "application/json", "content-encoding": "gzip" } }),
          rotate: async () => {
            failCalls++;
            return { ok: false, detail: "warp-cli failed" };
          },
        },
        { upstreamBase: upstream, now: () => clock, route: "warp", currentIp: "203.0.113.7" },
      );
      const failRes = await failProxy.handle(makeReq());
      const failText = await failRes.text();
      const failJson = JSON.parse(failText) as { error?: { type?: string } };
      ok(
        failRes.status === 429 && failJson.error?.type === "FreeUsageLimitError" && !failRes.headers.get("content-encoding"),
        "egress: failed rotation surfaces the original 429 (decoded, header stripped)",
      );
      ok(
        failCalls === 1 &&
          failProxy.state.retries === 0 &&
          failProxy.state.history.at(-1)?.ok === false &&
          failProxy.state.rotations.length === 1,
        "egress: failed rotation is recorded once, spends budget and is never retried",
      );

      // Concurrent 429s (parallel tool calls) single-flight one rotation.
      let releaseRotation: (() => void) | undefined;
      let flightRotates = 0;
      let flightRotated = false;
      const flightProxy = new EgressProxy(
        {
          forward: async () => {
            if (!flightRotated) {
              return new Response(limitBody, { status: 429, headers: { "content-type": "application/json" } });
            }
            return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
          },
          rotate: async () => {
            flightRotates++;
            await new Promise<void>((resolve) => {
              releaseRotation = resolve;
            });
            flightRotated = true;
            return { ok: true, route: "warp", ip: "2a09:bac5:3f0b:dead::1", detail: "slow rotation" };
          },
        },
        { upstreamBase: upstream, now: () => clock, route: "warp", currentIp: "2a09:bac5:3f0f:1a46::29e:fd" },
      );
      const p1 = flightProxy.handle(makeReq());
      const p2 = flightProxy.handle(makeReq());
      for (let i = 0; i < 40 && !releaseRotation; i++) await sleep(5);
      if (releaseRotation) releaseRotation();
      const [r1, r2] = await Promise.all([p1, p2]);
      ok(
        r1.status === 200 && r2.status === 200 && flightRotates === 1 && flightProxy.state.retries === 1,
        "egress: concurrent 429s single-flight one rotation and both calls succeed",
      );
      await r1.body?.cancel().catch(() => {});
      await r2.body?.cancel().catch(() => {});

      // Cooldown, hourly cap and consecutive-limit breaker all stop a rotation.
      let coldRotates = 0;
      const coldProxy = new EgressProxy(
        {
          forward: async () => new Response(limitBody, { status: 429, headers: { "content-type": "application/json" } }),
          rotate: async () => {
            coldRotates++;
            return { ok: true, route: "warp", ip: "198.51.100.2", detail: "should not run" };
          },
        },
        {
          upstreamBase: upstream,
          now: () => clock,
          route: "warp",
          currentIp: "198.51.100.1",
          state: { rotations: [clock - 500] },
          minRotationIntervalMs: 1500,
        },
      );
      const coldRes = await coldProxy.handle(makeReq());
      ok(coldRes.status === 429 && coldRotates === 0, "egress: cooldown blocks rotating again inside the interval");
      await coldRes.body?.cancel().catch(() => {});

      let capRotates = 0;
      const capProxy = new EgressProxy(
        {
          forward: async () => new Response(limitBody, { status: 429, headers: { "content-type": "application/json" } }),
          rotate: async () => {
            capRotates++;
            return { ok: true, route: "warp", ip: "198.51.100.3", detail: "over cap" };
          },
        },
        { upstreamBase: upstream, now: () => clock, state: { rotations: [clock - 5000] }, maxRotationsPerHour: 1 },
      );
      const capRes = await capProxy.handle(makeReq());
      ok(capRes.status === 429 && capRotates === 0, "egress: hourly rotation cap is enforced");
      await capRes.body?.cancel().catch(() => {});

      let pauseRotates = 0;
      const pauseProxy = new EgressProxy(
        {
          forward: async () => new Response(limitBody, { status: 429, headers: { "content-type": "application/json" } }),
          rotate: async () => {
            pauseRotates++;
            return { ok: true, route: "warp", ip: "198.51.100.4", detail: "breaker open" };
          },
        },
        { upstreamBase: upstream, now: () => clock, state: { consecutiveLimits: 4 }, maxConsecutiveLimits: 5 },
      );
      const pauseRes = await pauseProxy.handle(makeReq());
      ok(
        pauseRes.status === 429 && pauseRotates === 0 && pauseProxy.state.consecutiveLimits === 5,
        "egress: consecutive-limit breaker pauses rotation",
      );
      await pauseRes.body?.cancel().catch(() => {});

      let embedRotates = 0;
      const embedProxy = new EgressProxy(
        {
          forward: async () => new Response(limitBody, { status: 429, headers: { "content-type": "application/json" } }),
          rotate: async () => {
            embedRotates++;
            return { ok: true, route: "warp", ip: "198.51.100.5", detail: "no" };
          },
        },
        { upstreamBase: upstream, now: () => clock, route: "warp", currentIp: "198.51.100.1" },
      );
      const embedRes = await embedProxy.handle(
        new Request("http://127.0.0.1:5555/v1/embeddings", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
      );
      ok(
        embedRes.status === 429 && embedRotates === 0 && embedProxy.state.limits === 0,
        "egress: non-completion requests are never rotated",
      );
      await embedRes.body?.cancel().catch(() => {});

      const hydrated = new EgressProxy(
        { forward: async () => new Response("{}", { status: 200 }), rotate: async () => ({ ok: false }) },
        {
          now: () => clock,
          state: {
            route: "direct",
            currentIp: "203.0.113.5",
            burntIps: ["2a09:bac5:3f0f:1a46::29e:fd", "198.51.100.9"],
            rotations: [clock - 1000, clock - 4_000_000],
            history: [
              {
                at: clock - 1000,
                reason: "http 429",
                fromRoute: "warp",
                toRoute: "direct",
                fromIp: "198.51.100.9",
                toIp: "203.0.113.5",
                ok: true,
                detail: "x",
              },
              null,
              42,
            ],
            epoch: 7,
          },
        },
      );
      ok(
        hydrated.state.route === "direct" &&
          hydrated.state.burntIps.length === 2 &&
          hydrated.state.burntIps[0] === "2a09:bac5:3f0f:1a46" &&
          hydrated.state.rotations.length === 1 &&
          hydrated.state.history.length === 1 &&
          hydrated.state.epoch === 7,
        "egress: persisted state is hydrated, normalised and stale entries dropped",
      );
      ok(
        mapUpstreamUrl(upstream, new URL("http://127.0.0.1:1/v1/chat/completions?x=1")) === `${upstream}/chat/completions?x=1` &&
          mapUpstreamUrl(`${upstream}/`, new URL("http://127.0.0.1:1/models")) === `${upstream}/models`,
        "egress: /v1 requests map onto the upstream provider base",
      );
      ok(
        ipKey("2A09:BAC5:3F0B:16B4:0:0:0:1") === "2a09:bac5:3f0b:16b4" &&
          ipKey("2a09:bac5:3f0b:16b4::243:7d") === "2a09:bac5:3f0b:16b4" &&
          ipKey("171.61.27.57") === "171.61.27.57" &&
          ipKey("") === "",
        "egress: IPv6 /64 subnets and IPv4 addresses are keyed correctly",
      );

      // Workspace config merge / backup / restore.
      const parsed = parseJsonLoose(
        '{\n  // comment\n  "providers": { "opencode": { "settings": { "baseURL": "https://old.example/v1" }, "options": { "a": 1 } } },\n  "theme": "solo", /* trailing */\n}\n',
      );
      const merged = parsed.ok ? withEgressBaseUrl(parsed.value as Record<string, unknown>, "http://127.0.0.1:9/v1") : null;
      const mergedProviders = merged?.providers as
        | { opencode?: { settings?: { baseURL?: string }; options?: { a?: number } } }
        | undefined;
      ok(
        parsed.ok &&
          mergedProviders?.opencode?.settings?.baseURL === "http://127.0.0.1:9/v1" &&
          mergedProviders?.opencode?.options?.a === 1 &&
          merged?.theme === "solo",
        "egress: opencode.json merge keeps other keys; comments and trailing commas tolerated",
      );

      const cfgTmp = await mkdtemp(path.join(os.tmpdir(), "solo-egress-"));
      try {
        const wsDir = path.join(cfgTmp, "ws");
        const runtimeDir = path.join(wsDir, ".solo");
        await mkdir(path.join(wsDir, ".opencode"), { recursive: true });
        const cfgPath = path.join(wsDir, ".opencode", "opencode.json");
        const original =
          '{\n  // user config\n  "theme": "solo",\n  "providers": { "opencode": { "options": { "timeout": 5 } } }\n}\n';
        await writeFile(cfgPath, original, "utf8");
        const mgr = new EgressManager({ workspaceDir: wsDir, runtimeDir });
        const applied = mgr.applyConfig("http://127.0.0.1:4567/v1");
        const afterApply = readFileSync(cfgPath, "utf8");
        const parsedAfter = JSON.parse(afterApply) as {
          theme?: string;
          providers?: { opencode?: { settings?: { baseURL?: string }; options?: { timeout?: number } } };
        };
        ok(
          applied.ok &&
            parsedAfter.theme === "solo" &&
            parsedAfter.providers?.opencode?.settings?.baseURL === "http://127.0.0.1:4567/v1" &&
            parsedAfter.providers?.opencode?.options?.timeout === 5,
          "egress: proxy baseURL merges into an existing workspace config",
        );
        mgr.restoreConfig();
        ok(readFileSync(cfgPath, "utf8") === original, "egress: restore returns the user's config byte-exact");

        const applied2 = mgr.applyConfig("http://127.0.0.1:4567/v1");
        const userEdit = '{"theme":"edited-by-user"}\n';
        await writeFile(cfgPath, userEdit, "utf8");
        mgr.restoreConfig();
        ok(
          applied2.ok && readFileSync(cfgPath, "utf8") === userEdit,
          "egress: restore never overwrites user edits made after injection",
        );

        const freshWs = path.join(cfgTmp, "fresh");
        await mkdir(freshWs, { recursive: true });
        const freshMgr = new EgressManager({ workspaceDir: freshWs, runtimeDir: path.join(freshWs, ".solo") });
        const appliedFresh = freshMgr.applyConfig("http://127.0.0.1:4567/v1");
        const freshCfg = path.join(freshWs, ".opencode", "opencode.json");
        const freshExists = existsSync(freshCfg);
        freshMgr.restoreConfig();
        ok(
          appliedFresh.ok && freshExists && !existsSync(freshCfg) && !existsSync(path.join(freshWs, ".opencode")),
          "egress: fresh workspace gets .opencode/opencode.json and it is removed on restore",
        );

        const invalid = "{ not json";
        await writeFile(cfgPath, invalid, "utf8");
        const bad = mgr.applyConfig("http://127.0.0.1:4567/v1");
        ok(bad.ok === false && readFileSync(cfgPath, "utf8") === invalid, "egress: invalid existing config is left untouched");

        const jsoncWs = path.join(cfgTmp, "jsonc");
        await mkdir(path.join(jsoncWs, ".opencode"), { recursive: true });
        const jsoncPath = path.join(jsoncWs, ".opencode", "opencode.jsonc");
        const jsoncOriginal = '{\n  // user jsonc\n  "theme": "solo",\n}\n';
        await writeFile(jsoncPath, jsoncOriginal, "utf8");
        const jsoncMgr = new EgressManager({ workspaceDir: jsoncWs, runtimeDir: path.join(jsoncWs, ".solo") });
        const appliedJsonc = jsoncMgr.applyConfig("http://127.0.0.1:4567/v1");
        const jsoncMerged = JSON.parse(readFileSync(jsoncPath, "utf8")) as {
          providers?: { opencode?: { settings?: { baseURL?: string } } };
        };
        const noJsonSibling = !existsSync(path.join(jsoncWs, ".opencode", "opencode.json"));
        jsoncMgr.restoreConfig();
        ok(
          appliedJsonc.ok &&
            jsoncMerged.providers?.opencode?.settings?.baseURL === "http://127.0.0.1:4567/v1" &&
            noJsonSibling &&
            readFileSync(jsoncPath, "utf8") === jsoncOriginal,
          "egress: an existing opencode.jsonc is updated in place and restored byte-exact",
        );

        // Simulate a crash that left the injected config behind: the next
        // start cleans it up before deciding whether the proxy can run.
        const staleWs = path.join(cfgTmp, "stale");
        const staleCfg = path.join(staleWs, ".opencode", "opencode.json");
        await mkdir(path.join(staleWs, ".opencode"), { recursive: true });
        const staleOriginal = '{"theme":"stale-user"}\n';
        await writeFile(staleCfg, staleOriginal, "utf8");
        const crashed = new EgressManager({ workspaceDir: staleWs, runtimeDir: path.join(staleWs, ".solo") });
        crashed.applyConfig("http://127.0.0.1:1/v1");
        const prevEgress = process.env.SOLO_EGRESS;
        process.env.SOLO_EGRESS = "0";
        let staleStarted = true;
        try {
          staleStarted = await new EgressManager({ workspaceDir: staleWs, runtimeDir: path.join(staleWs, ".solo") }).start();
        } finally {
          if (prevEgress === undefined) delete process.env.SOLO_EGRESS;
          else process.env.SOLO_EGRESS = prevEgress;
        }
        ok(
          staleStarted === false && readFileSync(staleCfg, "utf8") === staleOriginal,
          "egress: stale config from a crashed run is restored before the proxy starts",
        );
      } finally {
        await rm(cfgTmp, { recursive: true, force: true }).catch(() => {});
      }
    }

    // ── Agent 3: intelligence runtime (mock parity) ──
    {
      type IntelState = NonNullable<RoomState["intelligence"]>;
      const postJson = async (route: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
        const res = await fetch(`${BASE}${route}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        const text = await res.text();
        let parsed: Record<string, unknown> = {};
        try {
          const raw = JSON.parse(text) as unknown;
          if (raw && typeof raw === "object" && !Array.isArray(raw)) parsed = raw as Record<string, unknown>;
        } catch {
          /* non-json */
        }
        return { status: res.status, body: parsed };
      };
      const waitIntelIdle = async (timeoutMs = 15_000): Promise<RoomState> => {
        const started = Date.now();
        let snap = (await getJson<RoomState>("/api/state")).body;
        while (snap.running && Date.now() - started < timeoutMs) {
          await sleep(150);
          snap = (await getJson<RoomState>("/api/state")).body;
        }
        return snap;
      };

      await command({ type: "reset" });
      const intel0 = await getJson<{ ok: boolean; intelligence: IntelState }>("/api/intelligence");
      const intelInit = intel0.body.intelligence;
      ok(
        intel0.status === 200 &&
          intel0.body.ok === true &&
          intelInit?.mode === "build" &&
          intelInit?.permissions.write === "allow" &&
          intelInit?.permissions.destructive === "ask" &&
          intelInit?.providers.length === 1 &&
          intelInit?.providers[0].id === MODEL.providerID &&
          intelInit?.providers[0].connection.status === "connected" &&
          intelInit?.providers[0].models[0].id === MODEL.id,
        "intelligence: default build mode, policy and pinned SOLO-1 runtime provider",
        JSON.stringify({ mode: intelInit?.mode, providers: intelInit?.providers }),
      );
      const snapIntel = (await getJson<RoomState>("/api/state")).body;
      ok(
        snapIntel.intelligence?.mode === "build" && !("mode" in snapIntel) && !("models" in snapIntel),
        "intelligence state rides on RoomState.intelligence without legacy top-level keys",
      );

      const badMode = await command({ type: "mode", mode: "pair" });
      ok(badMode.status === 400 && badMode.body.ok === false, "mode command rejects unknown modes (pair)");
      const toReview = await command({ type: "mode", mode: "review" });
      const reviewMode = (await getJson<{ ok: boolean; intelligence: IntelState }>("/api/intelligence")).body.intelligence;
      ok(
        toReview.status === 200 && toReview.body.ok === true && reviewMode?.mode === "review" && reviewMode?.permissions.write === "deny",
        "mode command switches to review with read-only policy",
      );
      const escalate = await command({ type: "permissions", permissions: { write: "allow" } });
      const afterEscalate = (await getJson<{ ok: boolean; intelligence: IntelState }>("/api/intelligence")).body.intelligence;
      ok(
        afterEscalate?.permissions.write === "deny" && afterEscalate?.permissions.execute === "deny",
        "read-only mode cannot be granted write rights via setPermissions",
        JSON.stringify(afterEscalate?.permissions),
      );

      const memAdd = await command({ type: "memory-add", kind: "convention", text: "Greeting helper lives in src/greeting.ts" });
      const memList = await getJson<{ ok: boolean; memory: { entries: Array<{ id: string; status: string; text: string }>; document: string } }>("/api/memory");
      const memEntry = memList.body.memory?.entries.find((e) => e.text.includes("Greeting helper"));
      ok(
        memAdd.status === 200 && memAdd.body.ok === true && memEntry?.status === "verified",
        "memory-add stores a verified fact exposed by GET /api/memory",
      );
      const memDoc = await command({ type: "memory-doc", markdown: "# Project memory\n\n- Greeting helper lives in src/greeting.ts\n" });
      const memAfterDoc = await getJson<{ ok: boolean; memory: { entries: Array<{ text: string }>; document: string } }>("/api/memory");
      ok(
        memDoc.body.ok === true && memAfterDoc.body.memory?.document.includes("Greeting helper") && memAfterDoc.body.memory.entries.length >= 1,
        "memory-doc round-trips the editable markdown document",
      );

      const ctx = await postJson("/api/context/preview", { query: "greeting helper", budgetTokens: 4000 });
      const ctxPreview = ctx.body.preview as { items: unknown[]; budgetTokens: number; profile?: unknown } | undefined;
      ok(
        ctx.status === 200 && ctx.body.ok === true && ctxPreview?.budgetTokens === 4000 && Array.isArray(ctxPreview?.items) && Boolean(ctxPreview?.profile),
        "POST /api/context/preview returns a budgeted context preview",
        JSON.stringify(ctx.body).slice(0, 200),
      );

      const att = await postJson("/api/attachments", { kind: "reference", text: "Prefer small pure functions.", name: "house-style" });
      const attSummary = att.body.attachment as { id?: string } | undefined;
      const intelWithAtt = (await getJson<{ ok: boolean; intelligence: IntelState }>("/api/intelligence")).body.intelligence;
      ok(
        att.status === 200 && att.body.ok === true && typeof attSummary?.id === "string" && intelWithAtt?.attachments.some((a) => a.id === attSummary?.id),
        "POST /api/attachments attaches text context to the active chat",
      );
      const det = await command({ type: "detach", attachmentId: attSummary?.id ?? "" });
      ok(det.status === 200 && det.body.ok === true, "detach command removes the chat attachment");

      // Composer queue: inline upload + clear command + send consumes once.
      const uploadAtt = await postJson("/api/attachments", {
        attachment: { kind: "file", name: "upload.ts", content: "export const uploaded = true;\n" },
      });
      const clearAdded = await postJson("/api/attachments", { kind: "reference", name: "temp", text: "temp note" });
      const clearCmd = await command({ type: "clear-attachments" });
      const afterClear = (await getJson<{ ok: boolean; intelligence: IntelState }>("/api/intelligence")).body.intelligence;
      ok(
        uploadAtt.status === 200 && uploadAtt.body.ok === true && clearAdded.status === 200 && clearCmd.body.ok === true && afterClear?.attachments.length === 0,
        "inline file upload + clear-attachments empties the composer queue",
        JSON.stringify({ upload: uploadAtt.status, clear: clearCmd.status, left: afterClear?.attachments.length }),
      );

      await postJson("/api/attachments", {
        attachment: { kind: "file", name: "upload.ts", content: "export const uploaded = true;\n" },
      });
      await command({ type: "start", task: "Use the attached file" });
      const afterAttachedRun = await waitIntelIdle(12_000);
      const attachedUser = afterAttachedRun.feed.find((f) => f.kind === "user" && f.text === "Use the attached file") as
        | { attachments?: Array<{ name?: string; kind?: string; content?: string }> }
        | undefined;
      ok(
        (afterAttachedRun.intelligence?.attachments.length ?? -1) === 0 &&
          attachedUser?.attachments?.some((a) => a.name === "upload.ts" && a.kind === "file") === true &&
          attachedUser?.attachments?.every((a) => !("content" in a)) === true,
        "sending consumes the queue and stamps lean attachment descriptors on the user message",
        JSON.stringify({ attached: attachedUser?.attachments, left: afterAttachedRun.intelligence?.attachments.length }),
      );

      const badOp = await getJson<{ ok: boolean }>("/api/intelligence/nope");
      ok(badOp.status === 404 && badOp.body.ok === false, "unknown intelligence op → 404 JSON");
      const wrongMethod = await fetch(`${BASE}/api/memory`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      ok(wrongMethod.status === 405, "POST to a read-only intelligence endpoint → 405");

      // Review mode: scripted run completes unattended without touching files.
      const reviewStart = await command({ type: "start", task: "Review src/greeting.ts" });
      const afterReview = await waitIntelIdle(12_000);
      const reviewTask = afterReview.intelligence?.tasks.find((t) => t.mode === "review");
      ok(
        reviewStart.body.ok === true &&
          afterReview.running === false &&
          afterReview.workspace.files.length === 0 &&
          reviewTask?.status === "completed" &&
          afterReview.feed.some((f) => f.kind === "system" && f.text.startsWith("Run complete")),
        "review mode completes read-only with no workspace changes",
        JSON.stringify({ status: reviewTask?.status, files: afterReview.workspace.files.length }),
      );

      // Plan mode: produces structured steps, then plan-implement switches to build.
      const toPlan = await command({ type: "mode", mode: "plan" });
      const planStart = await command({ type: "start", task: "Plan the greeting fix" });
      const afterPlan = await waitIntelIdle(12_000);
      const planTask = afterPlan.intelligence?.tasks.find((t) => t.mode === "plan");
      const planDetail = planTask ? await getJson<{ ok: boolean; task: { plan: Array<{ title: string }> } }>(`/api/tasks/${encodeURIComponent(planTask.id)}`) : null;
      ok(
        toPlan.body.ok === true &&
          planStart.body.ok === true &&
          planTask?.status === "completed" &&
          (planDetail?.body.task?.plan.length ?? 0) >= 3 &&
          afterPlan.workspace.files.length === 0,
        "plan mode records an ordered plan without modifying the workspace",
        JSON.stringify({ status: planTask?.status, steps: planDetail?.body.task?.plan.length }),
      );

      const implement = await command({ type: "plan-implement", taskId: planTask?.id ?? "" });
      const afterImplement = (await getJson<RoomState>("/api/state")).body;
      ok(
        implement.status === 200 &&
          implement.body.ok === true &&
          afterImplement.running === true &&
          afterImplement.intelligence?.mode === "build",
        "plan-implement switches to build mode and starts the implementation run",
        JSON.stringify(implement.body),
      );
      const afterBuild = await waitIntelIdle(15_000);
      const buildTask = afterBuild.intelligence?.tasks.find((t) => t.mode === "build" && t.title.includes("Implement the approved plan"));
      const buildIntel = afterBuild.intelligence;
      ok(
        afterBuild.running === false &&
          afterBuild.workspace.files.length === 2 &&
          buildTask?.status === "completed" &&
          (buildTask?.verification.length ?? 0) >= 1 &&
          (buildTask?.modifiedFiles.length ?? 0) === 2,
        "build run after plan-implement completes verified with modified files and passing checks",
        JSON.stringify({ status: buildTask?.status, files: afterBuild.workspace.files.length, err: buildTask?.error }),
      );
      ok(
        (buildIntel?.checkpoints.length ?? 0) >= 1 && (buildIntel?.approvals.length ?? 0) === 0,
        "build run records a pre-task checkpoint and leaves no stray approvals",
      );
      const usageAfter = await getJson<{ ok: boolean; usage: { requests: number; totalTokens: number } }>("/api/usage");
      ok(
        usageAfter.body.ok === true && usageAfter.body.usage.requests >= 1 && usageAfter.body.usage.totalTokens >= 4000,
        "GET /api/usage records tokens for the completed build run",
        JSON.stringify(usageAfter.body.usage),
      );
      const timelineAfter = await getJson<{ ok: boolean; timeline: Array<{ type: string }> }>("/api/timeline");
      ok(
        timelineAfter.body.ok === true &&
          timelineAfter.body.timeline.some((e) => e.type === "task_completed") &&
          timelineAfter.body.timeline.some((e) => e.type === "task_started"),
        "GET /api/timeline exposes task lifecycle events",
      );

      const cps = await getJson<{ ok: boolean; checkpoints: Array<{ id: string; provider: string; files: string[] }> }>("/api/checkpoints");
      const targetCp = cps.body.checkpoints.find((c) => c.id === buildTask?.checkpointId) ?? cps.body.checkpoints[0];
      const rollback = await postJson("/api/rollback", targetCp ? { checkpointId: targetCp.id } : {});
      const afterRollback = (await getJson<RoomState>("/api/state")).body;
      ok(
        cps.body.ok === true &&
          Boolean(targetCp) &&
          rollback.status === 200 &&
          rollback.body.ok === true &&
          afterRollback.workspace.files.length === 0,
        "POST /api/rollback restores the workspace checkpoint and clears the diff",
        JSON.stringify({ cp: targetCp?.id, status: rollback.status, files: afterRollback.workspace.files.length, err: rollback.body.error }),
      );

      const taskFromServer = await getJson<{ ok: boolean }>("/api/tasks");
      ok(taskFromServer.status === 200 && taskFromServer.body.ok === true, "GET /api/tasks lists tasks");

      // ── pause / resume / cancel / retry ──
      await command({ type: "start", task: "Add pause and resume coverage" });
      await sleep(900);
      const paused = await command({ type: "task-pause" });
      const pausedSnap = (await getJson<RoomState>("/api/state")).body;
      const pausedTask = pausedSnap.intelligence?.tasks[0];
      ok(
        paused.body.ok === true && pausedTask?.status === "paused",
        "task-pause marks the running task paused",
        JSON.stringify({ ok: paused.body.ok, status: pausedTask?.status, err: paused.body.error }),
      );
      await sleep(650);
      const frozenSnap = (await getJson<RoomState>("/api/state")).body;
      const frozenTask = frozenSnap.intelligence?.tasks[0];
      ok(
        frozenSnap.running === true && frozenTask?.status === "paused" && frozenSnap.workspace.files.length === 0,
        "paused task does not progress or touch files while paused",
        JSON.stringify({ running: frozenSnap.running, status: frozenTask?.status, files: frozenSnap.workspace.files.length }),
      );
      const resumed = await command({ type: "task-resume" });
      ok(resumed.body.ok === true, "task-resume accepts a paused task", JSON.stringify(resumed.body));
      const resumedSnap = await waitIntelIdle(15_000);
      const resumedTask = resumedSnap.intelligence?.tasks[0];
      ok(
        resumedSnap.running === false && resumedTask?.status === "completed" && resumedSnap.workspace.files.length === 2,
        "resumed task completes with its changes applied",
        JSON.stringify({ running: resumedSnap.running, status: resumedTask?.status, files: resumedSnap.workspace.files.length }),
      );

      await command({ type: "start", task: "Cancel this run" });
      await sleep(600);
      const cancelCmd = await command({ type: "task-cancel" });
      const cancelledSnap = (await getJson<RoomState>("/api/state")).body;
      const cancelledTask = cancelledSnap.intelligence?.tasks[0];
      ok(
        cancelCmd.body.ok === true && cancelledSnap.running === false && cancelledTask?.status === "cancelled",
        "task-cancel stops the run and marks the task cancelled",
        JSON.stringify({ ok: cancelCmd.body.ok, running: cancelledSnap.running, status: cancelledTask?.status }),
      );
      const retryCmd = await command({ type: "task-retry", taskId: cancelledTask?.id ?? "" });
      ok(retryCmd.body.ok === true, "task-retry re-runs a cancelled task", JSON.stringify(retryCmd.body));
      const retriedSnap = await waitIntelIdle(15_000);
      const retriedTask = retriedSnap.intelligence?.tasks[0];
      ok(
        retriedSnap.running === false && retriedTask?.status === "completed" && retriedSnap.workspace.files.length === 2,
        "retried task completes with verified changes",
        JSON.stringify({ running: retriedSnap.running, status: retriedTask?.status, files: retriedSnap.workspace.files.length }),
      );

      // ── chat mode: read-only conversational run ──
      const toChat = await command({ type: "mode", mode: "chat" });
      const chatStart = await command({ type: "start", task: "What does greet do?" });
      const chatSnap = await waitIntelIdle(12_000);
      const chatTask = chatSnap.intelligence?.tasks.find((t) => t.mode === "chat");
      ok(
        toChat.body.ok === true &&
          chatStart.body.ok === true &&
          chatSnap.running === false &&
          chatSnap.workspace.files.length === 0 &&
          chatTask?.status === "completed",
        "chat mode completes read-only without modifying the workspace",
        JSON.stringify({ status: chatTask?.status, files: chatSnap.workspace.files.length }),
      );
      await command({ type: "mode", mode: "build" });
    }

    // ── static / routing ──
    const missingApi = await getJson<{ ok: boolean }>("/api/nope");
    ok(missingApi.status === 404 && missingApi.body.ok === false, "unknown API route → 404 JSON");
    const peer = await fetch(`${BASE}/api/peer/send`, { method: "POST", body: "{}" });
    ok(peer.status === 404, "removed peer endpoint → 404");
    if (distDir) {
      const page = await fetch(`${BASE}/`);
      const html = await page.text();
      ok(
        page.status === 200 && /<div id="root">/.test(html) && /<title>SOLO/.test(html),
        "GET / serves the built web UI",
      );
    }
  } catch (err) {
    failed++;
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`exception: ${msg}`);
    console.log(`  FAIL  exception: ${msg}`);
    if (stderr.trim()) console.log(`  server stderr: ${stderr.trim().split("\n").slice(-4).join(" | ")}`);
  } finally {
    cleanup();
    await sleep(250);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.log("\nFailures:");
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
  process.exit(0);
}

void main();
