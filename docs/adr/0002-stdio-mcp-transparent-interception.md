# ADR-0002: Transparent Stdio MCP JSON-RPC 2.0 Interception (`glassbox mcp-wrap`)

- **Status:** Accepted
- **Date:** 2026-12-07
- **Modules:** `src/cli/mcp-wrap.ts`, `src/core/parsers/mcp.ts`, `src/server/api.ts` (`POST /api/ingest/mcp`)

## Context

Most production Model Context Protocol (MCP) servers used by Claude Desktop, Cursor, Windsurf, and local coding agents communicate over **stdio** rather than HTTP. The MCP host spawns the server binary as a child process and exchanges newline-delimited JSON-RPC 2.0 frames over `stdin` and `stdout`, including both client→server requests (`tools/list`, `tools/call`, `resources/read`) and server→client requests (such as `sampling/createMessage` and `roots/list`), notifications, and JSON-RPC batch arrays.

Intercepting stdio MCP traffic is notoriously fragile:
1. **A single stray log line or altered byte on `stdout`** corrupts the JSON-RPC framing and immediately crashes the MCP host connection.
2. **Blocking on telemetry ingestion** slows down fast local tool calls or breaks the MCP server completely if the observability server is stopped or unreachable.
3. **Windows process spawning quirks:** Invoking `.cmd`, `.bat`, or npm/uvx shims with `shell: false` throws `ENOENT` on Windows, while blindly enabling `shell: true` introduces argument-escaping bugs and Node `DEP0190` deprecation warnings.

## Decision

`glassbox mcp-wrap -- <mcp-cmd...>` acts as a **verbatim-byte, bidirectional, observe-only stdio relay** implemented in `src/cli/mcp-wrap.ts`:

1. **Strict Channel Isolation (`stdio: ['pipe', 'pipe', 'inherit']`):**
   - `child.stderr` is inherited directly so server logs reach the host's stderr untouched.
   - Glassbox itself **never** writes banners, telemetry summaries, or error messages to `process.stdout`.
2. **Verbatim Byte Passthrough + Sideband Line Parser:**
   - Raw `data` chunks on `process.stdin` and `child.stdout` are written immediately and byte-for-byte to the opposite stream (`child.stdin` / `process.stdout`) before any UTF-8 line splitting or JSON parsing occurs, preserving exact framing, line endings, and non-JSON bytes.
   - `child.stdin` attaches an `error` listener to swallow benign `EPIPE` errors on rapid server exits, and `SIGINT`/`SIGTERM` are forwarded cleanly to the child process.
   - A sideband line parser inspects buffered lines asynchronously for telemetry without ever delaying or altering relayed bytes.
3. **Bidirectional Request/Response & Batch Correlation:**
   - Separate correlation maps (`clientPending` for host→server requests and `serverPending` for server→host requests such as `sampling`/`roots`) avoid ID collisions across directions.
   - Handles single JSON-RPC objects as well as **JSON-RPC 2.0 batch arrays** (`[{ ... }, { ... }]`), bidirectional notifications (no `id`), `notifications/cancelled` cleanup, and stale pending-entry eviction.
   - Matched request/response pairs are posted asynchronously to `POST /api/ingest/mcp` with `AbortSignal.timeout(2500)` and optional Bearer auth. Network/server errors emit at most a single non-fatal warning on `stderr` so stopping Glassbox never breaks an active IDE MCP session.
4. **Bounded Drain on Child Exit:**
   - Active HTTP ingest promises are tracked in `inflightPosts: Set<Promise<void>>`. When the child exits, `mcp-wrap` awaits `Promise.race([Promise.allSettled(inflightPosts), setTimeout(1500)])` so short-lived MCP runs do not drop their final trace while never hanging on an unreachable collector.
5. **Windows `PATHEXT` Shim Resolution (`resolveSpawnCommand`):**
   - On `win32`, `resolveSpawnCommand` searches `PATH` and `PATHEXT` (`.exe`, `.cmd`, `.bat`, etc.) directly instead of relying on a hardcoded tool allowlist: native `.exe` binaries spawn directly with `shell: false`, while `.cmd`/`.bat` shims are invoked safely through `cmd.exe` without `shell: true` argument-concatenation hazards.

## Alternatives Considered

| Alternative | Why Rejected |
| --- | --- |
| **Line-rewriting `readline` relay (`line + '\n'`)** | Normalizes CRLF/LF and risks subtly altering trailing bytes or chunk boundaries; verbatim `data` byte passthrough guarantees zero wire mutation. |
| **Direct SQLite writes from `mcp-wrap` process** | Increases SQLite lock contention across 5–10 simultaneous Cursor MCP servers and bypasses live SSE broadcast to the Studio UI. |
| **In-flight mutation / breakpoints for stdio MCP** | Pausing a local stdio pipe mid-call frequently trips aggressive host initialization timeouts (`initialize` / `tools/list` in Claude Desktop & Cursor). Observe-only forwarding keeps IDE sessions rock-solid. |

## Consequences

### Positive
- Drop-in compatibility with Claude Desktop, Cursor, Windsurf, and custom MCP clients by prefixing `"command": "glassbox", "args": ["mcp-wrap", "--", ...]`.
- Byte-for-byte wire fidelity with zero risk of stdout frame corruption; safe even when the Glassbox server is offline.
- Captures full bidirectional MCP sessions—including server-initiated `sampling`/`roots` requests, notifications, and batch arrays—alongside LLM calls in the same Studio Traces table and Session Waterfall.

### Negative & Known Limitations
- **Newline-delimited JSON-RPC framing only:** Matches the official MCP stdio transport specification, but does not parse LSP-style `Content-Length:` framed streams.
- **Observe-only:** Cannot pause, mutate, or mock stdio MCP calls in-flight (use HTTP MCP via `/mcp`, including Streamable HTTP SSE, when in-flight breakpoints or chaos injection are required).
