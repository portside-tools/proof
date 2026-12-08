---
name: proof
description: Generate a 60-second empirical Proof-of-Work Review Packet (auto-detected verification Gates + Risk Radar) before handing work back to the developer.
---

# proof Workflow

Use `proof`'s MCP tools to replace hand-written "tests passed" claims with an empirical **Review Packet**.

## 1. Mid-Task Sanity Check (Instant, <1s)

- Call `inspect_diff_risk` when you want a quick **Risk Radar** of what you've touched so far (SQL/RLS files, env keys, dependency manifests, auth/security paths, test-to-source ratio) without running any commands.

## 2. Before Handing Work Back — Collect Proof

- Call `collect_proof` (use `fast: true` only during intermediate iterations; run full `fast: false` before final handoff).
- Tune execution when needed with `timeoutMs` / `concurrency` (or CLI `--timeout <ms>` / `--concurrency <n>`).
- Auto-detection supports npm, pnpm, yarn, and Bun (`bun.lock` / `bun.lockb`), plus optional `.proof.json` custom **Gates** with `ifChanged` glob/prefix filters.
- Failed **Gate** excerpts automatically redact common secrets (API keys, GitHub tokens, Bearer tokens, JWTs, and database URL credentials) before returning or writing output.
- Fix any failing **Gate** (`typecheck`, `lint`, `test`, `build`, `anchor`, `pgcheck`, `envguard`) before reporting completion.
- Include the compact `markdown` **Review Packet** table and any **Risk Radar** signals in your final response so the developer can review in 60 seconds.

## 3. Opening a PR — Generate PR Body

- Call `generate_pr_body` (or run `proof pr`) to build a ready-to-paste GitHub PR description combining the empirical **Gate** verification table, **Risk Radar**, and optional `.relay/state.json` summary, key decisions, and tasks.
