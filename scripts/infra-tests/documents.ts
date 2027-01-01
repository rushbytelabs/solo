/** Document service tests: edit/save, dirty tracking, conflicts, encodings, large files. */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { InfraHub } from "../../server/infra/hub.ts";
import { check, eq, group, makeTmp, put, sleep, waitFor } from "./ctx.ts";

export async function runDocumentTests(): Promise<void> {
  const tmp = await makeTmp("docs");
  const stateDir = path.join(tmp, "state");
  const proj = path.join(tmp, "proj");
  await mkdir(proj, { recursive: true });

  await put(proj, "src/hello.ts", "export const hello = 1;\n");
  await put(proj, "crlf.txt", "line1\r\nline2\r\n");
  await put(proj, "bom.txt", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("bom content\n", "utf8")]));
  await put(proj, "utf16.txt", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("hi utf16", "utf16le")]));
  await put(proj, "binary.bin", Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff, 0x00, 0x10]));
  await put(proj, "big.txt", "x".repeat(1024) + "\n" + "large file body\n".repeat(200_000));
  await put(proj, "watch.txt", "v1\n");
  await put(proj, "a.txt", "alpha\n");
  await put(proj, "b.txt", "beta\n");

  const hub = new InfraHub({ stateDir, defaultWorkspaceDir: path.join(tmp, "default") });
  const docEvents: string[] = [];
  hub.subscribe((e) => {
    if (e.type === "document") docEvents.push(`${e.event.type}:${e.event.document.path}`);
  });
  await hub.init();
  const opened = await hub.open(proj);
  if (opened.ok === false) {
    check("open docs project", false, opened.error);
    await hub.shutdown();
    return;
  }
  const rt = hub.activeRuntime()!;
  await rt.index.scan();
  rt.record.settings.autoSnapshot = false;

  await group("documents: open, edit, save, dirty tracking", async () => {
    const bad = await rt.documents.open("../outside.txt");
    eq("open rejects traversal", bad.ok === false ? bad.status : 0, 400);
    const internal = await rt.documents.open(".solo/history/state.json");
    eq("open rejects internal path", internal.ok === false ? internal.status : 0, 403);
    const dir = await rt.documents.open("src");
    eq("open rejects directory", dir.ok === false ? dir.status : 0, 400);
    const missing = await rt.documents.open("does-not-exist.txt");
    eq("open missing file 404", missing.ok === false ? missing.status : 0, 404);

    const res = await rt.documents.open("src/hello.ts");
    if (res.ok === false) return check("open hello.ts", false, res.error);
    const doc = res.document;
    eq("fresh open marks created", res.created, true);
    eq("doc path normalized", doc.path, "src/hello.ts");
    eq("doc dirty false", doc.dirty, false);
    eq("doc encoding utf8", doc.encoding, "utf8");
    eq("doc eol lf", doc.eol, "lf");
    eq("doc readonly false", doc.readonly, false);
    check("doc content loaded", doc.content === "export const hello = 1;\n", doc.content);
    eq("open events emitted", docEvents.includes("opened:src/hello.ts"), true);

    const again = await rt.documents.open("src/hello.ts");
    check("re-open returns same id", again.ok === true && again.document.id === doc.id && again.created === false);
    eq("open list has one doc", rt.documents.list().length, 1);

    const v0 = doc.version;
    const stale = rt.documents.edit(doc.id, "stale write", { expectedVersion: v0 + 99 });
    check("edit rejects stale version", stale.ok === false && stale.status === 409 && stale.conflict === true);
    const edit1 = rt.documents.edit(doc.id, "export const hello = 2;\n", { expectedVersion: v0 });
    if (edit1.ok === false) return check("edit with correct version", false, edit1.error);
    eq("dirty after edit", edit1.document.dirty, true);
    eq("version bumped", edit1.document.version, v0 + 1);
    check("changed event emitted", docEvents.includes("changed:src/hello.ts"));
    eq("disk untouched before save", await readFile(path.join(proj, "src/hello.ts"), "utf8"), "export const hello = 1;\n");

    const staleSave = await rt.documents.save(doc.id, { expectedVersion: v0 });
    check("save rejects stale expectedVersion", staleSave.ok === false && staleSave.status === 409);
    const rev0 = edit1.document.revision;
    const saved = await rt.documents.save(doc.id, { expectedVersion: v0 + 1 });
    if (saved.ok === false) return check("save current buffer", false, saved.error);
    eq("dirty cleared after save", saved.document.dirty, false);
    check("revision bumped on save", saved.document.revision > rev0);
    check("bytes written reported", saved.bytesWritten === Buffer.byteLength("export const hello = 2;\n"));
    eq("disk content updated", await readFile(path.join(proj, "src/hello.ts"), "utf8"), "export const hello = 2;\n");
    eq("saved event emitted", docEvents.includes("saved:src/hello.ts"), true);

    // index refresh after save (onSaved -> index.refreshPath)
    await waitFor("index size refresh after save", () => {
      const e = rt.index.getEntry("src/hello.ts");
      return e && e.size === Buffer.byteLength("export const hello = 2;\n") ? e : null;
    }, 3000);

    // Save with inline content.
    const inline = await rt.documents.save(doc.id, { content: "inline content\n" });
    check("save with inline content", inline.ok === true && inline.document.content === "inline content\n");
    eq("inline content on disk", await readFile(path.join(proj, "src/hello.ts"), "utf8"), "inline content\n");

    // No-op save (not dirty, no force).
    const noop = await rt.documents.save(doc.id);
    check("noop save writes nothing", noop.ok === true && noop.bytesWritten === 0);
    const forced = await rt.documents.save(doc.id, { force: true });
    check("forced save rewrites", forced.ok === true && forced.bytesWritten > 0);

    // Close dirty discards edits.
    rt.documents.edit(doc.id, "draft that is discarded\n");
    const closed = rt.documents.close(doc.id);
    check("close dirty reports discarded", closed.ok === true && closed.discarded === true);
    check("uncertain doc gone from list", rt.documents.list().length === 0);
    const reopened = await rt.documents.open("src/hello.ts");
    check("reopen reads disk, not discarded draft", reopened.ok === true && reopened.document.content === "inline content\n" && !reopened.document.dirty);
    rt.documents.close(reopened.ok ? reopened.document.id : "");
    eq("close unknown doc 404", rt.documents.close("nope")?.ok ?? true, false);
  });

  await group("documents: external change, conflict guard & reload", async () => {
    // External change with clean buffer: detected via watcher and via explicit hook.
    const w = await rt.documents.open("watch.txt");
    if (w.ok === false) return check("open watch.txt", false, w.error);
    await writeFile(path.join(proj, "watch.txt"), "v2 from outside (longer)\n");
    const flagged = await waitFor("watcher-driven external change", () => {
      const d = rt.documents.get(w.document.id);
      return d && d.externalChange ? d : null;
    }, 6000);
    check("watcher marks externalChange on clean doc", flagged !== null);
    eq("clean external change does not conflict", flagged?.conflict, false);
    const reloaded = await rt.documents.reload(w.document.id);
    check("reload picks up disk content", reloaded.ok === true && reloaded.document.content === "v2 from outside (longer)\n" && reloaded.document.externalChange === false);
    eq("reloaded content on disk", await readFile(path.join(proj, "watch.txt"), "utf8"), "v2 from outside (longer)\n");

    // External change while dirty -> conflict, save refuses without force.
    const a = await rt.documents.open("a.txt");
    if (a.ok === false) return check("open a.txt", false, a.error);
    const docId = a.document.id;
    const e = rt.documents.edit(docId, "local draft wins\n");
    check("edit a.txt", e.ok === true);
    await writeFile(path.join(proj, "a.txt"), "disk version from another tool\n");
    await rt.documents.handleIndexChange("change", ["a.txt"]);
    const conflicted = rt.documents.get(docId);
    check("external write while dirty flags conflict", conflicted?.conflict === true && conflicted?.externalChange === true, conflicted);
    check("conflict event emitted", docEvents.includes("conflict:a.txt"), docEvents);
    const refused = await rt.documents.save(docId);
    check("save refuses on conflict (409)", refused.ok === false && refused.status === 409 && refused.code === "external", refused);
    eq("disk unchanged after refused save", await readFile(path.join(proj, "a.txt"), "utf8"), "disk version from another tool\n");

    // saveAllSafe skips conflicting docs.
    const safe1 = await rt.documents.saveAllSafe();
    check("saveAllSafe skips conflicted doc", safe1.skipped.includes("a.txt") && !safe1.saved.includes("a.txt"), safe1);

    const forced = await rt.documents.save(docId, { force: true });
    check("force save overwrites", forced.ok === true && forced.document.conflict === false && forced.document.dirty === false);
    eq("forced content on disk", await readFile(path.join(proj, "a.txt"), "utf8"), "local draft wins\n");

    // Simulated real-world conflict guard even without index hook: disk changes behind our back.
    rt.documents.edit(docId, "second draft\n");
    await sleep(30);
    await writeFile(path.join(proj, "a.txt"), "sneaky external change made longer\n");
    const guarded = await rt.documents.save(docId);
    check("save re-checks disk and refuses", guarded.ok === false && guarded.status === 409 && guarded.code === "external", guarded);
    const reload2 = await rt.documents.reload(docId);
    check("reload resolves conflict to disk version", reload2.ok === true && reload2.document.conflict === false && reload2.document.content === "sneaky external change made longer\n");
    rt.documents.close(docId);

    // saveAllSafe saves clean dirty documents.
    const b = await rt.documents.open("b.txt");
    if (b.ok === false) return check("open b.txt", false, b.error);
    rt.documents.edit(b.document.id, "beta saved by saveAllSafe\n");
    const safe2 = await rt.documents.saveAllSafe();
    check("saveAllSafe saves dirty doc", safe2.saved.includes("b.txt") && safe2.failed.length === 0, safe2);
    eq("saveAllSafe wrote disk", await readFile(path.join(proj, "b.txt"), "utf8"), "beta saved by saveAllSafe\n");
    rt.documents.close(b.document.id);
  });

  await group("documents: encodings, EOL and round-trip fidelity", async () => {
    const crlf = await rt.documents.open("crlf.txt");
    if (crlf.ok === false) return check("open crlf", false, crlf.error);
    eq("crlf eol detected", crlf.document.eol, "crlf");
    check("crlf content normalized to LF in buffer", crlf.document.content === "line1\nline2\n", crlf.document.content);
    rt.documents.edit(crlf.document.id, "line1\nline2\nline3\n");
    const saved = await rt.documents.save(crlf.document.id);
    check("crlf save ok", saved.ok === true);
    eq("crlf bytes preserved on disk", await readFile(path.join(proj, "crlf.txt"), "utf8"), "line1\r\nline2\r\nline3\r\n");
    rt.documents.close(crlf.document.id);

    const bom = await rt.documents.open("bom.txt");
    if (bom.ok === false) return check("open bom", false, bom.error);
    eq("utf8-bom encoding detected", bom.document.encoding, "utf8-bom");
    eq("bom stripped from buffer content", bom.document.content, "bom content\n");
    rt.documents.edit(bom.document.id, "bom content edited\n");
    check("bom save ok", (await rt.documents.save(bom.document.id)).ok === true);
    const bomBytes = await readFile(path.join(proj, "bom.txt"));
    check("utf8 BOM preserved", bomBytes[0] === 0xef && bomBytes[1] === 0xbb && bomBytes[2] === 0xbf, [...bomBytes.subarray(0, 4)]);
    eq("bom text on disk", bomBytes.subarray(3).toString("utf8"), "bom content edited\n");
    rt.documents.close(bom.document.id);

    const u16 = await rt.documents.open("utf16.txt");
    if (u16.ok === false) return check("open utf16", false, u16.error);
    eq("utf16le encoding detected", u16.document.encoding, "utf16le");
    eq("utf16 content decoded", u16.document.content, "hi utf16");
    rt.documents.edit(u16.document.id, "hi utf16 again ✓");
    check("utf16 save ok", (await rt.documents.save(u16.document.id)).ok === true);
    const u16Bytes = await readFile(path.join(proj, "utf16.txt"));
    check("utf16 BOM preserved", u16Bytes[0] === 0xff && u16Bytes[1] === 0xfe);
    eq("utf16 round-trip", u16Bytes.subarray(2).toString("utf16le"), "hi utf16 again ✓");
    rt.documents.close(u16.document.id);
  });

  await group("documents: binary & large-file guards", async () => {
    const bin = await rt.documents.open("binary.bin");
    if (bin.ok === false) return check("open binary", false, bin.error);
    check("binary flagged", bin.document.binary === true && bin.document.readonly === true);
    eq("binary content empty", bin.document.content, "");
    const binEdit = rt.documents.edit(bin.document.id, "nope");
    check("binary edit refused 409 readonly", binEdit.ok === false && binEdit.status === 409 && binEdit.code === "readonly");
    const binSave = await rt.documents.save(bin.document.id, { force: true });
    check("binary save refused", binSave.ok === false && binSave.status === 409);
    rt.documents.close(bin.document.id);

    const big = await rt.documents.open("big.txt");
    if (big.ok === false) return check("open big", false, big.error);
    check("large flagged", big.document.large === true && big.document.truncated === true && big.document.readonly === true, {
      large: big.document.large,
      truncated: big.document.truncated,
      readonly: big.document.readonly,
    });
    check("large content is bounded head slice", big.document.content.length === 256 * 1024, big.document.content.length);
    check("large size reports real disk size", big.document.size > 2 * 1024 * 1024, big.document.size);
    const bigEdit = rt.documents.edit(big.document.id, "small");
    check("large edit refused 409 readonly", bigEdit.ok === false && bigEdit.status === 409 && bigEdit.code === "readonly");
    const bigSave = await rt.documents.save(big.document.id, { force: true });
    check("large save refused", bigSave.ok === false && bigSave.status === 409);
    rt.documents.close(big.document.id);
    eq("big file untouched on disk", (await readFile(path.join(proj, "big.txt"))).length > 2 * 1024 * 1024, true);
  });

  await hub.shutdown();
}
