# Invariants

## Keep stdout clean in MCP server and core modules
- **paths**: `src/git.ts`, `src/risk.ts`, `src/gates.ts`, `src/packet.ts`, `src/server.ts`
- **forbid**: `/console\.log\(/`
- **reason**: MCP stdio transport uses stdout for JSON-RPC frames; never write console.log from core or server modules.
