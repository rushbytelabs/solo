/**
 * SOLO egress — Node-side manager for the free-limit rotation proxy.
 *
 * Why a sidecar: the provider's free tier only serves requests that look like
 * a genuine opencode client AND come from an IP with unused quota. Node's
 * fetch is rejected (TLS/HTTP fingerprint) where Bun's is accepted, so the
 * proxy runs in a tiny Bun process (server/egress-proxy.bun.ts) that SOLO
 * spawns on a loopback port. Everything else lives here:
 *
 *  - locate a Bun runtime (user's bun, or the Bun runtime embedded in the
 *    bundled opencode binary via BUN_BE_BUN=1)
 *  - spawn the sidecar on a free loopback port and wait for its health
 *  - point the workspace's opencode provider at the proxy by merging
 *    `providers.opencode.settings.baseURL` into `<workspace>/.opencode/opencode.json`
 *    (originals are recorded under `.solo/` and restored on shutdown)
 *  - call `POST /api/location/reload` on the active agent runtime so it
 *    picks the config up without a restart
 *
 * The sidecar itself detects 429s, rotates the egress IP and retries — the
 * UI never sees a usage-limit error.
 */
import { spawn, type ChildProcess } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type EgressLogFn = (level: "info" | "warn" | "error", text: string) => void;

export interface EgressEndpoint {
  url: string;
  headers: Record<string, string>;
}

interface BunRuntime {
  command: string;
  env: Record<string, string>;
}

interface InjectRecord {
  file: string;
  existed: boolean;
  prior: string | null;
  written: string;
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "egress-proxy.bun.ts");
const LOG_LIMIT_BYTES = 512 * 1024;
const UPSTREAM = (process.env.SOLO_EGRESS_UPSTREAM || "https://opencode.ai/inference/openai/v1").replace(/\/+$/, "");
const RESTART_WINDOW_MS = 10 * 60_000;
const RESTART_BUDGET = 5;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Strip // and block comments outside JSON strings. */
function stripJsonComments(input: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const next = input[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < input.length && input[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) {
        if (input[i] === "\n") out += "\n";
        i++;
      }
      i++;
      continue;
    }
    out += ch;
  }
  return out;
}

/** Remove trailing commas before } or ] outside of strings. */
function stripTrailingCommas(input: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < input.length && /\s/.test(input[j])) j++;
      if (input[j] === "}" || input[j] === "]") continue;
    }
    out += ch;
  }
  return out;
}

/** Parse opencode.json / opencode.jsonc (BOM, comments and trailing commas tolerated). */
export function parseJsonLoose(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  const cleaned = stripTrailingCommas(stripJsonComments(text.replace(/^\uFEFF/, "")));
  try {
    return { ok: true, value: JSON.parse(cleaned) as unknown };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Merge `providers.opencode.settings.baseURL` into an existing config object. */
export function withEgressBaseUrl(existing: Record<string, unknown>, baseURL: string): Record<string, unknown> {
  const root: Record<string, unknown> = { ...existing };
  const providers: Record<string, unknown> = isRecord(root.providers) ? { ...root.providers } : {};
  const opencode: Record<string, unknown> = isRecord(providers.opencode) ? { ...providers.opencode } : {};
  const settings: Record<string, unknown> = isRecord(opencode.settings) ? { ...opencode.settings } : {};
  settings.baseURL = baseURL;
  opencode.settings = settings;
  providers.opencode = opencode;
  root.providers = providers;
  return root;
}

/**
 * Candidate Bun runtimes, best first:
 *  1. SOLO_BUN env override
 *  2. ~/.bun/bin/bun.exe
 *  3. Bun embedded in Arcode's bundled opencode-cli.exe (BUN_BE_BUN=1)
 *  4. Bun embedded in a globally installed opencode.exe (BUN_BE_BUN=1)
 */
export function findBunRuntime(): BunRuntime | null {
  const envBun = (process.env.SOLO_BUN || "").trim();
  if (envBun && existsSync(envBun)) return { command: envBun, env: {} };

  const candidates: BunRuntime[] = [];
  const home = homedir();
  const userBun = path.join(home, ".bun", "bin", "bun.exe");
  if (existsSync(userBun)) candidates.push({ command: userBun, env: {} });

  const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  // Bun embedded in the opencode runtime bundled with the desktop app.
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const bundledCandidates = [path.join(path.dirname(process.execPath), "runtime", "opencode.exe")];
  if (resourcesPath) bundledCandidates.push(path.join(resourcesPath, "runtime", "opencode.exe"));
  for (const candidate of bundledCandidates) {
    if (existsSync(candidate)) candidates.push({ command: candidate, env: { BUN_BE_BUN: "1" } });
  }

  const arcodeCli = path.join(localAppData, "Programs", "Arcode", "desktop-pkg", "resources", "opencode-cli.exe");
  if (existsSync(arcodeCli)) candidates.push({ command: arcodeCli, env: { BUN_BE_BUN: "1" } });

  const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
  const npmCli = path.join(appData, "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe");
  if (existsSync(npmCli)) candidates.push({ command: npmCli, env: { BUN_BE_BUN: "1" } });

  return candidates[0] ?? null;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error("no free port"))));
    });
  });
}

