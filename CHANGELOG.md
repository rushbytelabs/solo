# Changelog

All notable changes to SOLO are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- `npm run audit:release` — package audit covering required payload, renderer asset references, seed cleanliness, hashes and a packaged-UI vendor-name scan.

### Changed
- Web shell ships a pre-hydration app skeleton, complete meta tags and a full no-JavaScript fallback with setup steps, feature notes, shortcuts and FAQ.
- Installer wizard-size thumbnails are generated from `build/icon.png` by a dependency-free Node script; the generated `installer/SOLO.iss` is no longer tracked.

## [1.0.0] - 2027-01-01

### Added
- **Chat agent with modes** — Chat, Plan, Build and Review with per-class permission rules (read, write, execute, git, destructive) and evidence-gated build completion.
- **Persistent chats** — multi-chat history per workspace, search, pin, rename, delete, draft recovery and session resume.
- **Clean first-run default** — fresh workspaces open to chat only; panel arrangement and editor tabs are stored per workspace afterwards.
- **Single right workbench** — launcher for Review, Browser, Terminal and Open file with keyboard shortcuts, tabs and a collapsible panel.
- **Review** — git-aware changed files with diff counts, status badges, filtering and expand/collapse.
- **Embedded browser** — address bar, history, recent visits and shortcuts; direct iframe for frameable sites, token-scoped reverse proxy for sites that refuse framing, native desktop view for the rest.
- **Multi-tab editor** — preview and pinned tabs, split panes, breadcrumbs, inline save with conflict detection, diff toggle and read-only fallback for binary or large files.
- **Terminal and bottom dock** — real PTY shells scoped to the workspace; Terminal, Problems, Output, Logs and Tasks panels.
- **Workspace tools** — file management, workspace-wide content search, detected tasks with live runs, project preview and path confinement.
- **Intelligence drawer** — task timeline, plan steps, evidence, approvals, checkpoints and rollback, project memory, context preview, attachments and usage totals.
- **Command palette and shortcuts** — fuzzy palette (`Ctrl+K`), quick open (`Ctrl+P`), layout presets and a full shortcut reference.
- **Settings** — appearance, feed density, reasoning visibility, timestamps, send key, notifications, session tools, export and reset.
- **Windows desktop app** — hardened Electron shell with single-instance handoff, owned local runtime and bundled starter workspace.
- **Inno Setup installer** — stable AppId, branded icon and wizard images, factory-reset install.
- Repository documentation baseline: animated README banner, real screenshots, architecture guide, license, contribution guide, code of conduct, security policy, support guide, changelog, issue and PR templates, Dependabot and CI workflow.

[Unreleased]: https://github.com/rushbytelabs/solo/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/rushbytelabs/solo/releases/tag/v1.0.0
