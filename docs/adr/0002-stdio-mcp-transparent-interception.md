# ADR-0002: Transparent Stdio MCP JSON-RPC 2.0 Interception (`glassbox mcp-wrap`)

- **Status:** Accepted
- **Date:** 2026-12-07
- **Modules:** `src/cli/mcp-wrap.ts`, `src/core/parsers/mcp.ts`, `src/server/api.ts` (`POST /api/ingest/mcp`)

## Context

Most production Model Context Protocol (MCP) servers used by Claude Desktop, Cursor, Windsurf, and local coding agents communicate over **stdio** rather than HTTP. The MCP host spawns the server binary as a child process and exchanges newline-delimited JSON-RPC 2.0 frames over `stdin` and `stdout`.

Intercepting stdio MCP traffic is notoriously fragile:
1. **A single stray log line written to `stdout`** (such as a banner, debug print, or warning) corrupts the JSON-RPC framing and immediately crashes the MCP host connection.
2. **Blocking on telemetry ingestion** slows down fast local tool calls (`tools/list`, `tools/call`, `resources/read`) or breaks the MCP server completely if the observability server is stopped or unreachable.
3. **Windows process spawning quirks:** Invoking `npx`, `uvx`, `.cmd`, or `.bat` launchers with `shell: false` throws `ENOENT` on Windows, while blindly enabling `shell: true` on all commands introduces argument-escaping bugs.

## Decision

`glassbox mcp-wrap -- <mcp-cmd...>` acts as a **zero-pollution, observe-only stdio relay** implemented in `src/cli/mcp-wrap.ts`:

1. **Strict Channel Isolation (`stdio: ['pipe', 'pipe', 'inherit']`):**
   - `child.stderr` is inherited directly so server logs reach the host's stderr untouched.
   - Glassbox itself **never** writes banners, telemetry summaries, or error messages to `process.stdout`.
2. **Forward-First Line Relay:**
   - Two `readline.createInterface({ crlfDelay: Infinity })` streams watch `process.stdin` (host → MCP server) and `child.stdout` (MCP server → host).
   - Every incoming line is written immediately to the opposite stream (`child.stdin.write(line + '\n')` or `process.stdout.write(line + '\n')`) **before** any JSON parsing happens.
   - Non-JSON lines or parse failures are silently ignored for telemetry while still relayed intact.
3. **Asynchronous Request/Response Correlation:**
   - Outbound JSON-RPC requests containing `method` and a non-null `id` are recorded in an in-memory map `pendingById: Map<string, PendingRpc>` with `startedAt` and `startedMs`.
   - JSON-RPC notifications (containing `method` without `id`) are emitted immediately with `responseBody: { jsonrpc: '2.0', result: { notification: true } }`.
   - When a response line arrives on `child.stdout` with a matching `id`, the entry is popped from `pendingById`, latency is computed (`Math.max(1, Date.now() - pending.startedMs)`), and the pair is posted asynchronously to `POST /api/ingest/mcp` with `AbortSignal.timeout(2500)`.
   - Network or server errors are swallowed silently (`.catch(() => undefined)`), guaranteeing that stopping Glassbox never breaks an active IDE MCP session.
4. **Bounded Drain on Child Exit:**
   - All active HTTP ingest promises are tracked in `inflightPosts: Set<Promise<void>>`. When the child exits, `mcp-wrap` awaits `Promise.race([Promise.allSettled(inflightPosts), setTimeout(1500)])` so short-lived MCP runs do not drop their final trace while never hanging on an unreachable collector.
5. **Selective Windows Shell Resolution (`needsWindowsShell`):**
   - On `win32`, `shell: true` is enabled only for `.cmd`/`.bat` files and known shim launchers (`npm`, `npx`, `pnpm`, `pnpx`, `yarn`, `corepack`, `tsx`, `ts-node`, `uvx`), keeping native `.exe` invocations direct.

## Alternatives Considered

| Alternative | Why Rejected |
| --- | --- |
| **Buffered full-message JSON parser before forwarding** | Adds latency to every RPC call and risks deadlocking or corrupting streams if a server sends unexpected non-JSON bytes. |
| **Direct SQLite writes from `mcp-wrap` process** | Requires opening the SQLite file from every spawned MCP subprocess (increasing WAL lock contention across 5–10 simultaneous Cursor MCP servers) and misses live SSE broadcast to the Studio UI. |
| **In-flight mutation / breakpoints for stdio MCP** | Pausing a local stdio pipe mid-call frequently trips aggressive host initialization timeouts (`initialize` / `tools/list` in Claude Desktop & Cursor). Observe-only forwarding keeps IDE sessions rock-solid. |

## Consequences

### Positive
- Drop-in compatibility with Claude Desktop, Cursor, Windsurf, and custom MCP clients by prefixing `"command": "glassbox", "args": ["mcp-wrap", "--", ...]`.
- Zero risk of stdout frame corruption; safe even when the Glassbox server is offline.
- Correlated MCP spans appear alongside LLM calls in the same Studio Traces table and Session Waterfall.

### Negative & Known Limitations
- **Newline-delimited JSON-RPC framing only:** Matches the official MCP stdio transport specification, but does not parse LSP-style `Content-Length:` framed streams.
- **Observe-only:** Cannot pause, mutate, or mock stdio MCP calls in-flight (use HTTP MCP via `/mcp` if in-flight breakpoints or chaos injection are required).
- **Server-initiated requests (sampling/roots):** Currently only client→server `method` requests with `id` are correlated via `pendingById`; server→client RPC requests are forwarded untouched but not separately correlated yet.
