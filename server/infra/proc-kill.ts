/**
 * SOLO infra — process-tree termination helper.
 *
 * Windows: `taskkill /PID <pid> /T /F` (kills the whole tree; a cmd.exe child
 * would otherwise leave its npm/vite/node children running).
 * POSIX: callers spawn detached so the child leads its own process group;
 * `kill(-pid)` takes the whole group down.
 */
import { spawn } from "node:child_process";

export function killProcessTree(pid: number, opts: { force?: boolean } = {}): Promise<void> {
  if (!Number.isFinite(pid) || pid <= 0) return Promise.resolve();
  if (process.platform === "win32") {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      const args = ["/PID", String(pid), "/T"];
      if (opts.force !== false) args.push("/F");
      const killer = spawn("taskkill", args, { windowsHide: true, stdio: "ignore" });
      killer.on("exit", finish);
      killer.on("error", () => {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* already gone */
        }
        finish();
      });
      const timer = setTimeout(finish, 4000);
      timer.unref?.();
    });
  }
  try {
    process.kill(-pid, opts.force === false ? "SIGTERM" : "SIGKILL");
  } catch {
    try {
      process.kill(pid, opts.force === false ? "SIGTERM" : "SIGKILL");
    } catch {
      /* already gone */
    }
  }
  return Promise.resolve();
}
