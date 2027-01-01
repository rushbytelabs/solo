<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/banner-light.svg">
  <img src="docs/assets/banner-light.svg" alt="SOLO — one agent, one workspace" width="100%">
</picture>

<p align="center">
  <a href="https://github.com/rushbytelabs/solo/actions/workflows/ci.yml"><img src="https://github.com/rushbytelabs/solo/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-7C3AED" alt="MIT License"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/version-1.0.0-06B6D4" alt="Version 1.0.0"></a>
  <a href="https://buymeacoffee.com/rushbytelabs"><img src="https://img.shields.io/badge/Buy%20Me%20a%20Coffee-support-FFDD00?logo=buymeacoffee&logoColor=black" alt="Buy Me a Coffee"></a>
</p>

**One agent. One workspace.** SOLO is a local-first AI workspace for Windows: a chat agent, an editor, a multi-tab workbench, real terminal sessions and an embedded browser in one graphite window. It binds to `127.0.0.1` only and runs entirely on your machine.

## Screenshots

| | |
|---|---|
| <img src="docs/screenshots/01-overview.png" alt="SOLO clean first-time view: top tab bar, workspace chat header, centered hero and composer with the + attachment and Build mode controls" width="480"> | <img src="docs/screenshots/02-workbench.png" alt="SOLO right workbench open to its New tab launcher with Review, Browser, Terminal and Open file rows" width="480"> |
| Clean first-time view — chat only, no files open | Workbench launcher — Review, Browser, Terminal, Open file |
| <img src="docs/screenshots/03-browser.png" alt="SOLO embedded browser tab showing the Where to? start page with local app, GitHub, MDN and DuckDuckGo shortcuts" width="480"> | <img src="docs/screenshots/04-review.png" alt="SOLO Review tab showing changed workspace files with per-file line counts and status badges" width="480"> |
| Embedded browser — address bar, start page and shortcuts | Review — git-aware changed files with diff counts |

## Features

- **Chat agent with modes** — Chat, Plan, Build and Review modes with per-class permissions (`read`, `write`, `execute`, `git`, `destructive` → allow / ask / deny). Build-mode completion is evidence-gated; read-only modes cannot write, execute or escalate.
- **Persistent chats** — multiple conversations per workspace with auto-titles, search, pin, rename and delete. Unsent drafts survive reloads; chats resume when their session is still alive. Chats live in `<workspace>/.solo/chats.json`.
- **Clean first-run state** — a fresh workspace opens to chat only, with no editor, workbench, dock or files open. Your panel arrangement and open tabs are remembered per workspace afterwards.
- **Single right workbench** — the header toggle opens a launcher with **Review**, **Browser**, **Terminal** and **Open file**, each on a shortcut (`Ctrl+Alt+R/B/T/P`). Tabs stay open until you close them.
- **Review (Changes)** — git-aware changed files with added/removed counts, status badges, filter, expand/collapse and diffs that open in the editor.
- **Embedded browser** — address bar with back / forward / reload / home, history and recent visits, search shortcuts, and tabs. Same-origin and frameable sites load directly; sites that refuse iframes (GitHub and most login flows) are served through a token-scoped reverse proxy inside a sandboxed frame. The desktop build hosts pages in a native view for sites that block embedding entirely.
- **Editor** — multi-tab editing with preview vs pinned tabs, drag reorder, split pane, breadcrumbs, inline editing with `Ctrl/Cmd+S` save, stale-save protection, diff toggle, and read-only fallback for binary or oversized files.
- **Terminal & dock** — real PTY shells (`node-pty`) scoped to the workspace, kept alive when detached. The bottom dock holds Terminal, Problems, Output, Logs and Tasks.
- **Workspace tools** — file browser with create / upload / download / rename / delete, workspace-wide content search (literal or regex), detected project tasks with live runs and exit codes, and project preview. All paths are confined to the workspace root.
- **Intelligence drawer** — task timeline, plan steps, evidence, approvals, checkpoints and rollback, verified vs proposed project memory, context preview, attachments and usage totals.
- **Command palette & shortcuts** — fuzzy command palette on `Ctrl+K`, quick-open on `Ctrl+P`, layout presets, and a complete shortcut reference in Settings.
- **Settings** — accent colour, feed density, reasoning visibility, timestamps, send key, notifications, session controls, chat export and reset to defaults.
- **Desktop app (Windows)** — Electron shell with a hardened window (context isolation, sandboxed preload, no menu bar), single-instance handoff, an owned local runtime, a bundled starter workspace and factory-clean installs. Packaged with Inno Setup.

## Quick Start

Requirements: Node.js 20+ (tested on Node 24) and npm.

```bash
npm install
npm run build        # typecheck and build the interface into dist/web
npm start            # serve SOLO on http://127.0.0.1:4310
```

Interface development runs Vite on `:5173` and proxies `/api` to the local server on `:4310`:

```bash
npm run dev
```

Offline demo (no agent runtime, no model calls):

```bash
npm run mock
```

### Windows installer

