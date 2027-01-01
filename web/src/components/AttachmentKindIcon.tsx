import type { AttachmentKind } from "../../../shared/intelligence";
import { IconAlert, IconAt, IconFile, IconFolder, IconImage, IconNotes, IconTerminal } from "./icons";

/** One glyph per attachment kind, shared by the composer tray and sent-message chips. */
export function AttachmentKindIcon({ kind, size = 12 }: { kind: AttachmentKind; size?: number }) {
  switch (kind) {
    case "file":
      return <IconFile size={size} />;
    case "folder":
      return <IconFolder size={size} />;
    case "image":
      return <IconImage size={size} />;
    case "terminal":
      return <IconTerminal size={size} />;
    case "error":
      return <IconAlert size={size} />;
    case "reference":
      return <IconAt size={size} />;
    case "selection":
      return <IconNotes size={size} />;
    default:
      return <IconFile size={size} />;
  }
}
