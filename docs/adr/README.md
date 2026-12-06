# Architectural Decision Records (ADRs)

This directory documents significant architectural tradeoffs made in Glassbox, including rejected alternatives and honest constraints.

| ADR | Title | Status | Key Modules |
| --- | --- | --- | --- |
| [0001](./0001-dual-runtime-native-sqlite-fts5.md) | Dual-Runtime Native SQLite + FTS5 Storage | Accepted | [`src/db/sqlite-adapter.ts`](../../src/db/sqlite-adapter.ts), [`src/db/store.ts`](../../src/db/store.ts) |
| [0002](./0002-stdio-mcp-transparent-interception.md) | Transparent Stdio MCP JSON-RPC 2.0 Interception | Accepted | [`src/cli/mcp-wrap.ts`](../../src/cli/mcp-wrap.ts), [`src/core/parsers/mcp.ts`](../../src/core/parsers/mcp.ts) |
| [0003](./0003-inflight-breakpoint-state-machine.md) | In-Flight Breakpoint Pause/Mutate State Machine | Accepted | [`src/server/breakpoints.ts`](../../src/server/breakpoints.ts), [`src/server/proxy.ts`](../../src/server/proxy.ts) |
| [0004](./0004-prompt-cache-prefix-diffing.md) | Consecutive-Turn Prompt Cache-Busting Prefix Diffing | Accepted | [`src/core/cache-analyzer.ts`](../../src/core/cache-analyzer.ts), [`src/server/proxy.ts`](../../src/server/proxy.ts) |
