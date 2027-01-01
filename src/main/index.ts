/**
 * SOLO desktop shell — Electron main process.
 *
 * Owns the window and the lifecycle of the SOLO server bundle (out/server in
 * development, resources/server once packaged). The server runs in a
 * utilityProcess (Node) on a free loopback port; the window loads that URL so
 * the packaged app is the same app as the browser build: one server, one UI.
 *
 * The host never shares its Node context with the page: contextIsolation on,
 * nodeIntegration off, sandboxed preload exposing only version metadata and
 * the two workspace folder actions (native folder picker, reveal in Explorer).
 */
import {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  dialog,
  shell,
  utilityProcess,
  type UtilityProcess,
} from "electron";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
  closeSync,
} from "node:fs";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { disposeBrowserView, registerBrowserIpc } from "./browser";

const APP_NAME = "SOLO";
const SMOKE = process.argv.includes("--smoke");
const SMOKE_OUT = (() => {
  const flag = process.argv.find((a) => a.startsWith("--smoke-out="));
  return flag ? flag.slice("--smoke-out=".length) : process.env.SOLO_ELECTRON_SMOKE_OUT?.trim() || "";
})();
const HERE = __dirname; // out/main after electron-vite build
const APP_ID = "dev.solo.workspace";

app.setName(APP_NAME);
// Windows taskbar identity. Matches the AppUserModelID written on the installer
// shortcuts (installer/SOLO.iss) so pinning, grouping and notifications follow SOLO.
if (process.platform === "win32") app.setAppUserModelId(APP_ID);

// Unpackaged dev runs use their own data folder (%APPDATA%\SOLO Dev) so dev
// state never shows up as old data in the installed app (%APPDATA%\SOLO).
// Explicit --user-data-dir (smoke tests) still wins.
const hasUserDataOverride = process.argv.some((a) => a === "--user-data-dir" || a.startsWith("--user-data-dir="));
if (!app.isPackaged && !hasUserDataOverride) {
  app.setPath("userData", path.join(app.getPath("appData"), `${APP_NAME} Dev`));
}

let mainWindow: BrowserWindow | null = null;
let server: UtilityProcess | null = null;
let serverOrigin: string | null = null;
let serverExited = false;
let exiting = false;
let smokeFailed = false;

interface ServerPaths {
  entry: string;
  webDir: string;
  runtimeBin: string;
  runtimeDir: string;
  /** Packaged: <userData>/data holds the default workspace (seeded on first run). */
  dataRoot: string;
  seedDir: string;
  logFile: string;
}

function resolvePaths(): ServerPaths {
  const appRoot = app.getAppPath(); // project root in dev, resources/app.asar when packaged
  const resources = process.resourcesPath;
  const entry = app.isPackaged
    ? path.join(resources, "server", "index.cjs")
    : path.join(appRoot, "out", "server", "index.cjs");
  const webDir = app.isPackaged ? path.join(resources, "web") : path.join(appRoot, "out", "renderer");
  const runtimeDir = app.isPackaged ? path.join(resources, "runtime") : path.join(appRoot, "runtime");
  const runtimeBin = path.join(runtimeDir, process.platform === "win32" ? "opencode.exe" : "opencode");
  const dataRoot = path.join(app.getPath("userData"), "data");
  mkdirSync(dataRoot, { recursive: true });
  // First-run workspace seed is an unpacked extraResource (plain files on disk).
  const seedDir = path.join(resources, "seed", "workspace");
  return { entry, webDir, runtimeBin, runtimeDir, dataRoot, seedDir, logFile: path.join(app.getPath("userData"), "logs", "server.log") };
}

/**
 * First run: copy the starter workspace (the static demo site from the repo's
 * workspace/) into user data. The marker also acts as the "factory clean" gate:
 * whatever a previous or older copy of SOLO left in the data folder was removed
 * by the installer / this reset; if anything still sits there (e.g. an older
 * build running from another folder wrote on its way out), it is wiped before
 * the seed is copied so a fresh install never shows someone else's files.
 *
 * The marker is written before the wipe. If the marker cannot be written the
 * data folder is left alone and the seed only fills a completely empty folder.
 */
