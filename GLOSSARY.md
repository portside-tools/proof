# proof

proof generates a 60-second Proof-of-Work and Review Packet by empirically running auto-detected repository gates and summarizing git change risk.

## Language

**Review Packet**:
The combined output containing the diff scope, empirical **Gate** execution results, and **Risk Radar** summary.
_Avoid_: Test report, CI dump

**Gate**:
A deterministic verification command auto-detected from the repository (such as `typecheck`, `lint`, `test`, `build`, `anchor`, `pgcheck`, or `envguard`) or declared in `.proof.json`.
_Avoid_: Hook, pipeline stage

**Risk Radar**:
The categorized summary of changed files and diff signals (SQL/migrations/RLS, env vars, dependencies, auth/security paths, and test-to-source ratio).
_Avoid_: Code smell scan, static audit

**Diff Scope**:
The resolved git comparison mode (`working-tree`, `staged`, or `branch` against a base ref) used to compute the **Risk Radar**.
_Avoid_: Change window, commit range
