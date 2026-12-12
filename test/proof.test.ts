import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseCollectArgs, parsePrArgs, parseRiskArgs } from '../src/cli.js';
import {
  appendRollingBuffer,
  clampPositiveMs,
  detectPackageManager,
  discoverGates,
  matchesIfChanged,
  redactSecrets,
  runSingleGate,
  shouldUseWinCmdWrapper,
  trimExcerpt,
} from '../src/gates.js';
import { collectGitDiff, parseNumstat } from '../src/git.js';
import {
  buildRiskRadar,
  collectProof,
  extractChangedEnvKeys,
  formatPacketMarkdown,
  generatePrBody,
  inspectDiffRisk,
  readRelaySummary,
} from '../src/packet.js';
import { assertRootExists, resolveSafeOutPath } from '../src/server.js';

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
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Ignore transient Windows CWD handle locks on temp directories
      }
    }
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

  it('auto-detects envguard only when .env* files exist in rootDir', () => {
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
    expect(nodeGates.map((g) => g.id)).toEqual([]);
  });

  it('auto-detects pgcheck for drizzle/*.sql, migrations/*.sql, and db/migrations/*.sql', () => {
    const drizzleDir = makeTempDir();
    mkdirSync(path.join(drizzleDir, 'drizzle'), { recursive: true });
    writeFileSync(path.join(drizzleDir, 'drizzle', '0000_init.sql'), 'CREATE TABLE t (id int);\n');
    expect(discoverGates(drizzleDir).map((g) => g.id)).toEqual(['pgcheck']);

    const migDir = makeTempDir();
    mkdirSync(path.join(migDir, 'migrations'), { recursive: true });
    writeFileSync(path.join(migDir, 'migrations', '001.sql'), 'CREATE TABLE t (id int);\n');
    expect(discoverGates(migDir).map((g) => g.id)).toEqual(['pgcheck']);

    const dbMigDir = makeTempDir();
    mkdirSync(path.join(dbMigDir, 'db', 'migrations'), { recursive: true });
    writeFileSync(path.join(dbMigDir, 'db', 'migrations', '001.sql'), 'CREATE TABLE t (id int);\n');
    expect(discoverGates(dbMigDir).map((g) => g.id)).toEqual(['pgcheck']);
  });

  it('auto-detects anchor when GLOSSARY.md or .anchor/invariants.md exists and skips gracefully if missing', async () => {
    const glossaryDir = makeTempDir();
    writeFileSync(path.join(glossaryDir, 'GLOSSARY.md'), '# Glossary\n');
    const glossaryGates = discoverGates(glossaryDir);
    expect(glossaryGates.map((g) => g.id)).toEqual(['anchor']);
    expect(glossaryGates[0]).toMatchObject({
      id: 'anchor',
      label: 'Anchor Drift',
      kind: 'anchor',
      optional: true,
    });
    expect(glossaryGates[0]?.args.slice(-3)).toEqual(['check', '--dir', glossaryDir]);

    const missingResult = await runSingleGate(
      {
        id: 'anchor',
        label: 'Anchor Drift',
        kind: 'anchor',
        command: 'nonexistent-anchor-binary-for-test',
        args: ['check'],
        optional: true,
      },
      glossaryDir,
      5000,
    );
    expect(missingResult.status).toBe('skipped');

    const invariantsDir = makeTempDir();
    mkdirSync(path.join(invariantsDir, '.anchor'), { recursive: true });
    writeFileSync(path.join(invariantsDir, '.anchor', 'invariants.md'), '# Invariants\n');
    const localAnchorEntry = path.join(
      invariantsDir,
      'node_modules',
      '@saksia',
      'anchor',
      'dist',
      'index.js',
    );
    mkdirSync(path.dirname(localAnchorEntry), { recursive: true });
    writeFileSync(localAnchorEntry, 'process.exit(0);\n');

    const invariantsGates = discoverGates(invariantsDir);
    expect(invariantsGates.map((g) => g.id)).toEqual(['anchor']);
    expect(invariantsGates[0]).toMatchObject({
      id: 'anchor',
      label: 'Anchor Drift',
      kind: 'anchor',
      command: process.execPath,
      args: [localAnchorEntry, 'check', '--dir', invariantsDir],
      optional: true,
    });

    const installedResult = await runSingleGate(invariantsGates[0]!, invariantsDir, 5000);
    expect(installedResult.status).toBe('passed');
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
      strict: false,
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

describe('v0.3 features: redaction, ifChanged, Bun detection, CLI timeout/concurrency', () => {
  it('redacts common secrets in failed gate excerpts via trimExcerpt and redactSecrets', () => {
    const fakeJwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
    const raw = [
      'Stripe: sk_live_1234567890abcdef and sk_test_abcdef1234567890',
      'GitHub: ghp_1234567890abcdefghij123456 and github_pat_11ABCDEF_0123456789abcdef',
      'Header: Authorization: Bearer eyJhbGciOiJIUzI1NiJ9_supersecret_token_12345',
      `JWT: ${fakeJwt}`,
      'DB: postgres://admin:s3cr3tPass@db.example.com:5432/prod',
      'Redis: redis://default:myredispass@cache.internal:6379/0',
    ].join('\n');

    const redacted = trimExcerpt(raw);
    expect(redacted).not.toContain('sk_live_1234567890abcdef');
    expect(redacted).not.toContain('sk_test_abcdef1234567890');
    expect(redacted).not.toContain('ghp_1234567890abcdefghij123456');
    expect(redacted).not.toContain('github_pat_11ABCDEF_0123456789abcdef');
    expect(redacted).not.toContain('supersecret_token_12345');
    expect(redacted).not.toContain(fakeJwt);
    expect(redacted).not.toContain('s3cr3tPass');
    expect(redacted).not.toContain('myredispass');
    expect(redacted).toContain('[REDACTED]');
    expect(redacted).toContain('postgres://[REDACTED]@db.example.com:5432/prod');
    expect(redacted).toContain('redis://[REDACTED]@cache.internal:6379/0');
    expect(redactSecrets('clean log line')).toBe('clean log line');
  });

  it('skips custom gates with ifChanged when no changed file matches and runs when matched', async () => {
    const dir = makeTempDir();
    initGitRepo(dir);
    writeFileSync(path.join(dir, 'README.md'), '# init\n');
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });

    writeFileSync(
      path.join(dir, '.proof.json'),
      JSON.stringify({
        gates: [
          {
            id: 'sql-only',
            label: 'SQL Only Gate',
            command: process.execPath,
            args: ['-e', 'process.exit(0)'],
            ifChanged: ['supabase/**', '*.sql'],
          },
          {
            id: 'docs-only',
            label: 'Docs Only Gate',
            command: process.execPath,
            args: ['-e', 'process.exit(0)'],
            ifChanged: ['docs/**'],
          },
        ],
      }),
    );

    // Only touch a README change -> neither sql-only nor docs-only matches
    writeFileSync(path.join(dir, 'README.md'), '# updated\n');
    const skippedPacket = await collectProof({ rootDir: dir });
    const sqlSkipped = skippedPacket.gates.find((g) => g.id === 'sql-only');
    const docsSkipped = skippedPacket.gates.find((g) => g.id === 'docs-only');
    expect(sqlSkipped?.status).toBe('skipped');
    expect(sqlSkipped?.summary).toBe('Skipped (no matching changed files)');
    expect(docsSkipped?.status).toBe('skipped');
    expect(docsSkipped?.summary).toBe('Skipped (no matching changed files)');

    // Now add a matching SQL file under supabase/migrations
    mkdirSync(path.join(dir, 'supabase', 'migrations'), { recursive: true });
    writeFileSync(
      path.join(dir, 'supabase', 'migrations', '0001_init.sql'),
      'SELECT 1;\n',
    );
    const matchedPacket = await collectProof({ rootDir: dir, only: ['sql-only', 'docs-only'] });
    const sqlRan = matchedPacket.gates.find((g) => g.id === 'sql-only');
    const docsStillSkipped = matchedPacket.gates.find((g) => g.id === 'docs-only');
    expect(sqlRan?.status).toBe('passed');
    expect(docsStillSkipped?.status).toBe('skipped');

    expect(matchesIfChanged(['nested/dir/schema.sql'], ['*.sql'])).toBe(true);
    expect(matchesIfChanged(['src/app.ts'], ['*.sql'])).toBe(false);
  });

  it('detects bun package manager when bun.lock or bun.lockb exists', () => {
    const bunLockDir = makeTempDir();
    writeFileSync(path.join(bunLockDir, 'bun.lock'), '');
    writeFileSync(
      path.join(bunLockDir, 'package.json'),
      JSON.stringify({ name: 'bun-app', scripts: { typecheck: 'tsc --noEmit', test: 'bun test' } }),
    );
    expect(detectPackageManager(bunLockDir)).toBe('bun');
    const gates = discoverGates(bunLockDir);
    expect(gates.find((g) => g.id === 'typecheck')?.command).toBe('bun');
    expect(gates.find((g) => g.id === 'test')?.command).toBe('bun');

    const bunLockbDir = makeTempDir();
    writeFileSync(path.join(bunLockbDir, 'bun.lockb'), '');
    expect(detectPackageManager(bunLockbDir)).toBe('bun');
  });

  it('parses --timeout and --concurrency CLI flags and rejects invalid values', () => {
    expect(
      parseCollectArgs(['--timeout', '45000', '--concurrency', '6', '--fast']),
    ).toEqual({
      fast: true,
      staged: false,
      strict: false,
      timeoutMs: 45000,
      concurrency: 6,
      json: false,
    });

    expect(() => parseCollectArgs(['--timeout', '0'])).toThrow(/Invalid positive integer/);
    expect(() => parseCollectArgs(['--timeout', 'abc'])).toThrow(/Invalid positive integer/);
    expect(() => parseCollectArgs(['--concurrency', '-2'])).toThrow(/Invalid positive integer/);
  });
});

