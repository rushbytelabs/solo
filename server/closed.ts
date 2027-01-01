/**
 * SOLO — closed-folder room service.
 *
 * Used when the user closed the active workspace folder ("Close folder") or
 * when SOLO boots with no open workspace. It keeps the room protocol alive
 * with an empty workspace so the UI can show the no-folder screen and reopen a
 * recent folder without touching the disk.
 */
import type {
  ClientCommand,
  CommandResult,
  WorkspaceTreeResponse,
} from "../shared/protocol.ts";
import type { IntelOpResult, RoomService, WorkspaceFsRequest, WorkspaceFsResult } from "./service.ts";
import type { WorkspaceFileResult } from "./files.ts";
import { Room, createInitialState } from "./state.ts";

const MESSAGE = "No folder is open — open a folder to continue.";

export class ClosedService implements RoomService {
  readonly room: Room;
  readonly mock = false;

  constructor() {
    this.room = new Room(
      createInitialState({
        mock: false,
        workspaceDir: "",
        branch: null,
      }),
    );
  }

  async command(_cmd: ClientCommand): Promise<CommandResult> {
    return { ok: false, error: MESSAGE };
  }

  async workspaceTree(): Promise<WorkspaceTreeResponse> {
    return { ok: true, root: "", branch: null, entries: [], truncated: false, totalFiles: 0 };
  }

  async workspaceFile(_relPath: string): Promise<WorkspaceFileResult> {
    return { ok: false, status: 404, error: MESSAGE };
  }

  async workspaceFs(_req: WorkspaceFsRequest): Promise<WorkspaceFsResult> {
    return { ok: false, status: 404, error: MESSAGE };
  }

  workspaceChanged(): void {
    /* nothing on disk belongs to a closed folder */
  }

  async intelOp(_op: string, _body: Record<string, unknown>): Promise<IntelOpResult> {
    return { ok: false, status: 404, error: MESSAGE };
  }

  dispose(): void {
    /* no runtime resources */
  }
}