function ensureSeedWorkspace(paths: ServerPaths): void {
  const target = path.join(paths.dataRoot, "workspace");
  const marker = path.join(paths.dataRoot, ".seeded-v1");
  if (!existsSync(marker)) {
    let committed = false;
    try {
      writeFileSync(marker, `${new Date().toISOString()}\n`);
      committed = true;
    } catch (err) {
      console.error("SOLO_ELECTRON_SEED marker failed", err);
    }
    if (committed) {
      rmSync(target, { recursive: true, force: true });
      mkdirSync(target, { recursive: true });
      if (existsSync(paths.seedDir)) {
        try {
          cpSync(paths.seedDir, target, { recursive: true });
        } catch (err) {
          console.error("SOLO_ELECTRON_SEED fail", err);
        }
      }
      return;
    }
    mkdirSync(target, { recursive: true });
    if (readdirSync(target).length === 0 && existsSync(paths.seedDir)) {
      try {
        cpSync(paths.seedDir, target, { recursive: true });
      } catch (err) {
        console.error("SOLO_ELECTRON_SEED fail", err);
      }
    }
    return;
  }
  mkdirSync(target, { recursive: true });
}

/** The folder the SOLO server runs against (mirrors the server's own resolution). */
function workspaceRootDir(): string {
  const argv = process.argv.slice(1);
  const wsFlag = argv.indexOf("--workspace");
  if (wsFlag >= 0 && argv[wsFlag + 1]) return path.resolve(argv[wsFlag + 1]);
  const envWs = (process.env.SOLO_WORKSPACE || "").trim();
  if (envWs) return path.resolve(envWs);
  return app.isPackaged
    ? path.join(app.getPath("userData"), "data", "workspace")
    : path.join(app.getAppPath(), "workspace");
}

/**
 * The folder the server is actually working in. The server is the source of
 * truth: "Open folder..." can switch the active workspace to any folder the
 * user picks, and the reveal action must follow it. Falls back to the static
 * boot workspace when the server is not reachable (or in mock mode, whose
 * workspace is virtual).
 */
async function activeWorkspaceRoot(): Promise<string> {
  if (serverOrigin) {
    try {
      const res = await fetch(`${serverOrigin}/api/state`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        const state = (await res.json()) as { workspace?: { directory?: unknown } };
        const dir = state.workspace?.directory;
        if (typeof dir === "string" && path.isAbsolute(dir) && existsSync(dir)) return path.resolve(dir);
      }
    } catch {
      /* server busy or switching — use the static root */
    }
  }
  return workspaceRootDir();
}

function senderAllowed(event: Electron.IpcMainInvokeEvent): boolean {
  return !!mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents;
}

/**
 * Folder IPC for the desktop shell:
 *  - `solo:pick-folder`  native OS folder picker ("Open folder..." — VS Code
 *    style). Returns the chosen absolute path, or null when cancelled.
 *  - `solo:open-folder`  show a workspace folder in the OS file manager.
 *    `rel` is confined to the active workspace root (traversal rejected),
 *    validated to be an existing directory, then handed to shell.openPath.
 */
