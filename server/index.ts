/**
 * SOLO — entry point.
 *
 *   npx tsx server/index.ts [--mock] [--port 4310] [--workspace <dir>]
 *
 * Env: PORT, SOLO_MOCK=1, SOLO_WORKSPACE
 *
 * The model is not configurable: SOLO-1 at variant "max" is embedded in
 * shared/protocol.ts (MODEL). Product identity and version (v1.0.0) also live
 * there.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { APP_VERSION, DEFAULTS, soloModel, type ClientCommand } from "../shared/protocol.ts";
import { createHttp } from "./http.ts";
import { LiveService } from "./live.ts";
import { MockService } from "./mock.ts";
import { ClosedService } from "./closed.ts";
import type { RoomService } from "./service.ts";
import { InfraHub } from "./infra/hub.ts";
import type { WorkspaceInfo } from "../shared/infra.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");

interface Args {
  mock: boolean;
  port: number;
  workspace: string;
  help: boolean;
}

function parseArgs(argv: string[]): Args {
  const env = process.env;
  let mock = env.SOLO_MOCK === "1" || env.SOLO_MOCK === "true";
  let port = Number(env.PORT) || DEFAULTS.port;
  let workspace =
    env.SOLO_WORKSPACE?.trim() || path.join(env.SOLO_ROOT?.trim() || REPO_ROOT, "workspace");
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--mock") mock = true;
    else if (arg === "--help" || arg === "-h") help = true;
    else if (arg === "--port") {
      const next = Number(argv[++i]);
      if (!Number.isInteger(next) || next <= 0 || next > 65535) throw new Error("--port needs a valid port number");
      port = next;
    } else if (arg.startsWith("--port=")) {
      const next = Number(arg.slice(7));
      if (!Number.isInteger(next) || next <= 0 || next > 65535) throw new Error("--port needs a valid port number");
      port = next;
    } else if (arg === "--workspace") {
      const next = argv[++i];
      if (!next) throw new Error("--workspace needs a directory");
      workspace = next;
    } else if (arg.startsWith("--workspace=")) {
      workspace = arg.slice(12);
    } else if (arg === "--host") {
      i++; // accepted for compatibility; always binds 127.0.0.1
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { mock, port, workspace: path.resolve(workspace), help };
}

const HELP = `SOLO v${APP_VERSION} — one agent, one workspace

Usage: npx tsx server/index.ts [options]

  --mock                 Run the offline scripted demo (no agent runtime, no network)
  --port <n>             HTTP port (default ${DEFAULTS.port}, env PORT)
  --workspace <dir>      Git workspace the agent works in (default <repo>/workspace, env SOLO_WORKSPACE)
  --help                 Show this help

Env: PORT, SOLO_MOCK=1, SOLO_WORKSPACE
Model: fixed — ${soloModel().name} · ${soloModel().variant} reasoning
`;

async function main(): Promise<void> {
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`solo: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  if (args.help) {
    process.stdout.write(HELP);
    return;
  }

  // Workspace infrastructure (registry, per-workspace services). The active
  // workspace comes from the persisted registry; `--workspace` seeds the first
  // run and acts as the fallback. Switching workspaces rebinds the room service.
  let switchRoom: ((info: WorkspaceInfo | null) => Promise<void>) | null = null;
  const infra = new InfraHub({
    defaultWorkspaceDir: args.workspace,
    onActiveWorkspaceChange: async (info) => {
      if (switchRoom) await switchRoom(info);
    },
  });
  await infra.init();
  await infra.ensureStarted();
  // Boot with the restored active workspace, or with a closed-folder room when
  // the user closed the last folder (the UI shows the open-folder screen).
  const activeWorkspaceDir = infra.activeRuntime()?.root ?? null;

  let service: RoomService = args.mock
    ? new MockService()
    : activeWorkspaceDir
      ? new LiveService({ workspaceDir: activeWorkspaceDir, port: args.port })
      : new ClosedService();

  const staticDir = process.env.SOLO_STATIC_DIR?.trim() || path.join(REPO_ROOT, "dist", "web");
  // Standalone dev launches have no SOLO_STATIC_DIR: prefer the live Vite UI when
  // it is running so the API port never shows an older dist/web bundle.
  const devServerUrl =
    process.env.SOLO_DEV_URL?.trim() ||
    (process.env.SOLO_STATIC_DIR?.trim() ? "" : "http://127.0.0.1:5173");
  const handle = createHttp(service, { port: args.port, staticDir, devServerUrl, hub: infra });

  if (!args.mock) {
    const armLive = (next: LiveService) => {
      void Promise.resolve(next.ready())
        .then(() => {
          if (next.room.state.error) console.log(`  ! ${next.room.state.error}`);
        })
        .catch(() => {});
    };
    switchRoom = async (info) => {
      // Ignore no-op notifications (same folder open, or already closed).
      if ((info?.path ?? null) === (service.room.state.workspace.directory || null)) return;
      const prev = service;
      const next: RoomService = info ? new LiveService({ workspaceDir: info.path, port: args.port }) : new ClosedService();
      service = next;
      handle.rebind(next);
      void Promise.resolve(prev.dispose()).catch(() => {});
      if (next instanceof LiveService) armLive(next);
    };
  }
  // Keep idle HTTP connections alive past the 5s default so command POSTs never pay a reconnect.
  handle.server.keepAliveTimeout = 65_000;
  handle.server.headersTimeout = 70_000;

  await new Promise<void>((resolve, reject) => {
    handle.server.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        reject(new Error(`Port ${args.port} is already in use. Pass --port <n> or stop the other process.`));
      } else reject(err);
    });
    handle.server.listen(args.port, "127.0.0.1", () => resolve());
  }).catch((err) => {
    console.error(`solo: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });

  const mode = args.mock ? "MOCK" : "LIVE";
  console.log(`SOLO v${APP_VERSION} · ${mode} · http://127.0.0.1:${args.port}`);
  console.log(
    `  workspace: ${args.mock ? "(mock workspace)" : activeWorkspaceDir ?? "(no folder open)"}`,
  );
  console.log(`  model:     ${soloModel().name} · ${soloModel().variant} reasoning`);
  console.log(
    args.mock
      ? "  offline scripted demo — no agent runtime, no model calls"
      : service instanceof LiveService
        ? "  starting the agent runtime…"
        : "  no folder open — pick one in the window",
  );

  let closing = false;
  const shutdown = async (code = 0) => {
    if (closing) return;
    closing = true;
    try {
      await handle.close();
    } catch {
      /* ignore */
    }
    try {
      await infra.shutdown();
    } catch {
      /* ignore */
    }
    try {
      await service.dispose();
    } catch {
      /* ignore */
    }
    process.exit(code);
  };
  process.on("SIGINT", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));

  // Packaged desktop: the Electron host asks for a clean shutdown over its IPC
  // channel, and a dropped channel (host gone) tears the server down too, so
  // the agent runtime and any PTY/preview children are never left orphaned.
  process.on("message", (msg) => {
    if (msg && typeof msg === "object" && (msg as { type?: string }).type === "shutdown") {
      void shutdown(0);
    }
  });
  process.on("disconnect", () => void shutdown(0));

  if (service instanceof LiveService) {
    // Surface live boot problems in the console without blocking the HTTP server.
    const live = service;
    void Promise.resolve(live.ready())
      .then(async () => {
        const state = live.room.state;
        if (state.error) {
          console.log(`  ! ${state.error}`);
          return;
        }
        const m = state.agent.model;
        console.log(
          `  agent ready · ${m.name} · ${m.variant} reasoning · ${live.ownsRuntime ? "SOLO-owned runtime" : "local runtime"} ${live.serviceUrl ?? "?"}`,
        );
      })
      .catch(() => {});
  }
}

/** Convenience for tests: build a command with type checking. */
export function cmd<T extends ClientCommand>(command: T): T {
  return command;
}

void main();
