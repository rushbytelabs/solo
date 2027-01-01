# Contributing to SOLO

Thanks for your interest in improving SOLO. Contributions of every size are welcome - bug reports, documentation fixes, and focused pull requests.

## Ways to contribute
- Report bugs and request features through [Issues](https://github.com/rushbytelabs/solo/issues).
- Improve documentation or fix a bug with a pull request.
- Report security issues privately - see [SECURITY.md](SECURITY.md).

## Development setup

Requires Node.js (see `package.json` for engines) and npm.

```bash
npm install
```

| Script | Command |
| --- | --- |
| `npm run dev` | `concurrently -k -n server,web -c cyan,magenta "npm:dev:server" "npm:dev:web"` |
| `npm run dev:server` | `tsx watch server/index.ts` |
| `npm run dev:web` | `vite --config web/vite.config.ts` |
| `npm run mock` | `tsx server/index.ts --mock` |
| `npm run build` | `tsc -p web/tsconfig.json && vite build --config web/vite.config.ts` |
| `npm run start` | `tsx server/index.ts` |
| `npm run typecheck` | `tsc -p web/tsconfig.json` |
| `npm run typecheck:server` | `tsc -p server/tsconfig.json` |
| `npm run typecheck:electron` | `tsc --noEmit -p tsconfig.json` |
| `npm run build:server` | `node scripts/build-server.mjs` |
| `npm run build:desktop` | `npm run typecheck:electron && electron-vite build && npm run build:server` |
| `npm run desktop` | `electron .` |
| `npm run desktop:mock` | `electron . --mock` |
| `npm run pack:win` | `npm run build:desktop && electron-builder --win --x64 && node scripts/prepare-release.mjs` |
| `npm run installer:win` | `node scripts/make-installer.mjs` |
| `npm run dist:win` | `npm run pack:win && npm run installer:win` |
| `npm run smoke` | `tsx server/smoke.ts` |
| `npm run test:intel` | `tsx server/intelligence/selftest.ts` |
| `npm run test:infra` | `tsx scripts/test-infra.ts` |
| `npm run bench:infra` | `tsx scripts/bench-infra.ts` |
| `npm run bench:static` | `tsx scripts/bench-static.ts` |
| `npm run verify` | `npm run typecheck && npm run typecheck:server && npm run test:intel && npm run smoke` |

## Workflow
1. Fork the repository and create a branch from `main`: `git checkout -b feat/short-description`
2. Make one focused change.
3. Run the checks. Required for every change: `npm run typecheck`, `npm run typecheck:server` and `npm run test:intel`. Also run `npm run typecheck:electron` when Electron code changes and `npm run build` when the web UI changes. On Windows, `npm run smoke` exercises the full HTTP/SSE stack against a mock server.
4. Update documentation and add an entry under `[Unreleased]` in [CHANGELOG.md](CHANGELOG.md) when behavior changes.
5. Commit with clear conventional messages: `feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`.
6. Open a pull request describing what changed and how it was verified.

For the process model, module boundaries and release pipeline, read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Pull request checklist
- [ ] Tests pass locally (or the PR explains why they could not be run).
- [ ] New or changed behavior is covered by tests.
- [ ] README or other docs are updated when user-facing behavior changed.
- [ ] `CHANGELOG.md` has an `[Unreleased]` entry for user-visible changes.
- [ ] Screenshots are attached for UI changes.
- [ ] No secrets, credentials, or personal data in code, logs, or fixtures.

## Code style
- Follow the existing conventions in the codebase and the rules in `.editorconfig`.
- TypeScript strict mode is on for web, server and Electron targets; keep it clean.
- UI styling belongs in the stylesheet layers: `web/src/styles.css` (base), `shell.css` (layout), `polish.css` (polish) and `solo.css` (graphite skin, loaded last).
- Keep user-facing text free of internal model, provider and vendor names; describe capabilities instead.
- Keep changes small and reviewable; avoid unrelated refactors.
- Do not commit build output (`out/`, `release/`, `dist/`), local workspace data (`workspace/`, `.solo/`) or logs.

## Review process
A maintainer reviews every pull request for correctness, security, tests, and maintainability. Feedback is given constructively and respectfully - see [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## License
By contributing, you agree that your contributions are licensed under the same license as this project - see [LICENSE](LICENSE).