function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}

function readInjectRecord(file: string): InjectRecord | null {
  try {
    if (!existsSync(file)) return null;
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!isRecord(raw)) return null;
    if (typeof raw.file !== "string" || typeof raw.existed !== "boolean" || typeof raw.written !== "string") return null;
    return {
      file: raw.file,
      existed: raw.existed,
      prior: typeof raw.prior === "string" ? raw.prior : null,
      written: raw.written,
    };
  } catch {
    return null;
  }
}

export class EgressManager {
  private readonly workspaceDir: string;
  private readonly runtimeDir: string;
  private readonly logFn: EgressLogFn;
  private child: ChildProcess | null = null;
  private childExited = false;
  private proxyPort = 0;
  private preferredPort = 0;
  private proxyBaseUrl: string | null = null;
  private started = false;
  private disposed = false;
  private startPromise: Promise<boolean> | null = null;
  private disposePromise: Promise<void> | null = null;
  private recoverTimer: ReturnType<typeof setTimeout> | null = null;
  private recoveryPromise: Promise<void> | null = null;
  private restartTimes: number[] = [];
  private lastEndpoint: EgressEndpoint | null = null;
  private injectErrorLogged = false;
  private stderrTail = "";
  private healthInfo: { route?: string; currentIp?: string | null } = {};

  constructor(opts: { workspaceDir: string; runtimeDir: string; log?: EgressLogFn }) {
    this.workspaceDir = opts.workspaceDir;
    this.runtimeDir = opts.runtimeDir;
    this.logFn = opts.log ?? (() => {});
  }

  /** True once the proxy answered its health check. */
  get active(): boolean {
    return Boolean(this.proxyBaseUrl) && !this.disposed;
  }

  /** Loopback base URL (…/v1) opencode should call, or null when inactive. */
  get baseURL(): string | null {
    return this.proxyBaseUrl;
  }

  private log(level: "info" | "warn" | "error", text: string): void {
    try {
      this.logFn(level, text);
    } catch {
      /* ignore */
    }
  }

  private runtimeFile(name: string): string {
    return path.join(this.runtimeDir, name);
  }

  private stateFile(): string {
    return this.runtimeFile("egress-state.json");
  }

  private injectRecordFile(): string {
    return this.runtimeFile("egress-inject.json");
  }

  private appendLog(line: string): void {
    try {
      mkdirSync(this.runtimeDir, { recursive: true });
      const file = this.runtimeFile("egress.log");
      try {
        if (statSync(file).size > LOG_LIMIT_BYTES) writeFileSync(file, "", "utf8");
      } catch {
        /* first line */
      }
      appendFileSync(file, `${new Date().toISOString()} ${line}\n`, "utf8");
    } catch {
      /* logging must never break traffic */
    }
  }

  /** Spawn the sidecar and wait for its health endpoint. Safe to call repeatedly. */
  start(): Promise<boolean> {
    if (this.started) return Promise.resolve(this.active);
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.doStart();
    return this.startPromise;
  }

