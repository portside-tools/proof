import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseCollectArgs, parseRiskArgs } from '../src/cli.js';
import {
  appendRollingBuffer,
  discoverGates,
  runSingleGate,
  trimExcerpt,
} from '../src/gates.js';
import { collectGitDiff, parseNumstat } from '../src/git.js';
import {
  buildRiskRadar,
  collectProof,
  extractChangedEnvKeys,
  formatPacketMarkdown,
  inspectDiffRisk,
} from '../src/packet.js';
import { resolveSafeOutPath } from '../src/server.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proof-test-'));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Risk Radar & env key extraction', () => {
  it('categorizes SQL/RLS, env, deps, auth/security, and test-to-source ratio', () => {
    const patch = [
      '+++ b/src/auth/session.ts',
      '+const url = process.env.SUPABASE_URL;',
      '+const pub = NEXT_PUBLIC_API_URL;',
      '+++ b/.env.example',
      '+STRIPE_SECRET_KEY=placeholder',
    ].join('\n');

    const radar = buildRiskRadar({
      scope: 'working-tree',
      patch,
      files: [
        { path: 'supabase/migrations/0001_init.sql', status: 'A', additions: 40, deletions: 0 },
        { path: '.env.example', status: 'M', additions: 1, deletions: 0 },
        { path: 'package.json', status: 'M', additions: 2, deletions: 1 },
        { path: 'src/auth/session.ts', status: 'M', additions: 10, deletions: 3 },
        { path: 'src/auth/__tests__/session.test.ts', status: 'A', additions: 25, deletions: 0 },
      ],
    });

    expect(radar.buckets['sql-rls']).toEqual(['supabase/migrations/0001_init.sql']);
    expect(radar.buckets['env-secrets']).toEqual(['.env.example']);
    expect(radar.buckets.dependencies).toEqual(['package.json']);
    expect(radar.buckets['auth-security']).toEqual([
      'src/auth/session.ts',
      'src/auth/__tests__/session.test.ts',
    ]);
    expect(radar.envKeysChanged).toEqual([
      'NEXT_PUBLIC_API_URL',
      'STRIPE_SECRET_KEY',
      'SUPABASE_URL',
    ]);
    expect(radar.sourceFiles).toBe(2);
    expect(radar.testFiles).toBe(1);
    expect(radar.testToSourceRatio).toBe(0.5);
    expect(radar.highlights.length).toBeGreaterThanOrEqual(4);
  });

  it('extracts env keys only from added diff lines', () => {
    const patch = [
      '+++ b/src/config.ts',
      '-const old = process.env.REMOVED_KEY;',
      '+const next = process.env.ADDED_KEY;',
    ].join('\n');
    expect(extractChangedEnvKeys(patch)).toEqual(['ADDED_KEY']);
  });

  it('inspects working-tree untracked files in a real git repo', () => {
    const dir = makeTempDir();
    initGitRepo(dir);
    writeFileSync(path.join(dir, 'README.md'), '# hello\n');
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });

    mkdirSync(path.join(dir, 'supabase', 'migrations'), { recursive: true });
    writeFileSync(
      path.join(dir, 'supabase', 'migrations', '0001_test.sql'),
      'CREATE TABLE public.items (id int);\n',
    );

    const radar = inspectDiffRisk(dir);
    expect(radar.scope).toBe('working-tree');
    expect(radar.buckets['sql-rls']).toEqual(['supabase/migrations/0001_test.sql']);
  });
});

