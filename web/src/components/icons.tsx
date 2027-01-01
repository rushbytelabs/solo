import type { SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function base({ size = 16, ...rest }: IconProps) {
  return {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.75,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
    ...rest,
  };
}

/**
 * The SOLO mark: dark tile, violet pill, dark dash, cyan signal dot.
 * Fixed brand colours on purpose — it is the same logo as assets/logo.svg,
 * the favicon, the app icon and the installer artwork, whatever accent theme
 * the interface uses.
 */
export function LogoMark({ size = 30 }: { size?: number }) {
  return (
    <svg className="solo-mark" width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden>
      <rect width="32" height="32" rx="8" fill="#0b0b0e" />
      <rect x="0.5" y="0.5" width="31" height="31" rx="7.5" fill="none" stroke="#ffffff" strokeOpacity="0.09" />
      <rect className="solo-mark-pill" x="9" y="6" width="11" height="20" rx="5.5" fill="#9184f5" />
      <circle className="solo-mark-dot" cx="24" cy="9.5" r="2.8" fill="#56d4e3" />
      <path className="solo-mark-dash" d="M12.8 16h3.4" stroke="#061014" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

export const IconPlus = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M12 5v14M5 12h14" />
  </svg>
);

export const IconPanelRight = (p: IconProps) => (
  <svg {...base(p)}>
    <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
    <path d="M14.5 4.5v15" />
  </svg>
);

export const IconBranch = (p: IconProps) => (
  <svg {...base(p)}>
    <circle cx="6" cy="5" r="2.2" />
    <circle cx="6" cy="19" r="2.2" />
    <circle cx="18" cy="8" r="2.2" />
    <path d="M6 7.2v9.6" />
    <path d="M18 10.2c0 3.2-4 3.4-8.4 4.2" />
  </svg>
);

export const IconFolder = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M3.5 7a2 2 0 0 1 2-2h4l2 2.2h7a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />
  </svg>
);

export const IconFolderOpen = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M3.5 7a2 2 0 0 1 2-2h4l2 2.2h7a2 2 0 0 1 2 2V10" />
    <path d="M3.5 9.6h17l-1.9 8a1.6 1.6 0 0 1-1.55 1.2H5.1a1.6 1.6 0 0 1-1.6-1.35z" />
  </svg>
);

export const IconFolderClose = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M3.5 7a2 2 0 0 1 2-2h4l2 2.2h7a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />
    <path d="m10 11 4 4M14 11l-4 4" />
  </svg>
);

export const IconCheck = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="m5 12.5 4.5 4.5L19 7.5" />
  </svg>
);

export const IconX = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M6 6l12 12M18 6 6 18" />
  </svg>
);

export const IconChevronDown = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="m6 9 6 6 6-6" />
  </svg>
);

export const IconChevronRight = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="m9 6 6 6-6 6" />
  </svg>
);

export const IconStop = (p: IconProps) => (
  <svg {...base(p)}>
    <rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none" />
  </svg>
);

export const IconSend = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M12 19V5" />
    <path d="m6 11 6-6 6 6" />
  </svg>
);

export const IconLock = (p: IconProps) => (
  <svg {...base(p)}>
    <rect x="5" y="10.5" width="14" height="9.5" rx="2.2" />
    <path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5" />
  </svg>
);

export const IconChat = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v7a2.5 2.5 0 0 1-2.5 2.5H11l-4.5 3.5V16H6.5A2.5 2.5 0 0 1 4 13.5z" />
  </svg>
);

export const IconWrench = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M14.5 6.5a4 4 0 0 0 5 5l-9 9a2.3 2.3 0 0 1-3.2-3.2z" />
    <path d="M14.5 6.5 17 4l3 3-2.5 2.5" />
  </svg>
);

export const IconPencil = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M4 20h4l11-11-4-4L4 16z" />
    <path d="m13.5 6.5 4 4" />
  </svg>
);

export const IconTerminal = (p: IconProps) => (
  <svg {...base(p)}>
    <rect x="3" y="4.5" width="18" height="15" rx="2.5" />
    <path d="m7 9.5 3 2.5-3 2.5" />
    <path d="M12.5 15H17" />
  </svg>
);

export const IconSearch = (p: IconProps) => (
  <svg {...base(p)}>
    <circle cx="11" cy="11" r="6.5" />
    <path d="m20 20-4.2-4.2" />
  </svg>
);

export const IconEye = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" />
    <circle cx="12" cy="12" r="2.8" />
  </svg>
);

export const IconRefresh = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M20 11a8 8 0 0 0-14.3-4.2L4 8.5" />
    <path d="M4 4.5v4h4" />
    <path d="M4 13a8 8 0 0 0 14.3 4.2L20 15.5" />
    <path d="M20 19.5v-4h-4" />
  </svg>
);

