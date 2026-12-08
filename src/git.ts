import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { ChangedFile, DiffScopeMode } from './types.js';

export interface GitDiffSnapshot {
  scope: DiffScopeMode;
  baseRef?: string;
  files: ChangedFile[];
  patch: string;
}

function runGit(rootDir: string, args: string[]): string | null {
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

function refExists(rootDir: string, ref: string): boolean {
  return runGit(rootDir, ['rev-parse', '--verify', '--quiet', ref]) !== null;
}

function parseNameStatus(output: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length < 2) continue;
    const status = parts[0] ?? 'M';
    // For renames (R100\told\tnew), take the destination path.
    const filePath = (parts.length >= 3 ? parts[2] : parts[1])!.replace(/\\/g, '/');
    map.set(filePath, status);
  }
  return map;
}

function parseNumstat(output: string): Map<string, { additions: number; deletions: number }> {
  const map = new Map<string, { additions: number; deletions: number }>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const additions = parts[0] === '-' ? 0 : Number.parseInt(parts[0] ?? '0', 10) || 0;
    const deletions = parts[1] === '-' ? 0 : Number.parseInt(parts[1] ?? '0', 10) || 0;
    const filePath = parts.slice(2).join('\t').replace(/\\/g, '/');
    map.set(filePath, { additions, deletions });
  }
  return map;
}

function countLinesSafe(filePath: string): number {
  try {
    const content = readFileSync(filePath, 'utf8');
    if (!content) return 0;
    return content.split(/\r?\n/).length;
  } catch {
    return 0;
  }
}

function resolveDefaultBaseRef(rootDir: string): string | undefined {
  const currentBranch = runGit(rootDir, ['rev-parse', '--abbrev-ref', 'HEAD'])?.trim();
  for (const candidate of ['main', 'develop', 'master']) {
    if (candidate !== currentBranch && refExists(rootDir, candidate)) {
      return candidate;
    }
  }
  if (refExists(rootDir, 'HEAD~1')) {
    return 'HEAD~1';
  }
  return undefined;
}

/**
 * Resolves the active Diff Scope and collects changed files + unified patch.
 * Smart default: working-tree vs HEAD if dirty; otherwise branch diff vs main/develop/HEAD~1.
 */
export function collectGitDiff(
  rootDir: string,
  options: { staged?: boolean; baseRef?: string } = {},
): GitDiffSnapshot {
  const inGitRepo = runGit(rootDir, ['rev-parse', '--is-inside-work-tree'])?.trim() === 'true';
  if (!inGitRepo) {
    return { scope: 'working-tree', files: [], patch: '' };
  }

  const hasHead = refExists(rootDir, 'HEAD');
  let scope: DiffScopeMode = 'working-tree';
  let baseRef: string | undefined;

  if (options.staged) {
    scope = 'staged';
  } else if (options.baseRef) {
    scope = 'branch';
    baseRef = options.baseRef;
  } else {
    const porcelain = runGit(rootDir, ['status', '--porcelain']) ?? '';
    if (porcelain.trim().length > 0 || !hasHead) {
      scope = 'working-tree';
    } else {
      baseRef = resolveDefaultBaseRef(rootDir);
      scope = baseRef ? 'branch' : 'working-tree';
    }
  }

  let diffArgs: string[];
  if (scope === 'staged') {
    diffArgs = ['diff', '--cached'];
  } else if (scope === 'branch' && baseRef) {
    diffArgs = ['diff', `${baseRef}...HEAD`];
  } else {
    diffArgs = hasHead ? ['diff', 'HEAD'] : ['diff'];
  }

  const nameStatusOut = runGit(rootDir, [...diffArgs, '--name-status']) ?? '';
  const numstatOut = runGit(rootDir, [...diffArgs, '--numstat']) ?? '';
  let patch = runGit(rootDir, [...diffArgs, '--unified=0']) ?? '';

  const statusMap = parseNameStatus(nameStatusOut);
  const numstatMap = parseNumstat(numstatOut);

  const files: ChangedFile[] = [];
  const seen = new Set<string>();

  for (const [filePath, status] of statusMap.entries()) {
    const counts = numstatMap.get(filePath) ?? { additions: 0, deletions: 0 };
    files.push({
      path: filePath,
      status,
      additions: counts.additions,
      deletions: counts.deletions,
    });
    seen.add(filePath);
  }

  // Include untracked files in working-tree scope so brand-new files appear in Risk Radar.
  if (scope === 'working-tree') {
    const untrackedOut = runGit(rootDir, ['ls-files', '--others', '--exclude-standard']) ?? '';
    for (const rawLine of untrackedOut.split(/\r?\n/)) {
      const rel = rawLine.trim().replace(/\\/g, '/');
      if (!rel || seen.has(rel)) continue;
      const abs = path.join(rootDir, rel);
      const additions = existsSync(abs) ? countLinesSafe(abs) : 0;
      files.push({ path: rel, status: '??', additions, deletions: 0 });
      seen.add(rel);
      if (existsSync(abs) && additions <= 400) {
        try {
          const text = readFileSync(abs, 'utf8');
          const synthetic = text
            .split(/\r?\n/)
            .map((line) => `+${line}`)
            .join('\n');
          patch += `\n+++ b/${rel}\n${synthetic}\n`;
        } catch {
          // Ignore binary/unreadable files
        }
      }
    }
  }

  files.sort((a, b) => a.path.localeCompare(b.path));
  return { scope, baseRef, files, patch };
}
