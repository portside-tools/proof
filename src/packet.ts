import path from 'node:path';
import {
  detectPackageManager,
  discoverGates,
  loadProofConfig,
  matchesIfChanged,
  redactSecrets,
  runGatesConcurrently,
} from './gates.js';
import { inspectDiffRisk } from './risk.js';
import type { CollectProofOptions, GateResult, ReviewPacket, RiskRadar } from './types.js';

export * from './types.js';
export { collectGitDiff } from './git.js';
export { buildRiskRadar, extractChangedEnvKeys, inspectDiffRisk } from './risk.js';
export {
  detectPackageManager,
  discoverGates,
  loadProofConfig,
  matchesIfChanged,
  redactSecrets,
  runGatesConcurrently,
  runSingleGate,
} from './gates.js';
export {
  generatePrBody,
  readRelaySummary,
  type GeneratePrBodyOptions,
  type PrBodyResult,
  type RelaySummary,
  type RelayTaskSummary,
} from './pr.js';

/**
 * Collects a full 60-second Review Packet: resolves Diff Scope + Risk Radar
 * and empirically executes all detected verification Gates concurrently.
 */
export async function collectProof(
  options: CollectProofOptions = {},
): Promise<ReviewPacket> {
  const start = Date.now();
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const config = loadProofConfig(rootDir);
  const fast = options.fast === true;

  const diff = inspectDiffRisk(rootDir, {
    staged: options.staged,
    baseRef: options.baseRef,
  });

  const allGates = discoverGates(rootDir);
  const onlySet = options.only && options.only.length > 0 ? new Set(options.only) : null;
  const skipSet = new Set([...(config.skip ?? []), ...(options.skip ?? [])]);

  const toRun = [];
  const skippedResults: GateResult[] = [];

  for (const gate of allGates) {
    if (onlySet && !onlySet.has(gate.id)) {
      continue;
    }
    if (skipSet.has(gate.id)) {
      skippedResults.push({
        id: gate.id,
        label: gate.label,
        kind: gate.kind,
        status: 'skipped',
        commandLine: [path.basename(gate.command), ...gate.args].join(' '),
        exitCode: null,
        durationMs: 0,
        summary: 'Skipped by filter',
      });
      continue;
    }
    if (fast && gate.heavy) {
      skippedResults.push({
        id: gate.id,
        label: gate.label,
        kind: gate.kind,
        status: 'skipped',
        commandLine: [path.basename(gate.command), ...gate.args].join(' '),
        exitCode: null,
        durationMs: 0,
        summary: 'Skipped in fast mode',
      });
      continue;
    }
    if (gate.ifChanged && gate.ifChanged.length > 0) {
      const changedPaths = diff.files.map((f) => f.path);
      if (!matchesIfChanged(changedPaths, gate.ifChanged)) {
        skippedResults.push({
          id: gate.id,
          label: gate.label,
          kind: gate.kind,
          status: 'skipped',
          commandLine: [path.basename(gate.command), ...gate.args].join(' '),
          exitCode: null,
          durationMs: 0,
          summary: 'Skipped (no matching changed files)',
        });
        continue;
      }
    }
    toRun.push(gate);
  }

  const positiveOrUndefined = (val: unknown): number | undefined =>
    typeof val === 'number' && Number.isFinite(val) && val > 0 ? Math.floor(val) : undefined;

  const executed = await runGatesConcurrently(toRun, rootDir, {
    concurrency: positiveOrUndefined(options.concurrency) ?? positiveOrUndefined(config.concurrency),
    timeoutMs: positiveOrUndefined(options.timeoutMs) ?? positiveOrUndefined(config.timeoutMs),
  });

  // Reassemble in original discovery order.
  const resultById = new Map<string, GateResult>();
  for (const r of [...executed, ...skippedResults]) {
    resultById.set(r.id, r);
  }
  const gates = allGates
    .map((g) => resultById.get(g.id))
    .filter((r): r is GateResult => r !== undefined);

  const passed = gates.filter((g) => g.status === 'passed').length;
  const failed = gates.filter((g) => g.status === 'failed').length;
  const skipped = gates.filter((g) => g.status === 'skipped').length;
  const timedOut = gates.filter((g) => g.status === 'timeout').length;

  return {
    ok: failed === 0 && timedOut === 0,
    rootDir,
    generatedAt: new Date().toISOString(),
    fast,
    diff,
    gates,
    summary: {
      passed,
      failed,
      skipped,
      timedOut,
      totalDurationMs: Date.now() - start,
    },
  };
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/** Formats a Risk Radar as concise Markdown. */
export function formatRiskMarkdown(diff: RiskRadar): string {
  const lines: string[] = [];
  const scopeLabel = diff.baseRef ? `${diff.scope} (base: ${diff.baseRef})` : diff.scope;
  lines.push(`### Risk Radar — \`${scopeLabel}\``);
  lines.push(
    `- **Diffstat:** ${diff.totalFiles} file(s), +${diff.additions} / -${diff.deletions} (${diff.sourceFiles} source, ${diff.testFiles} test${diff.testToSourceRatio !== null ? `, ratio ${diff.testToSourceRatio}` : ''})`,
  );

  if (diff.highlights.length > 0) {
    for (const h of diff.highlights) {
      lines.push(`- **Signal:** ${h}`);
    }
  } else if (diff.totalFiles === 0) {
    lines.push('- No changed files detected in this Diff Scope.');
  } else {
    lines.push('- No elevated risk buckets triggered.');
  }

  const bucketLabels: Array<[keyof RiskRadar['buckets'], string]> = [
    ['sql-rls', 'SQL / Migrations / RLS'],
    ['env-secrets', 'Env & Secrets'],
    ['dependencies', 'Dependencies'],
    ['auth-security', 'Auth / Security'],
  ];

  for (const [key, label] of bucketLabels) {
    const list = diff.buckets[key];
    if (list.length > 0) {
      lines.push(`- **${label}:** ${list.map((f) => `\`${f}\``).join(', ')}`);
    }
  }

  return lines.join('\n');
}

/** Formats a full Review Packet as a compact 60-second Markdown summary. */
export function formatPacketMarkdown(packet: ReviewPacket): string {
  const lines: string[] = [];
  const badge = packet.ok ? 'PASS' : 'FAIL';
  lines.push(
    `## Review Packet [${badge}] (${formatDuration(packet.summary.totalDurationMs)}${packet.fast ? ', fast' : ''})`,
  );
  lines.push('');

  if (packet.gates.length === 0) {
    lines.push('_No verification gates detected in this repository._');
  } else {
    lines.push('| Gate | Status | Duration | Notes |');
    lines.push('| --- | --- | --- | --- |');
    for (const g of packet.gates) {
      const icon =
        g.status === 'passed'
          ? 'PASS'
          : g.status === 'skipped'
            ? 'SKIP'
            : g.status === 'timeout'
              ? 'TIMEOUT'
              : 'FAIL';
      const note = g.summary ?? (g.exitCode !== null && g.exitCode !== 0 ? `exit ${g.exitCode}` : '');
      lines.push(`| ${g.label} (\`${g.id}\`) | **${icon}** | ${formatDuration(g.durationMs)} | ${note} |`);
    }
  }

  const failedGates = packet.gates.filter((g) => g.status === 'failed' || g.status === 'timeout');
  for (const g of failedGates) {
    lines.push('');
    lines.push(`#### Failure: ${g.label} (\`${g.commandLine}\`)`);
    if (g.excerpt) {
      lines.push('```text');
      lines.push(g.excerpt.replace(/```/g, '\\`\\`\\`'));
      lines.push('```');
    }
  }

  lines.push('');
  lines.push(formatRiskMarkdown(packet.diff));
  return lines.join('\n');
}
