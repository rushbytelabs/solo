# Architecture

SOLO is a local-first desktop and web workspace built around one HTTP service, one React interface and one owned agent runtime. Everything binds to loopback and runs on the user's machine.

## Process model

```
┌────────────────────────────── Electron main (Windows desktop) ─────────────────────────────┐
│  window hardening · single instance · native browser view · lifecycle of server/runtime    │
│                                                                                            │
│   ┌────────────────────┐   spawns/owns   ┌──────────────────────────────┐                  │
│   │   SOLO server      │ ◄──────────────► │  Agent runtime (loopback)    │                  │
│   │   node:http :4310  │   HTTP + SSE    │  sessions, tools, streaming  │                  │
│   └─────────┬──────────┘                 └──────────────────────────────┘                  │
│             │                                                                              │
│   ┌─────────▼──────────┐    REST/SSE     ┌──────────────────────────────┐                  │
│   │  Renderer (React)  │ ◄──────────────►│  Egress route sidecar        │                  │
│   │  Vite bundle       │                 │  outbound provider routing   │                  │
│   └────────────────────┘                 └──────────────────────────────┘                  │
└────────────────────────────────────────────────────────────────────────────────────────────┘
```

- **Electron main** (`src/main/`) creates a hardened window, enforces a single instance, supervises the local server and runtime, and hosts the native browser view where embedding is not possible.
- **Server** (`server/`) is a plain `node:http` service with an SSE event stream, a per-workspace service binding and the workspace infrastructure hub.
- **Renderer** (`web/`) is a React 19 + Vite single-page app. In development it runs on `:5173` and proxies `/api` to the server on `:4310`; in production the server serves the built bundle from `dist/web` (or `out/renderer` in the desktop app). `web/index.html` carries the pre-hydration app skeleton and a no-JavaScript fallback so the shell paints stable before the module graph loads.
- **Agent runtime** is spawned on a loopback port, health-probed, and respawned if it exits. No external service is required.
- **Egress sidecar** routes outbound requests when the provider path needs isolation; it is supervised the same way.

## Core modules

| Area | Location | Responsibility |
|---|---|---|
| Shared contracts | `shared/` | Protocol, room state, intelligence types, workspace infrastructure types |
| HTTP & static | `server/http.ts` | Routing, JSON/SSE, security headers, CSP, body limits, static assets, dev redirect |
| Session service | `server/live.ts`, `server/mock.ts`, `server/closed.ts` | Live runtime bridge, offline scripted service, closed-folder room |
| Intelligence | `server/intelligence/` | Modes, permissions, approvals, tasks, checkpoints, memory, context budget, provider adapters |
| Workspace infrastructure | `server/infra/` | PTY terminals, process/task manager, preview, search index, backups, file ops, browser probe and proxy |
| Filesystem | `server/files.ts`, `server/fsops.ts`, `server/workspace.ts` | Path-confined reads/writes, uploads/downloads, git status and diffs |
| Desktop shell | `src/main/`, `src/preload/` | Window hardening, server/runtime lifecycle, native browser view, secure IPC bridge |
| Interface | `web/src/` | App shell, chat, composer, editor, workbench tabs, dock, palette, settings, intelligence drawer |
| Tooling | `scripts/` | Server bundling, release packaging, Inno Setup generation, infra/static benches |

## Request and stream flow

1. The renderer opens `GET /api/state` for the initial snapshot and `GET /api/stream` for server-sent events.
2. Commands go to `POST /api/command` (`prompt`, `start`, `stop`, `interrupt`, `reset`). The service validates mode permissions and dispatches to the runtime or mock adapter.
3. Runtime deltas are translated into `ServerEvent` messages and broadcast to connected clients. Recording, checkpointing and task evidence are handled by the intelligence layer around the stream.
4. Static UI requests are served by the compiled server with strict cache and CSP headers. A standalone dev server redirects HTML requests to the live Vite origin when it is reachable.

