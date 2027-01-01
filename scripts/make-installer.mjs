/**
 * Generate, validate and compile the SOLO Windows installer with Inno Setup.
 *
 * Prerequisites: release/win-unpacked (npm run pack:win), Inno Setup 6 (ISCC),
 * Python + the inno-setup-installer-engineer / installer-branding-assets skills
 * (override the skills root with SOLO_SKILLS_DIR if needed).
 *
 * Output: installer/SOLO.iss + release/SOLO-Setup-<version>.exe
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
const unpacked = path.join(root, "release", "win-unpacked");
if (!existsSync(path.join(unpacked, "SOLO.exe"))) {
  console.error("make-installer: release/win-unpacked/SOLO.exe missing - run npm run pack:win first");
  process.exit(1);
}

const skillsRoot =
  process.env.SOLO_SKILLS_DIR?.trim() || path.join(os.homedir(), ".config", "opencode", "skills");
const makeIss = path.join(skillsRoot, "inno-setup-installer-engineer", "scripts", "make_iss.py");
const checkIss = path.join(skillsRoot, "inno-setup-installer-engineer", "scripts", "check_iss.py");
for (const script of [makeIss, checkIss]) {
  if (!existsSync(script)) {
    console.error(`make-installer: missing skill script ${script} (set SOLO_SKILLS_DIR)`);
    process.exit(1);
  }
}

const python = process.env.PYTHON?.trim() || (process.platform === "win32" ? "python" : "python3");
function run(command, args, label) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", env: process.env });
  if (result.error) {
    console.error(`make-installer: ${label} failed to start: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error(`make-installer: ${label} failed (exit ${result.status})`);
    process.exit(result.status ?? 1);
  }
}

// Stable AppId so upgrades replace the same install (do not regenerate per build).
const APP_ID = "7D2C4B8E-3A61-4F59-9C2D-1B5E8A0F6C42";
const issPath = path.join(root, "installer", "SOLO.iss");

run(
  python,
  [
    makeIss,
    "--repo", root,
    "--name", "SOLO",
    "--version", version,
    "--exe", "SOLO.exe",
    "--source", path.join("release", "win-unpacked"),
    "--out", path.join("installer", "SOLO.iss"),
    "--publisher", "SOLO",
    "--app-id", APP_ID,
    "--icon", path.join("build", "icon.ico"),
    "--branding-dir", "build",
    "--output-dir", "release",
    "--license", "",
    "--privileges", "lowest",
    "--arch", "x64compatible",
    "--force",
  ],
  "make_iss",
);
run(process.execPath, [path.join("scripts", "complete-wizard-small.mjs"), "--project", root], "wizard-small images");

// Post-process the generated script before validation/compile:
//  - full seven-size small-wizard set for Inno 6.6+ (DPI 100%-250%)
//  - AppUserModelID on the shortcuts, matching app.setAppUserModelId() in the
//    Electron main, so taskbar pinning, grouping and notifications resolve to SOLO
//  - [InstallDelete] factory reset: every install starts fresh, with no app data
//    left over from a previous install (%APPDATA%\SOLO and %LOCALAPPDATA%\SOLO)
const APP_USER_MODEL_ID = "dev.solo.workspace";
const smallSizes = [58, 77, 97, 116, 124, 143, 159];
const smallList = smallSizes.map((size) => `..\\build\\wizard-small-${size}.bmp`).join(",");
let issText = readFileSync(issPath, "utf8").replace(/\r\n/g, "\n");
if (!/^WizardSmallImageFile=.*$/m.test(issText)) {
  console.error("make-installer: WizardSmallImageFile line not found in SOLO.iss");
  process.exit(1);
}
issText = issText.replace(/^WizardSmallImageFile=.*$/m, `WizardSmallImageFile=${smallList}`);
issText = issText.replace(/^(Name: "\{(?:autoprograms|autodesktop)\}[^"]*".*?)$/gm, (line) => {
  if (line.includes("AppUserModelID:")) return line;
  return `${line}; AppUserModelID: "${APP_USER_MODEL_ID}"`;
});
if (!/AppUserModelID: "dev\.solo\.workspace"/.test(issText)) {
  console.error("make-installer: no [Icons] shortcut lines found to tag with AppUserModelID");
  process.exit(1);
}
const FACTORY_RESET = [
  "; Factory reset: a fresh install never inherits old app data.",
  "[InstallDelete]",
  'Type: filesandordirs; Name: "{userappdata}\\{#AppName}"',
  'Type: filesandordirs; Name: "{localappdata}\\{#AppName}"',
  "",
  "[Run]",
].join("\n");
if (!/^\[Run\]$/m.test(issText) || /^\[InstallDelete\]$/m.test(issText)) {
  console.error("make-installer: unexpected [Run]/[InstallDelete] layout in SOLO.iss");
  process.exit(1);
}
issText = issText.replace(/^\[Run\]$/m, FACTORY_RESET);
writeFileSync(issPath, `${issText.trimEnd()}\n`, "utf8");
run(python, [checkIss, issPath], "check_iss");

const isccCandidates = [
  process.env.ISCC?.trim(),
  "C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe",
  "C:\\Program Files\\Inno Setup 6\\ISCC.exe",
].filter(Boolean);
const iscc = isccCandidates.find((candidate) => existsSync(candidate));
if (!iscc) {
  console.error("make-installer: ISCC.exe not found (install Inno Setup 6 or set ISCC)");
  process.exit(1);
}
run(iscc, [issPath], "ISCC");

const setup = path.join(root, "release", `SOLO-Setup-${version}.exe`);
if (!existsSync(setup)) {
  console.error(`make-installer: expected installer not found: ${setup}`);
  process.exit(1);
}
const bytes = readFileSync(setup);
const sha = createHash("sha256").update(bytes).digest("hex");
console.log(`\nmake-installer: ${setup}`);
console.log(`  size   ${(statSync(setup).size / (1024 * 1024)).toFixed(1)} MB`);
console.log(`  sha256 ${sha}`);