export const IconCopy = (p: IconProps) => (
  <svg {...base(p)}>
    <rect x="9" y="9" width="11" height="11" rx="2.2" />
    <path d="M5.5 15H5a1.5 1.5 0 0 1-1.5-1.5v-8A1.5 1.5 0 0 1 5 4h8a1.5 1.5 0 0 1 1.5 1.5V6" />
  </svg>
);

export const IconArrowDown = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M12 5v14" />
    <path d="m6 13 6 6 6-6" />
  </svg>
);

export const IconTrash = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M4 7h16" />
    <path d="M9.5 7V4.8h5V7" />
    <path d="M6.5 7 7.6 20h8.8L17.5 7" />
    <path d="M10 11v5.5M14 11v5.5" />
  </svg>
);

export const IconPin = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M9 3.5h6l-1 6 3.2 3.2H6.8L10 9.5l-1-6Z" />
    <path d="M12 12.7V20.5" />
  </svg>
);

export const IconFile = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M6.5 3.5h6.6l4.4 4.4v11.6a1 1 0 0 1-1 1h-10a1 1 0 0 1-1-1v-15a1 1 0 0 1 1-1Z" />
    <path d="M13 3.5v4.6h4.6" />
  </svg>
);

export const IconArrowLeft = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M19 12H5" />
    <path d="m11 6-6 6 6 6" />
  </svg>
);

export const IconSettings = (p: IconProps) => (
  <svg {...base(p)}>
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1.03 1.56V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1.11-1.56 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.56-1.03H3a2 2 0 1 1 0-4h.09a1.7 1.7 0 0 0 1.56-1.11 1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34h.08a1.7 1.7 0 0 0 1.03-1.56V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1.03 1.56 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87v.08a1.7 1.7 0 0 0 1.56 1.03H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.56 1.03Z" />
  </svg>
);

export const IconBell = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M6 9a6 6 0 1 1 12 0c0 4 1.5 5.5 2 6H4c.5-.5 2-2 2-6Z" />
    <path d="M10 19a2.2 2.2 0 0 0 4 0" />
  </svg>
);

export const IconVolume = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M4 9.5v5h3.5L12 18V6L7.5 9.5H4Z" />
    <path d="M15.5 9a4 4 0 0 1 0 6" />
    <path d="M18 6.5a7.5 7.5 0 0 1 0 11" />
  </svg>
);

export const IconFolderPlus = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M3.5 7.2a1.2 1.2 0 0 1 1.2-1.2h4.1l1.8 2h7.7a1.2 1.2 0 0 1 1.2 1.2v8.6a1.2 1.2 0 0 1-1.2 1.2h-13.6a1.2 1.2 0 0 1-1.2-1.2V7.2Z" />
    <path d="M12 11v4.6M9.7 13.3h4.6" />
  </svg>
);

export const IconFilePlus = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M6.5 3.5h6.6l4.4 4.4v11.6a1 1 0 0 1-1 1h-10a1 1 0 0 1-1-1v-15a1 1 0 0 1 1-1Z" />
    <path d="M13 3.5v4.6h4.6" />
    <path d="M12 11.5v4.8M9.6 13.9h4.8" />
  </svg>
);

export const IconUpload = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M12 15.5V4.5" />
    <path d="m7.5 8.7 4.5-4.5 4.5 4.5" />
    <path d="M4.5 15.5v3a1.2 1.2 0 0 0 1.2 1.2h12.6a1.2 1.2 0 0 0 1.2-1.2v-3" />
  </svg>
);

export const IconDownload = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M12 4.5v11" />
    <path d="m7.5 11.3 4.5 4.5 4.5-4.5" />
    <path d="M4.5 15.5v3a1.2 1.2 0 0 0 1.2 1.2h12.6a1.2 1.2 0 0 0 1.2-1.2v-3" />
  </svg>
);

export const IconSave = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M5 4.5h11l3 3v12H5a1 1 0 0 1-1-1v-13a1 1 0 0 1 1-1Z" />
    <path d="M8 4.5v4.6h7V4.5" />
    <path d="M7.5 19.5v-6h9v6" />
  </svg>
);

export const IconImage = (p: IconProps) => (
  <svg {...base(p)}>
    <rect x="3.5" y="4.5" width="17" height="15" rx="1.8" />
    <circle cx="8.6" cy="9.6" r="1.5" />
    <path d="m4.5 17.5 4.6-4.8 3.4 3.4 2.6-2.6 4.4 4.2" />
  </svg>
);

export const IconCommand = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M9 6.5a2.5 2.5 0 1 0-2.5 2.5H9m0-2.5v11m0-11h6m-6 11a2.5 2.5 0 1 1-2.5-2.5H9m0 2.5h6m0-11a2.5 2.5 0 1 1 2.5 2.5H15m0-2.5v11m0 0a2.5 2.5 0 1 0 2.5-2.5H15" />
  </svg>
);

