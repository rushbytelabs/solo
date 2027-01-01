/** Filesystem engine tests: enhanced listing, metadata, trash, bulk ops, upload, index sync. */
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { InfraHub } from "../../server/infra/hub.ts";
import { check, eq, group, makeTmp, put, waitFor } from "./ctx.ts";

export async function runFsTests(): Promise<void> {
  const tmp = await makeTmp("fs");
  const stateDir = path.join(tmp, "state");
  const proj = path.join(tmp, "proj");
  await mkdir(proj, { recursive: true });

  await put(proj, ".gitignore", "ignored-dir/\n");
  await put(proj, "src/a.ts", "export const a = 1;\n");
  await put(proj, "src/b.ts", "export const b = 2;\n");
  await put(proj, "src/ignored-dir/hidden.txt", "not in listings of copies\n");
  await put(proj, "docs/readme.md", "# Docs\n");
  await put(proj, "notes/deep/x.txt", "deep\n");
  await put(proj, "photo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]));
  await put(proj, ".hidden.txt", "hidden file\n");
  await put(proj, "ignored-dir/secret.txt", "secret\n");
  await put(proj, "node_modules/pkg/index.js", "module.exports = 1;\n");
  await put(proj, "archive.log", "log line\n");
  await mkdir(path.join(proj, "dest"), { recursive: true });

  const hub = new InfraHub({ stateDir, defaultWorkspaceDir: path.join(tmp, "default") });
  await hub.init();
  const opened = await hub.open(proj);
  if (opened.ok === false) {
    check("open fs project", false, opened.error);
    await hub.shutdown();
    return;
  }
  const rt = hub.activeRuntime()!;
  rt.record.settings.autoSnapshot = false;
  await rt.index.scan();

  await group("fs: enhanced listing with hidden/.gitignore awareness", async () => {
    const root = await rt.fs.listEnhanced("");
    if (root.ok === false) return check("listEnhanced root", false, root.error);
    eq("root parent null", root.parent, null);
    eq("root path empty", root.path, "");
    const names = root.entries.map((e) => e.name);
    check("hidden files excluded by default", !names.includes(".hidden.txt") && !names.includes(".gitignore"), names);
    check("internal dirs absent", !names.includes(".solo") && !names.includes(".git"), names);
    check("regular entries listed", ["src", "docs", "notes", "dest", "photo.png", "archive.log", "ignored-dir", "node_modules"].every((n) => names.includes(n)), names);
    const dirsFirst = root.entries.findIndex((e) => !e.dir);
    check("folders sorted before files", dirsFirst > 0 && root.entries.slice(0, dirsFirst).every((e) => e.dir) && root.entries.slice(dirsFirst).every((e) => !e.dir), names);
    const src = root.entries.find((e) => e.name === "src")!;
    eq("dir entry has empty ext", src.ext, "");
    check("dir has mtimeMs", typeof src.mtimeMs === "number");
    eq("ignored dir flagged via .gitignore", root.entries.find((e) => e.name === "ignored-dir")?.ignored, true);
    eq("node_modules flagged ignored", root.entries.find((e) => e.name === "node_modules")?.ignored, true);
    eq("archive.log flagged ignored (default excludes)", root.entries.find((e) => e.name === "archive.log")?.ignored, true);
    eq("photo.png not ignored", root.entries.find((e) => e.name === "photo.png")?.ignored, false);
    const photo = root.entries.find((e) => e.name === "photo.png")!;
    eq("file ext without dot", photo.ext, "png");
    eq("file size from index", photo.size, 10);
    eq("truncated false", root.truncated, false);

    const srcList = await rt.fs.listEnhanced("src");
    check("nested list ok", srcList.ok === true && srcList.parent === "" && srcList.path === "src");
    eq("nested entries sorted", JSON.stringify(srcList.ok ? srcList.entries.map((e) => e.name) : []), JSON.stringify(["ignored-dir", "a.ts", "b.ts"]));
    eq("nested ignored dir flagged (basename rule at depth)", srcList.ok ? srcList.entries.find((e) => e.name === "ignored-dir")?.ignored : null, true);
    const deep = await rt.fs.listEnhanced("notes/deep");
    check("deep parent path", deep.ok === true && deep.parent === "notes");
    eq("list missing dir 404", (await rt.fs.listEnhanced("nope")).ok === false ? ((await rt.fs.listEnhanced("nope")) as { status?: number }).status : 0, 404);
    const notDir = await rt.fs.listEnhanced("src/a.ts");
    check("list file rejected 400", notDir.ok === false && notDir.status === 400);
    const trav = await rt.fs.listEnhanced("../");
    check("list traversal rejected 400", trav.ok === false && trav.status === 400);
    const internal = await rt.fs.listEnhanced(".solo");
    check("list internal rejected 403", internal.ok === false && internal.status === 403);

    // Toggle hidden setting → hidden files appear, flagged.
    await hub.updateSettings(rt.id, { hiddenFiles: true });
    const withHidden = await rt.fs.listEnhanced("");
    check("hidden files shown when enabled", withHidden.ok === true && withHidden.entries.some((e) => e.name === ".hidden.txt" && e.hidden === true));
    check(".gitignore shown hidden too", withHidden.ok === true && withHidden.entries.some((e) => e.name === ".gitignore" && e.hidden === true));
    await hub.updateSettings(rt.id, { hiddenFiles: false });
  });

  await group("fs: metadata", async () => {
    const meta = await rt.fs.metadata("src/a.ts");
    if (meta.ok === false) return check("metadata a.ts", false, meta.error);
    eq("metadata path", meta.path, "src/a.ts");
    eq("metadata name", meta.name, "a.ts");
    eq("metadata dir false", meta.dir, false);
    eq("metadata size", meta.size, 20);
    eq("metadata ext", meta.ext, "ts");
    eq("metadata language", meta.language, "typescript");
    eq("metadata previewKind", meta.previewKind, "text");
    check("metadata mime", meta.mime.startsWith("text/") || meta.mime.includes("typescript"), meta.mime);
    eq("metadata hidden false", meta.hidden, false);
    eq("metadata ignored false", meta.ignored, false);
    eq("metadata isSymlink false", meta.isSymlink, false);
    check("metadata mtime positive", meta.mtimeMs > 0 && meta.birthtimeMs > 0);
    eq("metadata mode number", typeof meta.mode, "number");

    const png = await rt.fs.metadata("photo.png");
    check("png preview image", png.ok === true && png.previewKind === "image" && png.mime === "image/png", png);
    const log = await rt.fs.metadata("archive.log");
    check("ignored flag on metadata", log.ok === true && log.ignored === true);
    const hidden = await rt.fs.metadata(".hidden.txt");
    check("hidden flag on metadata", hidden.ok === true && hidden.hidden === true);
    const dir = await rt.fs.metadata("src");
    check("dir metadata", dir.ok === true && dir.dir === true && dir.previewKind === "directory" && dir.mime === "inode/directory", dir);
    const root = await rt.fs.metadata("");
    check("root metadata name is folder basename", root.ok === true && root.name === "proj" && root.path === "");
    const md = await rt.fs.metadata("docs/readme.md");
    check("markdown metadata", md.ok === true && md.language === "markdown" && md.previewKind === "text");
    const missing = await rt.fs.metadata("missing.txt");
    check("metadata missing 404", missing.ok === false && missing.status === 404);
    const bad = await rt.fs.metadata("../outside");
    check("metadata traversal 400", bad.ok === false && bad.status === 400);
    const badInternal = await rt.fs.metadata(".solo/state/running.json");
    check("metadata internal 403", badInternal.ok === false && badInternal.status === 403);
  });

  await group("fs: trash, restore (conflict-safe), purge & empty", async () => {
    // Delete single file → trash.
    const t1 = await rt.fs.trashPath("docs/readme.md");
    if (t1.ok === false) return check("trash readme", false, t1.error);
    check("trash id format", /^trash_/.test(t1.trashId), t1.trashId);
    check("file removed from disk", !existsSync(path.join(proj, "docs", "readme.md")));
    eq("entry original path", t1.entry.originalPath, "docs/readme.md");
    eq("entry size from index", t1.entry.size, 7);
    eq("entry is dir false", t1.entry.isDir, false);
    let list = await rt.fs.trashList();
    check("trash list includes entry", list.length === 1 && list[0]?.id === t1.trashId, list);

    // Restore to original location.
    const restored = await rt.fs.restoreTrash(t1.trashId);
    check("restore returns original path", restored.ok === true && restored.restored === "docs/readme.md", restored);
    eq("restored content", await readFile(path.join(proj, "docs", "readme.md"), "utf8"), "# Docs\n");
    eq("trash empty after restore", (await rt.fs.trashList()).length, 0);

    // Restore when target exists → never overwrite, restore beside with suffix.
    await rt.fs.trashPath("src/a.ts");
    await put(proj, "src/a.ts", "replacement content\n");
    const t2entries = await rt.fs.trashList();
    const aTrash = t2entries.find((e) => e.originalPath === "src/a.ts")!;
    const restored2 = await rt.fs.restoreTrash(aTrash.id);
    check("restore beside existing file", restored2.ok === true && restored2.restored !== "src/a.ts" && restored2.restored.startsWith("src/a (restored"), restored2);
    eq("existing file not overwritten", await readFile(path.join(proj, "src/a.ts"), "utf8"), "replacement content\n");
    eq("trashed copy restored beside", await readFile(path.join(proj, restored2.ok ? restored2.restored : "x"), "utf8"), "export const a = 1;\n");

    // Trash a whole folder and restore it.
    const tf = await rt.fs.trashPath("notes");
    if (tf.ok === false) return check("trash folder", false, tf.error);
    eq("folder trash entry isDir", tf.entry.isDir, true);
    eq("folder trash fileCount", tf.entry.fileCount, 1);
    check("folder removed", !existsSync(path.join(proj, "notes")));
    const rf = await rt.fs.restoreTrash(tf.trashId);
    check("folder restored", rf.ok === true && rf.restored === "notes");
    eq("folder child restored", await readFile(path.join(proj, "notes", "deep", "x.txt"), "utf8"), "deep\n");

    // Trash errors.
    eq("trash missing path 404", (await rt.fs.trashPath("nope.txt")).ok, false);
    eq("trash root rejected 400", (await rt.fs.trashPath("")).ok, false);
    eq("trash internal rejected 403", (await rt.fs.trashPath(".solo")).ok, false);
    eq("trash traversal rejected 400", (await rt.fs.trashPath("../x")).ok, false);
    eq("restore unknown trash 404", (await rt.fs.restoreTrash("trash_missing")).ok, false);
    eq("restore bogus id 400", (await rt.fs.restoreTrash("../etc")).ok, false);

    // Purge one entry, then empty the rest.
    await rt.fs.trashPath("archive.log");
    list = await rt.fs.trashList();
    check("trash has entries to purge", list.length >= 1, list.length);
    const purgeId = list[0].id;
    const purged = await rt.fs.purgeTrash(purgeId);
    check("purge removes entry permanently", purged.ok === true && !(await rt.fs.trashList()).some((e) => e.id === purgeId));
    eq("purge unknown 404", (await rt.fs.purgeTrash("trash_missing")).ok, false);
    eq("purge invalid id 400", (await rt.fs.purgeTrash("bad id!")).ok, false);
    await rt.fs.trashPath("photo.png");
    const emptied = await rt.fs.emptyTrash();
    check("emptyTrash clears all", emptied.ok === true && emptied.removed >= 1 && (await rt.fs.trashList()).length === 0, emptied);
  });

  await group("fs: bulk move/copy/duplicate/delete with validation", async () => {
    // Recreate a clean fixture inside the same workspace.
    await put(proj, "src/c.ts", "export const c = 3;\n");
    await rt.index.scan();
    const trashBefore = (await rt.fs.trashList()).length;

    // Validation.
    check("bulk rejects unknown op", (await rt.fs.bulk({ op: "zap" as never, paths: ["src/a.ts"] })).ok === false);
    check("bulk rejects empty paths", (await rt.fs.bulk({ op: "delete", paths: [] })).ok === false);
    check("bulk rejects traversal path", (await rt.fs.bulk({ op: "delete", paths: ["../outside"] })).ok === false);
    check("bulk rejects internal path", (await rt.fs.bulk({ op: "delete", paths: [".solo"] })).ok === false);
    check("bulk move to missing destination 404", (await rt.fs.bulk({ op: "move", paths: ["src/c.ts"], destination: "nowhere" })).ok === false);
    check("bulk copy to internal destination rejected", (await rt.fs.bulk({ op: "copy", paths: ["src/c.ts"], destination: ".solo" })).ok === false);

    // Duplicate file, then again → numbered copies.
    const dup1 = await rt.fs.bulk({ op: "duplicate", paths: ["src/c.ts"] });
    if (dup1.ok === false) return check("duplicate c.ts", false, dup1.error);
    eq("duplicate action", dup1.succeeded[0]?.action, "duplicated");
    eq("duplicate target name", dup1.succeeded[0]?.to, "src/c (copy).ts");
    eq("duplicate content", await readFile(path.join(proj, "src", "c (copy).ts"), "utf8"), "export const c = 3;\n");
    const dup2 = await rt.fs.bulk({ op: "duplicate", paths: ["src/c.ts"] });
    check("second duplicate numbered", dup2.ok === true && dup2.succeeded[0]?.to === "src/c (copy 2).ts", dup2);
    eq("bulk duplicate takes no pre-snapshot", dup1.preSnapshotId ?? null, null);

    // Duplicate folder.
    const dupDir = await rt.fs.bulk({ op: "duplicate", paths: ["notes"] });
    check("duplicate folder", dupDir.ok === true && dupDir.succeeded[0]?.to === "notes (copy)", dupDir);
    eq("duplicated folder content", await readFile(path.join(proj, "notes (copy)", "deep", "x.txt"), "utf8"), "deep\n");

    // Copy folder respects .gitignore and never copies ignored subtrees.
    const cp = await rt.fs.bulk({ op: "copy", paths: ["src"], destination: "dest" });
    if (cp.ok === false) return check("copy src → dest", false, cp.error);
    eq("copy action", cp.succeeded[0]?.action, "copied");
    eq("copy target", cp.succeeded[0]?.to, "dest/src");
    check("copied file exists", existsSync(path.join(proj, "dest", "src", "c.ts")));
    check("ignored subtree not copied", !existsSync(path.join(proj, "dest", "src", "ignored-dir")));
    check("copy does not snapshot", (cp.preSnapshotId ?? null) === null, cp.preSnapshotId);

    // Copy conflict: no overwrite → failed item, original intact.
    const cpConflict = await rt.fs.bulk({ op: "copy", paths: ["src"], destination: "dest" });
    check("copy conflict reported per item", cpConflict.ok === true && cpConflict.failed.some((f) => f.path === "src") && cpConflict.succeeded.length === 0, cpConflict);
    // Copy into itself → per-item error.
    const cpSelf = await rt.fs.bulk({ op: "copy", paths: ["dest/src"], destination: "dest/src" });
    check("copy folder into itself refused", cpSelf.ok === true && cpSelf.failed.some((f) => f.path === "dest/src"), cpSelf);
    // Copy same file onto itself.
    const cpSame = await rt.fs.bulk({ op: "copy", paths: ["src/c.ts"], destination: "src" });
    check("copy same file refused", cpSame.ok === true && cpSame.failed.some((f) => f.path === "src/c.ts") && cpSame.succeeded.length === 0, cpSame);

    // Move into a folder (dest exists), index updates.
    const mv = await rt.fs.bulk({ op: "move", paths: ["dest/src/c.ts", "dest/src/c (copy).ts"], destination: "dest" });
    if (mv.ok === false) return check("move files", false, mv.error);
    check("move creates pre-snapshot", typeof mv.preSnapshotId === "string" && (mv.preSnapshotId ?? "").startsWith("snap_"), mv.preSnapshotId);
    check("two files moved", mv.succeeded.length === 2 && mv.succeeded.every((s) => s.action === "moved"), mv.succeeded);
    check("moved files on disk", existsSync(path.join(proj, "dest", "c.ts")) && existsSync(path.join(proj, "dest", "c (copy).ts")));
    check("sources gone", !existsSync(path.join(proj, "dest", "src", "c.ts")) && !existsSync(path.join(proj, "dest", "src", "c (copy).ts")));
    await rt.index.syncPending();
    check("index sees moved file at destination", rt.index.getEntry("dest/c.ts") !== undefined);
    check("index drops moved source", rt.index.getEntry("dest/src/c.ts") === undefined);

    // Move conflict without overwrite → failed, nothing lost.
    await put(proj, "src/b.ts", "export const b = 99;\n");
    await put(proj, "dest/b.ts", "existing dest b\n");
    await rt.index.syncPending();
    const mvConflict = await rt.fs.bulk({ op: "move", paths: ["src/b.ts"], destination: "dest" });
    check("move conflict without overwrite fails", mvConflict.ok === true && mvConflict.failed.some((f) => f.path === "src/b.ts") && mvConflict.succeeded.length === 0, mvConflict);
    eq("conflicting source untouched", await readFile(path.join(proj, "src", "b.ts"), "utf8"), "export const b = 99;\n");
    eq("conflicting destination untouched", await readFile(path.join(proj, "dest", "b.ts"), "utf8"), "existing dest b\n");

    // Move conflict WITH overwrite: destination goes to trash first (recoverable).
    const mvOver = await rt.fs.bulk({ op: "move", paths: ["src/b.ts"], destination: "dest", overwrite: true });
    check("move overwrite succeeds", mvOver.ok === true && mvOver.succeeded.length === 1 && mvOver.succeeded[0].to === "dest/b.ts", mvOver);
    eq("overwritten destination recoverable from trash", await readFile(path.join(proj, "dest", "b.ts"), "utf8"), "export const b = 99;\n");
    const trashList = await rt.fs.trashList();
    check("overwritten destination moved to trash", trashList.some((e) => e.originalPath === "dest/b.ts"), trashList);
    const replaced = trashList.find((e) => e.originalPath === "dest/b.ts")!;
    eq("trashed replaced content intact", await readFile(path.join(proj, ".solo", "trash", replaced.id, "content"), "utf8"), "existing dest b\n");
    check("trash count grew by overwrite", trashList.length > trashBefore);

    // Move folder into its own subfolder refused.
    const mvSelf = await rt.fs.bulk({ op: "move", paths: ["dest"], destination: "dest/src" });
    check("move folder into itself refused", mvSelf.ok === true && mvSelf.failed.some((f) => f.path === "dest"), mvSelf);

    // Bulk delete: trashes + takes pre-snapshot; nested selections are deduped.
    const del = await rt.fs.bulk({ op: "delete", paths: ["docs", "docs/readme.md"] });
    if (del.ok === false) return check("bulk delete docs", false, del.error);
    eq("nested path deduped", del.succeeded.length, 1);
    eq("delete action trashed", del.succeeded[0]?.action, "trashed");
    check("delete gives pre-snapshot", typeof del.preSnapshotId === "string");
    check("deleted folder in trash", (await rt.fs.trashList()).some((e) => e.originalPath === "docs"));
    check("deleted folder gone", !existsSync(path.join(proj, "docs")));

    // Permanent delete needs confirm.
    await put(proj, "perm.txt", "delete me for real\n");
    await rt.index.syncPending();
    const noConfirm = await rt.fs.bulk({ op: "delete", paths: ["perm.txt"], permanent: true });
    check("permanent delete without confirm 400", noConfirm.ok === false && noConfirm.status === 400);
    check("file survives unconfirmed permanent delete", existsSync(path.join(proj, "perm.txt")));
    const permanent = await rt.fs.bulk({ op: "delete", paths: ["perm.txt"], permanent: true, confirm: true });
    check("permanent delete with confirm", permanent.ok === true && permanent.succeeded[0]?.action === "deleted", permanent);
    check("permanently deleted file gone", !existsSync(path.join(proj, "perm.txt")));
    check("permanent delete not in trash", !(await rt.fs.trashList()).some((e) => e.originalPath === "perm.txt"));
    check("permanent delete took pre-snapshot", typeof (permanent.ok ? permanent.preSnapshotId : null) === "string");

    // Missing paths reported per item, valid ones still processed.
    const mixed = await rt.fs.bulk({ op: "delete", paths: ["src/c (copy 2).ts", "missing.txt"] });
    check("missing item reported, valid item processed", mixed.ok === true && mixed.failed.some((f) => f.path === "missing.txt") && mixed.succeeded.some((s) => s.from === "src/c (copy 2).ts"), mixed);
  });

  await group("fs: upload (base64, sanitize, collision, overwrite→trash, index sync)", async () => {
    const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
    const up = await rt.fs.upload("dest", [
      { name: "up.txt", base64: b64("uploaded content\n") },
      { name: "../../escape.txt", base64: b64("sanitized\n") },
      { name: "pic.jpg", base64: Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x01]).toString("base64") },
    ]);
    if (up.ok === false) return check("upload files", false, up.error);
    eq("three files written", up.written.length, 3);
    check("no failed uploads", up.failed.length === 0, up.failed);
    eq("uploaded content", await readFile(path.join(proj, "dest", "up.txt"), "utf8"), "uploaded content\n");
    eq("traversal name sanitized into dest", up.written.find((w) => w.path.includes("escape"))?.path, "dest/escape.txt");
    check("nothing escaped the destination folder", !existsSync(path.join(proj, "escape.txt")) && !existsSync(path.join(tmp, "escape.txt")));
    eq("binary upload intact bytes", (await readFile(path.join(proj, "dest", "pic.jpg"))).length, 5);

    // Index refresh after upload.
    await rt.index.syncPending();
    check("index sees uploaded file", rt.index.getEntry("dest/up.txt") !== undefined);

    // Collision without overwrite → auto-renamed, original kept.
    const up2 = await rt.fs.upload("dest", [{ name: "up.txt", base64: b64("second upload\n") }]);
    check("collision auto-renamed", up2.ok === true && up2.written[0]?.path === "dest/up (2).txt", up2);
    eq("original upload untouched", await readFile(path.join(proj, "dest", "up.txt"), "utf8"), "uploaded content\n");
    eq("renamed upload content", await readFile(path.join(proj, "dest", "up (2).txt"), "utf8"), "second upload\n");

    // Collision with overwrite → old goes to trash.
    const up3 = await rt.fs.upload("dest", [{ name: "up.txt", base64: b64("overwritten upload\n"), overwrite: true }]);
    check("overwrite upload writes target", up3.ok === true && up3.written[0]?.path === "dest/up.txt", up3);
    eq("overwritten upload content", await readFile(path.join(proj, "dest", "up.txt"), "utf8"), "overwritten upload\n");
    check("overwritten upload old version in trash", (await rt.fs.trashList()).some((e) => e.originalPath === "dest/up.txt"));

    // Validation & errors.
    eq("upload to missing dir 404", (await rt.fs.upload("no-such-dir", [{ name: "x.txt", base64: b64("x") }])).ok, false);
    eq("upload empty list 400", (await rt.fs.upload("dest", [])).ok, false);
    eq("upload to internal dir 403", (await rt.fs.upload(".solo", [{ name: "x.txt", base64: b64("x") }])).ok, false);
    eq("upload traversal dir 400", (await rt.fs.upload("../outside", [{ name: "x.txt", base64: b64("x") }])).ok, false);
    const partial = await rt.fs.upload("dest", [
      { name: "", base64: b64("x") },
      { name: "good.txt", base64: b64("good\n") },
      { name: "bad.txt", base64: undefined as unknown as string },
    ]);
    check("invalid upload items reported individually", partial.ok === true && partial.written.length === 1 && partial.written[0]?.path === "dest/good.txt" && partial.failed.length === 2, partial);
    const big = await rt.fs.upload("dest", [{ name: "huge.bin", base64: "A".repeat(60 * 1024 * 1024) }]);
    check("oversized upload rejected per item", big.ok === true && big.failed.some((f) => f.name === "huge.bin") && big.written.length === 0, big.ok === true ? big.failed : big);

    // Bulk delete cleans up index.
    const del = await rt.fs.bulk({ op: "delete", paths: ["dest/up (2).txt", "src/c (copy).ts"] });
    check("bulk delete second batch ok", del.ok === true && del.succeeded.length === 2, del);
    await waitFor("index drops bulk-deleted file", () => rt.index.getEntry("dest/up (2).txt") === undefined, 4000);
    check("index dropped deleted file", rt.index.getEntry("dest/up (2).txt") === undefined);
  });

  await hub.shutdown();
}
