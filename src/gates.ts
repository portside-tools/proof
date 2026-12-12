import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { GateDefinition, GateResult, ProofConfigFile } from './types.js';

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_CONCURRENCY = 3;
const MAX_EXCERPT_LINES = 25;
const MAX_OUTPUT_CHARS = 64 * 1024;
const DEFAULT_NPM_TEST_PLACEHOLDER_RE =
  /^echo\s+["']Error:\s*no test specified["']\s*&&\s*exit\s+1$/i;

const IS_WIN = process.platform === 'win32';
const BARE_WIN_CMD_RUNNERS = new Set([
  'npm',
  'npx',
  'pnpm',
  'pnpx',
  'yarn',
  'yarnpkg',
  'bun',
  'bunx',
]);

export function clampPositiveMs(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  return fallback;
}

export function shouldUseWinCmdWrapper(command: string): boolean {
  if (!IS_WIN) return false;
  if (/\.(cmd|bat)$/i.test(command)) return true;
  if (/\.(exe|com)$/i.test(command)) return false;

  const hasSep = command.includes('/') || command.includes('\\');
  if (!hasSep && BARE_WIN_CMD_RUNNERS.has(command.toLowerCase())) {
    return true;
  }

  if (existsSync(`${command}.cmd`) || existsSync(`${command}.bat`)) {
    return true;
  }

  try {
    const out = execFileSync('where', [command], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const lines = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.some((l) => /\.(exe|com)$/i.test(l))) {
      return false;
    }
    return lines.some((l) => /\.(cmd|bat)$/i.test(l));
  } catch {
    return false;
  }
}

export function escapeCmdArg(arg: string): string {
  if (arg.length === 0) return '""';
  const needsQuotes = /[\s"]/.test(arg);
  if (!needsQuotes) {
    return arg.replace(/([%^|&<>()])/g, '^$1');
  }
  const escaped = arg.replace(/"/g, '\\"').replace(/%/g, '"^%"');
  return `"${escaped}"`;
}

export function appendRollingBuffer(current: string, chunk: string, maxChars = MAX_OUTPUT_CHARS): string {
  const next = current + chunk;
  if (next.length <= maxChars) return next;
  return next.slice(next.length - maxChars);
}

function readJsonSafe<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

function commandExistsOnPath(bin: string): boolean {
  try {
    execFileSync(IS_WIN ? 'where' : 'which', [bin], {
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

export function detectPackageManager(rootDir: string): string {
  if (
    existsSync(path.join(rootDir, 'bun.lock')) ||
    existsSync(path.join(rootDir, 'bun.lockb'))
  ) {
    return 'bun';
  }
  if (existsSync(path.join(rootDir, 'pnpm-lock.yaml'))) {
    return IS_WIN ? 'pnpm.cmd' : 'pnpm';
  }
  if (existsSync(path.join(rootDir, 'yarn.lock'))) {
    return IS_WIN ? 'yarn.cmd' : 'yarn';
  }
  return IS_WIN ? 'npm.cmd' : 'npm';
}

function resolveSiblingOrPathTool(
  rootDir: string,
  toolName: 'anchor' | 'pgcheck' | 'envguard',
): { command: string; argsPrefix: string[] } | null {
  const localJsEntry = path.join(
    rootDir,
    'node_modules',
    '@saksia',
    toolName,
    'dist',
    'index.js',
  );
  if (existsSync(localJsEntry)) {
    return { command: process.execPath, argsPrefix: [localJsEntry] };
  }

  const localBin = path.join(
    rootDir,
    'node_modules',
    '.bin',
    IS_WIN ? `${toolName}.cmd` : toolName,
  );
  if (existsSync(localBin)) {
    return { command: localBin, argsPrefix: [] };
  }

  const siblingDist = path.resolve(rootDir, '..', toolName, 'dist', 'index.js');
  if (existsSync(siblingDist)) {
    return { command: process.execPath, argsPrefix: [siblingDist] };
  }

  if (commandExistsOnPath(toolName)) {
    return { command: IS_WIN ? `${toolName}.cmd` : toolName, argsPrefix: [] };
  }

  return null;
}

function hasSqlFilesInDir(dirPath: string): boolean {
  if (!existsSync(dirPath)) return false;
  try {
    return readdirSync(dirPath).some((entry) => entry.toLowerCase().endsWith('.sql'));
  } catch {
    return false;
  }
}

function hasEnvFileInRoot(rootDir: string): boolean {
  try {
    return readdirSync(rootDir, { withFileTypes: true }).some(
      (entry) => entry.isFile() && entry.name.startsWith('.env'),
    );
  } catch {
    return false;
  }
}

export interface DiscoverGatesOptions {
  strict?: boolean;
}

function scriptInvokesTool(
  scripts: Record<string, string> | undefined,
  toolName: 'anchor' | 'pgcheck' | 'envguard',
): boolean {
  if (!scripts) return false;
  const re = new RegExp(`\\b${toolName}\\b`, 'i');
  for (const key of ['check', 'lint', 'test'] as const) {
    const body = scripts[key];
    if (typeof body === 'string' && re.test(body)) {
      return true;
    }
  }
  return false;
}

export function loadProofConfig(rootDir: string): ProofConfigFile {
  return readJsonSafe<ProofConfigFile>(path.join(rootDir, '.proof.json')) ?? {};
}

/**
 * Auto-detects verification Gates from the repository (package.json, Anchor, pgcheck,
 * envguard, Python pyproject.toml) and merges any custom gates declared in `.proof.json`.
 */
export function discoverGates(
  rootDir: string,
  options: DiscoverGatesOptions = {},
): GateDefinition[] {
  const gates: GateDefinition[] = [];
  const config = loadProofConfig(rootDir);
  const strictArgs = options.strict ? ['--strict'] : [];

  // 1. Node / package.json scripts
  const pkg = readJsonSafe<{ scripts?: Record<string, string> }>(
    path.join(rootDir, 'package.json'),
  );
  if (pkg?.scripts) {
    const pm = detectPackageManager(rootDir);
    const scripts = pkg.scripts;
    const hasTypecheck = typeof scripts.typecheck === 'string';
    const hasLint = typeof scripts.lint === 'string';

    if (hasTypecheck) {
      gates.push({
        id: 'typecheck',
        label: 'Typecheck',
        kind: 'typecheck',
        command: pm,
        args: ['run', 'typecheck'],
      });
    }
    if (hasLint) {
      gates.push({
        id: 'lint',
        label: 'Lint',
        kind: 'lint',
        command: pm,
        args: ['run', 'lint'],
      });
    }
    if (!hasTypecheck && !hasLint && typeof scripts.check === 'string') {
      gates.push({
        id: 'check',
        label: 'Check',
        kind: 'check',
        command: pm,
        args: ['run', 'check'],
      });
    }
    if (
      typeof scripts.test === 'string' &&
      !DEFAULT_NPM_TEST_PLACEHOLDER_RE.test(scripts.test.trim())
    ) {
      gates.push({
        id: 'test',
        label: 'Tests',
        kind: 'test',
        command: pm,
        args: ['test'],
        heavy: true,
      });
    }
    if (typeof scripts.build === 'string') {
      gates.push({
        id: 'build',
        label: 'Build',
        kind: 'build',
        command: pm,
        args: ['run', 'build'],
        heavy: true,
      });
    }
  }

  // 1b. Lockfile sync check (npm ci --dry-run when package-lock.json exists and packageManager is npm)
  if (pkg && existsSync(path.join(rootDir, 'package-lock.json'))) {
    const pm = detectPackageManager(rootDir);
    if (pm === 'npm' || pm === 'npm.cmd') {
      gates.push({
        id: 'lockfile',
        label: 'Lockfile Sync',
        kind: 'lockfile',
        command: pm,
        args: ['ci', '--dry-run', '--ignore-scripts'],
        optional: true,
        ifChanged: ['package.json', 'package-lock.json'],
      });
    }
  }

  // 2. Anchor drift check (when repo has Anchor governance files)
  const hasAnchorFiles =
    existsSync(path.join(rootDir, 'GLOSSARY.md')) ||
    existsSync(path.join(rootDir, '.anchor', 'invariants.md')) ||
    existsSync(path.join(rootDir, 'docs', 'adr'));
  if (hasAnchorFiles && !scriptInvokesTool(pkg?.scripts, 'anchor')) {
    const resolved = resolveSiblingOrPathTool(rootDir, 'anchor');
    gates.push({
      id: 'anchor',
      label: 'Anchor Drift',
      kind: 'anchor',
      command: resolved?.command ?? 'anchor',
      args: [...(resolved?.argsPrefix ?? []), 'check', '--dir', rootDir, ...strictArgs],
      optional: true,
    });
  }

  // 3. pgcheck migration & RLS verification (when repo has Supabase, Prisma, Drizzle, or SQL migrations)
  const hasSqlSource =
    existsSync(path.join(rootDir, 'supabase', 'migrations')) ||
    existsSync(path.join(rootDir, 'supabase', 'schema.sql')) ||
    existsSync(path.join(rootDir, 'prisma', 'migrations')) ||
    hasSqlFilesInDir(path.join(rootDir, 'drizzle')) ||
    hasSqlFilesInDir(path.join(rootDir, 'migrations')) ||
    hasSqlFilesInDir(path.join(rootDir, 'db', 'migrations'));
  if (hasSqlSource && !scriptInvokesTool(pkg?.scripts, 'pgcheck')) {
    const resolved = resolveSiblingOrPathTool(rootDir, 'pgcheck');
    gates.push({
      id: 'pgcheck',
      label: 'pgcheck Migrations & RLS',
      kind: 'pgcheck',
      command: resolved?.command ?? 'pgcheck',
      args: [...(resolved?.argsPrefix ?? []), 'verify', '--dir', rootDir, ...strictArgs],
      optional: true,
    });
  }

  // 4. envguard drift & leak verification (only when at least one .env* file exists in rootDir)
  if (hasEnvFileInRoot(rootDir) && !scriptInvokesTool(pkg?.scripts, 'envguard')) {
    const resolved = resolveSiblingOrPathTool(rootDir, 'envguard');
    gates.push({
      id: 'envguard',
      label: 'Envguard Drift',
      kind: 'envguard',
      command: resolved?.command ?? 'envguard',
      args: [...(resolved?.argsPrefix ?? []), 'check', '--dir', rootDir, ...strictArgs],
      optional: true,
    });
  }

  // 5. Python gates (pyproject.toml)
  if (existsSync(path.join(rootDir, 'pyproject.toml'))) {
    if (commandExistsOnPath('ruff')) {
      gates.push({
        id: 'ruff',
        label: 'Ruff Lint',
        kind: 'python',
        command: 'ruff',
        args: ['check', '.'],
        optional: true,
      });
    }
    if (commandExistsOnPath('pytest')) {
      gates.push({
        id: 'pytest',
        label: 'Pytest',
        kind: 'python',
        command: 'pytest',
        args: ['-q'],
        heavy: true,
        optional: true,
      });
    }
  }

  // 6. Custom gates from optional .proof.json (override built-in gates with same id)
  if (Array.isArray(config.gates)) {
    for (const custom of config.gates) {
      if (!custom.id || !custom.command) continue;
      const customGate: GateDefinition = {
        id: custom.id,
        label: custom.label ?? custom.id,
        kind: 'custom',
        command: custom.command,
        args: custom.args ?? [],
        heavy: custom.heavy,
        timeoutMs:
          typeof custom.timeoutMs === 'number' &&
          Number.isFinite(custom.timeoutMs) &&
          custom.timeoutMs > 0
            ? Math.floor(custom.timeoutMs)
            : undefined,
        ifChanged: Array.isArray(custom.ifChanged)
          ? custom.ifChanged.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
          : undefined,
      };
      const existingIndex = gates.findIndex((g) => g.id === custom.id);
      if (existingIndex >= 0) {
        gates[existingIndex] = customGate;
      } else {
        gates.push(customGate);
      }
    }
  }

  // Deduplicate by id (last definition wins while preserving first-seen position)
  const deduped: GateDefinition[] = [];
  const seenIds = new Map<string, number>();
  for (const gate of gates) {
    const existing = seenIds.get(gate.id);
    if (existing !== undefined) {
      deduped[existing] = gate;
    } else {
      seenIds.set(gate.id, deduped.length);
      deduped.push(gate);
    }
  }

  return deduped;
}

export function redactSecrets(text: string): string {
  return text
    .replace(/\b(postgres|postgresql|mysql|mongodb|redis):\/\/[^:\s]+:[^@\s]+@/gi, '$1://[REDACTED]@')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{20,}/g, 'Bearer [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED]')
    .replace(/\bsk_live_[A-Za-z0-9]+/g, '[REDACTED]')
    .replace(/\bsk_test_[A-Za-z0-9]+/g, '[REDACTED]')
    .replace(/\bghp_[A-Za-z0-9]{20,}/g, '[REDACTED]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[REDACTED]');
}

function normalizeMatchPath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\.\//, '');
}

function globPatternToRegExp(pattern: string): RegExp {
  const normalized = normalizeMatchPath(pattern.trim());
  const effective = normalized.endsWith('/') ? `${normalized}**` : normalized;
  let regexStr = '^';
  for (let i = 0; i < effective.length; i++) {
    const ch = effective[i]!;
    if (ch === '*') {
      if (effective[i + 1] === '*') {
        if (effective[i + 2] === '/') {
          regexStr += '(?:.*/)?';
          i += 2;
        } else {
          regexStr += '.*';
          i += 1;
        }
      } else {
        regexStr += '[^/]*';
      }
    } else if (ch === '?') {
      regexStr += '[^/]';
    } else if (ch === '/' && effective.slice(i) === '/**') {
      regexStr += '(?:/.*)?';
      i += 2;
    } else {
      regexStr += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  regexStr += '$';
  return new RegExp(regexStr);
}

/**
 * Checks whether any changed path matches at least one simple glob/prefix pattern.
 * Patterns without a slash (e.g. `*.sql`) match against both full paths and basenames.
 */
export function matchesIfChanged(changedPaths: string[], patterns: string[]): boolean {
  if (changedPaths.length === 0 || patterns.length === 0) return false;
  const compiled = patterns
    .map((p) => normalizeMatchPath(p.trim()))
    .filter(Boolean)
    .map((p) => ({
      matchBasename: !p.includes('/'),
      re: globPatternToRegExp(p),
    }));

  for (const rawPath of changedPaths) {
    const filePath = normalizeMatchPath(rawPath);
    const base = path.posix.basename(filePath);
    for (const { matchBasename, re } of compiled) {
      if (re.test(filePath) || (matchBasename && re.test(base))) {
        return true;
      }
    }
  }
  return false;
}

export function trimExcerpt(raw: string, maxLines = MAX_EXCERPT_LINES): string {
  const redacted = redactSecrets(raw);
  const lines = redacted
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  if (lines.length <= maxLines) {
    return lines.join('\n');
  }
  return `… (${lines.length - maxLines} earlier lines trimmed)\n${lines.slice(-maxLines).join('\n')}`;
}

export function runSingleGate(
  gate: GateDefinition,
  rootDir: string,
  defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<GateResult> {
  const start = Date.now();
  const fallbackTimeoutMs = clampPositiveMs(defaultTimeoutMs, DEFAULT_TIMEOUT_MS);
  const timeoutMs = clampPositiveMs(gate.timeoutMs, fallbackTimeoutMs);
  const commandLine = [path.basename(gate.command), ...gate.args].join(' ');

  return new Promise((resolve) => {
    const useCmdWrapper = shouldUseWinCmdWrapper(gate.command);
    const spawnCmd = useCmdWrapper ? 'cmd.exe' : gate.command;
    const spawnArgs = useCmdWrapper
      ? [
          '/d',
          '/s',
          '/c',
          `"${[escapeCmdArg(gate.command), ...gate.args.map(escapeCmdArg)].join(' ')}"`,
        ]
      : gate.args;

    let output = '';
    let settled = false;

    const child = spawn(spawnCmd, spawnArgs, {
      cwd: gate.cwd ?? rootDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: useCmdWrapper,
      detached: !IS_WIN,
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const finishTimeout = () => {
        resolve({
          id: gate.id,
          label: gate.label,
          kind: gate.kind,
          status: 'timeout',
          commandLine,
          exitCode: null,
          durationMs: Date.now() - start,
          summary: `Timed out after ${Math.round(timeoutMs / 1000)}s`,
          excerpt: trimExcerpt(output),
        });
      };

      if (IS_WIN && child.pid) {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        let done = false;
        const doneOnce = () => {
          if (done) return;
          done = true;
          finishTimeout();
        };
        killer.once('close', doneOnce);
        killer.once('error', () => {
          child.kill();
          doneOnce();
        });
      } else if (!IS_WIN && child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
        finishTimeout();
      } else {
        child.kill();
        finishTimeout();
      }
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      output = appendRollingBuffer(output, chunk.toString('utf8'));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      output = appendRollingBuffer(output, chunk.toString('utf8'));
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (gate.optional && err.code === 'ENOENT') {
        resolve({
          id: gate.id,
          label: gate.label,
          kind: gate.kind,
          status: 'skipped',
          commandLine,
          exitCode: null,
          durationMs: Date.now() - start,
          summary: `${gate.id} binary not available`,
        });
        return;
      }
      resolve({
        id: gate.id,
        label: gate.label,
        kind: gate.kind,
        status: 'failed',
        commandLine,
        exitCode: null,
        durationMs: Date.now() - start,
        summary: err.message,
      });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const durationMs = Date.now() - start;
      if (code === 0) {
        resolve({
          id: gate.id,
          label: gate.label,
          kind: gate.kind,
          status: 'passed',
          commandLine,
          exitCode: 0,
          durationMs,
        });
      } else {
        resolve({
          id: gate.id,
          label: gate.label,
          kind: gate.kind,
          status: 'failed',
          commandLine,
          exitCode: code,
          durationMs,
          excerpt: trimExcerpt(output),
        });
      }
    });
  });
}

/**
 * Runs a list of Gates concurrently with a bounded worker cap, preserving gate order.
 */
export async function runGatesConcurrently(
  gates: GateDefinition[],
  rootDir: string,
  options: { concurrency?: number; timeoutMs?: number } = {},
): Promise<GateResult[]> {
  const concurrency = Math.max(1, clampPositiveMs(options.concurrency, DEFAULT_CONCURRENCY));
  const timeoutMs = clampPositiveMs(options.timeoutMs, DEFAULT_TIMEOUT_MS);
  const results = new Array<GateResult>(gates.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (nextIndex < gates.length) {
      const idx = nextIndex++;
      const gate = gates[idx]!;
      results[idx] = await runSingleGate(gate, rootDir, timeoutMs);
    }
  }

  const workerCount = Math.min(concurrency, gates.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}
