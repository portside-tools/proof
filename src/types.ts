export type DiffScopeMode = 'working-tree' | 'staged' | 'branch';

export interface ChangedFile {
  path: string;
  status: string;
  additions: number;
  deletions: number;
}

export type RiskBucketName =
  | 'sql-rls'
  | 'env-secrets'
  | 'dependencies'
  | 'auth-security';

export interface RiskRadar {
  scope: DiffScopeMode;
  baseRef?: string;
  totalFiles: number;
  additions: number;
  deletions: number;
  sourceFiles: number;
  testFiles: number;
  testToSourceRatio: number | null;
  envKeysChanged: string[];
  buckets: Record<RiskBucketName, string[]>;
  files: ChangedFile[];
  highlights: string[];
}

export type GateKind =
  | 'typecheck'
  | 'lint'
  | 'test'
  | 'build'
  | 'check'
  | 'lockfile'
  | 'anchor'
  | 'pgcheck'
  | 'envguard'
  | 'python'
  | 'custom';

export interface GateDefinition {
  id: string;
  label: string;
  kind: GateKind;
  command: string;
  args: string[];
  cwd?: string;
  timeoutMs?: number;
  /** Heavy gates (e.g. test, build) are skipped when fast=true. */
  heavy?: boolean;
  /** Optional gates degrade gracefully to 'skipped' if the executable is missing. */
  optional?: boolean;
  /** Optional glob/prefix patterns; gate is skipped if no changed file matches. */
  ifChanged?: string[];
}

export type GateStatus = 'passed' | 'failed' | 'skipped' | 'timeout';

export interface GateResult {
  id: string;
  label: string;
  kind: GateKind;
  status: GateStatus;
  commandLine: string;
  exitCode: number | null;
  durationMs: number;
  summary?: string;
  excerpt?: string;
}

export interface ProofConfigFile {
  gates?: Array<{
    id: string;
    label?: string;
    command: string;
    args?: string[];
    heavy?: boolean;
    timeoutMs?: number;
    ifChanged?: string[];
  }>;
  skip?: string[];
  timeoutMs?: number;
  concurrency?: number;
  strict?: boolean;
}

export interface CollectProofOptions {
  rootDir?: string;
  staged?: boolean;
  baseRef?: string;
  fast?: boolean;
  only?: string[];
  skip?: string[];
  timeoutMs?: number;
  concurrency?: number;
  strict?: boolean;
}

export interface ReviewPacket {
  ok: boolean;
  rootDir: string;
  generatedAt: string;
  fast: boolean;
  diff: RiskRadar;
  gates: GateResult[];
  summary: {
    passed: number;
    failed: number;
    skipped: number;
    timedOut: number;
    totalDurationMs: number;
  };
}
