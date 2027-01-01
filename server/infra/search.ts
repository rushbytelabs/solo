/**
 * SOLO infra — unified workspace search (filename, folder, content).
 *
 * Runs entirely over the incremental index; every search gets an id that can
 * be cancelled from another request (`POST /api/infra/index/search/cancel`).
 */
import type { SearchRequest, SearchResponse } from "../../shared/infra.ts";
import type { WorkspaceIndex } from "./index-engine.ts";
import { newId } from "./util.ts";

export class SearchService {
  private active = new Map<string, AbortController>();

  constructor(private readonly index: WorkspaceIndex) {}

  async search(req: SearchRequest): Promise<SearchResponse> {
    const searchId = typeof req.searchId === "string" && req.searchId.trim() ? req.searchId.trim().slice(0, 80) : newId("srch");
    this.active.get(searchId)?.abort();
    const ctrl = new AbortController();
    this.active.set(searchId, ctrl);
    try {
      const started = Date.now();
      if (!req.query || !req.query.trim()) {
        return {
          ok: true,
          searchId,
          query: req.query ?? "",
          kind: req.kind ?? "all",
          matches: [],
          filesScanned: 0,
          filesTotal: 0,
          truncated: false,
          cancelled: false,
          durationMs: Date.now() - started,
        };
      }
      await this.index.ensureReady();
      return await this.index.search(req, ctrl.signal, searchId);
    } finally {
      if (this.active.get(searchId) === ctrl) this.active.delete(searchId);
    }
  }

  cancel(searchId: string): boolean {
    const ctrl = this.active.get(searchId);
    if (!ctrl) return false;
    ctrl.abort();
    return true;
  }

  get activeCount(): number {
    return this.active.size;
  }

  dispose(): void {
    for (const ctrl of this.active.values()) ctrl.abort();
    this.active.clear();
  }
}
