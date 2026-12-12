# Changelog

All notable changes to this project will be documented in this file.

## [0.4.0] - 2026-12-08

### Features

- add proof pr CLI and generate_pr_body MCP tool

## [0.3.0] - 2026-12-08

### Features

- **v0.3:** add timeout/concurrency flags, Bun detection, secret redaction, and ifChanged gate filters

### Bug Fixes

- guard Windows temp dir cleanup in proof.test.ts afterEach
- add rmSync retries on Windows after timeout process-tree cleanup

## [0.2.0] - 2026-12-08

### Features

- auto-detect envguard gate and add release workflow

### Bug Fixes

- harden proof gate execution, git diff safety, outPath confinement, and CI workflows
- restore clean UTF-8 encoding in README and package.json

## [0.1.0] - 2026-12-08

### Features

- add CLI, stdio MCP server, and proof agent skill
- add gate auto-detection, concurrent runner, and Review Packet formatter
- add git diff scope resolver and Risk Radar engine
