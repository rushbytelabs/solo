/**
 * SOLO — composer attachment helpers.
 *
 * Turns browser File objects (file picker, drag & drop, paste) into server
 * AttachmentInput payloads. Only text/code can be read by the model; binaries
 * and images are rejected with a clear reason instead of becoming dead weight
 * in the context tray.
 */
import type { AttachmentInput, AttachmentKind } from "../../../shared/intelligence";

/** Read at most this much of a dropped/picked file (the server caps inline text at 60k chars). */
export const MAX_ATTACHMENT_READ_BYTES = 512 * 1024;

const BINARY_EXT =
  /\.(png|jpe?g|gif|webp|bmp|ico|tiff?|avif|psd|pdf|zip|gz|tgz|bz2|xz|7z|rar|tar|exe|dll|so|dylib|bin|class|jar|wasm|o|a|lib|mp3|wav|ogg|flac|m4a|aac|mp4|mov|avi|mkv|webm|woff2?|ttf|otf|eot|sqlite|db|lockb)$/i;

export type ConvertedFile = { ok: true; input: AttachmentInput } | { ok: false; error: string };

function looksBinary(bytes: Uint8Array): boolean {
  // NUL byte in the first chunk is a reliable binary signal for our purposes.
  const limit = Math.min(bytes.length, 8000);
  for (let i = 0; i < limit; i++) if (bytes[i] === 0) return true;
  return false;
}

export function isImageFile(name: string, mime?: string): boolean {
  return Boolean((mime && mime.startsWith("image/")) || /\.(png|jpe?g|gif|webp|bmp|ico|tiff?|avif|svg)$/i.test(name));
}

/** Convert one browser File into an inline AttachmentInput (kind: file). */
export async function fileToAttachmentInput(file: File): Promise<ConvertedFile> {
  const name = file.name || "pasted-file";
  if (isImageFile(name, file.type)) {
    return { ok: false, error: `${name}: images cannot be attached yet - attach the code or text instead` };
  }
  if (BINARY_EXT.test(name)) {
    return { ok: false, error: `${name}: binary files cannot be attached — only text and code files` };
  }
  if (file.size === 0) return { ok: false, error: `${name} is empty` };
  try {
    const slice = file.size > MAX_ATTACHMENT_READ_BYTES ? file.slice(0, MAX_ATTACHMENT_READ_BYTES) : file;
    const buf = await slice.arrayBuffer();
    const bytes = new Uint8Array(buf);
    if (looksBinary(bytes)) {
      return { ok: false, error: `${name}: binary files cannot be attached — only text and code files` };
    }
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes).replace(/^\uFEFF/, "");
    if (!text.trim()) return { ok: false, error: `${name} is empty` };
    return { ok: true, input: { kind: "file", name, content: text } };
  } catch {
    return { ok: false, error: `Could not read ${name}` };
  }
}

/** Convert a batch of browser files; reports the first rejection per file. */
export async function filesToAttachmentInputs(files: readonly File[]): Promise<{ inputs: AttachmentInput[]; errors: string[] }> {
  const inputs: AttachmentInput[] = [];
  const errors: string[] = [];
  for (const file of files) {
    const converted = await fileToAttachmentInput(file);
    if (converted.ok) inputs.push(converted.input);
    else errors.push(converted.error);
  }
  return { inputs, errors };
}

/** Short kind label for chips and message attachment rows. */
export function attachmentKindLabel(kind: AttachmentKind): string {
  switch (kind) {
    case "file":
      return "file";
    case "folder":
      return "folder";
    case "image":
      return "image";
    case "selection":
      return "selection";
    case "terminal":
      return "terminal";
    case "error":
      return "error";
    default:
      return "note";
  }
}

/** Human-friendly byte size for attachment chips. */
export function attachmentSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Infer a concise attachment name for ad-hoc snippets from the dock / workbench. */
export function snippetName(text: string): string {
  const firstLine = text.split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (!firstLine) return "reference";
  const cleaned = firstLine.replace(/^[A-Za-z ]+:\s*/, "").replace(/[`*_#>]+/g, "").trim();
  return (cleaned || firstLine).slice(0, 44);
}
