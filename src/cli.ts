export interface ParsedCollectArgs {
  rootDir?: string;
  fast: boolean;
  staged: boolean;
  strict: boolean;
  baseRef?: string;
  only?: string[];
  skip?: string[];
  timeoutMs?: number;
  concurrency?: number;
  outPath?: string;
  json: boolean;
}

export interface ParsedRiskArgs {
  rootDir?: string;
  staged: boolean;
  baseRef?: string;
  json: boolean;
}

export interface ParsedPrArgs {
  rootDir?: string;
  fast: boolean;
  staged: boolean;
  strict: boolean;
  baseRef?: string;
  only?: string[];
  skip?: string[];
  timeoutMs?: number;
  concurrency?: number;
  title?: string;
  fromPath?: string;
  outPath?: string;
  json: boolean;
}

function takeValue(args: string[], index: number, flag: string): string {
  const val = args[index + 1];
  if (!val || val.startsWith('--')) {
    throw new Error(`Missing value for ${flag}`);
  }
  return val;
}

function splitCsv(value: string): string[] {
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parsePositiveInt(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`Invalid positive integer for ${flag}: ${raw}`);
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Invalid positive integer for ${flag}: ${raw}`);
  }
  return value;
}

export function parseCollectArgs(args: string[]): ParsedCollectArgs {
  const parsed: ParsedCollectArgs = {
    fast: false,
    staged: false,
    strict: false,
    json: false,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--dir' || arg === '--root') {
      parsed.rootDir = takeValue(args, i, arg);
      i++;
    } else if (arg === '--fast') {
      parsed.fast = true;
    } else if (arg === '--staged') {
      parsed.staged = true;
    } else if (arg === '--strict') {
      parsed.strict = true;
    } else if (arg === '--base') {
      parsed.baseRef = takeValue(args, i, arg);
      i++;
    } else if (arg === '--only') {
      parsed.only = splitCsv(takeValue(args, i, arg));
      i++;
    } else if (arg === '--skip') {
      parsed.skip = splitCsv(takeValue(args, i, arg));
      i++;
    } else if (arg === '--timeout') {
      parsed.timeoutMs = parsePositiveInt(takeValue(args, i, arg), arg);
      i++;
    } else if (arg === '--concurrency') {
      parsed.concurrency = parsePositiveInt(takeValue(args, i, arg), arg);
      i++;
    } else if (arg === '--out') {
      parsed.outPath = takeValue(args, i, arg);
      i++;
    } else if (arg === '--json') {
      parsed.json = true;
    } else {
      throw new Error(`Unknown flag for collect: ${arg}`);
    }
  }

  return parsed;
}

export function parseRiskArgs(args: string[]): ParsedRiskArgs {
  const parsed: ParsedRiskArgs = {
    staged: false,
    json: false,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--dir' || arg === '--root') {
      parsed.rootDir = takeValue(args, i, arg);
      i++;
    } else if (arg === '--staged') {
      parsed.staged = true;
    } else if (arg === '--base') {
      parsed.baseRef = takeValue(args, i, arg);
      i++;
    } else if (arg === '--json') {
      parsed.json = true;
    } else {
      throw new Error(`Unknown flag for risk: ${arg}`);
    }
  }

  return parsed;
}

export function parsePrArgs(args: string[]): ParsedPrArgs {
  const parsed: ParsedPrArgs = {
    fast: false,
    staged: false,
    strict: false,
    json: false,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--dir' || arg === '--root') {
      parsed.rootDir = takeValue(args, i, arg);
      i++;
    } else if (arg === '--fast') {
      parsed.fast = true;
    } else if (arg === '--staged') {
      parsed.staged = true;
    } else if (arg === '--strict') {
      parsed.strict = true;
    } else if (arg === '--base') {
      parsed.baseRef = takeValue(args, i, arg);
      i++;
    } else if (arg === '--only') {
      parsed.only = splitCsv(takeValue(args, i, arg));
      i++;
    } else if (arg === '--skip') {
      parsed.skip = splitCsv(takeValue(args, i, arg));
      i++;
    } else if (arg === '--timeout') {
      parsed.timeoutMs = parsePositiveInt(takeValue(args, i, arg), arg);
      i++;
    } else if (arg === '--concurrency') {
      parsed.concurrency = parsePositiveInt(takeValue(args, i, arg), arg);
      i++;
    } else if (arg === '--title') {
      parsed.title = takeValue(args, i, arg);
      i++;
    } else if (arg === '--from-file') {
      parsed.fromPath = takeValue(args, i, arg);
      i++;
    } else if (arg === '--out') {
      parsed.outPath = takeValue(args, i, arg);
      i++;
    } else if (arg === '--json') {
      parsed.json = true;
    } else {
      throw new Error(`Unknown flag for pr: ${arg}`);
    }
  }

  return parsed;
}
