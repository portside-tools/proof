import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  collectProof,
  formatRiskMarkdown,
  loadPacketFromFile,
  readCachedPacket,
} from './packet.js';
import type { CollectProofOptions, GateResult, ReviewPacket } from './types.js';

export interface RelayTaskSummary {
  id?: string;
  title: string;
  status: string;
  ref?: string;
}

export interface RelaySummary {
  summary: string | null;
  decisions: string[];
  blockers: string[];
  doneTasks: RelayTaskSummary[];
  openTasks: RelayTaskSummary[];
}

export interface GeneratePrBodyOptions extends CollectProofOptions {
  title?: string;
  fromPath?: string;
}

export interface PrBodyResult {
  ok: boolean;
  packet: ReviewPacket;
  hasRelay: boolean;
  markdown: string;
}

function toCleanStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Best-effort reader for `.relay/state.json` in `rootDir`.
 * Returns `null` if the file is absent, unreadable, or invalid JSON.
 */
export function readRelaySummary(rootDir: string): RelaySummary | null {
  try {
    const statePath = path.join(path.resolve(rootDir), '.relay', 'state.json');
    if (!existsSync(statePath)) return null;

    const raw = readFileSync(statePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }

    const state = parsed as Record<string, unknown>;
    const current =
      state.current && typeof state.current === 'object' && !Array.isArray(state.current)
        ? (state.current as Record<string, unknown>)
        : null;

    const summary =
      current && typeof current.summary === 'string' && current.summary.trim().length > 0
        ? current.summary.trim()
        : null;
    const decisions = current ? toCleanStringArray(current.decisions) : [];
    const blockers = current ? toCleanStringArray(current.blockers) : [];

    const doneTasks: RelayTaskSummary[] = [];
    const openTasks: RelayTaskSummary[] = [];

    if (Array.isArray(state.tasks)) {
      for (const item of state.tasks) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const rec = item as Record<string, unknown>;
        const title = typeof rec.title === 'string' ? rec.title.trim() : '';
        if (!title) continue;
        const status = typeof rec.status === 'string' ? rec.status.trim() : 'open';
        const task: RelayTaskSummary = {
          id: typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : undefined,
          title,
          status,
          ref: typeof rec.ref === 'string' && rec.ref.trim() ? rec.ref.trim() : undefined,
        };
        if (status === 'done') {
          doneTasks.push(task);
        } else {
          openTasks.push(task);
        }
      }
    }

    return {
      summary,
      decisions,
      blockers,
      doneTasks,
      openTasks,
    };
  } catch {
    return null;
  }
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatGateSection(gates: GateResult[]): string[] {
  const lines: string[] = [];
  if (gates.length === 0) {
    lines.push('_No verification gates detected in this repository._');
    return lines;
  }

  lines.push('| Gate | Status | Duration | Notes |');
  lines.push('| --- | --- | --- | --- |');
  for (const g of gates) {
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

  const failedGates = gates.filter((g) => g.status === 'failed' || g.status === 'timeout');
  for (const g of failedGates) {
    lines.push('');
    lines.push(`#### Failure: ${g.label} (\`${g.commandLine}\`)`);
    if (g.excerpt) {
      lines.push('```text');
      lines.push(g.excerpt.replace(/```/g, '\\`\\`\\`'));
      lines.push('```');
    }
  }

  return lines;
}

/**
 * Generates a ready-to-paste GitHub PR description Markdown backed by
 * empirical verification Gates, Risk Radar, and optional `.relay/state.json` context.
 */
export async function generatePrBody(
  options: GeneratePrBodyOptions = {},
): Promise<PrBodyResult> {
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  let packet: ReviewPacket;
  if (options.fromPath) {
    const absFrom = path.isAbsolute(options.fromPath)
      ? options.fromPath
      : path.resolve(rootDir, options.fromPath);
    packet = loadPacketFromFile(absFrom);
  } else {
    packet =
      readCachedPacket(rootDir, options) ??
      (await collectProof({ ...options, rootDir }));
  }
  const relay = readRelaySummary(rootDir);

  const lines: string[] = [];

  if (options.title && options.title.trim().length > 0) {
    lines.push(`# ${options.title.trim()}`);
    lines.push('');
  }

  const diff = packet.diff;
  const scopeLabel = diff.baseRef ? `${diff.scope} (base: ${diff.baseRef})` : diff.scope;

  lines.push('## Summary');
  lines.push('');
  if (relay?.summary) {
    lines.push(relay.summary);
  } else if (diff.totalFiles === 0) {
    lines.push(`No changed files detected in \`${scopeLabel}\` Diff Scope.`);
  } else {
    lines.push(
      `Changes across ${diff.totalFiles} file(s) (+${diff.additions} / -${diff.deletions}) in \`${scopeLabel}\` Diff Scope.`,
    );
  }

  lines.push('');
  lines.push('## Verification');
  lines.push('');
  lines.push(...formatGateSection(packet.gates));

  lines.push('');
  const riskLines = formatRiskMarkdown(diff).split('\n');
  if (riskLines.length > 0 && riskLines[0].startsWith('### Risk Radar')) {
    riskLines[0] = riskLines[0].replace(/^### /, '## ');
    lines.push(riskLines[0], '', ...riskLines.slice(1));
  } else {
    lines.push('## Risk Radar', '', ...riskLines);
  }

  if (relay && relay.decisions.length > 0) {
    lines.push('');
    lines.push('## Key Decisions');
    lines.push('');
    for (const decision of relay.decisions) {
      lines.push(`- ${decision}`);
    }
  }

  if (relay && relay.blockers.length > 0) {
    lines.push('');
    lines.push('## Blockers');
    lines.push('');
    for (const blocker of relay.blockers) {
      lines.push(`- ${blocker}`);
    }
  }

  if (relay && (relay.doneTasks.length > 0 || relay.openTasks.length > 0)) {
    lines.push('');
    lines.push('## Tasks');
    lines.push('');
    for (const task of relay.doneTasks) {
      const refSuffix = task.ref ? ` (${task.ref})` : '';
      lines.push(`- [x] ${task.title}${refSuffix}`);
    }
    for (const task of relay.openTasks) {
      const statusSuffix = task.status !== 'open' ? ` _(${task.status})_` : '';
      const refSuffix = task.ref ? ` (${task.ref})` : '';
      lines.push(`- [ ] ${task.title}${statusSuffix}${refSuffix}`);
    }
  }

  return {
    ok: packet.ok,
    packet,
    hasRelay: relay !== null,
    markdown: lines.join('\n'),
  };
}