describe('Gate auto-detection & Review Packet execution', () => {
  it('auto-detects package.json scripts, anchor, pgcheck, and custom .proof.json gates', () => {
    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'demo',
        scripts: {
          typecheck: 'tsc --noEmit',
          lint: 'eslint .',
          test: 'vitest run',
          build: 'tsc',
        },
      }),
    );
    writeFileSync(path.join(dir, 'GLOSSARY.md'), '# Demo\n');
    mkdirSync(path.join(dir, 'supabase'), { recursive: true });
    writeFileSync(path.join(dir, 'supabase', 'schema.sql'), 'SELECT 1;\n');
    writeFileSync(
      path.join(dir, '.proof.json'),
      JSON.stringify({
        gates: [{ id: 'custom-check', command: process.execPath, args: ['-e', 'process.exit(0)'] }],
      }),
    );

    const gates = discoverGates(dir);
    expect(gates.map((g) => g.id)).toEqual([
      'typecheck',
      'lint',
      'test',
      'build',
      'anchor',
      'pgcheck',
      'custom-check',
    ]);
  });

  it('auto-detects envguard when .env files or Node source directories exist', () => {
    const envDir = makeTempDir();
    writeFileSync(path.join(envDir, '.env.example'), 'API_URL=https://example.com\n');
    const envGates = discoverGates(envDir);
    expect(envGates.map((g) => g.id)).toEqual(['envguard']);
    expect(envGates[0]).toMatchObject({
      id: 'envguard',
      label: 'Envguard Drift',
      kind: 'envguard',
      optional: true,
    });
    expect(envGates[0]?.args.slice(-3)).toEqual(['check', '--dir', envDir]);

    const nodeSrcDir = makeTempDir();
    writeFileSync(path.join(nodeSrcDir, 'package.json'), JSON.stringify({ name: 'app' }));
    mkdirSync(path.join(nodeSrcDir, 'src'));
    const nodeGates = discoverGates(nodeSrcDir);
    expect(nodeGates.map((g) => g.id)).toEqual(['envguard']);
  });

  it('runs passing and failing custom gates and skips heavy gates in fast mode', async () => {
    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, '.proof.json'),
      JSON.stringify({
        gates: [
          {
            id: 'fast-ok',
            label: 'Fast OK',
            command: process.execPath,
            args: ['-e', 'process.exit(0)'],
            heavy: false,
          },
          {
            id: 'slow-skip',
            label: 'Slow Gate',
            command: process.execPath,
            args: ['-e', 'process.exit(0)'],
            heavy: true,
          },
          {
            id: 'fail-gate',
            label: 'Fail Gate',
            command: process.execPath,
            args: ['-e', 'console.error("boom error"); process.exit(1)'],
            heavy: false,
          },
        ],
      }),
    );

    const packet = await collectProof({ rootDir: dir, fast: true });
    expect(packet.ok).toBe(false);
    expect(packet.summary.passed).toBe(1);
    expect(packet.summary.skipped).toBe(1);
    expect(packet.summary.failed).toBe(1);

    const failGate = packet.gates.find((g) => g.id === 'fail-gate');
    expect(failGate?.excerpt).toContain('boom error');

    const md = formatPacketMarkdown(packet);
    expect(md).toContain('## Review Packet [FAIL]');
    expect(md).toContain('Fast OK (`fast-ok`)');
    expect(md).toContain('boom error');
  });

  it('trims long excerpts to the last N non-empty lines', () => {
    const raw = Array.from({ length: 40 }, (_, i) => `line-${i + 1}`).join('\n');
    const trimmed = trimExcerpt(raw, 5);
    expect(trimmed).toContain('35 earlier lines trimmed');
    expect(trimmed).toContain('line-36');
    expect(trimmed).toContain('line-40');
    expect(trimmed).not.toContain('line-1\n');
  });
});

describe('CLI argument parsing', () => {
  it('parses collect and risk flags cleanly', () => {
    expect(
      parseCollectArgs(['--dir', './app', '--fast', '--only', 'typecheck,anchor', '--out', 'packet.md']),
    ).toEqual({
      rootDir: './app',
      fast: true,
      staged: false,
      only: ['typecheck', 'anchor'],
      outPath: 'packet.md',
      json: false,
    });
    expect(parseRiskArgs(['--staged', '--json'])).toEqual({
      staged: true,
      json: true,
    });
  });
});

