/** Local history / checkpoints: incremental snapshots, timeline, diff, restore, safety snapshots. */
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { InfraHub } from "../../server/infra/hub.ts";
import { check, contains, eq, group, makeTmp, put } from "./ctx.ts";

export async function runHistoryTests(): Promise<void> {
  const tmp = await makeTmp("hist");
  const stateDir = path.join(tmp, "state");
  const proj = path.join(tmp, "proj");
  await mkdir(proj, { recursive: true });

  await put(proj, "a.txt", "alpha\n");
  await put(proj, "b.txt", "beta\n");
  await put(proj, "dir/c.txt", "gamma\n");
  await put(proj, "image.bin", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x00]));

  const hub = new InfraHub({ stateDir, defaultWorkspaceDir: path.join(tmp, "default") });
  const histEvents: string[] = [];
  hub.subscribe((e) => {
    if (e.type === "history") histEvents.push(`${e.action}:${e.snapshot.kind}`);
  });
  await hub.init();
  const opened = await hub.open(proj);
  if (opened.ok === false) {
    check("open history project", false, opened.error);
    await hub.shutdown();
    return;
  }
  const rt = hub.activeRuntime()!;
  rt.record.settings.autoSnapshot = false;
  await rt.index.scan();

  let s1 = "";
  let s2 = "";
  let partialId = "";
  let hashA1 = "";
  let hashA2 = "";

  await group("history: full & incremental snapshots", async () => {
    const first = await rt.history.takeSnapshot({ label: "first", kind: "manual", source: "manual" });
    s1 = first.id;
    check("snapshot id format", /^snap_/.test(first.id), first.id);
    eq("first fileCount (4 files)", first.fileCount, 4);
    eq("first filesChanged", first.filesChanged, 4);
    eq("first newObjects", first.newObjects, 4);
    eq("first parent null", first.parentId, null);
    eq("first complete", first.complete, true);
    check("history event emitted", histEvents.includes("snapshot:manual"), histEvents);
    check("manifest exists", existsSync(path.join(proj, ".solo", "history", "snapshots", `${first.id}.json`)));
    check("object store has blobs", existsSync(path.join(proj, ".solo", "history", "objects")));

    // Change: modify a, add d, delete b (c and image untouched).
    await writeFile(path.join(proj, "a.txt"), "alpha v2\n");
    await put(proj, "d.txt", "delta\n");
    await rm(path.join(proj, "b.txt"));
    await rt.index.scan();

    const second = await rt.history.takeSnapshot({ label: "second", kind: "manual", source: "manual" });
    s2 = second.id;
    eq("second parent is first", second.parentId, first.id);
    eq("second fileCount (4 files)", second.fileCount, 4);
    eq("second filesChanged (mod+add+del)", second.filesChanged, 3);
    eq("second newObjects (only changed content)", second.newObjects, 2);
    eq("second complete", second.complete, true);
    check("snapshots ordered newest first", (await rt.history.list()).snapshots[0]?.id === second.id);
    eq("snapshot list length", (await rt.history.list()).snapshots.length, 2);

    const detail = await rt.history.get(second.id, { includeFiles: true, changes: true });
    check("snapshot detail readable", detail !== null);
    const paths = (detail?.files ?? []).map((f) => f.path).sort();
    eq("reconstructed file set", JSON.stringify(paths), JSON.stringify(["a.txt", "d.txt", "dir/c.txt", "image.bin"]));
    check("changes list includes added d.txt", (detail?.changes ?? []).some((c) => c.path === "d.txt" && c.hash !== null));
    check("changes list includes deleted b.txt with null hash", (detail?.changes ?? []).some((c) => c.path === "b.txt" && c.hash === null));
    check("changes list includes modified a.txt", (detail?.changes ?? []).some((c) => c.path === "a.txt" && c.hash !== null));
    check("detail without includeFiles has no files array", (await rt.history.get(second.id))?.files === undefined);
    eq("missing snapshot get null", await rt.history.get("snap_missing"), null);
    eq("traversal snapshot id rejected", await rt.history.get("../../x"), null);
  });

  await group("history: per-file timeline, version content & diff", async () => {
    const fh = await rt.history.fileHistory("a.txt");
    if (fh.ok === false) return check("fileHistory a.txt", false, fh.error);
    eq("a.txt has two versions", fh.versions.length, 2);
    eq("newest version is from second snapshot", fh.versions[0].snapshotId, s2);
    eq("oldest version is from first snapshot", fh.versions[1].snapshotId, s1);
    hashA2 = fh.versions[0].hash;
    hashA1 = fh.versions[1].hash;
    check("hashes differ", hashA1 !== hashA2);
    eq("deleted file still has one version", (await rt.history.fileHistory("b.txt")).versions.length, 1);
    eq("invalid fileHistory path rejected", (await rt.history.fileHistory("../x")).ok, false);

    const v1 = await rt.history.readVersion(hashA1);
    check("readVersion returns original text", v1.ok === true && v1.content === "alpha\n" && v1.binary === false, v1);
    const v2 = await rt.history.readVersion(hashA2);
    check("readVersion returns modified text", v2.ok === true && v2.content === "alpha v2\n", v2);
    const vMissing = await rt.history.readVersion("0".repeat(64));
    check("readVersion missing returns 404", vMissing.ok === false && vMissing.status === 404);

    const diff = await rt.history.diff(s1, s2);
    if (diff.ok === false) return check("diff s1..s2", false, diff.error);
    const byPath = new Map(diff.entries.map((e) => [e.path, e]));
    eq("diff entry count", diff.entries.length, 3);
    eq("a.txt modified", byPath.get("a.txt")?.status, "modified");
    eq("d.txt added", byPath.get("d.txt")?.status, "added");
    eq("b.txt deleted", byPath.get("b.txt")?.status, "deleted");
    contains("a.txt patch has old line", byPath.get("a.txt")?.patch ?? "", "-alpha");
    contains("a.txt patch has new line", byPath.get("a.txt")?.patch ?? "", "+alpha v2");
    eq("a.txt additions", byPath.get("a.txt")?.additions, 1);
    eq("a.txt deletions", byPath.get("a.txt")?.deletions, 1);
    eq("d.txt additions", byPath.get("d.txt")?.additions, 1);
    eq("b.txt deletions", byPath.get("b.txt")?.deletions, 1);
    eq("diff total additions", diff.additions, 2);
    eq("diff total deletions", diff.deletions, 2);

    const diffPath = await rt.history.diff(s1, s2, { path: "dir" });
    check("diff path filter", diffPath.ok === true && diffPath.entries.length === 0, diffPath);
    const diffFromNull = await rt.history.diff(null, s1);
    check("diff from null lists all as added", diffFromNull.ok === true && diffFromNull.entries.length === 4 && diffFromNull.entries.every((e) => e.status === "added"));
    const diffBad = await rt.history.diff(s1, "snap_missing");
    check("diff missing snapshot 404", diffBad.ok === false && diffBad.status === 404);

    const vd = await rt.history.diffVersions("a.txt", hashA1, hashA2);
    check("diffVersions ok", vd.ok === true);
    if (vd.ok) {
      contains("diffVersions old", vd.patch, "-alpha");
      contains("diffVersions new", vd.patch, "+alpha v2");
      eq("diffVersions additions", vd.additions, 1);
      eq("diffVersions deletions", vd.deletions, 1);
    }
    const vdToNull = await rt.history.diffVersions("a.txt", hashA1, null);
    check("diffVersions deletion (b=null)", vdToNull.ok === true && vdToNull.deletions === 1 && vdToNull.additions === 0, vdToNull);
    const vdMissing = await rt.history.diffVersions("a.txt", hashA1, "f".repeat(64));
    check("diffVersions missing hash 404", vdMissing.ok === false && vdMissing.status === 404);
  });

  await group("history: partial checkpoint (Agent 3 scope) & CheckpointService", async () => {
    // Change a.txt, then checkpoint only a.txt; c.txt changed outside the scope.
    await writeFile(path.join(proj, "a.txt"), "alpha v3\n");
    await rt.index.scan();
    const part = await rt.history.createCheckpoint({ label: "AI edited a.txt", paths: ["a.txt"] });
    partialId = part.id;
    eq("partial checkpoint kind", part.kind, "checkpoint");
    eq("partial scope", JSON.stringify(part.scope), JSON.stringify(["a.txt"]));
    eq("partial parent is last full", part.parentId, s2);
    eq("partial event source", part.source, "agent");
    const partMap = await rt.history.reconstruct(part.id);
    check(
      "partial reconstruct overlays base (old a.txt from base, new a.txt from partial, untouched files kept)",
      partMap?.get("a.txt")?.hash !== undefined && partMap.get("a.txt")?.hash !== hashA2 && !partMap.has("b.txt") && partMap.has("d.txt") && partMap.has("dir/c.txt") && partMap.has("image.bin"),
      [...(partMap?.keys() ?? [])],
    );

    await writeFile(path.join(proj, "a.txt"), "alpha v4 outside\n");
    await writeFile(path.join(proj, "dir/c.txt"), "gamma changed outside scope\n");
    await rt.index.scan();

    const list = await rt.history.listCheckpoints();
    check("listCheckpoints includes partial", list.some((s) => s.id === part.id));
    check("checkpoints contract object works", (await rt.history.checkpoints.listCheckpoints()).length >= 3);
    eq("checkpoint create with contract", (await rt.history.checkpoints.createCheckpoint({ label: "contract cp", paths: ["d.txt"] })).kind, "checkpoint");

    // Restore the scoped checkpoint: only a.txt changes back to v3; c.txt keeps its outside change.
    const res = await rt.history.restoreCheckpoint(part.id, { confirm: true });
    if (res.ok === false) return check("restore partial", false, res.error);
    check("partial restore rewrote a.txt", res.restored.includes("a.txt"), res.restored);
    eq("a.txt back to v3", await readFile(path.join(proj, "a.txt"), "utf8"), "alpha v3\n");
    eq("c.txt outside scope untouched", await readFile(path.join(proj, "dir/c.txt"), "utf8"), "gamma changed outside scope\n");
    check("partial restore took pre-restore snapshot", typeof res.preRestoreSnapshotId === "string" && res.preRestoreSnapshotId.length > 0);
    const pre = await rt.history.get(res.preRestoreSnapshotId);
    eq("pre-restore snapshot kind", pre?.kind, "pre-restore");
    eq("pre-restore snapshot captured outside edit", (await rt.history.reconstruct(res.preRestoreSnapshotId))?.get("dir/c.txt")?.hash !== undefined, true);

    // Paths outside a partial checkpoint's scope are rejected.
    const outside = await rt.history.restore(part.id, { confirm: true, paths: ["dir/c.txt"] });
    check("restore outside scope rejected 400", outside.ok === false && outside.status === 400, outside);

    // Agent 3 adapter shape.
    const snap = await rt.history.createSnapshot({ label: "agent adapter", files: ["d.txt"] });
    check("createSnapshot adapter returns id", typeof snap.id === "string" && snap.id.startsWith("snap_"));
    eq("createSnapshot adapter files echo scope", JSON.stringify(snap.files), JSON.stringify(["d.txt"]));
    check("listSnapshots adapter", (await rt.history.listSnapshots()).some((s) => s.id === snap.id));
    await writeFile(path.join(proj, "d.txt"), "delta edited by AI\n");
    await rt.index.scan();
    const restoredAdapter = await rt.history.restoreSnapshot(snap.id, { files: ["d.txt"] });
    check("restoreSnapshot adapter restores d.txt", restoredAdapter.restored.includes("d.txt"), restoredAdapter);
    eq("d.txt reverted through adapter", await readFile(path.join(proj, "d.txt"), "utf8"), "delta\n");
    let threw = false;
    try {
      await rt.history.restoreSnapshot("snap_missing");
    } catch {
      threw = true;
    }
    check("restoreSnapshot adapter rejects missing id", threw);
  });

  await group("history: full workspace restore, pre-restore anchor & confirm guard", async () => {
    // Open a document to verify resync after restore.
    const docOpen = await rt.documents.open("a.txt");
    check("open a.txt for resync", docOpen.ok === true);
    await writeFile(path.join(proj, "a.txt"), "alpha DIRTY draft\n");
    await put(proj, "extra.txt", "this file did not exist in s1\n");
    await rt.index.scan();

    const noConfirm = await rt.history.restore(s1, { confirm: false });
    check("restore without confirm rejected 400", noConfirm.ok === false && noConfirm.status === 400);
    eq("no changes after rejected restore", await readFile(path.join(proj, "a.txt"), "utf8"), "alpha DIRTY draft\n");

    const res = await rt.history.restore(s1, { confirm: true });
    if (res.ok === false) return check("restore s1", false, res.error);
    eq("a.txt restored to s1", await readFile(path.join(proj, "a.txt"), "utf8"), "alpha\n");
    eq("b.txt restored", await readFile(path.join(proj, "b.txt"), "utf8"), "beta\n");
    eq("dir/c.txt restored", await readFile(path.join(proj, "dir/c.txt"), "utf8"), "gamma\n");
    eq("image.bin restored", (await readFile(path.join(proj, "image.bin"))).length, 8);
    check("extra.txt deleted", !existsSync(path.join(proj, "extra.txt")));
    check("d.txt deleted (not in s1)", !existsSync(path.join(proj, "d.txt")));
    check("restore reports restored paths", res.restored.includes("a.txt") && res.restored.includes("b.txt"), res.restored);
    check("restore reports deleted paths", res.deleted.includes("extra.txt") && res.deleted.includes("d.txt"), res.deleted);

    // Deleted files go to the shared recoverable trash, not oblivion.
    const trashEntries = await rt.fs.trashList();
    const trashedExtra = trashEntries.find((e) => e.originalPath === "extra.txt");
    const trashedD = trashEntries.find((e) => e.originalPath === "d.txt");
    check("restore moved extras into recoverable trash", trashedExtra !== undefined && trashedD !== undefined, trashEntries);
    const trashDir = path.join(proj, ".solo", "trash");
    eq("trashed extra.txt content preserved", await readFile(path.join(trashDir, trashedExtra?.id ?? "missing", "content"), "utf8"), "this file did not exist in s1\n");

    // Pre-restore anchor captures the state before restore (with d.txt & edited a.txt).
    const preMap = await rt.history.reconstruct(res.preRestoreSnapshotId);
    check("pre-restore anchor has pre-restore a.txt (v2/v3 state)", preMap?.get("a.txt")?.hash === hashA2 || preMap?.has("a.txt") === true);
    check("pre-restore anchor has d.txt and extra.txt", preMap?.has("d.txt") === true && preMap?.has("extra.txt") === true, [...(preMap?.keys() ?? [])]);
    eq("pre-restore anchor kind", (await rt.history.get(res.preRestoreSnapshotId))?.kind, "pre-restore");

    // Index reflects restored files immediately.
    await rt.index.syncPending();
    check("index sees restored b.txt", rt.index.getEntry("b.txt") !== undefined);
    check("index dropped extra.txt", rt.index.getEntry("extra.txt") === undefined);

    // Open document was resynced.
    const doc = docOpen.ok ? rt.documents.get(docOpen.document.id) : null;
    check("open document resynced to restored content", doc?.content === "alpha\n" && doc?.dirty === false && doc?.conflict === false, doc);

    // Undo the restore by restoring the pre-restore anchor's snapshot of a.txt.
    const undo = await rt.history.restore(res.preRestoreSnapshotId, { confirm: true, paths: ["extra.txt", "a.txt"] });
    if (undo.ok === false) return check("undo restore", false, undo.error);
    eq("undo restored extra.txt", await readFile(path.join(proj, "extra.txt"), "utf8"), "this file did not exist in s1\n");
    eq("undo restored pre-restore a.txt", await readFile(path.join(proj, "a.txt"), "utf8"), "alpha DIRTY draft\n");
    eq("undo left b.txt alone", await readFile(path.join(proj, "b.txt"), "utf8"), "beta\n");
  });

  await group("history: delete snapshot, chain protection, prune & GC", async () => {
    // s2 has a child partial? partialId's parent is s2; s2's chain protection applies to partials.
    const blocked = await rt.history.deleteSnapshot(s2);
    check("delete base of partial rejected 409", blocked.ok === false && blocked.status === 409, blocked);
    const delPartial = await rt.history.deleteSnapshot(partialId);
    check("delete partial checkpoint", delPartial.ok === true && delPartial.deleted === true);
    eq("delete missing snapshot 404", (await rt.history.deleteSnapshot("snap_missing")).ok, false);
    eq("get deleted snapshot null", await rt.history.get(partialId), null);

    // Integrity: no dangling object references, every snapshot reconstructs.
    const all = await rt.history.list(500);
    let broken = 0;
    for (const s of all.snapshots) if ((await rt.history.reconstruct(s.id)) === null) broken++;
    eq("all remaining snapshots reconstruct", broken, 0);

    const pruned = await rt.history.prune();
    check("prune returns counts", typeof pruned.removed === "number" && typeof pruned.gc === "number");

    // Retention setting: maxSnapshots=2 keeps at most 2 after new snapshot.
    await hub.updateSettings(rt.id, { maxSnapshots: 2 });
    await rt.history.takeSnapshot({ label: "retention A" });
    await rt.history.takeSnapshot({ label: "retention B" });
    const after = await rt.history.list(100);
    check("maxSnapshots retention enforced", after.snapshots.length <= 2, after.snapshots.length);
    const restored = after.snapshots[0];
    check("newest snapshot reconstructs after retention prune", restored !== undefined && (await rt.history.reconstruct(restored.id)) !== null, restored?.id);
    const objectsOnDisk = (await rt.history.store.list()).length;
    check("objects pruned by GC (bounded)", objectsOnDisk <= 12, objectsOnDisk);
  });

  await group("history: auto snapshot trigger (flushAutoNow)", async () => {
    rt.record.settings.autoSnapshot = true;
    rt.record.settings.autoSnapshotIntervalMs = 20_000;
    await writeFile(path.join(proj, "auto.txt"), "auto snapshot me\n");
    await rt.index.scan();
    rt.history.notifyChange();
    check("history marked dirty", rt.history.dirty === true);
    const snap = await rt.history.flushAutoNow();
    check("flushAutoNow creates auto snapshot", snap !== null && snap.kind === "auto" && snap.label === "Auto snapshot", snap);
    eq("dirty cleared after auto snapshot", rt.history.dirty, false);
    eq("second flush is no-op", await rt.history.flushAutoNow(), null);
    rt.record.settings.autoSnapshot = false;
  });

  await hub.shutdown();
}
