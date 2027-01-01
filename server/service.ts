/**
 * SOLO — shared server-side service contract.
 * Both the live opencode bridge and the offline mock implement RoomService;
 * the HTTP layer only ever talks to this interface.
 */
import type {
  ClientCommand,
  CommandResult,
  FsActionResult,
  FsDataResponse,
  FsListResponse,
  FsMkdirResponse,
  FsSearchResponse,
  FsWriteResponse,
  WorkspaceTreeResponse,
} from "../shared/protocol.ts";
import type { WorkspaceFileResult } from "./files.ts";
import type { FsFail } from "./fsops.ts";
import type { Room } from "./state.ts";

/** One filesystem operation sent from the HTTP layer to a service hook. */
export type WorkspaceFsRequest =
  | { op: "list"; path: string }
  | { op: "search"; query: string; caseSensitive?: boolean; regex?: boolean; limit?: number }
  | { op: "mkdir"; path: string }
  | {
      op: "write";
      path: string;
      content?: string;
      base64?: string;
      createOnly?: boolean;
      expectedMtime?: number;
      /** True for /api/workspace/upload (larger byte cap, base64 only). */
      upload?: boolean;
    }
  | { op: "download"; path: string }
  | { op: "rename"; path: string; to: string }
  | { op: "delete"; path: string };

export type WorkspaceFsResult =
  | FsListResponse
  | FsSearchResponse
  | FsMkdirResponse
  | FsWriteResponse
  | FsDataResponse
  | FsActionResult
  | FsFail;

export interface RoomService {
  readonly room: Room;
  readonly mock: boolean;
  command(cmd: ClientCommand): Promise<CommandResult>;
  dispose(): Promise<void> | void;
  /**
   * Workspace browser hooks. When omitted (e.g. the bench stub) the HTTP layer
   * derives both from `room.state.workspace.directory` on the local disk.
   */
  workspaceTree?(): Promise<WorkspaceTreeResponse>;
  workspaceFile?(relPath: string): Promise<WorkspaceFileResult>;
  /**
   * Virtual filesystem hook (offline mock): when present, every workspace
   * filesystem request (list / search / write / rename / delete / …) is routed
   * here instead of touching real disk.
   */
  workspaceFs?(req: WorkspaceFsRequest): Promise<WorkspaceFsResult>;
  /** Called after the HTTP layer mutated real workspace files on disk. */
  workspaceChanged?(): void;
  /**
   * Intelligence operations shared by both services (`/api/intelligence/*`,
   * `/api/memory`, `/api/context/preview`, `/api/usage`, `/api/tasks`,
   * `/api/timeline`, `/api/providers`, `/api/checkpoints`). The HTTP layer
   * enforces origin/CIDR/body-cap rules before delegating here.
   */
  intelOp?(op: string, body: Record<string, unknown>): Promise<IntelOpResult>;
}

/** Result envelope returned by `intelOp` (mirrors server/intelligence/ops.ts). */
export interface IntelOpResult {
  ok: boolean;
  status?: number;
  error?: string;
  [key: string]: unknown;
}
