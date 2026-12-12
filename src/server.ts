import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  collectProof,
  formatPacketMarkdown,
  generatePrBody,
  inspectDiffRisk,
} from './packet.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function readPackageVersion(): string {
  try {
    const pkgPath = path.resolve(__dirname, '..', 'package.json');
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version.trim()
      ? parsed.version.trim()
      : '0.1.0';
  } catch {
    return '0.1.0';
  }
}

export function resolveSafeOutPath(rootDir: string, outPath: string): string {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedOut = path.resolve(resolvedRoot, outPath);
  const rel = path.relative(resolvedRoot, resolvedOut);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`outPath must resolve inside repository root: ${outPath}`);
  }
  if (existsSync(resolvedRoot)) {
    const realRoot = realpathSync(resolvedRoot);
    let probe = resolvedOut;
    while (!existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    if (existsSync(probe)) {
      const realProbe = realpathSync(probe);
      const realRel = path.relative(realRoot, realProbe);
      if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
        throw new Error(`outPath must resolve inside repository root: ${outPath}`);
      }
    }
  }
  return resolvedOut;
}

export function assertRootExists(rootDir: string): void {
  if (!existsSync(rootDir)) {
    throw new Error(`Repository root does not exist: ${rootDir}`);
  }
  const hasGit = existsSync(path.join(rootDir, '.git'));
  const hasPkg = existsSync(path.join(rootDir, 'package.json'));
  if (!hasGit && !hasPkg) {
    throw new Error(
      `Directory does not appear to be a repository root (missing .git and package.json): ${rootDir}. Pass a specific repository rootDir instead of a multi-repo container directory.`,
    );
  }
}

function errorResult(err: unknown) {
  const text = err instanceof Error ? err.message : String(err);
  return {
    isError: true as const,
    content: [{ type: 'text' as const, text }],
  };
}

/**
 * Create a proof MCP server bound to a default repository root.
 */