function registerIpc(): void {
  ipcMain.handle("solo:pick-folder", async (event, defaultPath?: unknown) => {
    if (!senderAllowed(event)) return { ok: false, error: "Not allowed." };
    let start = await activeWorkspaceRoot();
    if (typeof defaultPath === "string" && defaultPath.trim()) {
      const candidate = path.resolve(defaultPath);
      try {
        if (statSync(candidate).isDirectory()) start = candidate;
      } catch {
        /* keep the active root as the starting folder */
      }
    }
    const options: Electron.OpenDialogOptions = {
      title: "Open folder",
      buttonLabel: "Open folder",
      defaultPath: start,
      properties: ["openDirectory", "createDirectory"],
    };
    try {
      const win = mainWindow;
      const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
      if (result.canceled || result.filePaths.length === 0) return { ok: true, path: null };
      return { ok: true, path: path.resolve(result.filePaths[0]) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle("solo:open-folder", async (event, rel?: unknown) => {
    if (!senderAllowed(event)) return { ok: false, error: "Not allowed." };
    const root = await activeWorkspaceRoot();
    let target = root;
    if (typeof rel === "string" && rel.trim()) {
      const candidate = path.resolve(root, rel);
      const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
      if (candidate !== root && !candidate.startsWith(prefix)) {
        return { ok: false, error: "Folder is outside the workspace." };
      }
      target = candidate;
    }
    try {
      if (!statSync(target).isDirectory()) return { ok: false, error: "Not a folder." };
    } catch {
      return { ok: false, error: "Folder does not exist." };
    }
    try {
      const err = await shell.openPath(target);
      return err ? { ok: false, error: err } : { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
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

function waitForHealth(url: string, timeoutMs: number): Promise<boolean> {
  const started = Date.now();
  return new Promise((resolve) => {
    const tick = async () => {
      if (serverExited) return resolve(false);
      try {
        const res = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1500) });
        if (res.ok) return resolve(true);
      } catch {
        /* not listening yet */
      }
      if (Date.now() - started > timeoutMs) return resolve(false);
      setTimeout(tick, 200);
    };
    void tick();
  });
}

function logLine(file: string, text: string): void {
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const fd = openSync(file, "a");
    writeSync(fd, `${new Date().toISOString()} ${text}\n`);
    closeSync(fd);
  } catch {
    /* logging must never break boot */
  }
}

/** Packaged GUI builds have no console: --smoke always leaves a JSON report file. */
function writeSmokeReport(payload: Record<string, unknown>): void {
  if (!SMOKE_OUT) return;
  try {
    mkdirSync(path.dirname(SMOKE_OUT), { recursive: true });
    writeFileSync(SMOKE_OUT, `${JSON.stringify(payload, null, 2)}\n`);
  } catch {
    /* best effort */
  }
}

function pipeServerOutput(child: UtilityProcess, logFile: string): void {
  const wire = (stream: NodeJS.ReadableStream | null | undefined, prefix: string) => {
    if (!stream) return;
    let buffered = "";
    stream.on("data", (chunk: Buffer | string) => {
      buffered += chunk.toString();
      const lines = buffered.split(/\r?\n/);
      buffered = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        console.log(`[server] ${line}`);
        logLine(logFile, `${prefix} ${line}`);
      }
    });
  };
  wire(child.stdout, "out");
  wire(child.stderr, "err");
}

async function startServer(paths: ServerPaths): Promise<string> {
  if (!existsSync(paths.entry)) {
    throw new Error(
      `SOLO server bundle missing at ${paths.entry}. Run "npm run build:desktop" before launching.`,
    );
  }
  if (!existsSync(path.join(paths.webDir, "index.html"))) {
    throw new Error(`SOLO web UI missing at ${paths.webDir}. Run "npm run build:desktop" before launching.`);
  }
  const port = await freePort();
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") env[k] = v;
  }
  // Never inherit Electron-only switches into the Node service.
  delete env.ELECTRON_RUN_AS_NODE;
  env.PORT = String(port);
  env.SOLO_STATIC_DIR = paths.webDir;
  if (app.isPackaged) {
    // Desktop data lives in %APPDATA%/SOLO: default workspace + infra registry.
    ensureSeedWorkspace(paths);
    env.SOLO_ROOT = paths.dataRoot;
    if (!env.SOLO_HOME) env.SOLO_HOME = path.join(app.getPath("userData"), "home");
  }
  if (existsSync(paths.runtimeBin)) {
    env.SOLO_RUNTIME_BIN = paths.runtimeBin;
    // The egress helper also probes resources/runtime for a Bun runtime, so a
    // clean machine without Bun or a global opencode install still gets it.
    env.PATH = `${paths.runtimeDir}${path.delimiter}${env.PATH || ""}`;
  }
  // Desktop CLI pass-through: `electron . --mock` / `--workspace <dir>`.
  const argv = process.argv.slice(1);
  if (argv.includes("--mock")) env.SOLO_MOCK = "1";
  const wsFlag = argv.indexOf("--workspace");
  if (wsFlag >= 0 && argv[wsFlag + 1]) env.SOLO_WORKSPACE = path.resolve(argv[wsFlag + 1]);

  if (process.env.SOLO_MOCK === "1" || process.env.SOLO_MOCK === "true") env.SOLO_MOCK = "1";

  const child = utilityProcess.fork(paths.entry, [], {
    serviceName: "SOLO Server",
    cwd: app.isPackaged ? paths.dataRoot : app.getAppPath(),
    env,
    stdio: "pipe",
  });
  server = child;
  serverExited = false;
  pipeServerOutput(child, paths.logFile);

  child.on("exit", (code) => {
    serverExited = true;
    if (server === child) server = null;
    // The server is the engine of the app: if it dies while we are running,
    // say so and close instead of leaving a dead window.
    if (!exiting && !SMOKE) {
      exiting = true;
      void dialog.showMessageBox({
        type: "error",
        title: `${APP_NAME} stopped`,
        message: "The SOLO service exited unexpectedly.",
        detail: `Exit code ${code ?? "unknown"}. See ${paths.logFile} for details.`,
      }).finally(() => app.exit(1));
    }
  });

  const url = `http://127.0.0.1:${port}`;
  const healthy = await waitForHealth(url, 45_000);
  if (!healthy) {
    await stopServer();
    throw new Error(`SOLO server did not become healthy on ${url}. See ${paths.logFile}.`);
  }
  return url;
}

/** Hard-stop the server tree (utility process + runtime + sidecar) if graceful shutdown stalls. */
function killServerTree(child: UtilityProcess): void {
  try {
    child.kill();
  } catch {
    /* already gone */
  }
  const pid = child.pid;
  if (process.platform === "win32" && pid) {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  }
}

async function stopServer(): Promise<void> {
  const child = server;
  if (!child) return;
  server = null;
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    child.once("exit", finish);
    try {
      child.postMessage({ type: "shutdown" });
    } catch {
      killServerTree(child);
    }
    setTimeout(() => {
      if (done) return;
      killServerTree(child);
    }, 1500);
  });
}

/**
 * The app draws its own chrome: no Electron menu bar (no File/Edit/View/Help).
 * Text fields keep native editing keys; right-click gets a native context menu
 * with the standard edit actions so copy/paste still works in the composer.
 */
function installMenus(win: BrowserWindow): void {
  const contents = win.webContents;
  contents.on("context-menu", (_event, params) => {
    const items: Electron.MenuItemConstructorOptions[] = [];
    if (params.isEditable) {
      items.push(
        { role: "cut", enabled: params.editFlags.canCut },
        { role: "copy", enabled: params.editFlags.canCopy },
        { role: "paste", enabled: params.editFlags.canPaste },
        { type: "separator" },
        { role: "selectAll" },
      );
    } else if (params.selectionText.trim()) {
      items.push({ role: "copy" });
    }
    if (!items.length) return;
    Menu.buildFromTemplate(items).popup({ window: win });
  });
  // Dev-only reload/devtools shortcuts; packaged builds have no hidden menu.
  if (!app.isPackaged) {
    contents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown") return;
      const key = input.key.toLowerCase();
      if (key === "f12" || (input.control && input.shift && key === "i")) {
        contents.toggleDevTools();
        event.preventDefault();
      } else if (key === "f5" || (input.control && key === "r")) {
        contents.reload();
        event.preventDefault();
      }
    });
  }
}