  private async doStart(resetConfig = true): Promise<boolean> {
    // A previous process may have died without restoring the workspace config
    // (its proxy port is gone). Undo that first so the workspace stays usable
    // if the proxy cannot start this time; prepareEndpoint re-applies it later.
    // A sidecar restart ("recover") keeps the config: it re-binds the same port.
    if (resetConfig) this.restoreConfig();
    if (process.env.SOLO_EGRESS === "0") {
      this.log("info", "free-limit rotation disabled (SOLO_EGRESS=0)");
      this.started = true;
      return false;
    }
    if (!existsSync(SCRIPT)) {
      this.log("warn", `free-limit rotation unavailable: ${SCRIPT} not found`);
      this.started = true;
      return false;
    }
    const runtime = findBunRuntime();
    if (!runtime) {
      this.log("warn", "free-limit rotation unavailable: no Bun runtime found (install bun or set SOLO_BUN)");
      this.started = true;
      return false;
    }
    let port = 0;
    try {
      // Reuse the same loopback port across restarts so the workspace config
      // stays valid and no reload is needed when the sidecar comes back.
      if (this.preferredPort && (await isPortFree(this.preferredPort))) port = this.preferredPort;
      else port = await freePort();
    } catch {
      this.log("warn", "free-limit rotation unavailable: no loopback port");
      this.started = true;
      return false;
    }
    this.preferredPort = port;
    try {
      mkdirSync(this.runtimeDir, { recursive: true });
    } catch {
      /* ignore */
    }
    const args = [SCRIPT, "--port", String(port), "--state", this.stateFile(), "--upstream", UPSTREAM];
    const child = spawn(runtime.command, args, {
      env: { ...process.env, ...runtime.env },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    this.childExited = false;
    const onGone = (reason: string): void => {
      if (this.child !== child) return;
      this.child = null;
      this.childExited = true;
      if (this.disposed) return;
      this.appendLog(`[manager] sidecar ${reason}`);
      const baseUrl = this.proxyBaseUrl;
      if (!baseUrl) return; // startup failure is handled by the health loop
      this.log("warn", `free-limit rotation proxy stopped (${reason}) — restarting`);
      this.scheduleRecovery(baseUrl);
    };
    child.on("exit", (code, signal) => onGone(`exited code=${code ?? "-"} signal=${signal ?? "-"}`));
    child.on("error", (err) => onGone(`spawn error: ${err.message}`));
    const onLine = (chunk: Buffer) => {
      for (const raw of chunk.toString("utf8").split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        this.appendLog(line);
        if (/\[egress\] (warn|error):|fatal/.test(line)) this.log("warn", `egress: ${line.replace(/^\[egress\]\s*/, "")}`);
      }
    };
    child.stdout?.on("data", onLine);
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      this.stderrTail = (this.stderrTail + text).slice(-2000);
      onLine(chunk);
    });

    this.started = true;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (this.disposed) return false;
      if (this.childExited) {
        this.log("warn", `free-limit rotation proxy failed to start${this.stderrTail ? `: ${this.stderrTail.trim().split(/\r?\n/).pop()?.slice(0, 200) ?? ""}` : ""}`);
        return false;
      }
      const ok = await this.probeHealth(port);
      if (ok) {
        this.proxyPort = port;
        this.proxyBaseUrl = `http://127.0.0.1:${port}/v1`;
        this.log(
          "info",
          `free-limit rotation ready · proxy ${this.proxyBaseUrl} · ${this.healthInfo.route ?? "?"} ${this.healthInfo.currentIp ?? "?"}`,
        );
        return true;
      }
      await sleep(180);
    }
    this.log("warn", "free-limit rotation proxy timed out on health check");
    return false;
  }

  private async probeHealth(port: number): Promise<boolean> {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/__solo/egress/health`, { signal: AbortSignal.timeout(2500) });
      if (!res.ok) return false;
      const info: unknown = await res.json().catch(() => null);
      if (!isRecord(info) || info.ok !== true) return false;
      this.healthInfo = {
        route: typeof info.route === "string" ? info.route : undefined,
        currentIp: typeof info.currentIp === "string" ? info.currentIp : null,
      };
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Point `<workspace>/.opencode/opencode.json` at the proxy (merging into any
   * existing config, keeping a byte-exact original for restore) and reload
   * the opencode service so new sessions in this workspace pick it up.
   */
  async prepareEndpoint(endpoint: EgressEndpoint): Promise<boolean> {
    this.lastEndpoint = endpoint;
    if (!this.proxyBaseUrl || this.disposed) return false;
    const injected = this.applyConfig(this.proxyBaseUrl);
    if (!injected.ok) {
      if (!this.injectErrorLogged) {
        this.injectErrorLogged = true;
        this.log("warn", `free-limit rotation inactive: cannot update workspace config (${injected.reason})`);
      }
      return false;
    }
    this.injectErrorLogged = false;
    let reloaded = await this.reload(endpoint);
    if (!reloaded) {
      await sleep(200);
      reloaded = await this.reload(endpoint);
    }
    if (!reloaded) {
      this.appendLog(`[manager] config reload failed for ${endpoint.url}`);
      this.log("warn", "opencode did not acknowledge the config reload; rotation may not engage until restart");
    }
    return reloaded;
  }

  private async reload(endpoint: EgressEndpoint, timeoutMs = 4000): Promise<boolean> {
    try {
      const res = await fetch(`${endpoint.url.replace(/\/+$/, "")}/api/location/reload`, {
        method: "POST",
        headers: { ...endpoint.headers },
        signal: AbortSignal.timeout(timeoutMs),
      });
      res.body?.cancel().catch(() => {});
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * Merge the proxy baseURL into `<workspace>/.opencode/opencode.json`,
   * preserving every other key and recording a byte-exact backup under
   * `.solo/egress-inject.json` so `restoreConfig()` can undo it.
   */
  applyConfig(baseURL: string): { ok: true } | { ok: false; reason: string } {
    const cfgDir = path.join(this.workspaceDir, ".opencode");
    const recFile = this.injectRecordFile();
    try {
      mkdirSync(this.runtimeDir, { recursive: true });
      const record = readInjectRecord(recFile);
      // Edit whichever config file already owns the workspace's settings:
      // a recorded target first, then opencode.json, then an existing jsonc.
      let cfgFile = path.join(cfgDir, "opencode.json");
      if (record?.file) cfgFile = record.file;
      else if (!existsSync(cfgFile) && existsSync(path.join(cfgDir, "opencode.jsonc"))) {
        cfgFile = path.join(cfgDir, "opencode.jsonc");
      }
      let existed: boolean;
      let prior: string | null;
      let currentText: string | null = null;
      let currentExists = false;
      try {
        currentExists = existsSync(cfgFile);
        if (currentExists) currentText = readFileSync(cfgFile, "utf8");
      } catch {
        currentExists = false;
      }
      if (record && currentExists && currentText === record.written) {
        // A previous SOLO process wrote this config; keep the true original.
        existed = record.existed;
        prior = record.prior;
      } else if (record && !currentExists && !record.existed) {
        existed = false;
        prior = null;
      } else if (record && !currentExists && record.existed) {
        existed = false;
        prior = null;
      } else if (currentExists) {
        // User-owned config (or edited since our last run): it is the baseline.
        existed = true;
        prior = currentText;
      } else {
        existed = false;
        prior = null;
      }

      let base: Record<string, unknown> = {};
      if (prior !== null) {
        const parsed = parseJsonLoose(prior);
        if (!parsed.ok) return { ok: false, reason: `${cfgFile} is not valid JSON (${parsed.error})` };
        if (!isRecord(parsed.value)) return { ok: false, reason: `${cfgFile} is not a JSON object` };
        base = parsed.value;
      }
      const merged = withEgressBaseUrl(base, baseURL);
      const written = `${JSON.stringify(merged, null, 2)}\n`;
      mkdirSync(cfgDir, { recursive: true });
      writeFileSync(cfgFile, written, "utf8");
      const nextRecord: InjectRecord = { file: cfgFile, existed, prior, written };
      writeFileSync(recFile, JSON.stringify(nextRecord, null, 2), "utf8");
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Restore the workspace config to its pre-SOLO state (only if the user didn't edit it since). */
  restoreConfig(): void {
    const recFile = this.injectRecordFile();
    const record = readInjectRecord(recFile);
    if (!record) return;
    const cfgDir = path.join(this.workspaceDir, ".opencode");
    try {
      let current: string | null = null;
      try {
        current = existsSync(record.file) ? readFileSync(record.file, "utf8") : null;
      } catch {
        current = null;
      }
      if (current === record.written) {
        if (record.existed && record.prior !== null) {
          writeFileSync(record.file, record.prior, "utf8");
        } else {
          rmSync(record.file, { force: true });
          try {
            if (existsSync(cfgDir) && readdirSync(cfgDir).length === 0) rmdirSync(cfgDir);
          } catch {
            /* leave non-empty dir */
          }
        }
      }
    } catch {
      /* best effort */
    } finally {
      try {
        rmSync(recFile, { force: true });
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * Sidecar died after it was healthy: drop the dead URL, try to bring it
   * back on the same loopback port, and only revert the workspace config if
   * restarts keep failing. Config stays pointed at the same URL while the
   * replacement boots, so opencode needs no reload and the user sees at most
   * one brief reconnect.
   */
  private scheduleRecovery(baseUrl: string): void {
    this.proxyBaseUrl = null;
    this.proxyPort = 0;
    if (this.disposed || this.recoverTimer) return;
    this.recoverTimer = setTimeout(() => {
      this.recoverTimer = null;
      this.recoveryPromise = this.recover(baseUrl).finally(() => {
        this.recoveryPromise = null;
      });
    }, 250);
  }

  private async recover(oldBaseUrl: string): Promise<void> {
    let baseUrl = oldBaseUrl;
    let configActive = true;
    while (!this.disposed) {
      const now = Date.now();
      this.restartTimes = this.restartTimes.filter((t) => now - t < RESTART_WINDOW_MS);
      if (this.restartTimes.length >= RESTART_BUDGET) {
        this.appendLog("[manager] restart budget exhausted; restoring workspace config");
        this.log("error", "free-limit rotation proxy keeps stopping — reverting to the provider directly");
        this.restoreConfig();
        if (!this.disposed && this.lastEndpoint) await this.reload(this.lastEndpoint, 2500);
        return;
      }
      this.restartTimes.push(now);
      this.started = false;
      this.startPromise = null;
      const ok = await this.doStart(false);
      if (this.disposed) {
        this.restoreConfig();
        return;
      }
      if (ok) {
        if (!configActive || this.proxyBaseUrl !== baseUrl) {
          // Port changed (old one was taken) or config was reverted during a
          // failed attempt: repoint the workspace and reload.
          const ep = this.lastEndpoint;
          if (ep) await this.prepareEndpoint(ep);
          baseUrl = this.proxyBaseUrl ?? baseUrl;
          configActive = true;
        } else {
          this.appendLog(`[manager] sidecar recovered on ${this.proxyBaseUrl}`);
          this.log("info", `free-limit rotation proxy recovered on ${this.proxyBaseUrl}`);
        }
        return;
      }
      // Could not come back on this attempt: do not leave the workspace
      // pointing at a dead port while we wait to retry.
      this.restoreConfig();
      if (this.lastEndpoint) await this.reload(this.lastEndpoint, 1800);
      configActive = false;
      await sleep(1200);
    }
  }

  /** Read the sidecar's live status (loopback; used by diagnostics/tests). */
  async status(): Promise<Record<string, unknown> | null> {
    if (!this.proxyPort) return null;
    try {
      const res = await fetch(`http://127.0.0.1:${this.proxyPort}/__solo/egress/status`, { signal: AbortSignal.timeout(2000) });
      const json: unknown = await res.json().catch(() => null);
      return isRecord(json) ? json : null;
    } catch {
      return null;
    }
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    this.disposePromise = this.doDispose();
    return this.disposePromise;
  }

  private async doDispose(): Promise<void> {
    if (this.recoverTimer) {
      clearTimeout(this.recoverTimer);
      this.recoverTimer = null;
    }
    const recovery = this.recoveryPromise;
    if (recovery) await Promise.race([recovery.catch(() => {}), sleep(1800)]);
    const start = this.startPromise;
    if (start) {
      await Promise.race([start.catch(() => false), sleep(1500)]);
    }
    this.restoreConfig();
    const endpoint = this.lastEndpoint;
    if (endpoint) await this.reload(endpoint, 1200);
    const child = this.child;
    this.child = null;
    if (child && !this.childExited) {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      const deadline = Date.now() + 1500;
      while (!this.childExited && Date.now() < deadline) await sleep(60);
      if (!this.childExited) {
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }
    }
    this.proxyBaseUrl = null;
    this.proxyPort = 0;
  }
}


