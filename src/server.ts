import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  collectProof,
  formatPacketMarkdown,
  formatRiskMarkdown,
  inspectDiffRisk,
} from './packet.js';

function assertRootExists(rootDir: string): void {
  if (!existsSync(rootDir)) {
    throw new Error(`Repository root does not exist: ${rootDir}`);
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
    version: '0.1.0',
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
        outPath: z
          .string()
          .optional()
          .describe('Optional file path to write the Markdown Review Packet.'),
      },
    },
    async ({ rootDir, fast, staged, baseRef, only, skip, outPath }) => {
      try {
        const root = rootDir ?? defaultRoot;
        assertRootExists(root);
        const packet = await collectProof({
          rootDir: root,
          fast,
          staged,
          baseRef,
          only,
          skip,
        });
        const markdown = formatPacketMarkdown(packet);

        if (outPath) {
          const absOut = path.isAbsolute(outPath) ? outPath : path.resolve(root, outPath);
          mkdirSync(path.dirname(absOut), { recursive: true });
          writeFileSync(absOut, `${markdown}\n`, 'utf8');
        }

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ ...packet, markdown }, null, 2),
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
        const markdown = formatRiskMarkdown(diff);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ ...diff, markdown }, null, 2),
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
