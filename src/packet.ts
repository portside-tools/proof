import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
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
  type DiscoverGatesOptions,
} from './gates.js';
export {
  generatePrBody,
  readRelaySummary,
  type GeneratePrBodyOptions,
  type PrBodyResult,
  type RelaySummary,
  type RelayTaskSummary,
} from './pr.js';

const PACKET_CACHE_TTL_MS = 5 * 60 * 1000;

interface CachedPacketEnvelope {
  cachedAt: number;
  head: string;
  dirtyHash: string;
  optionsKey: string;
  packet: ReviewPacket;
}

function runGitQuiet(rootDir: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 10 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

function getGitFingerprint(rootDir: string): { head: string; dirtyHash: string } | null {
  const inRepo = runGitQuiet(rootDir, ['rev-parse', '--is-inside-work-tree'])?.trim() === 'true';
  if (!inRepo) return null;

  const head = runGitQuiet(rootDir, ['rev-parse', '--verify', '--quiet', 'HEAD'])?.trim() ?? 'NO_HEAD';
  const status =
    runGitQuiet(rootDir, ['-c', 'core.quotepath=false', 'status', '--porcelain', '--', '.', ':(exclude).proof']) ??
    '';
  const diff =
    head === 'NO_HEAD'
      ? runGitQuiet(rootDir, ['diff', '--', '.', ':(exclude).proof']) ?? ''
      : runGitQuiet(rootDir, ['diff', 'HEAD', '--', '.', ':(exclude).proof']) ?? '';

  const dirtyHash = createHash('sha256').update(status).update('\0').update(diff).digest('hex');
  return { head, dirtyHash };
}

function buildCacheOptionsKey(options: CollectProofOptions): string {
  return JSON.stringify({
    fast: options.fast === true,
    staged: options.staged === true,
    baseRef: options.baseRef ?? '',
    strict: options.strict === true,
    only: options.only ? [...options.only].sort() : [],
    skip: options.skip ? [...options.skip].sort() : [],
  });
}

function getTempCachePath(rootDir: string): string {
  const repoHash = createHash('sha256').update(path.resolve(rootDir)).digest('hex').slice(0, 16);
  return path.join(os.tmpdir(), 'saksia-proof-cache', `${repoHash}.json`);
}

function isReviewPacketLike(value: unknown): value is ReviewPacket {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.ok === 'boolean' &&
    typeof rec.rootDir === 'string' &&
    typeof rec.generatedAt === 'string' &&
    typeof rec.fast === 'boolean' &&
    Boolean(rec.diff && typeof rec.diff === 'object') &&
    Array.isArray(rec.gates) &&
    Boolean(rec.summary && typeof rec.summary === 'object')
  );
}

export function loadPacketFromFile(filePath: string): ReviewPacket {
  if (!existsSync(filePath)) {
    throw new Error(`Review packet file not found: ${filePath}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to parse review packet JSON at ${filePath}: ${reason}`);
  }
  if (!isReviewPacketLike(parsed)) {
    throw new Error(`Invalid ReviewPacket structure in ${filePath}`);
  }
  return parsed;
}

export function readCachedPacket(
  rootDir: string,
  options: CollectProofOptions = {},
): ReviewPacket | null {
  const resolvedRoot = path.resolve(rootDir);
  const fp = getGitFingerprint(resolvedRoot);
  if (!fp) return null;

  const expectedKey = buildCacheOptionsKey(options);
  const candidates = [
    path.join(resolvedRoot, '.proof', 'last-packet.json'),
    getTempCachePath(resolvedRoot),
  ];

  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as Partial<CachedPacketEnvelope>;
      if (
        typeof parsed.cachedAt === 'number' &&
        Date.now() - parsed.cachedAt <= PACKET_CACHE_TTL_MS &&
        parsed.head === fp.head &&
        parsed.dirtyHash === fp.dirtyHash &&
        parsed.optionsKey === expectedKey &&
        isReviewPacketLike(parsed.packet)
      ) {
        return parsed.packet;
      }
    } catch {
      // Ignore corrupt or unreadable cache files
    }
  }
  return null;
}

function writeCachedPacket(
  rootDir: string,
  options: CollectProofOptions,
  packet: ReviewPacket,
): void {
  try {
    const fp = getGitFingerprint(rootDir);
    if (!fp) return;
    const envelope: CachedPacketEnvelope = {
      cachedAt: Date.now(),
      head: fp.head,
      dirtyHash: fp.dirtyHash,
      optionsKey: buildCacheOptionsKey(options),
      packet,
    };
    const cachePath = getTempCachePath(rootDir);
    mkdirSync(path.dirname(cachePath), { recursive: true });
    writeFileSync(cachePath, JSON.stringify(envelope), 'utf8');
  } catch {
    // Best-effort cache write
  }
}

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

  const allGates = discoverGates(rootDir, { strict: options.strict });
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

  const packet: ReviewPacket = {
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

  writeCachedPacket(rootDir, options, packet);
  return packet;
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