export function createProofServer(defaultRoot = process.cwd()): McpServer {
  const server = new McpServer({
    name: 'proof',
    version: readPackageVersion(),
  });

  server.registerTool(
    'collect_proof',
    {
      title: 'Collect 60-Second Review Packet',
      description:
        'Empirically run auto-detected verification Gates (typecheck, lint, test, build, anchor, pgcheck, python) concurrently and build a Risk Radar Review Packet.',
      inputSchema: {
        rootDir: z
          .string()
          .optional()
          .describe('Repository root directory (defaults to current working directory).'),
        fast: z
          .boolean()
          .default(false)
          .describe('Skip heavy gates (test, build) for rapid mid-task checks.'),
        staged: z
          .boolean()
          .default(false)
          .describe('Force Diff Scope to git staged changes (--cached).'),
        strict: z
          .boolean()
          .default(false)
          .describe('Forward --strict to anchor, pgcheck, and envguard gates.'),
        baseRef: z
          .string()
          .optional()
          .describe('Optional git base ref for branch Diff Scope (e.g. "main").'),
        only: z
          .array(z.string())
          .optional()
          .describe('Optional allowlist of Gate IDs to run (e.g. ["typecheck", "anchor"]).'),
        skip: z
          .array(z.string())
          .optional()
          .describe('Optional Gate IDs to skip.'),
        timeoutMs: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Optional per-gate timeout in milliseconds (overrides default and .proof.json).'),
        concurrency: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Optional maximum number of concurrent gates (overrides default and .proof.json).'),
        outPath: z
          .string()
          .optional()
          .describe('Optional file path to write the Markdown Review Packet.'),
      },
    },
    async ({ rootDir, fast, staged, strict, baseRef, only, skip, timeoutMs, concurrency, outPath }) => {
      try {
        const root = rootDir ?? defaultRoot;
        assertRootExists(root);
        const packet = await collectProof({
          rootDir: root,
          fast,
          staged,
          strict,
          baseRef,
          only,
          skip,
          timeoutMs,
          concurrency,
        });
        if (outPath) {
          const markdown = formatPacketMarkdown(packet);
          const absOut = resolveSafeOutPath(root, outPath);
          mkdirSync(path.dirname(absOut), { recursive: true });
          writeFileSync(absOut, `${markdown}\n`, 'utf8');
        }

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(packet),
            },
          ],
        };
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'inspect_diff_risk',
    {
      title: 'Inspect Diff Risk Radar',
      description:
        'Instantly (<1s) inspect the active git Diff Scope and return a Risk Radar (SQL/RLS, env keys, dependencies, auth/security paths, test-to-source ratio) without running any commands.',
      inputSchema: {
        rootDir: z
          .string()
          .optional()
          .describe('Repository root directory (defaults to current working directory).'),
        staged: z
          .boolean()
          .default(false)
          .describe('Force Diff Scope to git staged changes (--cached).'),
        strict: z
          .boolean()
          .default(false)
          .describe('Forward --strict to anchor, pgcheck, and envguard gates.'),
        baseRef: z
          .string()
          .optional()
          .describe('Optional git base ref for branch Diff Scope (e.g. "main").'),
      },
    },
    async ({ rootDir, staged, baseRef }) => {
      try {
        const root = rootDir ?? defaultRoot;
        assertRootExists(root);
        const diff = inspectDiffRisk(root, { staged, baseRef });

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(diff),
            },
          ],
        };
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'generate_pr_body',
    {
      title: 'Generate GitHub PR Body',
      description:
        'Generate a ready-to-paste GitHub PR description combining empirical verification Gates, Risk Radar, and optional .relay/state.json handoff context.',
      inputSchema: {
        rootDir: z
          .string()
          .optional()
          .describe('Repository root directory (defaults to current working directory).'),
        fast: z
          .boolean()
          .default(false)
          .describe('Skip heavy gates (test, build) for rapid checks.'),
        staged: z
          .boolean()
          .default(false)
          .describe('Force Diff Scope to git staged changes (--cached).'),
        strict: z
          .boolean()
          .default(false)
          .describe('Forward --strict to anchor, pgcheck, and envguard gates.'),
        baseRef: z
          .string()
          .optional()
          .describe('Optional git base ref for branch Diff Scope (e.g. "main").'),
        only: z
          .array(z.string())
          .optional()
          .describe('Optional allowlist of Gate IDs to run (e.g. ["typecheck", "anchor"]).'),
        skip: z
          .array(z.string())
          .optional()
          .describe('Optional Gate IDs to skip.'),
        timeoutMs: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Optional per-gate timeout in milliseconds (overrides default and .proof.json).'),
        concurrency: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Optional maximum number of concurrent gates (overrides default and .proof.json).'),
        title: z
          .string()
          .optional()
          .describe('Optional top-level Markdown title for the PR description.'),
        fromPath: z
          .string()
          .optional()
          .describe('Optional path inside repository root to a saved ReviewPacket JSON file (skips re-running gates).'),
        outPath: z
          .string()
          .optional()
          .describe('Optional file path inside repository root to write the Markdown PR body.'),
      },
    },
    async ({
      rootDir,
      fast,
      staged,
      strict,
      baseRef,
      only,
      skip,
      timeoutMs,
      concurrency,
      title,
      fromPath,
      outPath,
    }) => {
      try {
        const root = rootDir ?? defaultRoot;
        assertRootExists(root);
        const safeFromPath = fromPath ? resolveSafeOutPath(root, fromPath) : undefined;
        const result = await generatePrBody({
          rootDir: root,
          fast,
          staged,
          strict,
          baseRef,
          only,
          skip,
          timeoutMs,
          concurrency,
          title,
          fromPath: safeFromPath,
        });

        if (outPath) {
          const absOut = resolveSafeOutPath(root, outPath);
          mkdirSync(path.dirname(absOut), { recursive: true });
          writeFileSync(absOut, `${result.markdown}\n`, 'utf8');
        }

        return {
          content: [
            {
              type: 'text',
              text: result.markdown,
            },
          ],
        };
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  return server;
}
