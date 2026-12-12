<p align="center">
  <img src="assets/proof-pixel.svg" alt="proof" width="112" height="112" />
</p>

# proof — 60-Second Proof-of-Work & Review Packet for AI Coding Agents

[![TypeScript](https://img.shields.io/badge/TypeScript-7.0-3178C6?style=flat&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933?style=flat&logo=node.js&logoColor=white)](https://nodejs.org/)
[![MCP SDK](https://img.shields.io/badge/MCP-SDK_1.32-111111?style=flat&logo=modelcontextprotocol&logoColor=white)](https://modelcontextprotocol.io/)
[![Zod](https://img.shields.io/badge/Zod-4.6-3E67B1?style=flat&logo=zod&logoColor=white)](https://zod.dev/)
[![Vitest](https://img.shields.io/badge/Vitest-5.1-6E9F18?style=flat&logo=vitest&logoColor=white)](https://vitest.dev/)
[![GitHub Actions](https://img.shields.io/badge/CI-GitHub_Actions-2088FF?style=flat&logo=githubactions&logoColor=white)](https://github.com/portside-tools/proof/actions)
[![Agent-Agnostic](https://img.shields.io/badge/Agents-Antigravity_%7C_Claude_%7C_Cursor-6C47FF?style=flat)](https://modelcontextprotocol.io/)

An agent-agnostic **CLI, MCP server, and Skill bundle** that replaces hand-written "everything passed" claims with an empirical, 60-second **Review Packet**.

`proof` auto-detects your repository's verification **Gates** (`typecheck`, `lint`, `test`, `build`, `anchor`, `pgcheck`, `envguard`, Python `pytest`/`ruff`, plus optional `.proof.json`), executes them concurrently with bounded workers and trimmed failure excerpts, and pairs the results with a **Risk Radar** across your active git **Diff Scope**.

---

## Why It Exists

When reviewing AI-written changes across 1–2 active coding threads:
- Raw `git diff` is too noisy to tell in 60 seconds whether migrations, env vars, dependencies, or auth/RLS paths were touched.
- Agents sometimes forget to run one check or summarize results loosely without empirical exit codes.
- Running `typecheck`, `lint`, `test`, `anchor check`, and `pgcheck verify` one by one by hand slows every handoff.

`proof` runs all detected **Gates** empirically in one call and produces a compact Markdown/JSON **Review Packet** ready to paste into an agent reply or PR description.

---

## Core Design

- **Smart Diff Scope**: Automatically diffs your working tree vs `HEAD` when dirty; if clean, diffs your current branch against `main`/`develop` (or `HEAD~1`). Override anytime with `--staged` or `--base <ref>`.
- **Zero-Config Gate Auto-Detection (+ optional `.proof.json`)**:
  - **Node / Bun (`package.json`)**: `typecheck`, `lint`, `test` (heavy), `build` (heavy), or `check` (when `typecheck`/`lint` aren't split). Automatically detects `bun` (`bun.lock` / `bun.lockb`), `pnpm`, `yarn`, or `npm`.
  - **Anchor**: Runs `anchor check` when `GLOSSARY.md`, `docs/adr/`, or `.anchor/invariants.md` exists (degrades gracefully to `skipped` if not installed).
  - **pgcheck**: Runs `pgcheck verify` when `supabase/migrations/`, `supabase/schema.sql`, or `prisma/migrations/` exists (degrades gracefully if not installed).
  - **envguard**: Runs `envguard check` when `.env.example`, `.env`, or `.env.local` exists, or when `package.json` exists alongside `src/`, `app/`, or `lib/` (degrades gracefully if not installed).
  - **Python**: Detects `ruff` and `pytest` when `pyproject.toml` exists.
- **Concurrent Execution, Secret Redaction & Trimmed Excerpts**: Runs independent **Gates** concurrently (capped at 3 workers by default, configurable via `--concurrency` / `--timeout` or `.proof.json`), trims failure logs to the last 25 high-signal lines, and automatically redacts common secrets (Stripe keys, GitHub tokens, Bearer tokens, JWTs, and database URL credentials) from failed **Gate** excerpts.
- **High-Signal Risk Radar**: Categorizes changed files into:
  - **SQL / Migrations / RLS** (`*.sql`, `supabase/`, `prisma/`)
  - **Env & Secrets** (`.env*`, `env.ts`, plus added/changed `process.env.*` / `NEXT_PUBLIC_*` / `EXPO_PUBLIC_*` keys in the diff)
  - **Dependencies** (`package.json`, lockfiles, `pyproject.toml`)
  - **Auth / Security** (`auth`, `security`, `middleware`, `guard`, `policy`, `rls`, `session`, `jwt`, `token`)
  - **Test-to-Source Ratio** & diffstat (`+added / -removed`).

---

## MCP Tools (Agent-First Loop)

| Tool | When to Call | What It Returns |
|---|---|---|
| `inspect_diff_risk` | **Mid-task** (instant, <1s, zero command execution) | Active **Diff Scope** + **Risk Radar** (buckets, env keys, highlights, diffstat, Markdown) |
| `collect_proof` | **Before handing work back** (supports `fast`, `staged`, `baseRef`, `only`, `skip`, `timeoutMs`, `concurrency`, `outPath`) | Full empirical **Review Packet** (pass/fail **Gate** table, redacted & trimmed failure excerpts, **Risk Radar**, and ready-to-paste `markdown`) |
| `generate_pr_body` | **When opening a pull request** (supports `fast`, `staged`, `baseRef`, `only`, `skip`, `timeoutMs`, `concurrency`, `title`, `outPath`) | Ready-to-paste GitHub PR description combining empirical **Gate** results, **Risk Radar**, and optional `.relay/state.json` summary, key decisions, and tasks |

---

## CLI Usage

```bash
# Run all detected Gates and print a 60-second Markdown Review Packet
proof collect [--dir <path>] [--fast] [--staged] [--base <ref>] [--only a,b] [--skip a,b] [--timeout <ms>] [--concurrency <n>] [--out <file>] [--json]

# Instant (<1s) Risk Radar without running commands
proof risk [--dir <path>] [--staged] [--base <ref>] [--json]

# Generate a ready-to-paste GitHub PR description (auto-enriched with .relay/state.json if present)
proof pr [--dir <path>] [--fast] [--staged] [--base <ref>] [--only a,b] [--skip a,b] [--title <text>] [--timeout <ms>] [--concurrency <n>] [--out <file>] [--json]

# Start the MCP server over stdio
proof mcp
```

Example `proof collect` output:

```markdown
## Review Packet [PASS] (4.2s)

| Gate | Status | Duration | Notes |
| --- | --- | --- | --- |
| Typecheck (`typecheck`) | **PASS** | 1.8s | |
| Tests (`test`) | **PASS** | 2.1s | |
| Anchor Drift (`anchor`) | **PASS** | 320ms | |
| pgcheck Migrations & RLS (`pgcheck`) | **PASS** | 3.9s | |

### Risk Radar — `working-tree`
- **Diffstat:** 3 file(s), +64 / -8 (2 source, 1 test, ratio 0.5)
- **Signal:** 1 SQL/RLS file(s) changed — verify migrations & policies.
- **SQL / Migrations / RLS:** `supabase/migrations/202612080001_add_notes.sql`
```

---

## Optional `.proof.json`

Most repos need zero config. If a repo wants custom **Gates**, skips, or concurrency limits, add `.proof.json`:

```json
{
  "concurrency": 3,
  "timeoutMs": 120000,
  "skip": ["build"],
  "gates": [
    {
      "id": "e2e",
      "label": "Playwright E2E",
      "command": "npm",
      "args": ["run", "test:e2e"],
      "heavy": true,
      "ifChanged": ["src/**", "tests/**"]
    }
  ]
}
```

Use optional `ifChanged` (array of simple glob/prefix patterns such as `["supabase/**", "*.sql"]`) on custom **Gates** to skip them automatically (`Skipped (no matching changed files)`) when the active **Diff Scope** has no matching changed paths.

---

## Setup

### 1. Run via `npx` or Build Locally

```bash
npx @saksia/proof collect
```

Or from source:

```bash
npm install
npm run build
npm link
proof collect
```

### 2. Register MCP Server

Add `"proof"` to your MCP client config (e.g., `~/.gemini/config/mcp_config.json`, Claude Code, or Cursor):

```json
{
  "mcpServers": {
    "proof": {
      "command": "node",
      "args": ["/absolute/path/to/proof/dist/index.js"]
    }
  }
}
```

### 3. Make Review Packets Automatic

Add this snippet to your project's `AGENTS.md` / `CLAUDE.md` or global `GEMINI.md`:

```markdown
## proof

Before reporting a coding task complete:
1. Call proof's `collect_proof` MCP tool (use `fast: true` only mid-task; full run before handoff).
2. Fix any failing Gate and include the compact Review Packet summary in your final reply.
```

---

## Architecture

1. **Git Diff Resolver** (`src/git.ts`): Resolves smart **Diff Scope** (`working-tree`, `staged`, or `branch`) and collects `--name-status`, `--numstat`, untracked files, and unified patch text.
2. **Risk Radar Engine** (`src/risk.ts`): Categorizes changed files into risk buckets, extracts changed env keys from added lines, and calculates test-to-source ratios.
3. **Gate Discovery & Runner** (`src/gates.ts`): Auto-detects Node/Anchor/pgcheck/envguard/Python/**`.proof.json`** **Gates** and executes them concurrently with timeouts and trimmed excerpts.
4. **Packet & PR Assembler** (`src/packet.ts`, `src/pr.ts`): Combines **Gate** results, **Risk Radar**, and optional `.relay/state.json` context into structured JSON, 60-second Markdown, and GitHub PR descriptions.
5. **CLI & MCP Server** (`src/cli.ts`, `src/server.ts`, `src/index.ts`, `skills/proof/SKILL.md`): Exposes `collect_proof`, `inspect_diff_risk`, and `generate_pr_body` over stdio MCP and `proof collect` / `proof risk` / `proof pr` on the CLI.