function hardenWindow(win: BrowserWindow, allowedOrigin: string): void {
  const contents = win.webContents;
  // Anything that wants a new window (preview "Open", docs links) goes to the
  // system browser, never a second uncontrolled Electron window.
  contents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") void shell.openExternal(url);
    } catch {
      /* ignore malformed */
    }
    return { action: "deny" };
  });
  contents.on("will-navigate", (event, url) => {
    if (url.startsWith(allowedOrigin)) return;
    event.preventDefault();
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") void shell.openExternal(url);
    } catch {
      /* ignore malformed */
    }
  });
  contents.session.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(permission === "clipboard-sanitized-write");
  });
}

function iconPath(): string | undefined {
  const candidates = app.isPackaged
    ? [path.join(process.resourcesPath, "icon.png"), path.join(process.resourcesPath, "icon.ico")]
    : [path.join(HERE, "..", "..", "resources", "icon.png")];
  return candidates.find((candidate) => existsSync(candidate));
}

async function createWindow(url: string): Promise<BrowserWindow> {
  const win = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 980,
    minHeight: 640,
    show: false,
    title: APP_NAME,
    backgroundColor: "#08080a",
    autoHideMenuBar: true,
    icon: iconPath(),
    webPreferences: {
      preload: path.join(HERE, "..", "preload", "index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
    },
  });
  win.setMenuBarVisibility(false);
  win.once("ready-to-show", () => {
    if (!SMOKE) win.show();
  });
  win.on("closed", () => {
    disposeBrowserView();
    if (mainWindow === win) mainWindow = null;
  });
  hardenWindow(win, url);
  installMenus(win);
  await win.loadURL(url);
  return win;
}

