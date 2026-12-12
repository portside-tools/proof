#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { parseCollectArgs, parsePrArgs, parseRiskArgs } from './cli.js';
import {
  collectProof,
  formatPacketMarkdown,
  formatRiskMarkdown,
  generatePrBody,
  inspectDiffRisk,
} from './packet.js';
import { createProofServer } from './server.js';

const USAGE = `proof - 60-second Proof-of-Work & Review Packet CLI and MCP server

Usage:
  proof                   Start the MCP server over stdio
  proof mcp               Start the MCP server over stdio
  proof collect [--dir <path>] [--fast] [--staged] [--strict] [--base <ref>] [--only a,b] [--skip a,b] [--timeout <ms>] [--concurrency <n>] [--out <file>] [--json]
                          Run detected verification Gates and output a Review Packet
  proof risk [--dir <path>] [--staged] [--base <ref>] [--json]
                          Inspect the active Diff Scope Risk Radar in <1s without running commands
  proof pr [--dir <path>] [--fast] [--staged] [--strict] [--base <ref>] [--only a,b] [--skip a,b] [--title <text>] [--from-file <path>] [--timeout <ms>] [--concurrency <n>] [--out <file>] [--json]
                          Generate a ready-to-paste GitHub PR description with empirical Gates, Risk Radar, and optional .relay context`;

async function main(): Promise<void> {
  const [, , command, ...args] = process.argv;
  const defaultRoot = process.cwd();

  if (command === '--help' || command === '-h') {
    console.log(USAGE);
    return;
  }

  if (command === 'collect') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log(USAGE);
      return;
    }
    const parsed = parseCollectArgs(args);
    const rootDir = parsed.rootDir ?? defaultRoot;
    const packet = await collectProof({
      rootDir,
      fast: parsed.fast,
      staged: parsed.staged,
      strict: parsed.strict,
      baseRef: parsed.baseRef,
      only: parsed.only,
      skip: parsed.skip,
      timeoutMs: parsed.timeoutMs,
      concurrency: parsed.concurrency,
    });
    const output = parsed.json ? JSON.stringify(packet, null, 2) : formatPacketMarkdown(packet);
    if (parsed.outPath) {
      const absOut = path.isAbsolute(parsed.outPath)
        ? parsed.outPath
        : path.resolve(rootDir, parsed.outPath);
      mkdirSync(path.dirname(absOut), { recursive: true });
      writeFileSync(absOut, `${output}\n`, 'utf8');
    }
    console.log(output);
    process.exitCode = packet.ok ? 0 : 1;
    return;
  }

  if (command === 'risk') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log(USAGE);
      return;
    }
    const parsed = parseRiskArgs(args);
    const diff = inspectDiffRisk(parsed.rootDir ?? defaultRoot, {
      staged: parsed.staged,
      baseRef: parsed.baseRef,
    });
    console.log(parsed.json ? JSON.stringify(diff, null, 2) : formatRiskMarkdown(diff));
    return;
  }

  if (command === 'pr') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log(USAGE);
      return;
    }
    const parsed = parsePrArgs(args);
    const rootDir = parsed.rootDir ?? defaultRoot;
    const result = await generatePrBody({
      rootDir,
      fast: parsed.fast,
      staged: parsed.staged,
      strict: parsed.strict,
      baseRef: parsed.baseRef,
      only: parsed.only,
      skip: parsed.skip,
      timeoutMs: parsed.timeoutMs,
      concurrency: parsed.concurrency,
      title: parsed.title,
      fromPath: parsed.fromPath,
    });
    const output = parsed.json ? JSON.stringify(result, null, 2) : result.markdown;
    if (parsed.outPath) {
      const absOut = path.isAbsolute(parsed.outPath)
        ? parsed.outPath
        : path.resolve(rootDir, parsed.outPath);
      mkdirSync(path.dirname(absOut), { recursive: true });
      writeFileSync(absOut, `${output}\n`, 'utf8');
    }
    console.log(output);
    process.exitCode = result.ok ? 0 : 1;
    return;
  }

  if (!command || command === 'mcp') {
    const server = createProofServer(defaultRoot);
    const transport = new StdioServerTransport();
    await server.connect(transport);
    return;
  }

  console.error(`Unknown command: ${command}\nRun "proof --help" for usage.`);
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
