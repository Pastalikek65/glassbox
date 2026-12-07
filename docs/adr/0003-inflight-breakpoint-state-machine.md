# ADR-0003: Interactive In-Flight Breakpoint State Machine

- **Status:** Accepted
- **Date:** 2026-12-07
- **Modules:** `src/server/breakpoints.ts`, `src/server/proxy.ts`, `src/server/api.ts`, `src/server/events.ts`

## Context

Most LLM observability tools are **post-mortem**: you only discover that an agent invoked a destructive tool, leaked a secret, or sent a malformed prompt *after* the upstream API call completed and billed tokens. During agent development, engineers frequently want Charles Proxy / Chrome DevTools–style live interception: pause a matching LLM request *before* it hits upstream, inspect and edit the raw JSON payload, return a synthetic mock response to test downstream agent branches at `$0`, or abort cleanly.

Holding live HTTP proxy sockets open inside a Node/Bun server introduces real failure modes:
- **Silent upstream spend on timeout** if a developer arms a breakpoint to stop a risky/expensive agent call, steps away, and an expired timer silently forwards the uninspected request to a paid upstream API.
- **Orphaned sockets & memory leaks** if the calling client disconnects while paused or if an attacker/runaway loop floods paused requests into RAM.
- **Blocked process shutdown** if active timers keep the Node/Bun event loop alive on `SIGINT`/`SIGTERM`.

## Decision

We implemented an explicit, bounded, **fail-safe** state machine in `BreakpointManager` (`src/server/breakpoints.ts`) integrated into the reverse proxy pipeline (`src/server/proxy.ts`) strictly *after* body-size enforcement (`maxBodyBytes` → HTTP `413`), SSRF validation (HTTP `403`), and the Budget Circuit Breaker (HTTP `402`), and *before* chaos injection, model routing, cassette replay, or upstream network I/O.

### State Machine

```mermaid
stateDiagram-v2
    [*] --> Evaluating: Request passes 413 / SSRF / Budget gates
    Evaluating --> Bypassed: Breakpoints disarmed or no rule match
    Evaluating --> QueueFull503: Active paused queue at maxActive (100)
    Evaluating --> Paused: First enabled BreakpointRule matches
    Paused --> ResumedOriginal: Developer clicks Resume (unchanged)
    Paused --> ResumedMutated: Developer edits JSON + Resume
    Paused --> Mocked: Developer returns synthetic response ($0 upstream)
    Paused --> Aborted: Developer aborts (default HTTP 499)
    Paused --> TimedOutAbort408: Auto-abort timer fires (5s–600s, HTTP 408)
    Paused --> ClientDisconnected: Caller closes socket (abortIfPending)
    Paused --> ShutdownCancel: server.close() invokes cancelAll()
    ResumedOriginal --> UpstreamPipeline
    ResumedMutated --> UpstreamPipeline: Re-serializes Buffer & re-parses Trace metadata
    Bypassed --> UpstreamPipeline
    QueueFull503 --> [*]
    Mocked --> [*]
    Aborted --> [*]
    TimedOutAbort408 --> [*]
    ClientDisconnected --> [*]
    ShutdownCancel --> [*]
    UpstreamPipeline --> [*]
```

### Key Safety Invariants

1. **Bounded Active Queue (`maxActive = 100` → HTTP `503`):** `BreakpointManager` caps simultaneous paused requests at `100` (configurable). When the queue is full, new matching requests fail fast with HTTP `503 Service Unavailable` instead of exhausting process memory.
2. **Fail-Safe Auto-Abort Timeout (HTTP `408`):** `pauseRequest()` clamps `timeoutSec` into `[5, 600]` seconds (default `120s`). On expiry, the entry is removed from `this.active` and resolves to `{ action: 'abort', abortStatusCode: 408, ... }` rather than silently resuming upstream spend—ensuring a breakpoint armed to guard a dangerous tool call or expensive prompt never fires upstream unattended.
3. **Client-Disconnect Release (`abortIfPending`):** `proxy.ts` wires `req`/`res` `close` listeners to `breakpoints.abortIfPending(id)`. If the calling SDK times out or cancels while paused, the timer is cleared, the queue slot is freed immediately, and `breakpoint_resolved` is emitted to the Studio UI.
4. **Non-Blocking Event Loop Timers & Graceful Shutdown:** Every timeout handle invokes `timer.unref?.()`, and `startServer().close()` calls `breakpoints.cancelAll()` + `server.closeAllConnections?.()`, clearing every timer and closing sockets cleanly on `SIGINT`/`SIGTERM`.
5. **Atomic Single-Resolution:** `resolve(id, resolution)` deletes the entry from `this.active` and calls `clearTimeout(entry.timer)` *before* invoking `entry.resolve(resolution)`. Duplicate Studio clicks receive HTTP `404` cleanly without double-sending HTTP responses.
6. **Memory Bounding:** `readRawBody(req, settings.security.maxBodyBytes)` executes before breakpoint matching, capping per-request memory at 10 MB by default.
7. **Real-Time Studio Push & Downstream Re-Parsing:** `proxy.ts` emits `breakpoint_paused` and `breakpoint_resolved` over `TraceEventBus` (`/api/stream` SSE). When `resolution.modifiedBody` is supplied, `proxy.ts` updates `parsedBody`, rebuilds `rawBodyBuf`, strips stale `content-encoding`, re-runs `parseProviderRequest()` (so mutated models, prompts, and tool schemas flow accurately into routing, context X-Ray, and SQLite), and tags the trace with `breakpoint-edited`.

## Alternatives Considered

| Alternative | Why Rejected |
| --- | --- |
| **Fail-open (`resume` to upstream) on timeout** | Initially used in early drafts, but creates a dangerous footgun: if a developer arms a breakpoint to catch a destructive tool call or expensive loop and steps away, silently forwarding the uninspected call to a paid upstream API violates the principle of least surprise and safety. |
| **Persist paused requests to SQLite and poll from workers** | Adds write amplification and multi-process coordination complexity for a single-process local proxy; live HTTP `ServerResponse` handles are inherently bound to the handling process. |

## Consequences

### Positive
- True live MitM debugging for OpenAI, Anthropic, Gemini, Ollama, and HTTP MCP traffic with live JSON mutation, provider-aware `$0` synthetic mock templates, and zero-spend aborts.
- Fail-safe `408` timeout, `maxActive = 100` cap, and `abortIfPending` disconnect cleanup eliminate unbounded RAM growth, leaked sockets, and accidental unattended upstream spend.

### Negative & Known Limitations
- **Unattended runs with armed breakpoints will time out (`408`):** Developers should disarm breakpoints before leaving long-running background agent jobs unattended.
- **Client-side HTTP timeouts still apply:** If the calling SDK configures a 10-second request timeout and the developer takes 25 seconds to edit the JSON, the caller aborts its connection (and `abortIfPending` immediately cleans up the breakpoint).
- **Single-process in-memory queue:** Paused requests live in process RAM and are not shared across multiple Glassbox instances.
- **Pre-request interception only:** Breakpoints currently intercept outbound requests before upstream dispatch; response-side breakpoints (mutating an upstream LLM reply before returning it to the agent) are not yet implemented.
