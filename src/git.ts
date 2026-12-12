import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { ChangedFile, DiffScopeMode } from './types.js';

const MAX_UNTRACKED_BYTES = 256 * 1024;
const LOCKFILE_EXCLUDES = [
  ':(exclude)package-lock.json',
  ':(exclude)pnpm-lock.yaml',
  ':(exclude)yarn.lock',
];

export function validateBaseRef(ref: string): void {
  if (!ref || ref.startsWith('-') || /[\s\x00-\x1f\x7f]/.test(ref)) {
    throw new Error(`Invalid git baseRef: "${ref}"`);
  }
}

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

export function normalizeNumstatPath(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, '/');
  if (normalized.includes('{') && normalized.includes(' => ')) {
    const replaced = normalized
      .replace(/\{[^{}]* => ([^{}]*)\}/g, '$1')
      .replace(/\/+/g, '/')
      .replace(/^\//, '');
    return replaced;
  }
  if (normalized.includes(' => ')) {
    const idx = normalized.lastIndexOf(' => ');
    return normalized.slice(idx + 4);
  }
  return normalized;
}

export function parseNumstat(output: string): Map<string, { additions: number; deletions: number }> {
  const map = new Map<string, { additions: number; deletions: number }>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const additions = parts[0] === '-' ? 0 : Number.parseInt(parts[0] ?? '0', 10) || 0;
    const deletions = parts[1] === '-' ? 0 : Number.parseInt(parts[1] ?? '0', 10) || 0;
    const filePath = normalizeNumstatPath(parts.slice(2).join('\t'));
    map.set(filePath, { additions, deletions });
  }
  return map;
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
  } else if (options.baseRef !== undefined) {
    validateBaseRef(options.baseRef);
    if (!refExists(rootDir, options.baseRef)) {
      throw new Error(`Git baseRef does not exist: "${options.baseRef}"`);
    }
    scope = 'branch';
    baseRef = options.baseRef;
  } else {
    const porcelain = runGit(rootDir, ['-c', 'core.quotepath=false', 'status', '--porcelain']) ?? '';
    if (porcelain.trim().length > 0 || !hasHead) {
      scope = 'working-tree';
    } else {
      baseRef = resolveDefaultBaseRef(rootDir);
      scope = baseRef ? 'branch' : 'working-tree';
    }
  }

  let diffArgs: string[];
  if (scope === 'staged') {
    diffArgs = ['-c', 'core.quotepath=false', 'diff', '--cached'];
  } else if (scope === 'branch' && baseRef) {
    diffArgs = ['-c', 'core.quotepath=false', 'diff', `${baseRef}...HEAD`];
  } else {
    diffArgs = hasHead
      ? ['-c', 'core.quotepath=false', 'diff', 'HEAD']
      : ['-c', 'core.quotepath=false', 'diff'];
  }

  const nameStatusOut = runGit(rootDir, [...diffArgs, '--name-status', '--']) ?? '';
  const numstatOut = runGit(rootDir, [...diffArgs, '--numstat', '--']) ?? '';
  let patch =
    runGit(rootDir, [...diffArgs, '--unified=0', '--', '.', ...LOCKFILE_EXCLUDES]) ?? '';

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
    const untrackedOut =
      runGit(rootDir, ['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard']) ??
      '';
    for (const rawLine of untrackedOut.split(/\r?\n/)) {
      const rel = rawLine.trim().replace(/\\/g, '/');
      if (!rel || seen.has(rel)) continue;
      const abs = path.join(rootDir, rel);
      let additions = 0;
      let text: string | null = null;
      if (existsSync(abs)) {
        try {
          const st = statSync(abs);
          if (st.isFile() && st.size <= MAX_UNTRACKED_BYTES) {
            const buf = readFileSync(abs);
            if (buf.length <= MAX_UNTRACKED_BYTES && !buf.includes(0)) {
              text = buf.toString('utf8');
              additions = text ? text.split(/\r?\n/).length : 0;
            }
          }
        } catch {
          // Ignore unreadable files
        }
      }
      files.push({ path: rel, status: '??', additions, deletions: 0 });
      seen.add(rel);
      if (text !== null && additions <= 400) {
        const synthetic = text
          .split(/\r?\n/)
          .map((line) => `+${line}`)
          .join('\n');
        patch += `\n+++ b/${rel}\n${synthetic}\n`;
      }
    }
  }

  files.sort((a, b) => a.path.localeCompare(b.path));
  return { scope, baseRef, files, patch };
}
