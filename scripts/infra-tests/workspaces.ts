/** Workspace registry, templates, switching, persistence and settings tests. */
import { existsSync } from "node:fs";
import { mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { InfraHub } from "../../server/infra/hub.ts";
import type { WorkspaceInfo } from "../../shared/infra.ts";
import { check, eq, group, makeTmp, put, samePath } from "./ctx.ts";

export async function runWorkspaceTests(): Promise<void> {
  const tmp = await makeTmp("ws");
  const stateDir = path.join(tmp, "state");
  const projects = path.join(tmp, "projects");
  const defaultWs = path.join(tmp, "default-ws");
  await mkdir(projects, { recursive: true });

  const events: string[] = [];
  const hub = new InfraHub({
    stateDir,
    defaultWorkspaceDir: defaultWs,
    onActiveWorkspaceChange: (info) => {
      events.push(info ? `active:${path.basename(info.path)}` : "active:none");
    },
  });

  await group("workspace: first run & default", async () => {
    await hub.init();
    await hub.ensureStarted();
    const rt = hub.activeRuntime();
    check("default runtime created", rt !== null);
    check("default workspace dir created", existsSync(defaultWs));
    check("runtime root is default workspace", samePath(rt?.root, defaultWs), rt?.root);
    const list = await hub.list();
    eq("one workspace on first run", list.workspaces.length, 1);
    eq("default is active", list.workspaces[0]?.active, true);
    eq("activeId set", list.activeId, list.workspaces[0]?.id);
    check("workspace id format", /^ws_[0-9a-f]{12}$/.test(list.workspaces[0]?.id ?? ""), list.workspaces[0]?.id);
    check("registry file persisted", existsSync(path.join(stateDir, "registry.json")));
    eq("system reports pty info", typeof hub.system().pty.available, "boolean");
  });

  let defaultId = "";
  let alphaId = "";
  let staticId = "";
  let pythonId = "";
  let gitId = "";
  let externalId = "";

  await group("workspace: create with templates", async () => {
    const list = await hub.list();
    defaultId = list.activeId!;

    const node = await hub.createWorkspace({ parentDir: projects, name: "alpha", template: "node" });
    if (node.ok === false) return check("create node workspace", false, node.error);
    alphaId = node.workspace.id;
    eq("node workspace created active", node.workspace.active, true);
    check("node package.json created", existsSync(path.join(projects, "alpha", "package.json")));
    check("node index.js created", existsSync(path.join(projects, "alpha", "index.js")));
    check("createdFiles lists template files", node.createdFiles.includes("package.json"), node.createdFiles);
    check("active runtime switched to alpha", samePath(hub.activeRuntime()?.root, path.join(projects, "alpha")));
    const pkg = JSON.parse(await readFile(path.join(projects, "alpha", "package.json"), "utf8"));
    eq("template name substituted", pkg.name, "alpha");
    check("previous workspace runtime disposed (crash flag cleared)", !existsSync(path.join(defaultWs, ".solo", "state", "running.json")));

    const dup = await hub.createWorkspace({ parentDir: projects, name: "alpha", template: "node" });
    eq("duplicate name rejected 409", dup.ok === false ? dup.status : 0, 409);

    const bad = await hub.createWorkspace({ parentDir: projects, name: "../evil", template: "empty" });
    eq("path traversal name rejected 400", bad.ok === false ? bad.status : 0, 400);

    const missingParent = await hub.createWorkspace({ parentDir: path.join(tmp, "nope"), name: "x" });
    eq("missing parent rejected 404", missingParent.ok === false ? missingParent.status : 0, 404);

    const st = await hub.createWorkspace({ parentDir: projects, name: "site", template: "static" });
    if (st.ok === false) return check("create static workspace", false, st.error);
    staticId = st.workspace.id;
    check("static index.html created", existsSync(path.join(projects, "site", "index.html")));
    check("static app.js created", existsSync(path.join(projects, "site", "app.js")));

    const py = await hub.createWorkspace({ parentDir: projects, name: "pyproj", template: "python" });
    if (py.ok === false) return check("create python workspace", false, py.error);
    pythonId = py.workspace.id;
    check("python main.py created", existsSync(path.join(projects, "pyproj", "main.py")));

    const git = await hub.createWorkspace({ parentDir: projects, name: "repo", template: "git" });
    if (git.ok === false) return check("create git workspace", false, git.error);
    gitId = git.workspace.id;
    check("git template initializes .git", existsSync(path.join(projects, "repo", ".git")));
    check("git template creates .gitignore", existsSync(path.join(projects, "repo", ".gitignore")));

    const empty = await hub.createWorkspace({ parentDir: projects, name: "blank", template: "empty" });
    if (empty.ok === false) return check("create empty workspace", false, empty.error);
    eq("empty template created no files", empty.createdFiles.length, 0);
    check("empty template folder exists", existsSync(path.join(projects, "blank")));
  });

  await group("workspace: open external, pin, settings, recent", async () => {
    const ext = path.join(tmp, "external");
    await put(ext, "notes/todo.md", "# todo\n");
    const opened = await hub.open(ext);
    if (opened.ok === false) return check("open external folder", false, opened.error);
    externalId = opened.workspace.id;
    eq("open switches", opened.switched, true);
    eq("opened is active", opened.workspace.active, true);
    const again = await hub.open(ext);
    check("re-open same folder is no-op", again.ok === true && again.switched === false);

    const pin = await hub.setPinned(staticId, true);
    check("pin workspace", pin.ok === true && pin.pinned === true);
    let list = await hub.list();
    eq("pinned workspace sorts first", list.workspaces[0]?.id, staticId);
    eq("recent list has active first", list.recent[0], externalId);

    // Settings on the active workspace.
    const upd = await hub.updateSettings(externalId, {
      exclude: ["*.tmp", " scratch/ ", "", 42 as unknown as string],
      autoSnapshot: false,
      autoSnapshotIntervalMs: 10,
      indexMaxFiles: 9999999,
      maxSnapshots: 1,
      previewViewport: { width: 99999, height: 50 },
      autoBackup: true,
      backupIntervalMs: 5,
      maxScheduledBackups: 100,
      terminalShell: "  ",
    });
    if (upd.ok === false) return check("update settings", false, upd.error);
    eq("exclude sanitized", JSON.stringify(upd.settings.exclude), JSON.stringify(["*.tmp", "scratch/"]));
    eq("autoSnapshot false kept", upd.settings.autoSnapshot, false);
    eq("autoSnapshotInterval clamped min", upd.settings.autoSnapshotIntervalMs, 3000);
    eq("indexMaxFiles clamped max", upd.settings.indexMaxFiles, 500000);
    eq("maxSnapshots clamped min", upd.settings.maxSnapshots, 2);
    eq("viewport width clamped", upd.settings.previewViewport.width, 3840);
    eq("viewport height clamped", upd.settings.previewViewport.height, 240);
    eq("backupInterval clamped min", upd.settings.backupIntervalMs, 60000);
    eq("maxScheduledBackups clamped max", upd.settings.maxScheduledBackups, 30);
    eq("blank terminalShell becomes null", upd.settings.terminalShell, null);
    const rt = hub.activeRuntime();
    eq("runtime record settings updated", rt?.record.settings.autoSnapshot, false);

    list = await hub.list();
    const extInfo = list.workspaces.find((w) => w.id === externalId);
    check("workspace info includes settings", extInfo?.settings.exclude[0] === "*.tmp", extInfo?.settings);
    check("hasConversations false for fresh folder", extInfo?.hasConversations === false);
  });

  await group("workspace: switch & remove keeps data", async () => {
    const sw = await hub.switchTo(alphaId);
    check("switch to alpha", sw.ok === true && sw.workspace.active === true);
    check("runtime root alpha after switch", samePath(hub.activeRuntime()?.root, path.join(projects, "alpha")));

    const rm = await hub.removeWorkspace(externalId);
    if (rm.ok === false) return check("remove external", false, rm.error);
    check("remove keeps folder", existsSync(path.join(tmp, "external", "notes", "todo.md")));
    let list = await hub.list();
    check("removed workspace gone from list", !list.workspaces.some((w) => w.id === externalId));
    check("active unchanged after removing inactive", samePath(hub.activeRuntime()?.root, path.join(projects, "alpha")));

    // Re-open = restore with the same stable id.
    const restored = await hub.open(path.join(tmp, "external"));
    check("re-open restores same id", restored.ok === true && restored.workspace.id === externalId);

    // Remove the active workspace: falls back to another existing workspace.
    const rmActive = await hub.removeWorkspace(externalId);
    check("remove active workspace", rmActive.ok === true);
    list = await hub.list();
    check("fallback active materialized", hub.activeRuntime() !== null && list.activeId !== externalId, list.activeId);
    check("active is in list", list.workspaces.some((w) => w.id === list.activeId));
  });

  await group("workspace: persistence across restart", async () => {
    // Leave alpha active with a marker file for warm-cache checks.
    await put(path.join(projects, "alpha"), "notes.txt", "persisted workspace\n");
    await hub.switchTo(alphaId);
    await hub.flush();
    const before = await hub.list();
    await hub.shutdown();

    const hub2 = new InfraHub({ stateDir, defaultWorkspaceDir: defaultWs });
    await hub2.init();
    const list = await hub2.list();
    check("registry reloads all workspaces", list.workspaces.length === before.workspaces.length, { got: list.workspaces.length, want: before.workspaces.length });
    eq("active id persisted", list.activeId, alphaId);
    const info = list.workspaces.find((w) => w.id === alphaId);
    check("alpha exists", info?.exists === true);
    check("alpha settings persisted", info?.settings.exclude?.[0] === undefined, info?.settings.exclude);
    check("git template workspace reports isGit", list.workspaces.find((w) => w.id === gitId)?.isGit === true);
    check("static workspace still listed", list.workspaces.some((w) => w.id === staticId));

    const rt2 = await hub2.ensureStarted();
    check("active runtime restored", rt2 !== null && samePath(rt2.root, path.join(projects, "alpha")), rt2?.root);
    eq("restored active id", hub2.activeIdOrNull(), alphaId);
    check("non-active workspace info active flag", (await hub2.getInfo(staticId))?.active === false);
    check("missing workspace returns null", (await hub2.getInfo("ws_doesnotexist")) === null);
    const sw = await hub2.switchTo(defaultId);
    check("switch after restart", sw.ok === true && samePath(hub2.activeRuntime()?.root, defaultWs));
    await hub2.shutdown();

    // Clean shutdown removes the crash flag.
    check("clean shutdown clears running flag", !existsSync(path.join(defaultWs, ".solo", "state", "running.json")));

    // Shutdown persisted new active workspace.
    const hub3 = new InfraHub({ stateDir, defaultWorkspaceDir: defaultWs });
    await hub3.init();
    await hub3.ensureStarted();
    eq("third boot restores last active", hub3.activeIdOrNull(), defaultId);
    await hub3.shutdown();
  });

  await group("workspace: events & error surfaces", async () => {
    const hub4 = new InfraHub({ stateDir, defaultWorkspaceDir: defaultWs });
    const seen: string[] = [];
    const unsub = hub4.subscribe((e) => seen.push(e.type));
    await hub4.init();
    await hub4.ensureStarted();
    const info = (await hub4.getInfo(alphaId)) as WorkspaceInfo;
    check("existing info retrieved", info !== null);
    const missing = await hub4.switchTo("ws_missing");
    eq("switch unknown workspace 404", missing.ok === false ? missing.status : 0, 404);
    const rmMissing = await hub4.removeWorkspace("ws_missing");
    eq("remove unknown workspace 404", rmMissing.ok === false ? rmMissing.status : 0, 404);
    const setMissing = await hub4.updateSettings("ws_missing", {});
    eq("settings unknown workspace 404", setMissing.ok === false ? setMissing.status : 0, 404);
    const sw = await hub4.switchTo(alphaId);
    check("switch emits workspace event", sw.ok === true && seen.includes("workspace"));
    unsub();

    // Close folder: runtime torn down, nothing active, folder stays in recents.
    const closed = await hub4.closeWorkspace();
    check("close active folder", closed.ok === true && closed.closed === alphaId);
    check("runtime disposed after close", hub4.activeRuntime() === null);
    eq("no active id after close", hub4.activeIdOrNull(), null);
    const closedList = await hub4.list();
    eq("closed list has no active id", closedList.activeId, null);
    check("closed folder stays listed", closedList.workspaces.some((w) => w.id === alphaId));
    check("closed folder stays in recents", closedList.recent.includes(alphaId));
    const closedAgain = await hub4.closeWorkspace();
    eq("close with nothing open 404", closedAgain.ok === false ? closedAgain.status : 0, 404);
    const reopened = await hub4.switchTo(alphaId);
    check("reopen after close", reopened.ok === true && samePath(hub4.activeRuntime()?.root, path.join(projects, "alpha")));

    // remove more workspaces to save test time
    for (const id of [staticId, pythonId, gitId]) await hub4.removeWorkspace(id);
    await hub4.shutdown();
    void events;
  });

  void stat;
}
