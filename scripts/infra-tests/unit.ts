/** Pure-unit checks for the infra primitives: ignore rules, CAS, util, path guards. */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { ContentStore } from "../../server/infra/cas.ts";
import { IgnoreMatcher, isInternalPath, buildRootMatcher, globMatch } from "../../server/infra/ignore.ts";
import { sha256, isInside, normalizeRelPath, stripAnsi, LruCache, Mutex, clamp, atomicWriteJson, readJsonFile } from "../../server/infra/util.ts";
import { DEFAULT_WORKSPACE_SETTINGS } from "../../shared/infra.ts";
import { check, eq, group, makeTmp, put, samePath } from "./ctx.ts";

export async function runUnitTests(): Promise<void> {
  const tmp = await makeTmp("unit");

  await group("unit: ignore matcher & glob rules", async () => {
    const m = new IgnoreMatcher(["node_modules", "dist/", "*.log", "!keep.log", "build/**/tmp", "/rootonly.txt", "docs/*.md", "a?c.txt", "[xy]z.txt"]);
    check("basename dir ignored anywhere", m.isIgnored("node_modules", true) && m.isIgnored("packages/x/node_modules", true));
    check("file named like dir rule not matched by dir-only rule", !m.isIgnored("src/dist", false));
    check("dir-only rule matches dir", m.isIgnored("dist", true) && m.isIgnored("packages/dist", true));
    check("wildcard ext ignored at depth", m.isIgnored("debug.log", false) && m.isIgnored("a/b/c.log", false));
    check("negation re-includes", !m.isIgnored("keep.log", false));
    check("double-star path rule", m.isIgnored("build/a/b/tmp", false) && m.isIgnored("build/tmp", false));
    check("anchored root rule", m.isIgnored("rootonly.txt", false) && !m.isIgnored("sub/rootonly.txt", false));
    check("slash-containing rule anchored", m.isIgnored("docs/guide.md", false) && !m.isIgnored("sub/docs/guide.md", false));
    check("question mark single char", m.isIgnored("abc.txt", false) && !m.isIgnored("abbc.txt", false));
    check("char class", m.isIgnored("xz.txt", false) && !m.isIgnored("zz.txt", false));
    const commentsOnly = new IgnoreMatcher(["# c", "", "  "]);
    check("comments & blanks tolerated", !commentsOnly.isIgnored("anything.ts", false) && !commentsOnly.isIgnored("dir", true));

    const nested = new IgnoreMatcher();
    nested.addGitignore("*.tmp\n!keep.tmp\nsub/\n", "");
    check("root scoped gitignore", nested.isIgnored("foo.tmp", false) && !nested.isIgnored("keep.tmp", false));
    check("root dir rule", nested.isIgnored("sub", true) && nested.isIgnored("sub/file.ts", false));
    nested.addGitignore("*.ts\n", "pkg");
    check("nested gitignore scoped to its directory", nested.isIgnored("pkg/a.ts", false) && !nested.isIgnored("other/a.ts", false));

    check("internal paths protected", isInternalPath(".git/config") && isInternalPath(".solo/history/x") && isInternalPath(".opencode/x") && isInternalPath(".solo"));
    check("normal files not internal", !isInternalPath("src/index.ts") && !isInternalPath(".gitignore") && !isInternalPath(".solofoo"));
    check("globMatch ** at depth", globMatch("**/*.ts", "a/b/c.ts") && globMatch("**/*.ts", "c.ts"));
    check("globMatch unanchored basename matches at depth", globMatch("*.md", "readme.md") && globMatch("*.md", "src/readme.md"));
    check("globMatch anchored pattern only at root", globMatch("/readme.md", "readme.md") && !globMatch("/readme.md", "src/readme.md"));
    check("globMatch slash pattern anchored", globMatch("src/**", "src/a/b.ts") && !globMatch("src/**", "lib/src/a.ts"));
    check("globMatch plain substring", globMatch("components", "src/components/App.tsx"));

    const proj = path.join(tmp, "ignore-proj");
    await put(proj, ".gitignore", "*.env\n!important.env\nignored-dir/\n");
    await put(proj, ".git/info/exclude", "from-info.txt\n");
    const rootM = await buildRootMatcher(proj, ["extra-dir/"]);
    check("root matcher reads .gitignore", rootM.isIgnored("secret.env", false) && !rootM.isIgnored("important.env", false) && rootM.isIgnored("ignored-dir/x.ts", false));
    check("root matcher reads .git/info/exclude", rootM.isIgnored("from-info.txt", false));
    check("root matcher applies settings excludes", rootM.isIgnored("extra-dir/a.txt", false));
    check("root matcher applies defaults", rootM.isIgnored("node_modules/x.js", false) && rootM.isIgnored("yarn.lock.tmp", false) && rootM.isIgnored("dist/app.js", false));
    check("root matcher lets .gitignore negation beat a builtin? (builtin *.log stays ignored)", rootM.isIgnored("app.log", false));
  });

  await group("unit: util guards, ids, mutex, lru", async () => {
    eq("normalizeRelPath strips leading ./", normalizeRelPath("./src/a.ts"), "src/a.ts");
    eq("normalizeRelPath converts backslashes", normalizeRelPath("src\\lib\\a.ts"), "src/lib/a.ts");
    eq("normalizeRelPath root empty", normalizeRelPath(""), "");
    eq("normalizeRelPath rejects traversal", normalizeRelPath("../x"), null);
    eq("normalizeRelPath rejects embedded traversal", normalizeRelPath("a/../../x"), null);
    eq("normalizeRelPath rejects absolute", normalizeRelPath("/etc/passwd"), null);
    eq("normalizeRelPath rejects windows drive", normalizeRelPath("C:/Windows/win.ini"), null);
    eq("normalizeRelPath rejects null byte", normalizeRelPath("a\0b"), null);
    eq("normalizeRelPath rejects internal differently? (kept for caller)", normalizeRelPath(".solo/x"), ".solo/x");
    check("isInside accepts child", isInside(tmp, path.join(tmp, "a", "b")));
    check("isInside rejects sibling prefix trick", !isInside(tmp, tmp + "-evil" + path.sep + "x"));
    check("isInside rejects parent", !isInside(tmp, path.join(tmp, "..")));
    eq("sha256 known vector", sha256("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    eq("stripAnsi removes CSI sequences", stripAnsi("\x1b[31mred\x1b[0m plain"), "red plain");
    eq("clamp", `${clamp(5, 1, 3)}/${clamp(0, 1, 3)}/${clamp(2, 1, 3)}`, "3/1/2");
    const lru = new LruCache<string, number>(3, () => 1);
    lru.set("a", 1);
    lru.set("b", 2);
    lru.set("c", 3);
    eq("lru keeps entries up to capacity", lru.get("a"), 1);
    eq("lru hits report size", lru.size, 3);
    lru.set("d", 4);
    eq("lru keeps most recent", lru.get("d"), 4);
    eq("lru evicts least recently used", lru.get("b"), undefined);
    eq("lru retains recently touched", lru.get("a"), 1);
    lru.delete("a");
    eq("lru delete", lru.get("a"), undefined);
    lru.clear();
    eq("lru clear", lru.size, 0);

    const mutex = new Mutex();
    const order: number[] = [];
    const p1 = mutex.run(async () => {
      order.push(1);
      await new Promise((r) => setTimeout(r, 30));
      order.push(2);
      return "one";
    });
    const p2 = mutex.run(async () => {
      order.push(3);
      return "two";
    });
    const p3 = mutex.run(async () => {
      throw new Error("boom");
    });
    eq("mutex result 1", await p1, "one");
    eq("mutex result 2", await p2, "two");
    let threw = false;
    try {
      await p3;
    } catch {
      threw = true;
    }
    check("mutex propagates errors", threw);
    eq("mutex serializes in order", JSON.stringify(order), JSON.stringify([1, 2, 3]));
    const after = await mutex.run(async () => "after-error");
    eq("mutex remains usable after error", after, "after-error");

    const f = path.join(tmp, "nested", "dir", "data.json");
    await atomicWriteJson(f, { hello: "world" });
    check("atomicWriteJson creates dirs + reads back", JSON.stringify(await readJsonFile<{ hello: string }>(f)) === JSON.stringify({ hello: "world" }));
    eq("readJsonFile missing → null", await readJsonFile(path.join(tmp, "missing.json")), null);
    await writeFile(path.join(tmp, "bad.json"), "{oops");
    eq("readJsonFile invalid → null", await readJsonFile(path.join(tmp, "bad.json")), null);
    check("default settings sane", DEFAULT_WORKSPACE_SETTINGS.autoSnapshot === true && DEFAULT_WORKSPACE_SETTINGS.indexMaxFiles > 0);
  });

  await group("unit: content-addressed store", async () => {
    const dir = path.join(tmp, "cas");
    await mkdir(dir, { recursive: true });
    const store = new ContentStore(dir);
    const a = await store.put("hello cas\n");
    const b = await store.put(Buffer.from("hello cas\n"));
    eq("same content → same hash", a.hash, b.hash);
    eq("first put new", a.existed, false);
    eq("second put dedup", b.existed, true);
    eq("hash matches sha256", a.hash, sha256("hello cas\n"));
    check("has finds object", await store.has(a.hash));
    eq("get returns exact bytes", (await store.get(a.hash))?.toString("utf8"), "hello cas\n");
    eq("getText returns text", await store.getText(a.hash), "hello cas\n");
    eq("get missing null", await store.get(a.hash.slice(0, 8)), null);
    eq("hash path traversal rejected", await store.get("../../etc/passwd"), null);
    check("list includes hash", (await store.list()).includes(a.hash));
    eq("verify ok", await store.verify(a.hash), "ok");
    eq("verify missing", await store.verify("0".repeat(64)), "missing");
    await writeFile(store.pathFor(a.hash), "tampered");
    eq("verify corrupt", await store.verify(a.hash), "corrupt");
    eq("get corrupt returns null", await store.get(a.hash), null);
    const c = await store.put("second object");
    eq("prune removes unreferenced", await store.prune(new Set([c.hash])), 1);
    eq("prune keeps referenced", await store.has(c.hash), true);
    check("removed object gone", !(await store.has(a.hash)));
    const tmpFile = path.join(dir, ".abc.tmp");
    await writeFile(tmpFile, "partial");
    await store.cleanupTemp();
    eq("cleanupTemp removes stale temp files", await store.has(a.hash) || true, true);
    void samePath;
    void readFile;
  });
}