## Browser architecture

- `POST /api/infra/browser/probe` checks whether a target page can be embedded directly (same-origin or frameable).
- Frameable pages load in an iframe. Pages that refuse framing go through a token-scoped reverse proxy (`server/infra/browser-proxy.ts`) inside a sandboxed frame. Cookies, redirects, asset URLs and history are rewritten within the session boundary.
- In the desktop build, `src/main/browser.ts` hosts pages in a native `WebContentsView` for sites that block embedding or require popups and OAuth flows.
- Browser state (tabs, recent visits, navigation stack) is kept in memory per session; recent visits persist locally.

## Layout and state model

- The interface uses a single right-side workbench panel with a launcher (Review, Browser, Terminal, Open file) plus an optional editor column and bottom dock.
- Pane sizes, visibility and the active tool live in one serialisable `LayoutState` stored per workspace (`solo.layout.ws.v3.<hash>`). A workspace with no saved layout starts from the clean default: chat only.
- Editor tabs are a small pure state machine (`web/src/lib/editorTabs.ts`) supporting preview vs pinned tabs, split panes and per-tab view modes.
- `web/src/solo.css` is the graphite layout skin, loaded after the base, shell and polish stylesheets.

## Security model

- The HTTP server binds `127.0.0.1`, sends no CORS headers, rejects cross-site state-changing requests and requires a loopback origin for mutations.
- Workspace filesystem endpoints confine paths to the active workspace root and refuse `.git`, `.solo` and `node_modules`.
- Browser proxy sessions are scoped by a per-request token; probe and proxy reject non-HTTP(S) schemes.
- Electron windows use context isolation, a sandboxed preload and no Node integration; external links open in the system browser.
- Chat content, file previews and model output are untrusted input; Markdown rendering sanitises links and code blocks.

## Data on disk

| Location | Content |
|---|---|
| `<workspace>/.solo/chats.json` | Conversations, drafts and metadata |
| `<workspace>/.solo/checkpoints/` | Pre-task file snapshots for rollback |
| `<workspace>/.solo/memory/` | Verified and proposed project memory |
| `<workspace>/.solo/runtime.log` | Runtime lifecycle log |
| App user data (desktop) | Interface preferences, local state and logs |
| `workspace/` | Default starter project (gitignored) |

## Build and release pipeline

| Stage | Command | Output |
|---|---|---|
| Typecheck | `npm run typecheck`, `typecheck:server`, `typecheck:electron` | Strict TypeScript checks across web, server and Electron |
| UI build | `npm run build` | `dist/web` for standalone serving |
| Desktop bundle | `npm run build:desktop` | `out/main`, `out/preload`, `out/renderer`, `out/server` |
| Windows package | `npm run pack:win` | `release/win-unpacked/` with runtime and starter workspace |
| Installer | `npm run installer:win` | Generated Inno Setup script (`installer/SOLO.iss`, gitignored) and `release/SOLO-Setup-<version>.exe` (Inno Setup 6) |
| Release audit | `npm run audit:release` | `release/release-audit.json` — file inventory, hashes, required payload and UI text checks |

Packaging never includes `node_modules`, source maps or tests. The Inno Setup script uses a stable AppId, branded icon and wizard images, and a factory-reset install that removes stale files before copying the new payload.

## Testing

| Suite | Command | Scope |
|---|---|---|
| Intelligence engine | `npm run test:intel` | Modes, permissions, approvals, checkpoints, memory, providers, tools (offline) |
| Workspace infrastructure | `npm run test:infra` | Terminals, tasks, search index, backups, file ops |
| Smoke | `npm run smoke` | End-to-end HTTP, SSE and workspace flows against a mock server |
| Benchmarks | `npm run bench:infra`, `npm run bench:static` | Infrastructure and API latency checks |
| Testing | `npm run test:intel`, `npm run test:infra`, `npm run smoke` | Offline engine, infrastructure and end-to-end mock suites |