export const IconPanelBottom = (p: IconProps) => (
  <svg {...base(p)}>
    <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
    <path d="M3.5 14.5h17" />
  </svg>
);

export const IconSplit = (p: IconProps) => (
  <svg {...base(p)}>
    <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
    <path d="M12 4.5v15" />
  </svg>
);

export const IconNotes = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M6 3.8h9.2L19 7.6v12.6H6a1 1 0 0 1-1-1v-14.4a1 1 0 0 1 1-1Z" />
    <path d="M14.8 3.8v4h4.2" />
    <path d="M8.5 12h6M8.5 15.2h4.4" />
  </svg>
);

export const IconAlert = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M12 4.2 3.6 18.8h16.8L12 4.2Z" />
    <path d="M12 9.6v4" />
    <circle cx="12" cy="16.1" r="0.6" fill="currentColor" stroke="none" />
  </svg>
);

export const IconActivity = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M3.5 12h4l2.2-6 4.4 12 2.4-6h4" />
  </svg>
);

export const IconLayout = (p: IconProps) => (
  <svg {...base(p)}>
    <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
    <path d="M3.5 9.5h17M9.5 9.5v10" />
  </svg>
);

export const IconPlay = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M8 5.4v13.2L19 12 8 5.4Z" />
  </svg>
);

export const IconChevronLeft = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="m14.5 6-6 6 6 6" />
  </svg>
);

export const IconAt = (p: IconProps) => (
  <svg {...base(p)}>
    <circle cx="12" cy="12" r="3.4" />
    <path d="M15.4 8.6v4.9a2.4 2.4 0 0 0 4.6 0V12a8 8 0 1 0-3.3 6.5" />
  </svg>
);

export const IconList = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M8.5 7h11M8.5 12h11M8.5 17h11" />
    <circle cx="4.6" cy="7" r="0.8" fill="currentColor" stroke="none" />
    <circle cx="4.6" cy="12" r="0.8" fill="currentColor" stroke="none" />
    <circle cx="4.6" cy="17" r="0.8" fill="currentColor" stroke="none" />
  </svg>
);

export const IconCompass = (p: IconProps) => (
  <svg {...base(p)}>
    <circle cx="12" cy="12" r="8.4" />
    <path d="m15.2 8.8-1.9 4.5-4.5 1.9 1.9-4.5 4.5-1.9Z" />
  </svg>
);

export const IconHammer = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="m13.4 6.4 4.2 4.2M4.5 19.5l8.2-8.2" />
    <path d="M11.8 4.8 9.6 7l1.2 1.2 4.4 4.4L17.4 11a4 4 0 0 0-5.6-6.2Z" />
  </svg>
);

export const IconHistory = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3L4.5 8.8" />
    <path d="M4.5 4.6v4.2h4.2" />
    <path d="M12 8.2V12l2.6 1.6" />
  </svg>
);

export const IconGit = (p: IconProps) => (
  <svg {...base(p)}>
    <circle cx="6.5" cy="6" r="2.2" />
    <circle cx="6.5" cy="18" r="2.2" />
    <circle cx="17.5" cy="9" r="2.2" />
    <path d="M6.5 8.2v7.6M8.7 7.2c3 .4 4.8 1.2 6.4 2.4" />
  </svg>
);

export const IconReview = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M8 4.5v15M8 4.5 5.2 7.3M8 4.5l2.8 2.8" />
    <path d="M16 19.5v-15M16 19.5l-2.8-2.8M16 19.5l2.8-2.8" />
  </svg>
);

export const IconHome = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M4 10.5 12 4l8 6.5" />
    <path d="M6.5 9.5V19a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1V9.5" />
    <path d="M10 20v-5.5h4V20" />
  </svg>
);

export const IconExternal = (p: IconProps) => (
  <svg {...base(p)}>
    <path d="M13.5 4.5H19.5V10.5" />
    <path d="M19.5 4.5 11 13" />
    <path d="M18 14v4.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4 18.5v-11A1.5 1.5 0 0 1 5.5 6H10" />
  </svg>
);

export const IconGlobe = (p: IconProps) => (
  <svg {...base(p)}>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M3.5 12h17" />
    <path d="M12 3.5c2.4 2.3 3.6 5.2 3.6 8.5s-1.2 6.2-3.6 8.5c-2.4-2.3-3.6-5.2-3.6-8.5S9.6 5.8 12 3.5z" />
  </svg>
);

export function toolIcon(name: string) {
  const n = name.toLowerCase();
  if (n.includes("read")) return IconEye;
  if (n.includes("edit") || n.includes("write") || n.includes("patch")) return IconPencil;
  if (n.includes("bash") || n.includes("shell") || n.includes("exec") || n.includes("command")) return IconTerminal;
  if (n.includes("grep") || n.includes("glob") || n.includes("search") || n.includes("find")) return IconSearch;
  return IconWrench;
}