async function runSmoke(win: BrowserWindow): Promise<void> {
  // Prove the packaged shell really renders the SOLO UI with the preload bridge,
  // then exit non-zero if anything is missing.
  const consoleErrors: string[] = [];
  win.webContents.on("console-message", (event) => {
    if (event.level === "error") consoleErrors.push(String(event.message).slice(0, 200));
  });
  const probe = await win.webContents.executeJavaScript(
    `(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      for (let i = 0; i < 160; i++) {
        if (document.querySelector(".solo-app") && document.querySelector(".composer textarea")) break;
        await sleep(250);
      }
      await sleep(600);
      const revealButton = [...document.querySelectorAll(".fb-tool")].some((b) =>
        /reveal/i.test(b.textContent || ""),
      );
      let menuOpenFolder = false;
      let menuRevealFolder = false;
      const wsBtn = document.querySelector(".ah-ws");
      if (wsBtn) {
        wsBtn.click();
        await sleep(150);
        const items = [...document.querySelectorAll(".ah-pop-ws [role=menuitem]")].map((b) => b.textContent || "");
        menuOpenFolder = items.some((t) => /open folder/i.test(t) && !/reveal/i.test(t));
        menuRevealFolder = items.some((t) => /reveal/i.test(t));
        document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
        await sleep(80);
      }
      return {
        title: document.title,
        app: !!document.querySelector(".solo-app"),
        composer: !!document.querySelector(".composer textarea"),
        preload: !!(window.soloDesktop && window.soloDesktop.isDesktop),
        pickFolder: typeof window.soloDesktop?.pickFolder === "function",
        services: Object.keys(window.SoloServices || {}).sort().join(","),
        origin: location.origin,
        revealButton,
        menuOpenFolder,
        menuRevealFolder,
      };
    })()`,
    true,
  );
  const menuHidden = Menu.getApplicationMenu() === null && !win.isMenuBarVisible();
  // Folder bridges: pickFolder exists; reveal is confined (.. rejected), rejects
  // missing folders, and opens the active workspace folder in Explorer. The
  // probe then closes that Explorer window.
  const activeRoot = await activeWorkspaceRoot();
  const openFolder = await win.webContents.executeJavaScript(
    `(async () => {
      const api = window.soloDesktop;
      const attempt = async (rel) => {
        try { return await api.openFolder(rel); } catch (e) { return { ok: false, error: String(e) }; }
      };
      return { root: await attempt(""), escape: await attempt(".."), missing: await attempt("__solo_missing_folder__") };
    })()`,
    true,
  );
  if (openFolder?.root?.ok) {
    await new Promise((resolve) => setTimeout(resolve, 900));
    if (process.platform === "win32") {
      const rootUrl = pathToFileURL(activeRoot).href.replace(/'/g, "''");
      const script = `$u = '${rootUrl}'.TrimEnd('/'); (New-Object -ComObject Shell.Application).Windows() | Where-Object { $_.LocationURL -and $_.LocationURL.TrimEnd('/') -eq $u } | ForEach-Object { $_.Quit() }`;
      spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 10_000,
      });
    }
  }
  const folderOk = openFolder?.root?.ok === true && openFolder?.escape?.ok === false && openFolder?.missing?.ok === false;
  const ok =
    probe &&
    probe.app &&
    probe.composer &&
    probe.preload &&
    probe.pickFolder === true &&
    probe.services === "preview,tasks,terminal" &&
    consoleErrors.length === 0 &&
    menuHidden &&
    probe.revealButton === true &&
    probe.menuOpenFolder === true &&
    probe.menuRevealFolder === true &&
    folderOk &&
    typeof probe.origin === "string" &&
    probe.origin.startsWith("http://127.0.0.1:");
  const meta = {
    ...probe,
    consoleErrors,
    menuHidden,
    openFolder,
    userData: app.getPath("userData"),
    version: app.getVersion(),
    packaged: app.isPackaged,
  };
  console.log(`SOLO_ELECTRON_SMOKE ${ok ? "ok" : "fail"} ${JSON.stringify(meta)}`);
  writeSmokeReport({ ok: Boolean(ok), ...meta });
  if (!ok) smokeFailed = true;
  await quitCleanly(smokeFailed ? 1 : 0);
}

