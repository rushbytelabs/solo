/** Real PTY terminals, task detection, task runner and process manager tests. */
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { InfraHub } from "../../server/infra/hub.ts";
import { detectTasks } from "../../server/infra/tasks.ts";
import { check, contains, eq, group, makeTmp, put, sleep, waitFor } from "./ctx.ts";

function termOutput(rt: { terminal: { output: (id: string, since?: number) => unknown } }, id: string): string {
  const res = rt.terminal.output(id, 0) as { ok: boolean; chunks?: Array<{ data: string }> };
  return (res.chunks ?? []).map((c) => c.data).join("");
}

export async function runTerminalTests(): Promise<void> {
  const tmp = await makeTmp("term");
  const stateDir = path.join(tmp, "state");
  const proj = path.join(tmp, "proj");
  await mkdir(proj, { recursive: true });

  await put(
    proj,
    "package.json",
    JSON.stringify(
      {
        name: "rt-proj",
        version: "1.0.0",
        scripts: {
          ok: "node ok.js",
          fail: "node fail.js",
          slow: "node slow.js",
          build: "node build.js",
          dev: "node server.js",
          test: "node ok.js",
        },
      },
      null,
      2,
    ),
  );
  await put(proj, "ok.js", 'console.log("TASK_OK_MARK");\nconsole.log("ok second line");\n');
  await put(proj, "build.js", 'console.log("TASK_BUILD_MARK");\n');
  await put(proj, "fail.js", 'console.log("before failing");\nconsole.error("TASK_FAIL_ERR");\nprocess.exit(3);\n');
  await put(proj, "slow.js", 'console.log("slow starting");\nsetInterval(() => {}, 500);\n');
  await put(
    proj,
    "server.js",
    [
      'const http = require("http");',
      "const port = Number(process.env.PORT || 3000);",
      "const srv = http.createServer((req, res) => {",
      '  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });',
      '  res.end("<!doctype html><html><body><h1>PREVIEW_OK_MARK</h1></body></html>");',
      "});",
      'srv.listen(port, "127.0.0.1", () => {',
      '  console.log("Local: http://127.0.0.1:" + port);',
      '  console.log("warning: simulated warning line");',
      '  process.stderr.write("error: simulated dev error line\\n");',
      "});",
      'process.on("SIGTERM", () => process.exit(0));',
      "",
    ].join("\n"),
  );
  await put(proj, "nested/inside.txt", "nested\n");

  const hub = new InfraHub({ stateDir, defaultWorkspaceDir: path.join(tmp, "default") });
  const evTypes: string[] = [];
  hub.subscribe((e) => {
    if (e.type === "process" || e.type === "process.output" || e.type === "task" || e.type.startsWith("terminal")) evTypes.push(e.type);
  });
  await hub.init();
  const opened = await hub.open(proj);
  if (opened.ok === false) {
    check("open runtime project", false, opened.error);
    await hub.shutdown();
    return;
  }
  const rt = hub.activeRuntime()!;
  await rt.index.scan();

  let termId = "";
  let term2Id = "";

  await group("terminals: real PTY create, input/output, resize, exit", async () => {
    const a = rt.terminal.create({ cols: 90, rows: 28 });
    if (a.ok === false) return check("create terminal", false, a.error);
    termId = a.session.id;
    check("terminal id format", /^term_/.test(termId), termId);
    eq("terminal state running", a.session.state, "running");
    eq("terminal cols clamped ok", a.session.cols, 90);
    eq("terminal rows", a.session.rows, 28);
    check("terminal cwd is workspace root", a.session.cwd === rt.root, a.session.cwd);
    check("terminal has pid", typeof a.session.pid === "number" && a.session.pid > 0, a.session.pid);
    check("session reports pty=true (node-pty available)", a.session.pty === true, a.session);
    check("system pty available flag", hub.system().pty.available === true, hub.system().pty);
    eq("terminal listed", rt.terminal.list().length, 1);
    eq("running count 1", rt.terminal.runningCount, 1);

    // Second session runs in a nested cwd.
    const b = rt.terminal.create({ cwd: "nested", cols: 80, rows: 24 });
    if (b.ok === false) return check("create second terminal", false, b.error);
    term2Id = b.session.id;
    check("second terminal different id", term2Id !== termId);
    check("second terminal nested cwd", b.session.cwd === path.join(proj, "nested"), b.session.cwd);
    eq("two sessions listed", rt.terminal.list().length, 2);
    check("cwd traversal rejected", rt.terminal.create({ cwd: ".." }).ok === false);

    await sleep(700); // let the shells finish starting
    const w = rt.terminal.write(termId, 'node -e "console.log(\'xy\'+\'9\')"\r');
    check("write accepted", w.ok === true, w);
    const hit = await waitFor("terminal output marker xy9", () => termOutput(rt, termId).includes("xy9"), 10000, 100);
    check("terminal streams command output", hit !== null, termOutput(rt, termId).slice(-300));
    const out = rt.terminal.output(termId, 0);
    check("output response flags", out.ok === true && out.state === "running" && out.nextSeq > 0, out);
    eq("output since=nextSeq returns nothing", rt.terminal.output(termId, out.nextSeq).chunks.length, 0);

    const rs = rt.terminal.resize(termId, 120, 40);
    check("resize ok", rs.ok === true && rs.session.cols === 120 && rs.session.rows === 40, rs);
    const badResize = rt.terminal.resize("term_missing", 80, 24);
    eq("resize unknown session 404", badResize.ok === false ? badResize.status : 0, 404);

    // Second session is independent.
    rt.terminal.write(term2Id, 'node -e "console.log(\'sec\'+\'ond\')"\r');
    const hit2 = await waitFor("second terminal output", () => termOutput(rt, term2Id).includes("second"), 10000, 100);
    check("second session independent output", hit2 !== null);
    check("first session did not receive second's marker", !termOutput(rt, termId).includes("second-marker"));

    // Exit code propagation.
    rt.terminal.write(termId, "exit 7\r");
    const exited = await waitFor("terminal exit 7", () => {
      const s = rt.terminal.get(termId);
      return s && s.state === "exited" ? s : null;
    }, 10000, 100);
    check("terminal exits", exited !== null);
    eq("terminal exit code 7", exited?.exitCode, 7);
    eq("running count drops to 1", rt.terminal.runningCount, 1);
    check("write to exited session rejected", rt.terminal.write(termId, "x").ok === false);

    // Kill a long-running child shell (second session runs a blocking node child).
    rt.terminal.write(term2Id, 'node -e "setInterval(()=>{},1000)"\r');
    await sleep(800);
    const killed = await rt.terminal.kill(term2Id);
    check("kill ok", killed.ok === true && killed.killed === true, killed);
    const dead = await waitFor("killed terminal exits", () => rt.terminal.get(term2Id)?.state === "exited", 8000, 100);
    check("killed terminal reaches exited", dead !== null);
    eq("running count 0", rt.terminal.runningCount, 0);

    const ev = evTypes.includes("terminal.data") && evTypes.includes("terminal.created") && evTypes.includes("terminal.exit");
    check("terminal lifecycle events emitted", ev, [...new Set(evTypes)]);
  });

  await group("tasks: detection across ecosystems", async () => {
    const tasks = await rt.tasks.detect();
    const ids = new Set(tasks.map((t) => t.id));
    check("detects package script ok", ids.has("pkg:ok"), [...ids]);
    check("detects dev script", ids.has("pkg:dev"));
    check("detects build script", ids.has("pkg:build"));
    check("detects test script", ids.has("pkg:test"));
    const byId = new Map(tasks.map((t) => [t.id, t]));
    eq("dev script kind", byId.get("pkg:dev")?.kind, "dev");
    eq("build script kind", byId.get("pkg:build")?.kind, "build");
    eq("test script kind", byId.get("pkg:test")?.kind, "test");
    eq("ok script kind", byId.get("pkg:ok")?.kind, "script");
    eq("npm command line for test", byId.get("pkg:test")?.line, "npm test");
    eq("npm command line for build", byId.get("pkg:build")?.line, "npm run build");
    eq("task source package.json", byId.get("pkg:ok")?.source, "package.json");
    check("task description captured", (byId.get("pkg:ok")?.description ?? "").includes("node ok.js"));

    // Other ecosystems in separate folders.
    const eco = path.join(tmp, "eco");
    await put(eco, "Cargo.toml", '[package]\nname = "demo"\nversion = "0.1.0"\n');
    await put(eco, "go.mod", "module example.com/demo\n\ngo 1.22\n");
    await put(eco, "CMakeLists.txt", "cmake_minimum_required(VERSION 3.10)\nproject(demo)\n");
    await put(eco, "Makefile", "build:\n\techo build\ntest:\n\techo test\n");
    await put(eco, "App.csproj", '<Project Sdk="Microsoft.NET.Sdk"></Project>\n');
    await put(eco, "pyproject.toml", '[project]\nname = "demo"\n[project.scripts]\ndemo = "demo.main"\n');
    await put(eco, "main.py", "print('hi')\n");
    const ecoTasks = await detectTasks(eco, rt.index);
    const ecoIds = new Set(ecoTasks.tasks.map((t) => t.id));
    for (const id of ["cargo:build", "cargo:test", "cargo:run", "cargo:check", "go:build", "go:test", "go:run", "cmake:build", "cmake:test", "make:build", "make:test", "dotnet:build", "dotnet:test", "dotnet:run", "py:demo", "py:run:main.py"]) {
      check(`ecosystem task ${id}`, ecoIds.has(id), [...ecoIds]);
    }
    check("ecosystem project has no package.json / package manager", ecoTasks.hasPackageJson === false && ecoTasks.packageManager === null, ecoTasks);
    check("ecosystem pyproject task source python", ecoTasks.tasks.find((t) => t.id === "py:demo")?.source === "python");

    // Bare C/C++ folder (detection reads the project's own index entries).
    const cproj = path.join(tmp, "cproj");
    await put(cproj, "main.c", "int main(void){return 0;}\n");
    const fakeIndex = { entriesSnapshot: () => [{ path: "main.c", dir: false }] } as unknown as typeof rt.index;
    const cTasks = await detectTasks(cproj, fakeIndex);
    check("bare C compiler task", cTasks.tasks.some((t) => t.id === "cc:build" && t.command === "gcc"), cTasks.tasks);
    const cppProj = path.join(tmp, "cppproj");
    await put(cppProj, "main.cpp", "int main(){return 0;}\n");
    const fakeCppIndex = { entriesSnapshot: () => [{ path: "main.cpp", dir: false }] } as unknown as typeof rt.index;
    const cppTasks = await detectTasks(cppProj, fakeCppIndex);
    check("bare C++ compiler task chooses g++", cppTasks.tasks.some((t) => t.id === "cc:build" && t.command === "g++"), cppTasks.tasks);

    // Package manager detection from lockfile.
    const pnpmProj = path.join(tmp, "pnpmproj");
    await put(pnpmProj, "package.json", JSON.stringify({ name: "p", scripts: { test: "x" } }));
    await put(pnpmProj, "pnpm-lock.yaml", "lockfileVersion: 9\n");
    const pTasks = await detectTasks(pnpmProj, rt.index);
    eq("pnpm lockfile → pnpm run test", pTasks.tasks.find((t) => t.id === "pkg:test")?.line, "pnpm run test");
    eq("pnpm package manager reported", pTasks.packageManager, "pnpm");
    check("pnpm install task", pTasks.tasks.some((t) => t.id === "pkg:install"));
  });

  await group("tasks: start, output, exit codes, failure capture", async () => {
    const snap0 = rt.tasks.snapshot(await rt.tasks.detect());
    check("tasks snapshot ok", snap0.ok === true && snap0.runs.length === 0 && snap0.activeRunId === null);
    eq("clear unknown task 404", (await rt.tasks.start("pkg:missing")).ok, false);

    const started = await rt.tasks.start("pkg:ok");
    if (started.ok === false) return check("start ok task", false, started.error);
    const runId = started.run.id;
    check("run id format", /^run_/.test(runId), runId);
    eq("run state running", started.run.state, "running");
    eq("task run linked to task", started.run.taskId, "pkg:ok");
    eq("task run label", started.run.label, "ok");
    const procId = started.run.processId;

    const busy = await rt.tasks.start("pkg:build");
    check("concurrent task start refused 409/busy", busy.ok === false && busy.status === 409 && busy.code === "busy", busy);

    const done = await waitFor("ok task exits", () => {
      const r = rt.tasks.snapshot([]).runs.find((x) => x.id === runId);
      return r && r.state !== "running" ? r : null;
    }, 15000, 100);
    check("ok task settles", done !== null);
    eq("ok task state exited", done?.state, "exited");
    eq("ok task exit code 0", done?.exitCode, 0);
    contains("ok task outputTail has marker", done?.outputTail ?? "", "TASK_OK_MARK");
    check("ok task endedAt set", typeof done?.endedAt === "number" && done.endedAt >= done.startedAt);

    const procOut = rt.processes.output(procId, 0);
    check("process output captured", procOut.ok === true && procOut.chunks.map((c) => c.data).join("").includes("TASK_OK_MARK"));
    eq("process final state exited", procOut.state, "exited");
    eq("process exit code 0", procOut.exitCode, 0);
    eq("process output since nextSeq empty", rt.processes.output(procId, procOut.nextSeq).chunks.length, 0);
    check("process record listed", rt.processes.list().some((p) => p.id === procId && p.state === "exited" && p.kind === "task"));
    eq("task events emitted", evTypes.includes("task"), true);
    eq("process events emitted", evTypes.includes("process"), true);
    eq("process.output events emitted", evTypes.includes("process.output"), true);

    // Failing task: nonzero exit code, stderr captured.
    const f = await rt.tasks.start("pkg:fail");
    if (f.ok === false) return check("start fail task", false, f.error);
    const failed = await waitFor("fail task exits", () => {
      const r = rt.tasks.snapshot([]).runs.find((x) => x.id === f.run.id);
      return r && r.state !== "running" ? r : null;
    }, 15000, 100);
    check("fail task settles", failed !== null);
    check("fail task state failed/exited with code 3", failed?.exitCode === 3 && (failed.state === "failed" || failed.state === "exited"), failed);
    eq("fail task state failed", failed?.state, "failed");
    contains("fail task outputTail has stdout", failed?.outputTail ?? "", "before failing");
    contains("fail task outputTail has stderr", failed?.outputTail ?? "", "TASK_FAIL_ERR");
    const failsOut = rt.processes.output(f.run.processId, 0);
    check("stderr chunk flagged", failsOut.ok === true && failsOut.chunks.some((c) => c.stream === "stderr" && c.data.includes("TASK_FAIL_ERR")), failsOut);

    // History: newest run first.
    const runs = rt.tasks.snapshot([]).runs;
    eq("two runs in history", runs.length, 2);
    eq("history newest first", runs[0]?.id, f.run.id);
    check("activeRunId cleared after completion", rt.tasks.snapshot([]).activeRunId === null);

    const cleared = rt.tasks.clearHistory();
    check("clear history", cleared.ok === true && rt.tasks.snapshot([]).runs.length === 0);
    check("process records survive task history clear", rt.processes.list().length >= 2);
  });

  await group("tasks/processes: stop running task, restart, process pruning, dispose kills", async () => {
    const s = await rt.tasks.start("pkg:slow");
    if (s.ok === false) return check("start slow task", false, s.error);
    const marker = await waitFor("slow task printing", () => {
      const r = rt.tasks.snapshot([]).runs.find((x) => x.id === s.run.id);
      return r && r.outputTail.includes("slow starting") ? r : null;
    }, 15000, 100);
    check("slow task produced output", marker !== null, marker?.outputTail);

    const stopped = await rt.tasks.stop(s.run.id);
    if (stopped.ok === false) return check("stop slow task", false, stopped.error);
    eq("stopped run state", stopped.run?.state, "stopped");
    const st = rt.tasks.snapshot([]).runs.find((x) => x.id === s.run.id);
    eq("history records stopped", st?.state, "stopped");
    check("stopped process not running", rt.processes.list().filter((p) => p.state === "running" || p.state === "starting").length === 0, rt.processes.list());

    // Restart: stop + start a fresh run for the same task.
    const again = await rt.tasks.start("pkg:slow");
    if (again.ok === false) return check("start slow task again", false, again.error);
    await waitFor("second slow task starts", () => rt.processes.list().some((p) => p.id === again.run.processId && p.state === "running"), 8000, 100);
    const restarted = await rt.tasks.restart("pkg:slow");
    if (restarted.ok === false) return check("restart slow task", false, restarted.error);
    check("restart yields new run id", restarted.run.id !== again.run.id);
    const oldRun = rt.tasks.snapshot([]).runs.find((x) => x.id === again.run.id);
    eq("previous run stopped by restart", oldRun?.state, "stopped");
    const newRun = rt.tasks.snapshot([]).runs.find((x) => x.id === restarted.run.id);
    check("restarted run running", newRun?.state === "running", newRun);
    await rt.tasks.stop(restarted.run.id);

    // Stop unknown process.
    const stopMissing = await rt.processes.stop("proc_missing");
    check("stop unknown process 404", stopMissing.ok === false && stopMissing.status === 404);
    // Snapshot/header truncation sanity: many finished processes get pruned.
    rt.processes.prune(2);
    const listed = rt.processes.list();
    check("prune keeps bounded finished processes", listed.filter((p) => p.state !== "running" && p.state !== "starting" && p.state !== "stopping").length <= 2, listed.length);
  });

  await hub.flush();
  await hub.shutdown();

  await group("terminals: scrollback persisted and restored read-only after restart", async () => {
    check("terminal state file written", (await readFile(path.join(proj, ".solo", "terminals", `${termId}.json`), "utf8")).includes("xy9"));
    const hub2 = new InfraHub({ stateDir, defaultWorkspaceDir: path.join(tmp, "default") });
    await hub2.init();
    await hub2.ensureStarted();
    const rt2 = hub2.activeRuntime()!;
    const sessions = rt2.terminal.list();
    check("both terminals restored", sessions.length === 2, sessions.length);
    const restored = sessions.find((x) => x.id === termId);
    check("restored session is read-only history", restored?.state === "exited" && restored?.restored === true && restored?.pid === null, restored);
    check("restored scrollback readable", termOutput(rt2, termId).includes("xy9"));
    eq("restored terminals do not count as running", rt2.terminal.runningCount, 0);
    check("write to restored session refused", rt2.terminal.write(termId, "echo hi\r").ok === false);
    const removed = await rt2.terminal.remove(termId);
    check("remove restored session", removed.ok === true && rt2.terminal.get(termId) === null);
    check("removing session deletes state file", !(await readFile(path.join(proj, ".solo", "terminals", `${termId}.json`), "utf8").catch(() => null)));
    await hub2.shutdown();
  });
}