Prebuilt installers are attached to [Releases](https://github.com/rushbytelabs/solo/releases/latest). The current build is SOLO-Setup-1.0.0.exe (Windows x64, unsigned) with a matching .sha256 checksum. Verify the download before running it:

`powershell
Get-FileHash .\SOLO-Setup-1.0.0.exe -Algorithm SHA256
`

### Desktop build (Windows)

```bash
npm run dist:win     # bundle + package release/win-unpacked + compile release/SOLO-Setup-1.0.0.exe
```

Or step by step:

| Command | What it does |
|---|---|
| `npm run build:desktop` | Typecheck Electron sources, bundle main / preload / renderer and the server |
| `npm run desktop` / `desktop:mock` | Run the desktop app from source (live or offline) |
| `npm run pack:win` | Package `release/win-unpacked/` and assemble the runtime + starter workspace |
| `npm run installer:win` | Generate the Inno Setup script and compile the installer with Inno Setup 6 (`ISCC`) |
| `npm run audit:release` | Verify the packaged `release/win-unpacked/` app and write `release/release-audit.json` |

The installer is unsigned unless a code-signing certificate is configured.

## Usage

- **Chat** — enter a prompt and send. `Enter` sends, `Shift+Enter` inserts a newline, `Esc` interrupts a run. Use the `+` button before the mode selector to attach files; switch Chat / Plan / Build / Review from the mode selector.
- **Workbench** — click the panel icon in the chat header or press the shortcut for the tool you want. The launcher rows are Review, Browser, Terminal and Open file. Close a tab with its `×`; open the launcher again with the workbench `+`.
- **Browser** — type a URL or search terms in the address bar. Start-page shortcuts open a local app, GitHub, MDN or DuckDuckGo. The external-link button opens the current page in your default browser.
- **Editor** — click a file in Review or Open file. A single click opens a preview tab; editing or pinning keeps it. `Ctrl+P` opens files permanently, `Ctrl+W` closes the active tab, `Ctrl+Tab` cycles tabs.
- **Settings** — open with `Alt+Shift+S`, the status-bar gear or the command palette: accent colour, feed density, reasoning visibility, timestamps, send key, notifications, session controls, chat export, shortcut reference and reset to defaults.
- **Command palette** — `Ctrl+K` searches files, chats, workbench tools, dock tabs, layout presets, settings and actions.

## Configuration

Server flags and environment variables:

| Flag | Env | Default |
|---|---|---|
| `--port <n>` | `PORT` | `4310` |
| `--workspace <dir>` | `SOLO_WORKSPACE` | `./workspace` |
| `--mock` | `SOLO_MOCK=1` | live mode |
| | `SOLO_RUNTIME_BIN` | bundled runtime binary |
| | `SOLO_STATIC_DIR` | `dist/web` |

Data and privacy:

- The HTTP server binds `127.0.0.1`, sends no CORS headers and rejects cross-site state-changing requests.
- Chats, drafts, checkpoints, memory and layout state stay on your machine under `<workspace>/.solo/` and in the desktop app's user data folder.
- Browser proxy sessions are scoped by a per-session token; workspace file endpoints refuse `.git`, `.solo` and `node_modules`.
- Closing the window stops the server, runtime and background helpers.

## Project structure

```
shared/                protocol, intelligence and infra contracts
server/                HTTP API, SSE, session runtime, file workspace, live/mock services
server/intelligence/   modes, permissions, approvals, tasks, checkpoints, memory, context
server/infra/          terminals (PTY), tasks, preview, search index, backups, browser proxy/probe
web/                   React 19 interface (Vite)
web/src/solo.css       graphite layout skin loaded last
src/main/              Electron main: window hardening, single instance, server lifecycle, native browser view
src/preload/           sandboxed contextBridge preload
scripts/               server bundle, release packaging, installer build, infra/static benches
installer/             Inno Setup output (generated by npm run installer:win, gitignored)
build/                 generated branding: icon, wizard images, branding report
workspace/             default project folder the agent works in (gitignored)
docs/                  README banner, real screenshots and architecture guide
```

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Vite dev server + live API server |
| `npm run build` | Typecheck and build the interface |
| `npm start` | Live server on `:4310` (serves the built UI) |
| `npm run mock` | Offline scripted service + built UI |
| `npm run typecheck` / `typecheck:server` | Strict TypeScript checks (web / server) |
| `npm run typecheck:electron` | Strict TypeScript check for Electron main/preload |
| `npm run build:desktop` | Electron shell + renderer + server bundle into `out/` |
| `npm run pack:win` | Package `release/win-unpacked/` and the runtime |
| `npm run installer:win` | Generate and compile the Inno Setup installer |
| `npm run dist:win` | `pack:win` + `installer:win` |
| `npm run smoke` | End-to-end smoke suite against a mock server |
| `npm run test:intel` | Offline intelligence engine suite |
| `npm run test:infra` | Workspace infrastructure suite |
| `npm run bench:static` / `bench:infra` | API and infrastructure benchmarks |
| `npm run verify` | Typechecks + intelligence selftest + smoke suite |

## Architecture

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the process model, module map, request and stream flow, browser proxy design, security model, on-disk data and build/release pipeline.

## Contributing

Pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) for setup, workflow, style and the PR checklist, and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) for community expectations. Open a [bug report](https://github.com/rushbytelabs/solo/issues/new/choose) or [feature request](https://github.com/rushbytelabs/solo/issues/new/choose) using the issue templates.

## Security

Report vulnerabilities privately through GitHub Security Advisories rather than public issues. See [SECURITY.md](SECURITY.md) for supported versions, scope and what to include.

## Support

- Documentation: this README and [SUPPORT.md](SUPPORT.md).
- Bugs and feature requests: [GitHub Issues](https://github.com/rushbytelabs/solo/issues).
- If SOLO helps you, you can buy the maintainer a coffee: [Buy Me a Coffee](https://buymeacoffee.com/rushbytelabs).

## License

MIT — see [LICENSE](LICENSE).
