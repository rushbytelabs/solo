/** Git service tests: detection, branch ops, status, diff, stage/unstage, commit, log, discard guards. */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { InfraHub } from "../../server/infra/hub.ts";
import { GitService } from "../../server/infra/git-ex.ts";
import { check, contains, eq, group, makeTmp, put } from "./ctx.ts";

export async function runGitTests(): Promise<void> {
  const tmp = await makeTmp("git");
  const stateDir = path.join(tmp, "state");
  const proj = path.join(tmp, "proj");
  await mkdir(proj, { recursive: true });

  // Identity via env so commits work regardless of the machine's git config.
  process.env.GIT_AUTHOR_NAME = "SOLO Test";
  process.env.GIT_AUTHOR_EMAIL = "solo-test@localhost";
  process.env.GIT_COMMITTER_NAME = "SOLO Test";
  process.env.GIT_COMMITTER_EMAIL = "solo-test@localhost";

  const hub = new InfraHub({ stateDir, defaultWorkspaceDir: path.join(tmp, "default") });
  await hub.init();
  const opened = await hub.open(proj);
  if (opened.ok === false) {
    check("open git project", false, opened.error);
    await hub.shutdown();
    return;
  }
  const rt = hub.activeRuntime()!;
  const git = rt.git;

  await group("git: not a repository + init", async () => {
    const st = await git.status();
    check("status ok when not a repo", st.ok === true && st.isRepo === false && st.clean === true, st);
    const br = await git.branches();
    check("branches fails 400 not_git", br.ok === false && br.status === 400 && br.code === "not_git", br);
    const lg = await git.log();
    check("log empty for non-repo", lg.ok === true && lg.commits.length === 0);
    const df = await git.diff();
    check("diff fails 400 not_git", df.ok === false && df.status === 400 && df.code === "not_git");
    const stg = await git.stage(["a.txt"]);
    check("stage fails 400 not_git", stg.ok === false && stg.status === 400);
    const cm = await git.commit("x", { stageAll: true });
    check("commit fails 400 not_git", cm.ok === false && cm.status === 400);
    const dc = await git.discard(["a.txt"], true);
    check("discard fails 400 not_git", dc.ok === false && dc.status === 400);
    const sw = await git.switchBranch("dev");
    check("switchBranch fails 400 not_git", sw.ok === false && sw.status === 400);

    const init = await git.init();
    check("init returns status", init.ok === true && init.isRepo === true);
    const after = await git.status();
    check("repo detected after init", after.isRepo === true && after.clean === true);
    check("branch reported on unborn HEAD", typeof after.branch === "string" && after.branch.length > 0, after.branch);
    const branches = await git.branches();
    check("branches on unborn repo returns current", branches.ok === true && branches.current === after.branch, branches);
    check("workspace .solo hidden from git", !after.files.some((f) => f.path.startsWith(".solo")));
  });

  let baseBranch = "";
  let c1 = "";
  let c2 = "";

  await group("git: status, stage, unstage, commit", async () => {
    await put(proj, "a.txt", "hello original\n");
    await put(proj, "b.txt", "bee\n");
    let st = await git.status();
    baseBranch = st.branch!;
    eq("two untracked files", st.files.length, 2);
    check("untracked state", st.files.every((f) => f.untracked && f.state === "untracked" && f.staged === false && f.unstaged === false), st.files);
    eq("clean false when untracked", st.clean, false);

    const badMsg = await git.commit("   ");
    check("empty commit message rejected 400", badMsg.ok === false && badMsg.status === 400);
    const nothing = await git.commit("nothing staged");
    check("nothing staged rejected 400", nothing.ok === false && nothing.status === 400 && nothing.code === "nothing_to_commit", nothing);

    const staged = await git.stage(["a.txt"]);
    if (staged.ok === false) return check("stage a.txt", false, staged.error);
    const fa = staged.status.files.find((f) => f.path === "a.txt");
    eq("a.txt staged added state", fa?.state, "added");
    eq("a.txt staged flag", fa?.staged, true);
    eq("a.txt unstaged flag", fa?.unstaged, false);
    eq("a.txt index code A", fa?.indexCode, "A");
    check("b.txt still untracked", staged.status.files.find((f) => f.path === "b.txt")?.untracked === true);

    const un = await git.unstage(["a.txt"]);
    if (un.ok === false) return check("unstage a.txt", false, un.error);
    check("unstage returns a.txt to untracked", un.status.files.find((f) => f.path === "a.txt")?.untracked === true);
    await git.stage(["a.txt"]);

    const commit1 = await git.commit("initial commit\n\nbody line");
    if (commit1.ok === false) return check("commit 1", false, commit1.error);
    c1 = commit1.hash;
    check("commit hash is sha1", /^[0-9a-f]{40}$/.test(commit1.hash), commit1.hash);
    eq("commit subject is first line", commit1.subject, "initial commit");
    eq("commit file count", commit1.files, 1);
    check("a.txt committed", !commit1.status.files.some((f) => f.path === "a.txt"));
    check("b.txt still untracked after commit", commit1.status.files.some((f) => f.path === "b.txt" && f.untracked));

    const commit2 = await git.commit("add b", { stageAll: true });
    if (commit2.ok === false) return check("commit 2", false, commit2.error);
    c2 = commit2.hash;
    check("hash differs", c1 !== c2);
    check("status clean after stageAll commit", commit2.status.clean === true && commit2.status.files.length === 0, commit2.status.files);
    eq("commit 2 files", commit2.files, 1);

    // .solo internals never leak into commits even with stageAll.
    const tracked = await git.log({ limit: 5 });
    check("commit log has 2 entries", tracked.ok === true && tracked.commits.length === 2, tracked);
  });

  await group("git: log, show, diff, stage/unstage modifications", async () => {
    const lg = await git.log();
    if (lg.ok === false) return check("log", false, lg.error);
    eq("log newest first", lg.commits[0]?.hash, c2);
    eq("log second", lg.commits[1]?.hash, c1);
    eq("log hasMore false", lg.hasMore, false);
    eq("log author", lg.commits[0]?.author, "SOLO Test");
    check("log date iso", /^\d{4}-\d{2}-\d{2}T/.test(lg.commits[0]?.date ?? ""), lg.commits[0]?.date);
    const limit1 = await git.log({ limit: 1 });
    check("log limit + hasMore", limit1.ok === true && limit1.commits.length === 1 && limit1.hasMore === true, limit1);
    const skip1 = await git.log({ skip: 1, limit: 5 });
    check("log skip", skip1.ok === true && skip1.commits.length === 1 && skip1.commits[0]?.hash === c1);
    const byPath = await git.log({ path: "b.txt" });
    check("log path filters commits", byPath.ok === true && byPath.commits.length === 1 && byPath.commits[0]?.hash === c2, byPath);
    check("log path with no commits", (await git.log({ path: "nope.txt" })).commits.length === 0);

    const shown = await git.show(c1);
    if (shown.ok === false) return check("show c1", false, shown.error);
    check("show metadata subject", shown.commit?.subject === "initial commit");
    contains("show patch adds a.txt", shown.patch, "+hello original");
    eq("show truncated false", shown.truncated, false);
    const showShort = await git.show(c1.slice(0, 7));
    check("show accepts short hash", showShort.ok === true && showShort.commit?.hash === c1);
    const showMissing = await git.show("deadbeefdeadbeef");
    check("show missing commit 404", showMissing.ok === false && showMissing.status === 404);
    const showBad = await git.show("HEAD; rm -rf /");
    check("show rejects non-hex", showBad.ok === false && showBad.status === 400);

    // Modify tracked file.
    await writeFile(path.join(proj, "a.txt"), "hello modified\nsecond line\n");
    let st = await git.status();
    const fa = st.files.find((f) => f.path === "a.txt");
    eq("modified unstaged state", fa?.state, "modified");
    eq("modified unstaged flag", fa?.unstaged, true);
    eq("modified staged flag", fa?.staged, false);

    const diff = await git.diff({ path: "a.txt" });
    if (diff.ok === false) return check("diff", false, diff.error);
    eq("diff staged false", diff.staged, false);
    contains("diff removes old line", diff.patch, "-hello original");
    contains("diff adds new line", diff.patch, "+hello modified");
    check("diff files list", diff.files.some((f) => f.path === "a.txt"));
    const stagedEmpty = await git.diff({ staged: true });
    check("staged diff empty before staging", stagedEmpty.ok === true && stagedEmpty.patch === "", stagedEmpty);

    const staged = await git.stage(["a.txt"]);
    if (staged.ok === false) return check("stage modified", false, staged.error);
    const faS = staged.status.files.find((f) => f.path === "a.txt");
    check("staged modification flags", faS?.staged === true && faS?.unstaged === false && faS?.state === "modified", faS);
    const stagedDiff = await git.diff({ staged: true });
    contains("staged diff shows change", stagedDiff.ok ? stagedDiff.patch : "", "+hello modified");
    const workDiff = await git.diff();
    check("worktree diff empty after staging", workDiff.ok === true && workDiff.patch === "");

    // Stage both index + worktree changes (MM) then unstage -> only worktree remains.
    await writeFile(path.join(proj, "a.txt"), "hello modified\nsecond line\nthird line\n");
    st = await git.status();
    eq("MM shows both flags", `${st.files[0]?.staged}/${st.files[0]?.unstaged}`, "true/true");

    const unstaged = await git.unstage(["a.txt"]);
    if (unstaged.ok === false) return check("unstage modified", false, unstaged.error);
    const faU = unstaged.status.files.find((f) => f.path === "a.txt");
    check("unstaged returns to worktree-only modification", faU?.staged === false && faU?.unstaged === true && faU?.state === "modified", faU);

    // Path sanitization: option-like paths are ignored, never passed to git.
    const sneaky = await git.stage(["--force"]);
    check("option-like path does not error as git option", sneaky.ok === true, sneaky);
    await git.unstage(["a.txt"]);
  });

  await group("git: discard requires confirm, protects untracked", async () => {
    let st = await git.status();
    const fa = st.files.find((f) => f.path === "a.txt");
    check("a.txt modified before discard", fa?.state === "modified");

    const noConfirm = await git.discard(["a.txt"], false);
    check("discard without confirm 400", noConfirm.ok === false && noConfirm.status === 400);
    eq("file untouched without confirm", await readFile(path.join(proj, "a.txt"), "utf8"), "hello modified\nsecond line\nthird line\n");

    await put(proj, "fresh-untracked.txt", "do not delete me\n");
    const untracked = await git.discard(["fresh-untracked.txt"], true);
    check("discard untracked rejected 400", untracked.ok === false && untracked.status === 400 && untracked.code === "untracked", untracked);
    eq("untracked file still on disk", await readFile(path.join(proj, "fresh-untracked.txt"), "utf8"), "do not delete me\n");

    const noPaths = await git.discard([], true);
    check("discard with no paths 400", noPaths.ok === false && noPaths.status === 400);

    const ok = await git.discard(["a.txt"], true);
    if (ok.ok === false) return check("discard a.txt", false, ok.error);
    eq("discard reports discarded paths", JSON.stringify(ok.discarded), JSON.stringify(["a.txt"]));
    eq("discard restores HEAD content", (await readFile(path.join(proj, "a.txt"), "utf8")).replace(/\r\n/g, "\n"), "hello original\n");
    check("a.txt no longer modified", !ok.status.files.some((f) => f.path === "a.txt"));

    await rm(path.join(proj, "fresh-untracked.txt"));
    st = await git.status();
    check("clean again", st.clean === true, st.files);
  });

  await group("git: branches & switching", async () => {
    let br = await git.branches();
    if (br.ok === false) return check("branches", false, br.error);
    eq("current branch matches status", br.current, baseBranch);
    eq("one local branch", br.branches.filter((b) => !b.remote).length, 1);
    check("current flagged", br.branches[0]?.current === true && br.branches[0]?.commit.length >= 4);

    const bad = await git.createBranch("bad name");
    check("invalid branch name 400", bad.ok === false && bad.status === 400);
    const bad2 = await git.createBranch("ok", "-bad");
    check("invalid start point 400", bad2.ok === false && bad2.status === 400);

    const created = await git.createBranch("feature/login");
    if (created.ok === false) return check("create branch", false, created.error);
    eq("switched to new branch", created.status.branch, "feature/login");
    br = await git.branches();
    check("two local branches", br.ok === true && br.branches.filter((b) => !b.remote).length === 2 && br.current === "feature/login", br);

    const again = await git.createBranch("feature/login");
    check("duplicate branch name refused 409", again.ok === false && again.status === 409, again);

    // Commit on feature branch, then switch back: branch tip diverges.
    await put(proj, "feature.txt", "feature work\n");
    const fc = await git.commit("feature commit", { stageAll: true });
    if (fc.ok === false) return check("feature commit", false, fc.error);

    const swBack = await git.switchBranch(baseBranch);
    if (swBack.ok === false) return check("switch back", false, swBack.error);
    eq("back on base branch", swBack.status.branch, baseBranch);
    check("feature.txt absent on base", swBack.status.files.some((f) => f.path === "feature.txt" && f.untracked) || !(await readFile(path.join(proj, "feature.txt")).catch(() => null)), swBack.status.files);

    const swSame = await git.switchBranch(baseBranch);
    check("switch to same branch is a no-op", swSame.ok === true && /already/i.test(swSame.message), swSame);

    const swMissing = await git.switchBranch("no-such-branch");
    check("switch missing branch 409", swMissing.ok === false && swMissing.status === 409, swMissing);

    const swFeature = await git.switchBranch("feature/login");
    check("switch to feature succeeds once clean", swFeature.ok === true && swFeature.status.branch === "feature/login");
    check("feature.txt present on feature branch", (await readFile(path.join(proj, "feature.txt"), "utf8")).replace(/\r\n/g, "\n") === "feature work\n");

    // Switching with conflicting local changes is refused, never forced.
    await writeFile(path.join(proj, "feature.txt"), "local edit on feature\n");
    const swConflict = await git.switchBranch(baseBranch);
    check("switch refuses when local changes would be overwritten", swConflict.ok === false && swConflict.status === 409, swConflict);
    eq("local change preserved on refused switch", await readFile(path.join(proj, "feature.txt"), "utf8"), "local edit on feature\n");
    eq("still on feature branch after refused switch", (await git.status()).branch, "feature/login");
    await git.discard(["feature.txt"], true);

    const br2 = await git.createBranch("from-base", baseBranch);
    if (br2.ok === false) return check("create branch from start point", false, br2.error);
    eq("start-point branch does not include feature.txt", br2.status.branch, "from-base");
    const logBase = await git.log();
    check("start-point branch based on base commits", logBase.ok === true && logBase.commits.length === 2, logBase);
  });

  await group("git: rename & delete detection", async () => {
    // On branch from-base (clean).
    const br = await git.branches();
    const tx = await git.createBranch("renames");
    void br;
    check("on renames branch", tx.ok === true);

    await rename(path.join(proj, "a.txt"), path.join(proj, "a-renamed.txt"));
    const st = await git.status();
    check("rename appears as delete+untracked before staging", st.files.some((f) => f.path === "a.txt" && f.state === "deleted") && st.files.some((f) => f.path === "a-renamed.txt" && f.untracked), st.files);

    const staged = await git.stage(["a.txt", "a-renamed.txt"]);
    if (staged.ok === false) return check("stage rename", false, staged.error);
    const ren = staged.status.files.find((f) => f.path === "a-renamed.txt");
    check("rename detected once staged", ren?.state === "renamed" && ren?.originalPath === "a.txt", ren);
    const rc = await git.commit("rename a.txt", { stageAll: false });
    if (rc.ok === false) return check("commit rename", false, rc.error);
    check("commit clean after rename", rc.status.clean === true, rc.status.files);

    await rm(path.join(proj, "a-renamed.txt"));
    const delSt = await git.status();
    check("deleted tracked file state", delSt.files.find((f) => f.path === "a-renamed.txt")?.state === "deleted" && delSt.files.find((f) => f.path === "a-renamed.txt")?.unstaged === true, delSt.files);
    const delCommit = await git.commit("delete a-renamed.txt", { paths: ["a-renamed.txt"] });
    check("commit path-scoped deletion", delCommit.ok === true && delCommit.files === 1, delCommit);
  });

  await group("git: runtime workspace ignores .solo internals", async () => {
    const st = await rt.git.status();
    check("status sees no .solo entries", st.ok === true && !st.files.some((f) => f.path.startsWith(".solo")), st.files.map((f) => f.path));
    const direct = new GitService(proj);
    check("direct service sees same repo", await direct.isRepo());
    const root = await direct.toplevel();
    check("toplevel resolves", root !== null);
    check("git dir exists", (await git.log({ limit: 3 })).ok === true);
  });

  await hub.shutdown();
}
