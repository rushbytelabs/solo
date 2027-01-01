/**
 * SOLO — owned agent runtime.
 *
 * Spawns a private runtime process on a free loopback port, parses its listen
 * URL and session password from stdout, and returns an authenticated endpoint
 * for LiveService. The runtime is a child of SOLO, so the app does not depend
 * on any other desktop app or pre-registered service being open.
 */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";

export interface RuntimeEndpoint {
  url: string;
  headers: Record<string, string>;
}

export interface OwnRuntime {
  endpoint: RuntimeEndpoint;
  pid: number | null;
  /** Called once if the process exits without stop() being requested. */
  onExit?: (code: number | null) => void;
  stop: () => Promise<void>;
}

const READY_TIMEOUT_MS = 30_000;
const RUNTIME_LOG_LIMIT_BYTES = 1024 * 1024;

const stripAnsi = (s: string): string => s.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
const redact = (s: string): string => s.replace(/server password\s+\S+/gi, "server password ***");

/** Candidate runtime binaries, most specific first. */
export function runtimeBinaries(): string[] {
  const found: string[] = [];
  const add = (candidate: string | undefined | null) => {
    if (!candidate) return;
    const resolved = path.resolve(candidate);
    if (!found.includes(resolved) && existsSync(resolved)) found.push(resolved);
  };
  const exeName = process.platform === "win32" ? "opencode.exe" : "opencode";

  add(process.env.SOLO_RUNTIME_BIN?.trim());

  // Bundled next to a packaged SOLO executable.
  const exeDir = path.dirname(process.execPath);
  add(path.join(exeDir, "runtime", exeName));
  add(path.join(exeDir, "runtime", "bin", exeName));
  // Bundled as an Electron extraResource (resources/runtime/opencode.exe).
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) add(path.join(resourcesPath, "runtime", exeName));

  // npm global install on Windows.
  const appData = process.env.APPDATA;
  if (appData) add(path.join(appData, "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe"));

  // PATH entries and their adjacent node_modules.
  const pathEnv = process.env.PATH || "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    add(path.join(dir, exeName));
    add(path.join(dir, "node_modules", "@opencode", "cli", "bin", exeName));
  }
  return found;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error("no free loopback port"))));
    });
  });
}

function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 5000,
      });
      return;
    } catch {
      /* fall through to kill */
    }
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* already gone */
  }
}

async function probe(url: string, headers: Record<string, string>): Promise<boolean> {
  try {
    const res = await fetch(`${url}/api/info`, { headers, signal: AbortSignal.timeout(1200) });
    if (!res.ok) return false;
    const info: unknown = await res.json().catch(() => null);
    return Boolean(info && typeof info === "object" && typeof (info as { version?: unknown }).version === "string");
  } catch {
    return false;
  }
}

/**
 * Start a private agent runtime and resolve once it is listening and answers
 * `/api/info`. Rejects with a short diagnostic when no binary exists or the
 * process fails to come up.
 */
export async function spawnOwnRuntime(opts: { cwd?: string; logFile?: string } = {}): Promise<OwnRuntime> {
  const bin = runtimeBinaries()[0];
  if (!bin) throw new Error("no agent runtime binary found");

  const port = await freePort();
  const args = ["serve", "--hostname", "127.0.0.1", "--port", String(port), "--print-logs", "--log-level", "info"];
  const child = spawn(bin, args, {
    cwd: opts.cwd,
    env: process.env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let logFile = opts.logFile ?? "";
  if (logFile) {
    try {
      mkdirSync(path.dirname(logFile), { recursive: true });
      writeFileSync(logFile, "");
    } catch {
      logFile = "";
    }
  }
  let logBytes = 0;
  const logLine = (stream: "out" | "err", text: string) => {
    if (!logFile) return;
    try {
      const line = `${new Date().toISOString()} [${stream}] ${redact(stripAnsi(text))}`;
      logBytes += Buffer.byteLength(line, "utf8");
      if (logBytes > RUNTIME_LOG_LIMIT_BYTES) {
        writeFileSync(logFile, "", "utf8");
        logBytes = 0;
      }
      appendFileSync(logFile, line);
    } catch {
      /* logging must never break the runtime */
    }
  };

  let stopping = false;
  let settled = false;
  let stdoutTail = "";
  let stderrTail = "";
  let listenUrl = "";
  let password = "";

  const handle: OwnRuntime = {
    endpoint: { url: "", headers: {} },
    pid: child.pid ?? null,
    stop: async () => {
      stopping = true;
      if (child.exitCode !== null || !child.pid) return;
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      const exited = await Promise.race([
        new Promise<boolean>((resolve) => child.once("exit", () => resolve(true))),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(child.exitCode !== null), 1500)),
      ]);
      if (!exited) killTree(child.pid);
    },
  };

  return await new Promise<OwnRuntime>((resolve, reject) => {
    let probeTimer: ReturnType<typeof setInterval> | null = null;
    let probing = false;

    const cleanup = () => {
      if (probeTimer) {
        clearInterval(probeTimer);
        probeTimer = null;
      }
      clearTimeout(deadline);
    };

    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      killTree(child.pid);
      reject(new Error(redact(message)));
    };

    const tryProbe = async () => {
      if (settled || probing || !listenUrl || !password) return;
      probing = true;
      const url = listenUrl.replace(/\/+$/, "");
      const headers: Record<string, string> = {
        "content-type": "application/json",
        authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
      };
      const ok = await probe(url, headers);
      probing = false;
      if (ok && !settled) {
        settled = true;
        cleanup();
        handle.endpoint = { url, headers };
        resolve(handle);
      }
    };

    const deadline = setTimeout(() => {
      const tail = (stderrTail || stdoutTail).trim().slice(-400);
      fail(`runtime did not become ready within ${READY_TIMEOUT_MS / 1000}s${tail ? `: ${tail}` : ""}`);
    }, READY_TIMEOUT_MS);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      logLine("out", chunk);
      stdoutTail = (stdoutTail + chunk).slice(-4000);
      const clean = stripAnsi(chunk);
      const urlMatch = clean.match(/server listening on (https?:\/\/\S+)/);
      if (urlMatch) listenUrl = urlMatch[1];
      const pwMatch = clean.match(/server password\s+(\S+)/);
      if (pwMatch) password = pwMatch[1];
      if (listenUrl && password && !probeTimer) {
        void tryProbe();
        probeTimer = setInterval(() => void tryProbe(), 120);
      }
    });
    child.stderr.on("data", (chunk: string) => {
      logLine("err", chunk);
      stderrTail = (stderrTail + chunk).slice(-4000);
    });
    child.once("error", (err) => fail(`runtime failed to start: ${err.message}`));
    child.once("exit", (code) => {
      if (!settled) {
        const tail = (stderrTail || stdoutTail).trim().slice(-400);
        settled = true;
        cleanup();
        reject(new Error(redact(`runtime exited before ready (code ${code ?? "?"})${tail ? `: ${tail}` : ""}`)));
        return;
      }
      if (stopping) return;
      try {
        handle.onExit?.(code);
      } catch {
        /* ignore listener errors */
      }
    });
  });
}