describe('proof pr & generatePrBody with optional .relay/state.json', () => {
  it('generates a PR body without .relay/state.json using Diff Scope summary fallback', async () => {
    const dir = makeTempDir();
    initGitRepo(dir);
    writeFileSync(path.join(dir, 'README.md'), '# init\n');
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });

    writeFileSync(
      path.join(dir, '.proof.json'),
      JSON.stringify({
        gates: [
          {
            id: 'quick-pass',
            label: 'Quick Pass',
            command: process.execPath,
            args: ['-e', 'process.exit(0)'],
          },
        ],
      }),
    );
    writeFileSync(path.join(dir, 'README.md'), '# updated\n');

    expect(readRelaySummary(dir)).toBeNull();

    const result = await generatePrBody({ rootDir: dir });
    expect(result.ok).toBe(true);
    expect(result.hasRelay).toBe(false);
    expect(result.markdown).toContain('## Summary');
    expect(result.markdown).toContain('Diff Scope.');
    expect(result.markdown).toContain('## Verification');
    expect(result.markdown).toContain('Quick Pass (`quick-pass`)');
    expect(result.markdown).toContain('## Risk Radar');
    expect(result.markdown).not.toContain('## Key Decisions');
    expect(result.markdown).not.toContain('## Tasks');
  });

  it('enriches PR body with .relay/state.json summary, decisions, and tasks when present', async () => {
    const dir = makeTempDir();
    initGitRepo(dir);
    writeFileSync(path.join(dir, 'README.md'), '# init\n');
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });

    writeFileSync(
      path.join(dir, '.proof.json'),
      JSON.stringify({
        gates: [
          {
            id: 'unit',
            label: 'Unit Tests',
            command: process.execPath,
            args: ['-e', 'process.exit(0)'],
          },
        ],
      }),
    );

    mkdirSync(path.join(dir, '.relay'), { recursive: true });
    writeFileSync(
      path.join(dir, '.relay', 'state.json'),
      JSON.stringify({
        version: 1,
        updatedAt: '2026-12-08T10:00:00.000Z',
        current: {
          summary: 'Implemented empirical PR body generator with optional relay enrichment.',
          nextSteps: ['Open PR'],
          blockers: [],
          decisions: ['Keep relay integration best-effort with zero hard dependency.'],
          savedAt: '2026-12-08T10:00:00.000Z',
        },
        tasks: [
          {
            id: 't1',
            title: 'Create src/pr.ts',
            status: 'done',
            updatedAt: '2026-12-08T10:00:00.000Z',
          },
          {
            id: 't2',
            title: 'Follow up on docs',
            status: 'in_progress',
            updatedAt: '2026-12-08T10:00:00.000Z',
          },
          {
            id: 't3',
            title: 'Add follow-up benchmark',
            status: 'open',
            updatedAt: '2026-12-08T10:00:00.000Z',
          },
        ],
        history: [],
      }),
    );

    const result = await generatePrBody({ rootDir: dir, title: 'feat: add proof pr' });
    expect(result.ok).toBe(true);
    expect(result.hasRelay).toBe(true);
    expect(result.markdown).toContain('# feat: add proof pr');
    expect(result.markdown).toContain(
      'Implemented empirical PR body generator with optional relay enrichment.',
    );
    expect(result.markdown).toContain('## Key Decisions');
    expect(result.markdown).toContain(
      '- Keep relay integration best-effort with zero hard dependency.',
    );
    expect(result.markdown).toContain('## Tasks');
    expect(result.markdown).toContain('- [x] Create src/pr.ts');
    expect(result.markdown).toContain('- [ ] Follow up on docs _(in_progress)_');
    expect(result.markdown).toContain('- [ ] Add follow-up benchmark');
  });

  it('parses proof pr CLI flags cleanly', () => {
    expect(
      parsePrArgs([
        '--dir',
        './repo',
        '--fast',
        '--staged',
        '--base',
        'main',
        '--only',
        'typecheck,test',
        '--skip',
        'build',
        '--out',
        'pr.md',
        '--json',
      ]),
    ).toEqual({
      rootDir: './repo',
      fast: true,
      staged: true,
      strict: false,
      baseRef: 'main',
      only: ['typecheck', 'test'],
      skip: ['build'],
      outPath: 'pr.md',
      json: true,
    });

    expect(() => parsePrArgs(['--unknown-flag'])).toThrow(/Unknown flag for pr/);
  });

  it('parses --title, --timeout, and --concurrency for proof pr', () => {
    expect(
      parsePrArgs(['--title', 'feat: release', '--timeout', '5000', '--concurrency', '2']),
    ).toEqual({
      fast: false,
      staged: false,
      strict: false,
      json: false,
      title: 'feat: release',
      timeoutMs: 5000,
      concurrency: 2,
    });
  });
});

