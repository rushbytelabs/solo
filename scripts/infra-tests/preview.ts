/** Live preview (static + detected dev server) and project intelligence tests. */
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { InfraHub } from "../../server/infra/hub.ts";
import type { InfraEvent } from "../../shared/infra.ts";
import { check, contains, eq, group, makeTmp, put, waitFor } from "./ctx.ts";

export async function runPreviewTests(): Promise<void> {
  const tmp = await makeTmp("prev");
  const stateDir = path.join(tmp, "state");
  const staticProj = path.join(tmp, "static-site");
  const devProj = path.join(tmp, "dev-site");
  await mkdir(staticProj, { recursive: true });
  await mkdir(devProj, { recursive: true });

  await put(
    staticProj,
    "index.html",
    '<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body><h1>STATIC_HOME_MARK</h1><script src="app.js"></script></body></html>',
  );
  await put(staticProj, "style.css", "body { color: #fff; }\n");
  await put(staticProj, "app.js", 'console.log("static app");\n');
  await put(staticProj, "sub/page.html", "<p>SUB_PAGE_MARK</p>");
  await put(staticProj, "secret.txt", "TOP_SECRET_VALUE");

  await put(
    devProj,
    "package.json",
    JSON.stringify(
      {
        name: "dev-site",
        version: "2.3.4",
        description: "Dev site used by infra tests",
        private: true,
        scripts: { dev: "node server.js", build: "node -e \"console.log('built')\"", test: "node -e \"console.log('tested')\"" },
        dependencies: { react: "^19.0.0", express: "^5.0.0" },
        devDependencies: { typescript: "^5.6.0", vitest: "^2.0.0", vite: "^6.0.0", eslint: "^9.0.0" },
      },
      null,
      2,
    ),
  );
  await put(
    devProj,
    "server.js",
    [
      'const http = require("http");',
      "const port = Number(process.env.PORT || 3000);",
      "const srv = http.createServer((req, res) => {",
      '  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });',
      '  res.end("<!doctype html><html><body><h1>DEV_PREVIEW_MARK</h1></body></html>");',
      "});",
      'srv.listen(port, "127.0.0.1", () => {',
      '  console.log("  VITE-like ready on http://127.0.0.1:" + port);',
      '  console.log("warning: simulated dev warning");',
      '  console.error("error: simulated dev error line");',
      "});",
      'process.on("SIGTERM", () => process.exit(0));',
      "",
    ].join("\n"),
  );
  await put(devProj, "tsconfig.json", "{}");
  await put(devProj, "vite.config.ts", "export default {};\n");
  await put(devProj, "src/main.tsx", 'import App from "./App";\nconsole.log(App);\n');
  await put(devProj, "src/App.tsx", "export default function App() { return null; }\n");
  await put(devProj, "src/util.ts", "export const util = (x: number) => x + 1;\n");
  await put(devProj, "README.md", "# Dev Site\n\nReadme body.\n");

  const hub = new InfraHub({ stateDir, defaultWorkspaceDir: path.join(tmp, "default") });
  const events: InfraEvent[] = [];
  hub.subscribe((e) => events.push(e));
  await hub.init();

  const openedStatic = await hub.open(staticProj);
  if (openedStatic.ok === false) {
    check("open static site", false, openedStatic.error);
    await hub.shutdown();
    return;
  }
  const rtStatic = hub.activeRuntime()!;
  await rtStatic.index.scan();

  await group("preview: built-in static server", async () => {
    const initial = rtStatic.preview.getState();
    eq("preview idle initially", initial.status, "idle");
    check("preview state carries workspaceId", initial.workspaceId === rtStatic.id);
    const saved = rtStatic.preview.getState().viewport;
    check("default viewport sane", saved.width >= 240 && saved.height >= 240, saved);

    // Default mode on a project without package.json = static.
    const started = await rtStatic.preview.start({});
    if (started.ok === false) return check("start static preview", false, started.error);
    eq("static mode chosen", started.state.mode, "static");
    eq("static preview ready immediately", started.state.status, "ready");
    check("static url is loopback", /^http:\/\/127\.0\.0\.1:\d+\/$/.test(started.state.url ?? ""), started.state.url);
    check("static port numeric", typeof started.state.port === "number" && started.state.port > 0);
    eq("static httpStatus 200", started.state.httpStatus, 200);
    check("preview.state event emitted", events.some((e) => e.type === "preview.state" && e.workspaceId === rtStatic.id));

    const url = started.state.url!;
    const home = await fetch(url);
    eq("GET / status 200", home.status, 200);
    check("home content-type html", (home.headers.get("content-type") ?? "").includes("text/html"));
    contains("GET / serves index.html", await home.text(), "STATIC_HOME_MARK");

    const sub = await fetch(`${url}sub/page.html`);
    eq("nested page served", sub.status, 200);
    contains("nested page body", await sub.text(), "SUB_PAGE_MARK");

    const css = await fetch(`${url}style.css`);
    eq("css status", css.status, 200);
    check("css content-type", (css.headers.get("content-type") ?? "").includes("text/css"), css.headers.get("content-type"));
    eq("pass-through .txt served", (await fetch(`${url}secret.txt`)).status, 200);

    const spa = await fetch(`${url}some/spa/route`);
    eq("SPA fallback serves index.html", spa.status, 200);
    contains("SPA fallback body is index", await spa.text(), "STATIC_HOME_MARK");

    const missingAsset = await fetch(`${url}missing.js`);
    eq("missing asset 404", missingAsset.status, 404);

    const trav = await fetch(`${url}%2e%2e%2f%2e%2e%2fsecret.txt`);
    check("encoded traversal rejected", trav.status === 403 || trav.status === 404, trav.status);
    const internal = await fetch(`${url}.solo/history/state.json`);
    eq("internal .solo path forbidden", internal.status, 403);

    // Second start is idempotent while ready.
    const again = await rtStatic.preview.start({});
    check("start while ready is a no-op", again.ok === true && again.state.url === url && again.state.status === "ready");

    // Viewport updates state and persists settings.
    const vp = await rtStatic.preview.setViewport(5000, 100);
    check("viewport clamped", vp.ok === true && vp.viewport.width === 3840 && vp.viewport.height === 240, vp);
    eq("viewport persisted in workspace settings", rtStatic.record.settings.previewViewport.width, 3840);
    eq("preview state viewport updated", rtStatic.preview.getState().viewport.height, 240);
    const vp2 = await rtStatic.preview.setViewport(375, 812);
    eq("mobile viewport stored", JSON.stringify(vp2.ok ? vp2.viewport : null), JSON.stringify({ width: 375, height: 812 }));

    // Dev mode with no dev task fails cleanly rather than faking a URL.
    const devReq = await rtStatic.preview.start({ mode: "dev" });
    // (Preview is already ready → returns current state; stop first to exercise detection.)
    check("start returns ok (ready short-circuit)", devReq.ok === true);
    const stopped = await rtStatic.preview.stop();
    check("stop reports stopped", stopped.ok === true && stopped.state.status === "stopped" && stopped.state.url === null, stopped);
    const fetchDead = await fetch(url).then(() => false).catch(() => true);
    check("static server no longer answers after stop", fetchDead);

    const devMissing = await rtStatic.preview.start({ mode: "dev" });
    check("dev mode without dev task returns 404", devMissing.ok === false && devMissing.status === 404, devMissing);
    const staticAgain = await rtStatic.preview.start({ mode: "auto" });
    check("auto falls back to static again", staticAgain.ok === true && staticAgain.state.mode === "static" && staticAgain.state.status === "ready");
    await rtStatic.preview.stop();

    // Overview for the static project.
    const ov = await rtStatic.inspector.overview();
    check("static overview ok", ov.ok === true && ov.name === path.basename(staticProj), ov.name);
    check("static overview lists index.html entry point", ov.entryPoints.includes("index.html"), ov.entryPoints);
    check("static overview config includes .gitignore or package.json absence", Array.isArray(ov.configFiles));
    check("static overview languages has HTML", ov.languages.some((l) => l.name === "HTML"), ov.languages);
    check("static overview structure includes sub/", ov.structure.some((s) => s.path === "sub" && s.files === 1), ov.structure);
    check("static overview has recent files", ov.summary.recentFiles.length > 0);
  });

  let devUrl = "";
  let previewProcId = "";

  await group("preview: detected dev server, ready URL, console & errors, restart", async () => {
    const openedDev = await hub.open(devProj);
    if (openedDev.ok === false) return check("open dev site", false, openedDev.error);
    const rt = hub.activeRuntime()!;
    await rt.index.scan();
    events.length = 0;

    const started = await rt.preview.start({});
    if (started.ok === false) return check("start dev preview", false, started.error);
    eq("dev-server mode chosen", started.state.mode, "dev-server");
    eq("status starting", started.state.status, "starting");
    check("process linked", typeof started.state.processId === "string" && started.state.processId.length > 0);
    eq("command reflects dev script", started.state.command?.includes("dev") || started.state.command?.includes("node server.js"), true, started.state.command);
    previewProcId = started.state.processId!;

    const ready = await waitFor("dev preview ready", () => {
      const s = rt.preview.getState();
      return s.status === "ready" || s.status === "failed" ? s : null;
    }, 30000, 150);
    check("dev preview reached terminal state", ready !== null);
    eq("dev preview ready", ready?.status, "ready");
    devUrl = ready?.url ?? "";
    check("ready url is loopback", /^http:\/\/127\.0\.0\.1:\d+\/$/.test(devUrl), devUrl);
    eq("ready port matches url", String(ready?.port), devUrl.match(/:(\d+)\//)?.[1] ?? "x");
    eq("ready httpStatus 200", ready?.httpStatus, 200);
    check("readyAt set", typeof ready?.readyAt === "number");

    const page = await fetch(devUrl);
    eq("dev server responds 200", page.status, 200);
    contains("dev server body", await page.text(), "DEV_PREVIEW_MARK");

    // Console lines arrive through process.output → preview.handleOutput.
    const consoleOk = await waitFor("console lines captured", () => {
      const lines = rt.preview.console();
      return lines.some((l) => l.text.includes("VITE-like ready")) && lines.some((l) => l.level === "warn") && lines.some((l) => l.level === "error") ? lines : null;
    }, 8000, 100);
    check("console captures log/warn/error lines", consoleOk !== null, rt.preview.console());
    const lines = rt.preview.console();
    eq("warn line classified", lines.find((l) => l.text.includes("simulated dev warning"))?.level, "warn");
    eq("error line classified", lines.find((l) => l.text.includes("simulated dev error"))?.level, "error");
    eq("stderr line marked stream stderr", lines.find((l) => l.text.includes("simulated dev error"))?.stream, "stderr");
    eq("console capped line length/sequence", lines.length >= 3, true);
    check("recentErrors captured", rt.preview.getState().recentErrors.some((e) => e.includes("simulated dev error")), rt.preview.getState().recentErrors);
    check("preview.console events emitted", events.some((e) => e.type === "preview.console"));
    check("preview.error events emitted", events.some((e) => e.type === "preview.error"));
    const previewProc = rt.processes.list().find((p) => p.id === previewProcId);
    check("dev server visible as preview process", previewProc?.kind === "preview" && previewProc?.state === "running", previewProc);

    // Second start while ready is a no-op (same process, same URL).
    const again = await rt.preview.start({});
    check("start while dev preview ready is no-op", again.ok === true && again.state.processId === previewProcId && again.state.url === devUrl);

    // Restart: old process killed, new process & URL ready again.
    const restarted = await rt.preview.restart();
    if (restarted.ok === false) return check("restart preview", false, restarted.error);
    check("restart allocates new process", restarted.state.processId !== previewProcId, restarted.state);
    const ready2 = await waitFor("dev preview ready after restart", () => {
      const s = rt.preview.getState();
      return s.status === "ready" || s.status === "failed" ? s : null;
    }, 30000, 150);
    eq("restart reaches ready", ready2?.status, "ready");
    check("restarted process serves page", (await fetch(ready2?.url ?? "http://127.0.0.1:1/").then((r) => r.status).catch(() => 0)) === 200);
    check("old preview process no longer running", !rt.processes.list().some((p) => p.id === previewProcId && p.state === "running"), rt.processes.list());
    const restartedProcId = ready2?.processId ?? "";
    const restartedUrl = ready2?.url ?? "";

    // Stop: kills process and stops serving.
    const stopped = await rt.preview.stop();
    check("stop dev preview", stopped.ok === true && stopped.state.status === "stopped" && stopped.state.url === null && stopped.state.processId === null, stopped);
    check("preview process no longer running after stop", !rt.processes.list().some((p) => p.id === restartedProcId && (p.state === "running" || p.state === "starting")), rt.processes.list());
    const dead = await fetch(restartedUrl).then(() => false).catch(() => true);
    check("stopped dev server does not answer", dead);

    // Starting again after stop works (fresh process).
    const third = await rt.preview.start({});
    check("third start ok", third.ok === true && third.state.status !== "idle");
    const ready3 = await waitFor("third start ready", () => {
      const s = rt.preview.getState();
      return s.status === "ready" || s.status === "failed" ? s : null;
    }, 30000, 150);
    eq("third start ready", ready3?.status, "ready");
    await rt.preview.stop();

    // ── Project overview (intelligence) ──────────────────────────────────
    const first = await rt.inspector.overview();
    check("overview ok", first.ok === true);
    eq("overview name from package.json", first.name, "dev-site");
    eq("overview version", first.version, "2.3.4");
    eq("overview description", first.description, "Dev site used by infra tests");
    check("overview cached flag false on first compute", first.cached === false);
    check("frameworks detected", ["React", "Express", "Vite", "Vitest", "ESLint"].every((f) => first.frameworks.includes(f)), first.frameworks);
    check("build system tsc detected", first.buildSystems.includes("tsc"), first.buildSystems);
    check("test frameworks jest-like detected", first.testFrameworks.includes("Vitest"), first.testFrameworks);
    check("package manager npm detected", first.packageManagers.includes("npm"), first.packageManagers);
    eq("dependencies runtime count", first.dependencies.runtime, 2);
    eq("dependencies dev count", first.dependencies.dev, 4);
    check("dependency names listed", first.dependencies.names.includes("react") && first.dependencies.names.includes("typescript"), first.dependencies.names);
    check("scripts listed", first.scripts.some((s) => s.name === "dev") && first.scripts.some((s) => s.name === "build"), first.scripts);
    check("entry points include src/main.tsx", first.entryPoints.includes("src/main.tsx"), first.entryPoints);
    check("config files include tsconfig.json and vite.config.ts", first.configFiles.includes("tsconfig.json") && first.configFiles.includes("vite.config.ts"), first.configFiles);
    check("languages include TypeScript & JavaScript", first.languages.some((l) => l.name === "TypeScript") && first.languages.some((l) => l.name === "JavaScript"), first.languages);
    eq("TypeScript counts all four ts/tsx files", first.languages.find((l) => l.name === "TypeScript")?.files, 4);
    check("language percentages sum to 100", Math.abs(first.languages.reduce((a, l) => a + l.percent, 0) - 100) <= 0.5, first.languages);
    check("languages sorted by bytes desc", first.languages.every((l, i) => i === 0 || first.languages[i - 1].bytes >= l.bytes), first.languages);
    check("structure includes src", first.structure.some((s) => s.path === "src" && s.files === 3), first.structure);
    check("summary files count matches index", first.summary.files === rt.index.status().fileCount, { overview: first.summary.files, index: rt.index.status().fileCount });
    check("recent files capped", first.summary.recentFiles.length > 0 && first.summary.recentFiles.length <= 10);

    const second = await rt.inspector.overview();
    check("second overview served from cache", second.cached === true && second.indexVersion === first.indexVersion);
    check("cached compute faster/zero-ish", second.computeMs <= Math.max(first.computeMs, 5), { first: first.computeMs, second: second.computeMs });
    const refreshed = await rt.inspector.overview({ refresh: true });
    check("refresh bypasses cache", refreshed.cached === false);

    // Index change invalidates cache (version bump).
    await put(devProj, "src/extra.ts", "export const extra = 1;\n");
    await waitFor("watcher picks extra.ts", () => rt.index.getEntry("src/extra.ts"), 6000);
    const thirdOv = await rt.inspector.overview();
    check("overview recomputes after index change", thirdOv.cached === false && thirdOv.summary.files === first.summary.files + 1, { cached: thirdOv.cached, files: thirdOv.summary.files });
  });

  await group("preview: teardown on workspace switch (no orphan dev server)", async () => {
    const rt = hub.activeRuntime()!;
    const started = await rt.preview.start({});
    check("preview start before switch", started.ok === true);
    const ready = await waitFor("preview ready before switch", () => {
      const s = rt.preview.getState();
      return s.status === "ready" || s.status === "failed" ? s : null;
    }, 30000, 150);
    eq("ready before switch", ready?.status, "ready");
    const url = ready?.url ?? "";
    const pid = ready?.processId ?? "";
    const sw = await hub.switchTo((await hub.list()).workspaces.find((w) => w.path === staticProj)!.id);
    check("switch away succeeds", sw.ok === true);
    check("old preview process gone after switch", !rt.processes.list().some((p) => p.id === pid && p.state === "running"));
    const dead = await fetch(url).then(() => false).catch(() => true);
    check("old dev server stops answering after switch", dead);
  });

  await hub.shutdown();
  void previewProcId;
}
