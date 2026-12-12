# Changelog

All notable changes to this project will be documented in this file.

## [0.4.1] - 2026-12-12

### Features

- implement v0.4.1 issues (#4-#10) (#12)
- compact MCP responses and tighten gate auto-detection (#3)
- add test typechecking, Node 20/22 CI matrix, and anchor gate tests (#2)

### Bug Fixes

- apply 0.4.x fixes, backfill changelog, and use CHANGELOG.md in release workflow

## [0.4.0] - 2026-12-08

### Features

- **PR Body Generator (`proof pr` / `generate_pr_body`)**: Added `src/pr.ts` (`generatePrBody`, `readRelaySummary`) to assemble ready-to-paste GitHub PR descriptions combining empirical **Gate** verification results, **Risk Radar** analysis, and optional `.relay/state.json` handoff context (`Summary`, `Key Decisions`, `Blockers`, and checked/open `Tasks`).
  - **CLI**: Added `proof pr [--dir <path>] [--fast] [--staged] [--base <ref>] [--only a,b] [--skip a,b] [--title <text>] [--timeout <ms>] [--concurrency <n>] [--out <file>] [--json]` with `parsePrArgs`.
  - **MCP**: Added the `generate_pr_body` tool supporting `rootDir`, `fast`, `staged`, `baseRef`, `only`, `skip`, `timeoutMs`, `concurrency`, `title`, and `outPath` (confined inside `rootDir`).

### Bug Fixes

- **Windows `.cmd`/`.bat` Runner Detection (`src/gates.ts`)**: Added `shouldUseWinCmdWrapper` so bare Windows package manager commands (`npm`, `npx`, `pnpm`, `pnpx`, `yarn`, `yarnpkg`, `bun`, `bunx`) and `.cmd`/`.bat` shims resolved via `where` are executed safely via `cmd.exe`, while `.exe`/`.com` binaries run directly.
- **Numeric Option Clamping**: Added `clampPositiveMs` in `src/gates.ts` and `positiveOrUndefined` in `src/packet.ts` so non-positive or `NaN` `timeoutMs` / `concurrency` values in `.proof.json` or caller options safely fall back to defaults.
- **Git `baseRef` Existence Check & Symlink-Safe `outPath`**: Validated that explicit `baseRef` exists in `collectGitDiff` (`src/git.ts`) before diffing, and hardened `resolveSafeOutPath` (`src/server.ts`) with `realpathSync` ancestor probing to block symlink escapes outside `rootDir`.
- **`generate_pr_body` & `proof pr` Parity**: Exposed `timeoutMs` and `concurrency` on the `generate_pr_body` MCP tool schema and updated `proof pr` usage documentation.
- **Release workflow**: Updated `.github/workflows/release.yml` to extract release notes directly from `CHANGELOG.md`.

## [0.3.0] - 2026-12-08

### Features

- **Timeout & Concurrency Controls**: Added `--timeout <ms>` and `--concurrency <n>` CLI flags (`parsePositiveInt` validation), `timeoutMs` and `concurrency` inputs on the `collect_proof` MCP tool, and matching `.proof.json` / `CollectProofOptions` support.
- **Bun Package Manager Auto-Detection**: Extended `detectPackageManager` in `src/gates.ts` to detect `bun.lock` and `bun.lockb` and run scripts via `bun` before checking `pnpm`, `yarn`, or `npm`.
- **Automatic Secret Redaction**: Added `redactSecrets` in `src/gates.ts` and wired it into `trimExcerpt` so failed gate excerpts automatically mask database URL credentials (`postgres://`, `postgresql://`, `mysql://`, `mongodb://`, `redis://`), `Bearer` tokens, JWTs (`eyJ...`), Stripe keys (`sk_live_...`, `sk_test_...`), and GitHub tokens (`ghp_...`, `github_pat_...`).
- **Path-Scoped `ifChanged` Gate Filters**: Added `ifChanged` glob/prefix pattern support (`matchesIfChanged`) on `.proof.json` custom gates so gates are automatically marked `skipped` (`Skipped (no matching changed files)`) when no changed files in the active **Diff Scope** match.

### Bug Fixes

- **Windows Temp Directory Cleanup in Tests**: Added `rmSync` retry/guard logic in `test/proof.test.ts` `afterEach` to handle Windows file-lock contention after timeout process-tree cleanup.

## [0.2.0] - 2026-12-08

### Features

- **Auto-Detected `envguard` Gate**: Added `envguard check` auto-detection in `src/gates.ts` when `.env.example`, `.env`, or `.env.local` exists (or when `package.json` exists alongside `src/`, `app/`, or `lib/`), gracefully degrading to `skipped` when `envguard` is not installed.
- **Tag-Triggered Release Workflow**: Added `.github/workflows/release.yml` for automated npm publishing and GitHub Releases on `v*` tags.

### Bug Fixes

- **Git Diff Safety & Rename Normalization**: Added `validateBaseRef` to reject flag-like or control-character refs, `core.quotepath=false` for non-ASCII paths, `normalizeNumstatPath` for rename/brace notation (`{a => b}`), lockfile exclusions on patch generation, and binary/size guards (`256 KiB` limit) for untracked files in `src/git.ts`.
- **MCP `outPath` Confinement**: Added `resolveSafeOutPath` in `src/server.ts` to ensure `outPath` resolves strictly inside `rootDir`, and synced MCP server version dynamically from `package.json`.
- **Gate Execution Hardening**: Improved Windows command escaping (`escapeCmdArg`), process-tree timeout cleanup, and CI workflow checks.
- **Encoding & Docs**: Restored clean UTF-8 encoding in `README.md` and `package.json`, updated repository/CI badge URLs for `portside-tools`, and added the pixel-art logo asset (`assets/proof-pixel.svg`).

## [0.1.0] - 2026-12-08

### Features

- **Smart Diff Scope & Risk Radar (`src/git.ts`, `src/risk.ts`, `src/types.ts`)**: Implemented automatic diff scope resolution (`working-tree` vs. `HEAD` when dirty, `branch` vs. `main`/`develop`/`master` when clean, or explicit `--staged` / `--base <ref>`) and Risk Radar classification across `SQL / Migrations / RLS`, `Env & Secrets` (including changed `process.env.*` / `NEXT_PUBLIC_*` / `EXPO_PUBLIC_*` keys), `Dependencies`, `Auth / Security`, and test-to-source ratio.
- **Zero-Config Gate Auto-Detection & Concurrent Runner (`src/gates.ts`)**: Implemented auto-detection for Node (`typecheck`, `lint`, `test`, `build`, `check`), Anchor (`anchor check`), `pgcheck` (`pgcheck verify`), Python (`ruff`, `pytest`), and custom `.proof.json` gates, with concurrent worker execution (default 3), timeouts, and 25-line trimmed failure excerpts.
- **Review Packet Formatter (`src/packet.ts`)**: Combined **Gate** results and **Risk Radar** into structured JSON (`collectProof`, `inspectDiffRisk`) and 60-second Markdown (`formatPacketMarkdown`, `formatRiskMarkdown`).
- **CLI & Stdio MCP Server (`src/cli.ts`, `src/index.ts`, `src/server.ts`)**: Implemented `proof collect`, `proof risk`, and `proof mcp` CLI commands, plus `collect_proof` and `inspect_diff_risk` MCP tools over stdio.
- **Agent Skill, Tests, CI & Governance**: Added `skills/proof/SKILL.md`, Vitest suite (`test/proof.test.ts`), Anchor governance (`GLOSSARY.md`, `.anchor/invariants.md`, ADR `0001`), and `.github/workflows/ci.yml`.

[0.4.1]: https://github.com/portside-tools/proof/compare/v0.4.0...v0.4.1