describe('v0.4.x bug fixes', () => {
  it('throws when explicit baseRef does not exist in git repo', () => {
    const dir = makeTempDir();
    initGitRepo(dir);
    writeFileSync(path.join(dir, 'README.md'), 'hello\n');
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });

    expect(() => collectGitDiff(dir, { baseRef: 'nonexistent-branch-ref' })).toThrow(
      /Git baseRef does not exist/,
    );
  });

  it('clamps non-positive timeoutMs values and detects Windows cmd runners', () => {
    expect(clampPositiveMs(0, 120_000)).toBe(120_000);
    expect(clampPositiveMs(-50, 120_000)).toBe(120_000);
    expect(clampPositiveMs(Number.NaN, 120_000)).toBe(120_000);
    expect(clampPositiveMs(5000.8, 120_000)).toBe(5000);

    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, '.proof.json'),
      JSON.stringify({
        gates: [{ id: 'custom', command: 'npm', args: ['--version'], timeoutMs: 0 }],
      }),
    );
    const gates = discoverGates(dir);
    const custom = gates.find((g) => g.id === 'custom');
    expect(custom?.timeoutMs).toBeUndefined();

    if (process.platform === 'win32') {
      expect(shouldUseWinCmdWrapper('npm')).toBe(true);
      expect(shouldUseWinCmdWrapper('npx')).toBe(true);
      expect(shouldUseWinCmdWrapper('pnpm')).toBe(true);
      expect(shouldUseWinCmdWrapper('yarn')).toBe(true);
      expect(shouldUseWinCmdWrapper('bun')).toBe(true);
    }
  });

  it('rejects outPath escaping rootDir via directory symlink', () => {
    const root = makeTempDir();
    const outside = makeTempDir();
    const linkPath = path.join(root, 'escape-link');
    symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir');

    expect(() => resolveSafeOutPath(root, 'escape-link/out.md')).toThrow(
      /outPath must resolve inside repository root/,
    );
    expect(() => resolveSafeOutPath(root, 'escape-link/nested/out.md')).toThrow(
      /outPath must resolve inside repository root/,
    );
    expect(resolveSafeOutPath(root, 'reports/out.md')).toBe(
      path.join(path.resolve(root), 'reports', 'out.md'),
    );
  });
});