async function quitCleanly(code = 0): Promise<void> {
  if (exiting && !SMOKE) return;
  exiting = true;
  await stopServer();
  app.exit(code);
}

async function main(): Promise<void> {
  // Single instance, with a hand-over between different copies: launching
  // SOLO.exe from another folder (another install location, a new version, the
  // dev build) asks the running copy to quit and takes over instead of silently
  // focusing it. Same-file second launches just focus the existing window.
  const lockPayload = { exe: process.execPath, pid: process.pid };
  let gotLock = app.requestSingleInstanceLock(lockPayload);
  if (!gotLock) {
    const deadline = Date.now() + 12000;
    while (!gotLock && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      gotLock = app.requestSingleInstanceLock(lockPayload);
    }
  }
  if (!gotLock) {
    app.exit(0);
    return;
  }
  app.on("second-instance", (_event, _argv, _workingDirectory, additionalData) => {
    const otherExe = (additionalData as { exe?: unknown } | null | undefined)?.exe;
    if (typeof otherExe === "string" && otherExe) {
      const norm = (p: string) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
      if (norm(otherExe) !== norm(process.execPath)) {
        // A different copy of SOLO.exe was launched: step aside and free the lock.
        void quitCleanly(0);
        return;
      }
    }
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  registerIpc();
  registerBrowserIpc(() => mainWindow);

  app.on("window-all-closed", () => {
    void quitCleanly(0);
  });
  app.on("before-quit", (event) => {
    if (exiting) return;
    event.preventDefault();
    void quitCleanly(0);
  });

  await app.whenReady();
  const paths = resolvePaths();
  let url: string;
  try {
    url = await startServer(paths);
    serverOrigin = url;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`SOLO_ELECTRON_BOOT fail ${message}`);
    if (!SMOKE) {
      dialog.showErrorBox(`${APP_NAME} could not start`, message);
    } else {
      console.log(`SOLO_ELECTRON_SMOKE fail ${JSON.stringify({ message })}`);
      writeSmokeReport({ ok: false, stage: "boot", message });
    }
    app.exit(1);
    return;
  }
  Menu.setApplicationMenu(null);
  const win = await createWindow(url);
  mainWindow = win;
  if (SMOKE) {
    // Never let a packaged smoke run hang forever with no console output.
    setTimeout(() => {
      writeSmokeReport({ ok: false, stage: "timeout" });
      app.exit(1);
    }, 120_000);
    win.webContents.on("did-fail-load", (_event, code, description) => {
      writeSmokeReport({ ok: false, stage: "load", code, description });
      app.exit(1);
    });
    void runSmoke(win);
  }
}

main().catch((err) => {
  console.error("SOLO_ELECTRON_BOOT fail", err);
  app.exit(1);
});
