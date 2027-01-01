/** Backups, scheduling, validation, restore and crash-recovery/integrity tests. */
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { InfraHub } from "../../server/infra/hub.ts";
import { check, eq, group, makeTmp, put, waitFor } from "./ctx.ts";

export async function runBackupTests(): Promise<void> {
  const tmp = await makeTmp("bak");
  const stateDir = path.join(tmp, "state");
  const proj = path.join(tmp, "proj");
  await mkdir(proj, { recursive: true });

  await put(proj, "a.txt", "alpha original\n");
  await put(proj, "b.txt", "beta original\n");
  await put(proj, "dir/c.txt", "gamma original\n");
  await put(proj, "deep/nested/d.txt", "delta deep\n");
  await put(proj, "image.bin", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x00, 0xff]));

  // Simulate a previous crash (running.json left behind).
  await put(proj, ".solo/state/running.json", JSON.stringify({ pid: 999999, startedAt: Date.now() - 60000 }));

  const hub = new InfraHub({ stateDir, defaultWorkspaceDir: path.join(tmp, "default") });
  const backupEvents: string[] = [];
  hub.subscribe((e) => {
    if (e.type === "backup") backupEvents.push(`${e.action}:${e.backupId}`);
  });
  await hub.init();
  const opened = await hub.open(proj);
  if (opened.ok === false) {
    check("open backups project", false, opened.error);
    await hub.shutdown();
    return;
  }
  const rt = hub.activeRuntime()!;
  rt.record.settings.autoSnapshot = false;
  await rt.index.scan();

  let b1 = "";
  let b2 = "";

  await group("backups: create, incremental storage, list", async () => {
    eq("fileCount baseline", rt.index.status().fileCount, 5);
    // The stale `running.json` seeded before boot is detected as a crash.
    eq("stale running flag detected on first open", rt.recoveredFromCrash, true);
    const runningAfterInit = JSON.parse(await readFile(path.join(proj, ".solo", "state", "running.json"), "utf8"));
    eq("running flag now carries the live process pid", runningAfterInit.pid, process.pid);
    const first = await rt.backups.create({ label: "First backup" });
    if (first.ok === false) return check("create first backup", false, first.error);
    b1 = first.backup.id;
    check("backup id format", /^bak_/.test(b1), b1);
    eq("backup label", first.backup.label, "First backup");
    eq("backup kind manual", first.backup.kind, "manual");
    eq("backup fileCount", first.backup.fileCount, 5);
    eq("backup newObjects = all files", first.backup.newObjects, 5);
    eq("backup complete", first.backup.complete, true);
    check("backup totalBytes equals sum of sizes", first.backup.totalBytes === 15 + 14 + 15 + 11 + 8, first.backup.totalBytes);
    check("backup validatedAt null before validation", first.backup.validatedAt === null && first.backup.valid === null);
    eq("created event emitted", backupEvents.includes(`created:${b1}`), true);

    // Modify a, delete b, add e; dir/c, deep/d, image.bin unchanged.
    await writeFile(path.join(proj, "a.txt"), "alpha v2 longer content\n");
    await rm(path.join(proj, "b.txt"));
    await put(proj, "e.txt", "epsilon\n");
    await rt.index.scan();

    const second = await rt.backups.create({});
    if (second.ok === false) return check("create second backup", false, second.error);
    b2 = second.backup.id;
    eq("default manual label", second.backup.label, "Manual backup");
    eq("second fileCount (a, e, dir/c, deep/d, image)", second.backup.fileCount, 5);
    eq("second newObjects incremental (a changed + e new)", second.backup.newObjects, 2);
    check("manifest file persisted", existsSync(path.join(proj, ".solo", "backups", "manifest.json")));
    check("stat cache sidecar written", existsSync(path.join(proj, ".solo", "backups", `${b2}.meta.json`)));
    check("backup objects stored", existsSync(path.join(proj, ".solo", "backups", "objects")));

    const list = await rt.backups.list();
    eq("two backups listed", list.length, 2);
    eq("list newest first", list[0]?.id, b2);
    eq("list older second", list[1]?.id, b1);
    const detail = await rt.backups.detail(b2);
    const paths = (detail?.files ?? []).map((f) => f[0]).sort();
    eq("backup manifest file set", JSON.stringify(paths), JSON.stringify(["a.txt", "deep/nested/d.txt", "dir/c.txt", "e.txt", "image.bin"]));
    check("internal .solo never in backup", !paths.some((p) => p.startsWith(".solo")));

    // Same-state backup reuses everything → 0 new objects.
    const third = await rt.backups.create({ label: "No changes" });
    check("no-change backup adds 0 objects", third.ok === true && third.backup.newObjects === 0, third);
    if (third.ok) eq("remove extra backup", (await rt.backups.remove(third.backup.id)).ok, true);
    eq("remove missing backup 404", (await rt.backups.remove("bak_missing")).ok, false);
  });

  await group("backups: validation detects missing & corrupted objects", async () => {
    const okVal = await rt.backups.validate(b1);
    if (okVal.ok === false) return check("validate b1", false, okVal.error);
    eq("valid backup validates true", okVal.ok && okVal.valid, true);
    eq("checkedFiles", okVal.ok ? okVal.checkedFiles : 0, 5);
    eq("checkedObjects deduped", okVal.ok ? okVal.checkedObjects : 0, 5);
    eq("no missing", okVal.ok ? okVal.missing.length : -1, 0);
    eq("no corrupt", okVal.ok ? okVal.corrupt.length : -1, 0);
    const afterList = await rt.backups.list();
    const b1Info = afterList.find((b) => b.id === b1);
    check("validation result cached on list", b1Info?.valid === true && typeof b1Info?.validatedAt === "number", b1Info);
    eq("validate unknown backup 404", (await rt.backups.validate("bak_missing")).ok, false);

    // Fresh unique content for corruption testing.
    await put(proj, "corrupt.txt", "unique corruption target content\n");
    await rt.index.scan();
    const bx = await rt.backups.create({ label: "Corruption target" });
    if (bx.ok === false) return check("create bx", false, bx.error);
    const bxId = bx.backup.id;
    const detail = await rt.backups.detail(bxId);
    const hash = detail?.files.find((f) => f[0] === "corrupt.txt")?.[1] ?? "";
    check("hash for corrupt.txt present", /^[0-9a-f]{64}$/.test(hash), hash);
    const objectFile = path.join(proj, ".solo", "backups", "objects", hash.slice(0, 2), hash);
    check("object file exists", existsSync(objectFile));

    // Corrupt it.
    await writeFile(objectFile, "garbage not matching hash\n");
    const corruptVal = await rt.backups.validate(bxId);
    if (corruptVal.ok === false) return check("validate corrupted backup", false, corruptVal.error);
    eq("corrupted backup invalid", corruptVal.ok && corruptVal.valid, false);
    check("corrupt hash reported", corruptVal.ok && corruptVal.corrupt.includes(hash), corruptVal);
    eq("corrupt not reported missing", corruptVal.ok ? corruptVal.missing.length : -1, 0);
    eq("list reflects invalid backup", (await rt.backups.list()).find((b) => b.id === bxId)?.valid, false);

    // Restore must refuse and leave the workspace untouched.
    await put(proj, "untouched-marker.txt", "must survive refused restore\n");
    await rt.index.syncPending();
    const refused = await rt.backups.restore(bxId, { confirm: true });
    check("restore refuses invalid backup (409)", refused.ok === false && refused.status === 409, refused);
    eq("marker untouched after refused restore", await readFile(path.join(proj, "untouched-marker.txt"), "utf8"), "must survive refused restore\n");
    eq("corrupt.txt untouched after refused restore", await readFile(path.join(proj, "corrupt.txt"), "utf8"), "unique corruption target content\n");

    // Missing object.
    await rm(objectFile);
    const missingVal = await rt.backups.validate(bxId);
    check("deleted object reported missing", missingVal.ok === true && missingVal.valid === false && missingVal.missing.includes(hash), missingVal);
    const refused2 = await rt.backups.restore(bxId, { confirm: true });
    check("restore refuses backup with missing object", refused2.ok === false && refused2.status === 409, refused2);

    // Dropping the broken backup clears the problem.
    const removed = await rt.backups.remove(bxId);
    check("remove broken backup", removed.ok === true && removed.deleted === true);
    check("broken backup absent from list", !(await rt.backups.list()).some((b) => b.id === bxId));

    // Restoring b1 (which includes b.txt) is now valid again.
    const v1 = await rt.backups.validate(b1);
    eq("b1 still valid after unrelated corruption", v1.ok && v1.valid, true);
  });

  let preRestoreId = "";

  await group("backups: restore b1 (confirm guard, trash extras, pre-restore snapshot)", async () => {
    // Current disk: a v2, e.txt, corrupt.txt, untouched-marker.txt, dir/c, deep/d, image (b.txt deleted).
    const noConfirm = await rt.backups.restore(b1, { confirm: false });
    check("restore without confirm 400", noConfirm.ok === false && noConfirm.status === 400);
    eq("b.txt still absent", existsSync(path.join(proj, "b.txt")), false);
    eq("restore unknown backup 404", (await rt.backups.restore("bak_missing", { confirm: true })).ok, false);

    const docOpen = await rt.documents.open("a.txt");
    check("a.txt open before restore", docOpen.ok === true);

    const res = await rt.backups.restore(b1, { confirm: true });
    if (res.ok === false) return check("restore b1", false, res.error);
    preRestoreId = res.preRestoreSnapshotId;
    check("pre-restore snapshot id", /^snap_/.test(preRestoreId), preRestoreId);
    eq("a.txt restored to original", await readFile(path.join(proj, "a.txt"), "utf8"), "alpha original\n");
    eq("b.txt restored", await readFile(path.join(proj, "b.txt"), "utf8"), "beta original\n");
    eq("dir/c.txt kept", await readFile(path.join(proj, "dir/c.txt"), "utf8"), "gamma original\n");
    eq("image.bin binary restored", (await readFile(path.join(proj, "image.bin"))).length, 8);
    check("b.txt in restored list", res.restored.includes("b.txt"), res.restored);
    check("a.txt in restored list", res.restored.includes("a.txt"));
    check("extra files deleted by restore", ["e.txt", "corrupt.txt", "untouched-marker.txt"].every((p) => res.deleted.includes(p)), res.deleted);
    check("e.txt gone from disk", !existsSync(path.join(proj, "e.txt")));
    eq("restored event emitted", backupEvents.includes(`restored:${b1}`), true);

    // Extras went to the shared recoverable trash.
    const trash = await rt.fs.trashList();
    for (const p of ["e.txt", "corrupt.txt", "untouched-marker.txt"]) {
      check(`extra ${p} recoverable in trash`, trash.some((t) => t.originalPath === p), trash.map((t) => t.originalPath));
    }
    const eTrash = trash.find((t) => t.originalPath === "e.txt")!;
    eq("trashed extra content intact", await readFile(path.join(proj, ".solo", "trash", eTrash.id, "content"), "utf8"), "epsilon\n");

    // Pre-restore anchor snapshot exists and contains pre-restore content.
    const snap = await rt.history.get(preRestoreId, { includeFiles: true });
    check("pre-restore anchor is a pre-restore snapshot", snap?.kind === "pre-restore", snap?.kind);
    const preA = (snap?.files ?? []).find((f) => f.path === "a.txt");
    check("pre-restore anchor captured pre-restore a.txt", preA !== undefined && preA.hash !== null);
    const content = preA?.hash ? await rt.history.readVersion(preA.hash) : null;
    check("pre-restore a.txt content is v2", content?.ok === true && content.content === "alpha v2 longer content\n", content);

    // Index + open docs resynced to restored state.
    await rt.index.syncPending();
    check("index sees restored b.txt", rt.index.getEntry("b.txt") !== undefined);
    check("index dropped extra e.txt", rt.index.getEntry("e.txt") === undefined);
    const doc = docOpen.ok ? rt.documents.get(docOpen.document.id) : null;
    check("open document resynced after restore", doc?.content === "alpha original\n" && doc?.dirty === false, doc);

    // Restore pre-restore anchor (undo) brings back the extras via history restore.
    const undo = await rt.history.restore(preRestoreId, { confirm: true, paths: ["e.txt"] });
    check("undo restores e.txt from pre-restore anchor", undo.ok === true && undo.restored.includes("e.txt"), undo);
    eq("e.txt back after undo", await readFile(path.join(proj, "e.txt"), "utf8"), "epsilon\n");
  });

  await group("backups: scheduled timer fires (catch-up) & retention", async () => {
    // Disabled schedule reports properly.
    rt.backups.applySettings();
    eq("schedule disabled by default", rt.backups.scheduleState().enabled, false);
    eq("nextRunAt null when disabled", rt.backups.scheduleState().nextRunAt, null);

    // Enabling with no history schedules the first run one interval out.
    const upd = await hub.updateSettings(rt.id, { autoBackup: true, backupIntervalMs: 60000, maxScheduledBackups: 2 });
    check("settings update ok", upd.ok === true);
    const st0 = rt.backups.scheduleState();
    eq("schedule enabled", st0.enabled, true);
    check("nextRunAt scheduled in the future", typeof st0.nextRunAt === "number" && st0.nextRunAt > Date.now(), st0);
    eq("interval reported", st0.intervalMs, 60000);
    await hub.updateSettings(rt.id, { autoBackup: false });
    eq("disabling clears nextRunAt", rt.backups.scheduleState().nextRunAt, null);
    eq("no scheduled backup while disabled", (await rt.backups.list()).some((b) => b.kind === "scheduled"), false);

    // A manual scheduled-kind backup is created and pruned to maxScheduledBackups.
    await hub.updateSettings(rt.id, { autoBackup: true, backupIntervalMs: 60000, maxScheduledBackups: 2 });
    const s1 = await rt.backups.create({ kind: "scheduled" });
    const s2 = await rt.backups.create({ kind: "scheduled" });
    const s3 = await rt.backups.create({ kind: "scheduled" });
    check("three scheduled creates ok", s1.ok && s2.ok && s3.ok);
    const list = await rt.backups.list();
    eq("scheduled retention keeps 2", list.filter((b) => b.kind === "scheduled").length, 2);
    check("oldest scheduled removed", s1.ok && !list.some((b) => b.id === s1.backup.id));
    check("newest scheduled kept", s3.ok && list.some((b) => b.id === s3.backup.id));
    check("manual backups untouched by scheduled retention", list.some((b) => b.id === b1) && list.some((b) => b.id === b2));
    await hub.updateSettings(rt.id, { autoBackup: false });
    eq("scheduled manually-created events emitted", backupEvents.some((e) => e.startsWith("created:bak_")), true);
  });

  await group("backups: catch-up timer from pre-existing old scheduled manifest", async () => {
    const schedProj = path.join(tmp, "schedproj");
    await put(schedProj, "hello.txt", "scheduler project\n");
    const oldId = "bak_seedsched01";
    const old = {
      v: 1,
      id: oldId,
      workspaceId: "ws_seed",
      label: "Old scheduled",
      kind: "scheduled",
      createdAt: Date.now() - 5 * 60_000,
      durationMs: 1,
      complete: true,
      fileCount: 0,
      totalBytes: 0,
      newObjects: 0,
      files: [],
      validatedAt: null,
      valid: null,
    };
    await put(schedProj, ".solo/backups/manifest.json", JSON.stringify({ v: 1, workspaceId: "ws_seed", backups: [old] }));

    const opened2 = await hub.open(schedProj);
    if (opened2.ok === false) return check("open scheduler project", false, opened2.error);
    const rt2 = hub.activeRuntime()!;
    await rt2.index.scan();
    await hub.updateSettings(rt2.id, { autoBackup: true, backupIntervalMs: 60000, maxScheduledBackups: 3 });
    const st = rt2.backups.scheduleState();
    check("catch-up due soon (interval elapsed)", typeof st.nextRunAt === "number" && st.nextRunAt - Date.now() <= 6000, st);

    const fired = await waitFor("scheduled backup timer fires", async () => {
      const s = rt2.backups.scheduleState();
      if (s.lastStatus === "ok" || s.lastStatus === "error") return s;
      return null;
    }, 12000, 150);
    check("scheduled timer ran", fired !== null, rt2.backups.scheduleState());
    eq("scheduled run status ok", fired?.lastStatus, "ok");
    check("lastBackupId set", typeof fired?.lastBackupId === "string" && fired.lastBackupId.length > 0, fired);
    check("lastRunAt set", typeof fired?.lastRunAt === "number");
    const backups = await rt2.backups.list();
    const auto = backups.find((b) => b.id === fired?.lastBackupId);
    check("timer created scheduled backup with project files", auto !== undefined && auto.kind === "scheduled" && auto.fileCount === 1, auto);
    check("nextRunAt advanced after run", typeof rt2.backups.scheduleState().nextRunAt === "number" && rt2.backups.scheduleState().nextRunAt! > Date.now());
    await hub.updateSettings(rt2.id, { autoBackup: false });
    await hub.open(proj); // back to main project for remaining tests
    await hub.activeRuntime()!.index.scan();
    const back = hub.activeRuntime()!;
    back.record.settings.autoSnapshot = false;
  });

  await group("integrity & crash recovery report", async () => {
    const rt3 = hub.activeRuntime()!;
    const report = await rt3.integrity();
    eq("reopened runtime has no crash flag (previous runtime disposed cleanly)", report.recoveredFromCrash, false);
    eq("cleanExit true after clean dispose", report.cleanExit, true);
    eq("integrity ok after clean state", report.ok, true, report.problems);
    eq("no problems reported", report.problems.length, 0);
    check("checked manifests counted", report.checkedManifests > 0, report.checkedManifests);
    check("checked objects counted", report.checkedObjects > 0, report.checkedObjects);
    const last = await rt3.lastIntegrity();
    check("last integrity report persisted", last !== null && last.checkedAt === report.checkedAt && last.ok === true);

    // Reference run flag is rewritten for this live process.
    const running = JSON.parse(await readFile(path.join(proj, ".solo", "state", "running.json"), "utf8"));
    eq("running flag holds current pid", running.pid, process.pid);
    check("solo .gitignore hides internal state from git", existsSync(path.join(proj, ".solo", ".gitignore")));
  });

  // Simulate a crash: shut down, then re-seed the running flag as if the
  // previous process died without disposing.
  await hub.shutdown();
  eq("clean shutdown removes running flag", existsSync(path.join(proj, ".solo", "state", "running.json")), false);
  await put(proj, ".solo/state/running.json", JSON.stringify({ pid: 424242, startedAt: Date.now() - 60_000 }));

  await group("integrity after crash recovery on next boot", async () => {
    const hub2 = new InfraHub({ stateDir, defaultWorkspaceDir: path.join(tmp, "default") });
    await hub2.init();
    await hub2.ensureStarted();
    const rt4 = hub2.activeRuntime()!;
    check("crash flag detected on boot", rt4.recoveredFromCrash === true, rt4.recoveredFromCrash);
    const report = await rt4.integrity();
    eq("integrity reports recoveredFromCrash", report.recoveredFromCrash, true);
    eq("integrity reports cleanExit false", report.cleanExit, false);
    eq("integrity still ok after crash recovery", report.ok, true, report.problems);
    await hub2.shutdown();
    eq("flag removed by clean shutdown", existsSync(path.join(proj, ".solo", "state", "running.json")), false);
  });

  await group("integrity after clean reopen", async () => {
    const hub3 = new InfraHub({ stateDir, defaultWorkspaceDir: path.join(tmp, "default") });
    await hub3.init();
    await hub3.ensureStarted();
    const rt5 = hub3.activeRuntime()!;
    const report = await rt5.integrity();
    eq("no crash flagged after clean shutdown", report.recoveredFromCrash, false);
    eq("cleanExit true", report.cleanExit, true);
    eq("integrity still ok", report.ok, true, report.problems);
    await hub3.shutdown();
  });

  // Keep tsc happy about the stat import used for future checks.
  void stat;
}