describe('Security & hardening regressions', () => {
  it('rejects git baseRef flag injection and control characters', () => {
    const dir = makeTempDir();
    initGitRepo(dir);
    writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });

    expect(() => collectGitDiff(dir, { baseRef: '--output=/tmp/pwn' })).toThrow(/Invalid git baseRef/);
    expect(() => collectGitDiff(dir, { baseRef: 'main --stat' })).toThrow(/Invalid git baseRef/);
    expect(() => collectGitDiff(dir, { baseRef: 'main\nHEAD' })).toThrow(/Invalid git baseRef/);
  });

  it('confines outPath strictly inside repository root', () => {
    const dir = makeTempDir();
    expect(resolveSafeOutPath(dir, 'reports/packet.md')).toBe(
      path.resolve(dir, 'reports', 'packet.md'),
    );
    expect(() => resolveSafeOutPath(dir, '../escape.md')).toThrow(/inside repository root/);
    expect(() => resolveSafeOutPath(dir, path.resolve(dir, '..', 'outside.md'))).toThrow(
      /inside repository root/,
    );
    expect(() => resolveSafeOutPath(dir, '.')).toThrow(/inside repository root/);
  });

  it('deduplicates gates by id when .proof.json overrides a built-in gate and ignores npm init placeholder', () => {
    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'demo',
        scripts: {
          typecheck: 'tsc --noEmit',
          test: 'echo "Error: no test specified" && exit 1',
        },
      }),
    );
    writeFileSync(
      path.join(dir, '.proof.json'),
      JSON.stringify({
        gates: [
          {
            id: 'typecheck',
            label: 'Custom Typecheck',
            command: process.execPath,
            args: ['-e', 'process.exit(0)'],
          },
        ],
      }),
    );

    const gates = discoverGates(dir);
    expect(gates.map((g) => g.id)).toEqual(['typecheck']);
    expect(gates[0]?.label).toBe('Custom Typecheck');
    expect(gates[0]?.kind).toBe('custom');
  });

  it('caps rolling output buffer and kills runaway gates cleanly on timeout', async () => {
    const big = appendRollingBuffer('a'.repeat(50_000), 'b'.repeat(30_000), 65_536);
    expect(big.length).toBe(65_536);
    expect(big.endsWith('b'.repeat(30_000))).toBe(true);

    const dir = makeTempDir();
    const res = await runSingleGate(
      {
        id: 'hang',
        label: 'Hang Gate',
        kind: 'custom',
        command: process.execPath,
        args: ['-e', 'setTimeout(() => {}, 30000)'],
        timeoutMs: 150,
      },
      dir,
    );
    expect(res.status).toBe('timeout');
    expect(res.exitCode).toBeNull();
  });

  it('normalizes renamed paths in git numstat output', () => {
    const numstat = [
      '5\t2\tsrc/{old.ts => new.ts}',
      '1\t0\t{legacy => modern}/index.ts',
      '3\t1\t{src => }/root.ts',
      '2\t2\told-name.ts => new-name.ts',
    ].join('\n');

    const map = parseNumstat(numstat);
    expect(map.get('src/new.ts')).toEqual({ additions: 5, deletions: 2 });
    expect(map.get('modern/index.ts')).toEqual({ additions: 1, deletions: 0 });
    expect(map.get('root.ts')).toEqual({ additions: 3, deletions: 1 });
    expect(map.get('new-name.ts')).toEqual({ additions: 2, deletions: 2 });
  });

  it('escapes triple backticks in failure excerpts when formatting Markdown', () => {
    const md = formatPacketMarkdown({
      ok: false,
      rootDir: '/repo',
      generatedAt: '2026-12-08T00:00:00.000Z',
      fast: false,
      diff: {
        scope: 'working-tree',
        totalFiles: 0,
        additions: 0,
        deletions: 0,
        sourceFiles: 0,
        testFiles: 0,
        testToSourceRatio: null,
        buckets: { 'sql-rls': [], 'env-secrets': [], dependencies: [], 'auth-security': [] },
        envKeysChanged: [],
        highlights: [],
        files: [],
      },
      gates: [
        {
          id: 'test',
          label: 'Tests',
          kind: 'test',
          status: 'failed',
          commandLine: 'npm test',
          exitCode: 1,
          durationMs: 50,
          excerpt: 'Error:\n```js\nboom()\n```',
        },
      ],
      summary: { passed: 0, failed: 1, skipped: 0, timedOut: 0, totalDurationMs: 50 },
    });
    expect(md).toContain('\\`\\`\\`js');
    expect(md).not.toContain('```js');
  });
});
