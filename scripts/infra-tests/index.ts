/** Incremental index, ignore rules, watcher, search and cache tests. */
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { InfraHub } from "../../server/infra/hub.ts";
import { check, contains, eq, group, makeTmp, put, sleep, waitFor } from "./ctx.ts";

export async function runIndexTests(): Promise<void> {
  const tmp = await makeTmp("idx");
  const stateDir = path.join(tmp, "state");
  const proj = path.join(tmp, "proj");
  await mkdir(proj, { recursive: true });

  await put(proj, ".gitignore", "ignored.txt\nignored-dir/\nsecret/\n");
  await put(proj, "src/app.ts", 'export function hello() {\n  return "hello world";\n}\n');
  await put(proj, "src/util.ts", 'export const greeting = "HELLO WORLD";\n');
  await put(proj, "README.md", "# Index Test Project\nhello world from readme\n");
  await put(proj, "docs/guide.md", "guide: hello world\n");
  await put(proj, "ignored.txt", "hello world ignored\n");
  await put(proj, "ignored-dir/x.ts", "hello world\n");
  await put(proj, "secret/key.ts", "hello world secret\n");
  await put(proj, "skip.tmp", "hello world tmp\n");
  await put(proj, "node_modules/pkg/index.js", "hello world\n");
  await put(proj, "dist/bundle.js", "hello world\n");
  await put(proj, ".env", "TOKEN=hello world\n");
  await put(proj, "binary.bin", Buffer.from([0, 1, 2, 3, 104, 105, 0, 255]));

  const hub = new InfraHub({ stateDir, defaultWorkspaceDir: path.join(tmp, "default") });
  const events: Array<{ type: string; paths: string[] }> = [];
  hub.subscribe((e) => {
    if (e.type === "index") events.push({ type: e.change.type, paths: e.change.paths });
  });
  await hub.init();
  const opened = await hub.open(proj);
  if (opened.ok === false) {
    check("open test project", false, opened.error);
    await hub.shutdown();
    return;
  }

  await group("index: full scan & ignore rules", async () => {
    const rt = hub.activeRuntime()!;
    const status = await rt.index.scan();
    check("index ready after scan", status.ready);
    check("index not scanning", status.scanning === false);
    check("index watching", status.watching === true, status.error);
    check("files found", status.fileCount >= 6, status.fileCount);
    check("folders found", status.folderCount >= 2, status.folderCount);
    check("app.ts indexed", rt.index.getEntry("src/app.ts") !== undefined);
    check("README indexed", rt.index.getEntry("README.md") !== undefined);
    check("hidden .env indexed", rt.index.getEntry(".env") !== undefined);
    check("binary flagged", rt.index.getEntry("binary.bin")?.binary === true);
    check("gitignored file excluded", rt.index.getEntry("ignored.txt") === undefined);
    check("gitignored dir excluded", rt.index.getEntry("ignored-dir/x.ts") === undefined);
    check("nested gitignore pattern excluded", rt.index.getEntry("secret/key.ts") === undefined);
    check("default exclude *.tmp", rt.index.getEntry("skip.tmp") === undefined);
    check("default exclude node_modules", rt.index.getEntry("node_modules/pkg/index.js") === undefined);
    check("default exclude dist", rt.index.getEntry("dist/bundle.js") === undefined);
    check("index path uses posix separators", rt.index.getEntry("src/app.ts")?.path === "src/app.ts");
    check("no backslashes in entry paths", rt.index.entriesSnapshot().every((e) => !e.path.includes("\\")));
    check("status counts match entries", rt.index.entriesSnapshot().filter((e) => !e.dir).length === status.fileCount);
    check("internal .solo never indexed", rt.index.entriesSnapshot().every((e) => !e.path.startsWith(".solo")));
  });

  await group("index: search (content, filename, folder, regex, filters, limit)", async () => {
    const rt = hub.activeRuntime()!;
    const all = await rt.search.search({ query: "hello world" });
    check("search returns ok", all.ok === true);
    const paths = new Set(all.matches.map((m) => m.path));
    check("content match README", paths.has("README.md"));
    check("content match docs", paths.has("docs/guide.md"));
    check("content match app.ts", paths.has("src/app.ts"));
    check("content match util.ts (case-insensitive)", paths.has("src/util.ts"));
    check("content match .env", paths.has(".env"));
    check("ignored file never matched", !paths.has("ignored.txt"));
    check("gitignored dir never matched", ![...paths].some((p) => p.startsWith("ignored-dir/") || p.startsWith("secret/")));
    check("node_modules never matched", ![...paths].some((p) => p.startsWith("node_modules/")));
    const app = all.matches.find((m) => m.path === "src/app.ts" && m.kind === "content");
    eq("content match line number", app?.line, 2);
    check("content match column", app?.column === 11, app);
    check("content preview set", typeof app?.preview === "string" && app.preview.includes("hello world"), app?.preview);
    check("highlight ranges set", Array.isArray(app?.ranges) && app.ranges.length >= 1, app?.ranges);

    const cs = await rt.search.search({ query: "HELLO", caseSensitive: true, kind: "content" });
    eq("case-sensitive content only util.ts", new Set(cs.matches.map((m) => m.path)).size, 1);
    eq("case-sensitive match path", cs.matches[0]?.path, "src/util.ts");

    const fn = await rt.search.search({ query: "app", kind: "filename" });
    check("filename search finds app.ts", fn.matches.some((m) => m.path === "src/app.ts" && m.kind === "filename"));
    check("filename search excludes content matches", fn.matches.every((m) => m.kind === "filename"));

    const folder = await rt.search.search({ query: "docs", kind: "folder" });
    check("folder search finds docs dir", folder.matches.some((m) => m.path === "docs" && m.kind === "folder"));

    const rx = await rt.search.search({ query: "h[ae]llo\\s+w\\w+", regex: true, kind: "content" });
    check("regex search matches", rx.matches.length >= 3, rx.matches.length);
    const badRx = await rt.search.search({ query: "([unclosed", regex: true });
    eq("invalid regex returns no matches", badRx.matches.length, 0);

    const ext = await rt.search.search({ query: "hello", kind: "content", extensions: [".ts", "json"] });
    check("extension filter only ts", ext.matches.length >= 2 && ext.matches.every((m) => m.path.endsWith(".ts")), ext.matches.map((m) => m.path));

    const inc = await rt.search.search({ query: "hello", kind: "content", include: "src/" });
    check("include filter restricts to src", inc.matches.length >= 2 && inc.matches.every((m) => m.path.startsWith("src/")), inc.matches.map((m) => m.path));

    const exc = await rt.search.search({ query: "hello", kind: "content", exclude: "*.md" });
    check("exclude filter removes markdown", exc.matches.every((m) => !m.path.endsWith(".md")));

    const lim = await rt.search.search({ query: "hello", kind: "content", limit: 1 });
    eq("limit respected", lim.matches.length, 1);
    check("truncated flag set", lim.truncated === true);

    const none = await rt.search.search({ query: "zzzz-no-such-needle" });
    eq("no matches empty", none.matches.length, 0);
    const blank = await rt.search.search({ query: "   " });
    eq("blank query empty", blank.matches.length, 0);

    const p = rt.search.search({ query: "hello", searchId: "cancel-me" });
    const cancelled = rt.search.cancel("cancel-me");
    const res = await p;
    check("search cancel accepted", cancelled === true);
    check("search reports cancelled", res.cancelled === true);
    eq("cancel unknown id false", rt.search.cancel("nope"), false);
  });

  await group("index: incremental watcher updates", async () => {
    const rt = hub.activeRuntime()!;
    events.length = 0;

    // create
    await put(proj, "src/quokka.ts", 'export const animal = "quokka";\n');
    const added = await waitFor("watcher add", () => rt.index.getEntry("src/quokka.ts"), 6000);
    check("watcher adds new file", added !== null);
    await waitFor("watcher add event", () => events.some((e) => e.type === "add" && e.paths.includes("src/quokka.ts")), 4000);
    check("add event emitted", events.some((e) => e.type === "add" && e.paths.includes("src/quokka.ts")), events);
    const q1 = await rt.search.search({ query: "quokka", kind: "content" });
    check("search sees new file", q1.matches.some((m) => m.path === "src/quokka.ts"));

    // modify
    await sleep(30);
    await writeFile(path.join(proj, "src/quokka.ts"), 'export const animal = "wombat";\n// longer content so mtime/size shift\n');
    await waitFor("watcher change", async () => {
      const r = await rt.search.search({ query: "wombat", kind: "content" });
      return r.matches.some((m) => m.path === "src/quokka.ts");
    }, 6000);
    const q2 = await rt.search.search({ query: "wombat", kind: "content" });
    check("search sees modified content", q2.matches.some((m) => m.path === "src/quokka.ts"));
    const q3 = await rt.search.search({ query: "quokka", kind: "content" });
    check("stale content gone from search", !q3.matches.some((m) => m.path === "src/quokka.ts"));
    check("change event emitted", events.some((e) => e.type === "change" && e.paths.includes("src/quokka.ts")), events);

    // rename
    await rename(path.join(proj, "src/quokka.ts"), path.join(proj, "src/marsupial.ts"));
    await waitFor("watcher rename", () => rt.index.getEntry("src/marsupial.ts") && !rt.index.getEntry("src/quokka.ts"), 6000);
    check("rename adds new entry", rt.index.getEntry("src/marsupial.ts") !== undefined);
    check("rename removes old entry", rt.index.getEntry("src/quokka.ts") === undefined);
    const q4 = await rt.search.search({ query: "wombat", kind: "content" });
    check("content follows renamed file", q4.matches.some((m) => m.path === "src/marsupial.ts"));

    // new directory subtree
    await put(proj, "fresh/deep/item.ts", 'export const deep = "okapi";\n');
    await waitFor("watcher new dir subtree", () => rt.index.getEntry("fresh/deep/item.ts"), 6000);
    check("new nested file indexed", rt.index.getEntry("fresh/deep/item.ts") !== undefined);
    const q5 = await rt.search.search({ query: "okapi", kind: "content" });
    check("search sees new subtree", q5.matches.some((m) => m.path === "fresh/deep/item.ts"));

    // delete
    await rm(path.join(proj, "src/marsupial.ts"));
    await waitFor("watcher delete", () => !rt.index.getEntry("src/marsupial.ts"), 6000);
    check("delete removes entry", rt.index.getEntry("src/marsupial.ts") === undefined);
    check("unlink event emitted", events.some((e) => e.type === "unlink" && e.paths.includes("src/marsupial.ts")), events);

    // .gitignore edit triggers reconcile
    await writeFile(path.join(proj, ".gitignore"), "ignored.txt\nignored-dir/\nsecret/\ndocs/\n");
    await waitFor("gitignore rescan drops docs", () => !rt.index.getEntry("docs/guide.md"), 6000, 100);
    check("gitignore change rescans and drops docs", rt.index.getEntry("docs/guide.md") === undefined);
    await writeFile(path.join(proj, ".gitignore"), "ignored.txt\nignored-dir/\nsecret/\n");
    await waitFor("gitignore rescan restores docs", () => rt.index.getEntry("docs/guide.md"), 6000, 100);
    check("gitignore revert restores docs", rt.index.getEntry("docs/guide.md") !== undefined);
  });

  await group("index: targeted refresh, settings exclude & cache persistence", async () => {
    const rt = hub.activeRuntime()!;
    await put(proj, "direct/file.md", "direct write no watcher wait\n");
    rt.index.refreshPath("direct/file.md");
    await rt.index.syncPending();
    check("refreshPath indexes file immediately", rt.index.getEntry("direct/file.md") !== undefined);
    const all = await rt.index.entriesSnapshot();
    check("index snapshot non-empty", all.length > 5);

    // Settings exclude re-scans.
    await hub.updateSettings(rt.id, { exclude: ["fresh/"] });
    await waitFor("exclude rescan", () => !rt.index.getEntry("fresh/deep/item.ts"), 6000, 100);
    check("settings exclude removes folder from index", rt.index.getEntry("fresh/deep/item.ts") === undefined);
    await hub.updateSettings(rt.id, { exclude: [] });
    await waitFor("exclude reverted rescan", () => rt.index.getEntry("fresh/deep/item.ts"), 6000, 100);
    check("settings exclude revert re-indexes", rt.index.getEntry("fresh/deep/item.ts") !== undefined);

    await rt.index.persistNow();
    const cacheFile = path.join(proj, ".solo", "index", "cache.json");
    check("index cache written", existsSync(cacheFile));
    const cache = JSON.parse(await readFile(cacheFile, "utf8"));
    eq("cache version", cache.version, 1);
    eq("cache entry count matches index", cache.entries.length, rt.index.entriesSnapshot().length);
    const snapshotCount = rt.index.status().fileCount;

    await hub.flush();
    await hub.shutdown();

    // Warm boot in a new hub: cache loads before any scan completes.
    const hub2 = new InfraHub({ stateDir, defaultWorkspaceDir: path.join(tmp, "default") });
    await hub2.init();
    await hub2.ensureStarted();
    const rt2 = hub2.activeRuntime()!;
    const warm = rt2.index.status();
    check("warm cache ready immediately", warm.ready === true);
    eq("warm cache file count", warm.fileCount, snapshotCount);
    const entry = rt2.index.getEntry("README.md");
    check("warm cache has entries", entry !== undefined && entry.dir === false);
    const s = await rt2.index.scan();
    check("background reconcile completes", s.ready && s.scanning === false);
    eq("reconciled count stable", s.fileCount, snapshotCount);
    await hub2.shutdown();
  });

  void contains;
}