describe('v0.4.1 issues (#4-#10)', () => {
  it('skips auto-detected anchor/pgcheck/envguard gates when check/lint/test scripts invoke them (#4)', () => {
    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'dedup-scripts',
        scripts: {
          check: 'anchor check && tsc --noEmit',
          lint: 'eslint . && envguard check',
          test: 'vitest run && pgcheck verify',
        },
      }),
    );
    writeFileSync(path.join(dir, 'GLOSSARY.md'), '# Glossary\n');
    mkdirSync(path.join(dir, 'supabase', 'migrations'), { recursive: true });
    writeFileSync(path.join(dir, 'supabase', 'migrations', '001.sql'), 'select 1;\n');
    writeFileSync(path.join(dir, '.env'), 'FOO=bar\n');

    const gates = discoverGates(dir);
    expect(gates.map((g) => g.id)).not.toContain('anchor');
    expect(gates.map((g) => g.id)).not.toContain('pgcheck');
    expect(gates.map((g) => g.id)).not.toContain('envguard');
  });

  it('forwards --strict to anchor, pgcheck, and envguard gates and parses --strict CLI flag (#6)', () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, 'GLOSSARY.md'), '# Glossary\n');
    mkdirSync(path.join(dir, 'supabase', 'migrations'), { recursive: true });
    writeFileSync(path.join(dir, 'supabase', 'migrations', '001.sql'), 'select 1;\n');
    writeFileSync(path.join(dir, '.env'), 'FOO=bar\n');

    const gates = discoverGates(dir, { strict: true });
    expect(gates.find((g) => g.id === 'anchor')?.args).toContain('--strict');
    expect(gates.find((g) => g.id === 'pgcheck')?.args).toContain('--strict');
    expect(gates.find((g) => g.id === 'envguard')?.args).toContain('--strict');

    expect(parseCollectArgs(['--strict']).strict).toBe(true);
    expect(parsePrArgs(['--strict', '--from-file', 'packet.json'])).toMatchObject({
      strict: true,
      fromPath: 'packet.json',
    });
  });

  it('discovers lockfile gate with ifChanged for npm repos with package-lock.json (#7)', () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'lock-test' }));
    writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }));

    const gates = discoverGates(dir);
    const lockfile = gates.find((g) => g.id === 'lockfile');
    expect(lockfile).toBeDefined();
    expect(lockfile?.kind).toBe('lockfile');
    expect(lockfile?.args).toContain('--dry-run');
    expect(lockfile?.ifChanged).toEqual(['package.json', 'package-lock.json']);

    // Should not add npm lockfile gate when pnpm-lock.yaml is present
    writeFileSync(path.join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    expect(discoverGates(dir).find((g) => g.id === 'lockfile')).toBeUndefined();
  });

  it('reuses saved ReviewPacket via fromPath and short-lived cache in generatePrBody (#5)', async () => {
    const dir = makeTempDir();
    initGitRepo(dir);
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'cache-test',
        scripts: { typecheck: 'node -e "process.exit(0)"' },
      }),
    );
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });

    const packet = await collectProof({ rootDir: dir });
    const savedPath = path.join(dir, 'saved-packet.json');
    writeFileSync(savedPath, JSON.stringify(packet));

    const fromFileResult = await generatePrBody({
      rootDir: dir,
      fromPath: 'saved-packet.json',
      title: 'From file PR',
    });
    expect(fromFileResult.packet.generatedAt).toBe(packet.generatedAt);
    expect(fromFileResult.markdown).toContain('# From file PR');

    // Remove saved-packet.json and verify short-lived cache hit without re-running gates
    rmSync(savedPath);
    const cachedResult = await generatePrBody({ rootDir: dir, title: 'Cached PR' });
    expect(cachedResult.packet.generatedAt).toBe(packet.generatedAt);
    expect(cachedResult.markdown).toContain('# Cached PR');
  });

  it('rejects multi-repo container directories lacking .git and package.json (#9)', () => {
    const container = makeTempDir();
    mkdirSync(path.join(container, 'repo-a'));
    mkdirSync(path.join(container, 'repo-b'));

    expect(() => assertRootExists(container)).toThrow(/missing \.git and package\.json/);

    const repoWithPkg = makeTempDir();
    writeFileSync(path.join(repoWithPkg, 'package.json'), '{}');
    expect(() => assertRootExists(repoWithPkg)).not.toThrow();

    const repoWithGit = makeTempDir();
    initGitRepo(repoWithGit);
    expect(() => assertRootExists(repoWithGit)).not.toThrow();
  });
});
