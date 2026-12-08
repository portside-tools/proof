# Run Gates Empirically and Compose Micro-Tools Loosely

- **Status**: accepted

`proof` executes auto-detected verification gates (`package.json` scripts, `anchor`, `pgcheck`, and Python `pytest`/`ruff`) directly rather than trusting self-reported agent summaries, and runs independent gates concurrently with bounded workers and trimmed failure excerpts so the resulting Review Packet stays readable in 60 seconds. Integration with `@saksia/anchor` and `@saksia/pgcheck` is loose (auto-detected by repo files and invoked when installed, degrading gracefully to `skipped`) so `proof` stays tiny and dependency-free of sibling tools.
