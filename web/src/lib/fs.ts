/**
 * SOLO — workspace file-manager client helpers.
 *
 * Thin wrappers over POST /api/workspace/<op> plus small encoding / formatting
 * utilities the Files browser and file preview share.
 */
import { useCallback, useEffect, useState } from "react";
import type {
  FsActionResult,
  FsDataResponse,
  FsListResponse,
  FsMkdirResponse,
  FsSearchResponse,
  FsWriteResponse,
} from "../../../shared/protocol";

export type FsResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; error: string; conflict?: boolean };

/** POST JSON to a workspace filesystem endpoint. Never throws. */
export async function fsRequest<T>(op: string, body: unknown): Promise<FsResult<T>> {
  try {
    const res = await fetch(`/api/workspace/${op}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (res.ok && parsed && typeof parsed === "object" && (parsed as { ok?: unknown }).ok === true) {
      return { ok: true, data: parsed as T };
    }
    const err = parsed as { error?: string; conflict?: boolean } | null;
    const fallback =
      res.status === 413
        ? "That file is too large to transfer through the workspace API."
        : res.status === 404
          ? "Not found."
          : `Request failed (${res.status})`;
    return {
      ok: false,
      status: res.status,
      error: typeof err?.error === "string" && err.error ? err.error : fallback,
      conflict: err?.conflict === true,
    };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : "Network error" };
  }
}

export const fs = {
  list: (path: string) => fsRequest<FsListResponse>("list", { path }),
  search: (query: string, regex: boolean, caseSensitive: boolean, limit = 200) =>
    fsRequest<FsSearchResponse>("search", { query, regex, caseSensitive, limit }),
  mkdir: (path: string) => fsRequest<FsMkdirResponse>("mkdir", { path }),
  write: (path: string, content: string, opts: { expectedMtime?: number; createOnly?: boolean } = {}) =>
    fsRequest<FsWriteResponse>("write", { path, content, ...opts }),
  upload: (path: string, base64: string) => fsRequest<FsWriteResponse>("upload", { path, base64 }),
  download: (path: string) => fsRequest<FsDataResponse>("download", { path }),
  rename: (path: string, to: string) => fsRequest<FsActionResult>("rename", { path, to }),
  remove: (path: string) => fsRequest<FsActionResult>("delete", { path }),
};

/** Decode base64 into bytes without pulling in a Buffer polyfill. */
export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let bin = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

export async function fileToBase64(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  return bytesToBase64(new Uint8Array(buf));
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** Compact modification time: "just now", "12m ago", "3h ago", "Dec 31", "2025-06-02". */
export function formatModified(ms: number | undefined, now = Date.now()): string {
  if (!ms) return "";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = new Date(ms);
  const nowD = new Date(now);
  if (d.getFullYear() === nowD.getFullYear()) {
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Join a folder path and a child name with `/`. */
export function joinRel(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name;
}

export function baseNameOf(rel: string): string {
  const i = rel.lastIndexOf("/");
  return i < 0 ? rel : rel.slice(i + 1);
}

/** Save a workspace file to the user's Downloads folder through a blob link. */
export async function downloadWorkspaceFile(path: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const res = await fs.download(path);
  if (!res.ok) return { ok: false, error: res.error };
  try {
    const bytes = base64ToBytes(res.data.dataBase64);
    const buf = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buf).set(bytes);
    const blob = new Blob([buf], { type: res.data.mime || "application/octet-stream" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = baseNameOf(path);
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 4000);
    return { ok: true };
  } catch {
    return { ok: false, error: "Could not prepare the download." };
  }
}

export interface FsListState {
  data: FsListResponse | null;
  error: string | null;
  loading: boolean;
  reload: () => void;
}

/** One folder listing, refetched when `path` or `refreshKey` changes. */
export function useFsList(path: string, refreshKey: string | number): FsListState {
  const [nonce, setNonce] = useState(0);
  const [state, setState] = useState<{ data: FsListResponse | null; error: string | null; loading: boolean }>({
    data: null,
    error: null,
    loading: true,
  });
  useEffect(() => {
    let alive = true;
    setState((s) => ({
      data: s.data && s.data.path === path ? s.data : null,
      error: null,
      loading: true,
    }));
    void fs.list(path).then((res) => {
      if (!alive) return;
      if (res.ok) setState({ data: res.data, error: null, loading: false });
      else setState({ data: null, error: res.error, loading: false });
    });
    return () => {
      alive = false;
    };
  }, [path, refreshKey, nonce]);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { ...state, reload };
}

export type { FsDataResponse, FsSearchResponse };
