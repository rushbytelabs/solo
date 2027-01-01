/**
 * SOLO — workspace & development infrastructure test suite (Agent 2).
 *
 *   npx tsx scripts/test-infra.ts [--only=<group>] [--keep]
 *
 * Runs real services against real temp project folders (never the repo's
 * `workspace/`): workspaces, incremental index, unified search, documents,
 * local history/checkpoints, git, real PTY terminals, tasks/processes, live
 * preview, project intelligence, filesystem engine, backups, integrity and
 * the `/api/infra/*` HTTP + SSE surface against a spawned mock server.
 */
import { rm } from "node:fs/promises";
import { runBackupTests } from "./infra-tests/backups.ts";
import { summary } from "./infra-tests/ctx.ts";
import { runDocumentTests } from "./infra-tests/documents.ts";
import { runFsTests } from "./infra-tests/fs.ts";
import { runGitTests } from "./infra-tests/git.ts";
import { runHistoryTests } from "./infra-tests/history.ts";
import { runHttpTests } from "./infra-tests/http.ts";
import { runIndexTests } from "./infra-tests/index.ts";
import { runPreviewTests } from "./infra-tests/preview.ts";
import { runTerminalTests } from "./infra-tests/terminals.ts";
import { runUnitTests } from "./infra-tests/unit.ts";
import { runWorkspaceTests } from "./infra-tests/workspaces.ts";

const SUITES: Array<{ name: string; run: () => Promise<void> }> = [
  { name: "unit", run: runUnitTests },
  { name: "workspaces", run: runWorkspaceTests },
  { name: "index", run: runIndexTests },
  { name: "documents", run: runDocumentTests },
  { name: "history", run: runHistoryTests },
  { name: "git", run: runGitTests },
  { name: "terminals", run: runTerminalTests },
  { name: "preview", run: runPreviewTests },
  { name: "fs", run: runFsTests },
  { name: "backups", run: runBackupTests },
  { name: "http", run: runHttpTests },
];

const onlyArg = process.argv.find((a) => a.startsWith("--only="));
const only = onlyArg ? onlyArg.slice("--only=".length).split(",").map((s) => s.trim()) : null;

const started = Date.now();
console.log(`SOLO infra tests — ${only ? `only: ${only.join(", ")}` : `${SUITES.length} suites`}`);

for (const suite of SUITES) {
  if (only && !only.includes(suite.name)) continue;
  const t = Date.now();
  try {
    await suite.run();
  } catch (err) {
    console.error(`\n[${suite.name}] SUITE CRASHED`);
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
    process.exitCode = 1;
  }
  console.log(`  -- ${suite.name} suite finished in ${Date.now() - t}ms`);
}

const s = summary();
const totalMs = Date.now() - started;
console.log("\n── infra test summary ─────────────────────────────────────────");
for (const g of s.groups) {
  console.log(`  ${g.failed === 0 ? "PASS" : "FAIL"}  ${g.name.padEnd(62)} ${String(g.passed).padStart(3)} passed  ${String(g.failed).padStart(2)} failed  ${String(g.ms).padStart(6)}ms`);
}
console.log(`\n  checks: ${s.passed} passed, ${s.failed} failed · ${totalMs}ms`);
if (s.failed > 0) {
  console.log("\n  failures:");
  for (const f of s.failures) console.log(`   - ${f}`);
  process.exitCode = 1;
}

// Let stdio flush before a hard exit if a stray child handle lingers.
setTimeout(() => process.exit(process.exitCode ?? 0), 150).unref();
void rm;
