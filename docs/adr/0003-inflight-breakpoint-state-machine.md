# ADR-0003: Interactive In-Flight Breakpoint State Machine

- **Status:** Accepted
- **Date:** 2026-12-07
- **Modules:** `src/server/breakpoints.ts`, `src/server/proxy.ts`, `src/server/api.ts`, `src/server/events.ts`

## Context

Most LLM observability tools are **post-mortem**: you only discover that an agent invoked a destructive tool, leaked a secret, or sent a malformed prompt *after* the upstream API call completed and billed tokens. During agent development, engineers frequently want Charles Proxy / Chrome DevTools–style live interception: pause a matching LLM request *before* it hits upstream, inspect and edit the raw JSON payload, return a synthetic mock response to test downstream agent branches at `$0`, or abort cleanly.

Holding live HTTP proxy sockets open inside a Node/Bun server introduces real failure modes:
- **Orphaned sockets & memory leaks** if the developer forgets to resume a paused request or closes the browser tab.
- **Blocked process shutdown** if active timers keep the Node/Bun event loop alive on `SIGINT`/`SIGTERM`.
- **Memory exhaustion** if unbounded request bodies are held in RAM while paused.

## Decision

We implemented an explicit, bounded, fail-open state machine in `BreakpointManager` (`src/server/breakpoints.ts`) integrated as **Stage 0c** of the reverse proxy pipeline (`src/server/proxy.ts`), strictly *after* body-size enforcement (`maxBodyBytes` → HTTP `413`), SSRF validation (HTTP `403`), and the Budget Circuit Breaker (HTTP `402`), and *before* chaos injection, model routing, cassette replay, or upstream network I/O.

### State Machine

```mermaid
stateDiagram-v2
    [*] --> Evaluating: Request passes 413 / SSRF / Budget gates
    Evaluating --> Bypassed: Breakpoints disarmed or no rule match
    Evaluating --> Paused: First enabled BreakpointRule matches
    Paused --> ResumedOriginal: Developer clicks Resume (unchanged)
    Paused --> ResumedMutated: Developer edits JSON + Resume
    Paused --> Mocked: Developer returns synthetic response (0 upstream calls)
    Paused --> Aborted: Developer aborts (default HTTP 499)
    Paused --> TimedOutResume: Auto-resume timer fires (5s–600s)
    Paused --> ShutdownResume: server.close() invokes cancelAll()
    ResumedOriginal --> UpstreamPipeline
    ResumedMutated --> UpstreamPipeline: Re-serializes Buffer & re-parses Trace metadata
    TimedOutResume --> UpstreamPipeline
    ShutdownResume --> UpstreamPipeline
    Bypassed --> UpstreamPipeline
    Mocked --> [*]
    Aborted --> [*]
    UpstreamPipeline --> [*]
```

### Key Safety Invariants

1. **Clamped Auto-Resume Timeout:** `pauseRequest()` clamps `timeoutSec` into `[5, 600]` seconds (default `120s`). On expiry, the entry is removed from `this.active` and the promise resolves to `{ action: 'resume' }`, preventing permanently hung agent runs.
2. **Non-Blocking Event Loop Timers:** Every timeout handle invokes `timer.unref?.()` so paused timers never prevent clean CLI exit.
3. **Graceful Shutdown Release:** `startServer().close()` calls `breakpoints.cancelAll()`, clearing every timer, purging the `Map`, and resolving all waiting promises so `server.close()` completes immediately.
4. **Atomic Single-Resolution:** `resolve(id, resolution)` deletes the entry from `this.active` and calls `clearTimeout(entry.timer)` *before* invoking `entry.resolve(resolution)`. Duplicate Studio clicks receive HTTP `404` cleanly without double-sending HTTP responses.
5. **Memory Bounding:** `readRawBody(req, settings.security.maxBodyBytes)` executes before breakpoint matching, capping per-request memory at 10 MB by default.
6. **Real-Time Studio Push (Zero Polling):** `proxy.ts` emits `breakpoint_paused` and `breakpoint_resolved` over `TraceEventBus` (`/api/stream` SSE), allowing both the Breakpoints Workbench and the global floating Intercept Banner to react instantaneously on any Studio tab.
7. **Full Downstream Re-Parsing on Mutation:** When `resolution.modifiedBody` is supplied, `proxy.ts` updates `parsedBody`, rebuilds `rawBodyBuf`, re-runs `parseProviderRequest()` (so mutated models, prompts, and tool schemas flow accurately into routing, context X-Ray, and SQLite), and tags the trace with `breakpoint-edited`.

## Alternatives Considered

| Alternative | Why Rejected |
| --- | --- |
| **Persist paused requests to SQLite and poll from workers** | Adds unnecessary write amplification and multi-process coordination complexity for a single-process local proxy; HTTP `ServerResponse` objects are inherently bound to the handling process anyway. |
| **Fail-closed (abort HTTP 504) on timeout** | Breaks unattended background agent workflows if a developer leaves breakpoints armed and walks away. Safety-critical hard blocks belong in the Budget Circuit Breaker (HTTP 402) and SSRF Guard (HTTP 403), not interactive debugging breakpoints. |

## Consequences

### Positive
- True live MitM debugging for OpenAI, Anthropic, Gemini, Ollama, and HTTP MCP traffic with live JSON mutation, `$0` synthetic mocking, and zero-spend aborts.
- Deterministic timeout and shutdown cleanup prevents leaked sockets or zombie CLI processes.

### Negative & Known Limitations
- **Client-side HTTP timeouts still apply:** If the calling SDK configures a 10-second request timeout and the developer takes 25 seconds to edit the JSON, the caller will abort its own connection before resolution.
- **Single-process in-memory queue:** Paused requests live in process RAM and are not shared across multiple Glassbox instances.
- **Pre-request interception only:** Breakpoints currently intercept outbound requests before upstream dispatch; response-side breakpoints (mutating an upstream LLM reply before returning it to the agent) are not yet implemented.
