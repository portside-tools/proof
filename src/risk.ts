import { collectGitDiff } from './git.js';
import type { ChangedFile, RiskBucketName, RiskRadar } from './types.js';

const SQL_RLS_RE =
  /(\.sql$|supabase\/migrations\/|prisma\/migrations\/|prisma\/schema\.prisma|(^|[\/_-])rls([\/_.-]|$))/i;
const ENV_FILE_RE = /(^|\/)(\.env(\..+)?|env\.(ts|tsx|js|mjs|cjs))$/i;
const DEPS_FILE_RE =
  /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|pyproject\.toml|requirements.*\.txt)$/i;
const AUTH_SECURITY_RE =
  /(^|[\/_-])(auth|security|middleware|guard|policy|policies|permission|permissions|session|jwt|token|rls)([\/_.-]|$)/i;
const TEST_FILE_RE =
  /(^|\/)(__tests__|test|tests)\/|\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs|py)$/i;
const SOURCE_FILE_RE = /\.(ts|tsx|js|jsx|mjs|cjs|py|sql)$/i;

const ENV_CODE_KEY_RE =
  /(?:process\.env\.|import\.meta\.env\.)([A-Z][A-Z0-9_]{2,})|\b((?:NEXT_PUBLIC|EXPO_PUBLIC|VITE|SUPABASE)_[A-Z0-9_]{2,})\b/g;
const ENV_ASSIGN_RE = /^\+([A-Z][A-Z0-9_]{2,})\s*=/;

/** Extracts newly added/modified environment variable keys from unified diff lines. */
export function extractChangedEnvKeys(patch: string): string[] {
  const keys = new Set<string>();
  let currentFile = '';

  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim();
      continue;
    }
    if (!line.startsWith('+') || line.startsWith('+++')) {
      continue;
    }

    if (ENV_FILE_RE.test(currentFile)) {
      const assign = line.match(ENV_ASSIGN_RE);
      if (assign?.[1]) keys.add(assign[1]);
    }

    ENV_CODE_KEY_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = ENV_CODE_KEY_RE.exec(line)) !== null) {
      const key = match[1] ?? match[2];
      if (key) keys.add(key);
    }
  }

  return Array.from(keys).sort();
}

/** Builds a Risk Radar from a list of changed files and unified diff patch. */
export function buildRiskRadar(
  input: {
    scope: RiskRadar['scope'];
    baseRef?: string;
    files: ChangedFile[];
    patch: string;
  },
): RiskRadar {
  const buckets: Record<RiskBucketName, string[]> = {
    'sql-rls': [],
    'env-secrets': [],
    dependencies: [],
    'auth-security': [],
  };

  let additions = 0;
  let deletions = 0;
  let sourceFiles = 0;
  let testFiles = 0;

  for (const file of input.files) {
    additions += file.additions;
    deletions += file.deletions;

    if (SQL_RLS_RE.test(file.path)) buckets['sql-rls'].push(file.path);
    if (ENV_FILE_RE.test(file.path)) buckets['env-secrets'].push(file.path);
    if (DEPS_FILE_RE.test(file.path)) buckets.dependencies.push(file.path);
    if (AUTH_SECURITY_RE.test(file.path)) buckets['auth-security'].push(file.path);

    if (TEST_FILE_RE.test(file.path)) {
      testFiles++;
    } else if (SOURCE_FILE_RE.test(file.path)) {
      sourceFiles++;
    }
  }

  const envKeysChanged = extractChangedEnvKeys(input.patch);
  const testToSourceRatio =
    sourceFiles > 0 ? Number((testFiles / sourceFiles).toFixed(2)) : null;

  const highlights: string[] = [];
  if (buckets['sql-rls'].length > 0) {
    highlights.push(
      `${buckets['sql-rls'].length} SQL/RLS file(s) changed — verify migrations & policies.`,
    );
  }
  if (buckets['env-secrets'].length > 0 || envKeysChanged.length > 0) {
    const keyList =
      envKeysChanged.length > 0
        ? `: ${envKeysChanged.slice(0, 6).join(', ')}${envKeysChanged.length > 6 ? '…' : ''}`
        : '';
    highlights.push(
      `Env surface touched (${buckets['env-secrets'].length} file(s), ${envKeysChanged.length} key(s)${keyList}).`,
    );
  }
  if (buckets.dependencies.length > 0) {
    highlights.push(`Dependency manifests changed: ${buckets.dependencies.join(', ')}.`);
  }
  if (buckets['auth-security'].length > 0) {
    highlights.push(
      `${buckets['auth-security'].length} auth/security path(s) modified — review carefully.`,
    );
  }
  if (sourceFiles >= 3 && testFiles === 0) {
    highlights.push(`${sourceFiles} source file(s) changed with 0 test files touched.`);
  }

  return {
    scope: input.scope,
    baseRef: input.baseRef,
    totalFiles: input.files.length,
    additions,
    deletions,
    sourceFiles,
    testFiles,
    testToSourceRatio,
    envKeysChanged,
    buckets,
    files: input.files,
    highlights,
  };
}

/** Inspects the repository's active Diff Scope and returns its Risk Radar in <1s. */
export function inspectDiffRisk(
  rootDir = process.cwd(),
  options: { staged?: boolean; baseRef?: string } = {},
): RiskRadar {
  const snapshot = collectGitDiff(rootDir, options);
  return buildRiskRadar(snapshot);
}
