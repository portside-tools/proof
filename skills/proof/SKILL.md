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
- Fix any failing **Gate** (`typecheck`, `lint`, `test`, `build`, `anchor`, `pgcheck`) before reporting completion.
- Include the compact `markdown` **Review Packet** table and any **Risk Radar** signals in your final response so the developer can review in 60 seconds.
