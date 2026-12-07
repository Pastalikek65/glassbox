# ADR-0003: Bidirectional Interactive In-Flight Breakpoint State Machine

- **Status:** Accepted (Updated for Bidirectional Request & Response Breakpoints)
- **Date:** 2026-12-07
- **Modules:** `src/server/breakpoints.ts`, `src/server/proxy.ts`, `src/server/api.ts`, `src/server/events.ts`

## Context

Most LLM observability tools are **post-mortem**: you only discover that an agent invoked a destructive tool, leaked a secret, sent a malformed prompt, or received a broken upstream tool-call reply *after* the HTTP round-trip has already executed and mutated downstream agent state. During agent development, engineers frequently want Charles Proxy / Chrome DevTools–style **bidirectional** live interception:
- **Request phase (`phase: 'request'`):** Pause a matching outbound LLM request *before* it hits upstream, inspect and edit the raw JSON payload, return a synthetic mock response to test downstream agent branches at `$0`, or abort cleanly.
- **Response phase (`phase: 'response'` / `'both'`):** Pause a matching inbound non-streaming LLM response *after* upstream returns and *before* delivering bytes to the calling agent—inspect the upstream JSON and HTTP status code alongside the read-only request context, edit the response body and/or `modifiedStatusCode` (e.g., tweak a returned tool-call argument, inject an edge-case `429`/`500` status, or return a clean mock), or abort before the agent executes an unsafe tool call.

Holding live HTTP proxy sockets open inside a Node/Bun server introduces real failure modes:
- **Silent upstream spend or uninspected delivery on timeout** if a developer arms a breakpoint to stop a risky/expensive agent call or inspect a dangerous reply, steps away, and an expired timer silently forwards the uninspected request/response.
- **Orphaned sockets & memory leaks** if the calling client disconnects while paused or if an attacker/runaway loop floods paused requests into RAM.
- **Blocked process shutdown** if active timers keep the Node/Bun event loop alive on `SIGINT`/`SIGTERM`.

## Decision

We implemented an explicit, bounded, **fail-safe bidirectional** state machine in `BreakpointManager` (`src/server/breakpoints.ts`) integrated at two gates in the reverse proxy pipeline (`src/server/proxy.ts`):

1. **Request Gate (`phase: 'request'`):** Executes strictly *after* body-size enforcement (`maxBodyBytes` → HTTP `413`), SSRF validation (HTTP `403`), and the Budget Circuit Breaker (HTTP `402`), and *before* chaos injection, model routing, cassette replay, or upstream network I/O. Matches enabled rules where `rule.phase` is `'request'` (default) or `'both'` via `matchRule(..., { phase: 'request' })`, pausing via `pauseRequest(...)`.
2. **Response Gate (`phase: 'response'`):** Executes on **non-streaming JSON/text upstream responses** *after* `parseProviderResponse()` extracts `outputText`, `outputToolCalls`, and usage, and *before* writing HTTP headers/body to the client or recording cassettes. Matches enabled rules where `rule.phase` is `'response'` or `'both'` via `matchRule(..., { phase: 'response' })` (matching `toolNameContains` against both declared request `tools` and returned `outputToolCalls`), pausing via `pauseResponse(...)` with `responseStatusCode` and `responseBody` attached to `PendingBreakpoint`.

Both gates share `createPausedEntry(...)`, the same bounded `active` queue (`maxActive = 100`), the same Studio resolution endpoint (`POST /api/breakpoints/pending/:id/resolve`, accepting optional `modifiedBody` and validated `modifiedStatusCode` in `100..599`), and identical fail-safe lifecycle invariants.

### State Machine

```mermaid
stateDiagram-v2
    [*] --> RequestGate: Request passes 413 / SSRF / Budget gates
    RequestGate --> UpstreamDispatch: No request rule match
    RequestGate --> QueueFull503: Active queue at maxActive (100)
    RequestGate --> PausedRequest: Rule matches (phase request or both)

    PausedRequest --> UpstreamDispatch: Resume original (tag breakpoint-resumed)
    PausedRequest --> UpstreamDispatch: Edit JSON + Resume (re-parse, tag breakpoint-edited)
    PausedRequest --> MockedRequest: Return $0 synthetic mock (no upstream call)
    PausedRequest --> Aborted: Abort (499) / Timeout (408) / Disconnect / Shutdown

    UpstreamDispatch --> StreamPassthrough: Upstream SSE stream (zero-buffer)
    UpstreamDispatch --> ResponseGate: Non-streaming JSON or text response

    ResponseGate --> DeliverResponse: No response rule match
    ResponseGate --> QueueFull503: Active queue at maxActive (100)
    ResponseGate --> PausedResponse: Rule matches (phase response or both)

    PausedResponse --> DeliverResponse: Resume original (x-glassbox-breakpoint response-resumed)
    PausedResponse --> DeliverResponse: Edit body/modifiedStatusCode + Resume (re-parse, response-edited)
    PausedResponse --> MockedResponse: Return synthetic mock (response-mocked)
    PausedResponse --> Aborted: Abort (499) / Timeout (408) / Disconnect / Shutdown

    StreamPassthrough --> [*]
    DeliverResponse --> [*]
    MockedRequest --> [*]
    MockedResponse --> [*]
    QueueFull503 --> [*]
    Aborted --> [*]
```

### Key Safety Invariants

1. **Bounded Shared Active Queue (`maxActive = 100` → HTTP `503`):** `BreakpointManager` caps simultaneous paused entries (across both request and response phases combined) at `100` (configurable). When the queue is full, `createPausedEntry()` throws `BreakpointQueueFullError` and new matching requests/responses fail fast with HTTP `503 Service Unavailable` instead of exhausting process memory.
2. **Fail-Safe Auto-Abort Timeout (HTTP `408`):** Both `pauseRequest()` and `pauseResponse()` clamp `timeoutSec` into `[5, 600]` seconds (default `120s`). On expiry, the entry is removed from `this.active` and resolves to `{ action: 'abort', abortStatusCode: 408, ... }` rather than silently forwarding upstream spend or delivering an uninspected response unattended.
3. **Client-Disconnect Release (`abortIfPending`):** `proxy.ts` wires `req`/`res` `close` listeners to `breakpoints.abortIfPending(id)` in both request and response phases. If the calling SDK times out or cancels while paused, the timer is cleared, the queue slot is freed immediately, and `breakpoint_resolved` is emitted to the Studio UI.
4. **Non-Blocking Event Loop Timers & Graceful Shutdown:** Every timeout handle invokes `timer.unref?.()`, and `startServer().close()` calls `breakpoints.cancelAll()` + `server.closeAllConnections?.()`, clearing every timer and closing sockets cleanly on `SIGINT`/`SIGTERM`.
5. **Atomic Single-Resolution:** `resolve(id, resolution)` deletes the entry from `this.active` and calls `clearTimeout(entry.timer)` *before* invoking `entry.resolve(resolution)`. Duplicate Studio clicks receive HTTP `404` cleanly without double-sending HTTP responses.
6. **Memory Bounding:** `readRawBody(req, settings.security.maxBodyBytes)` executes before request breakpoint matching, and non-streaming responses are only paused for text/JSON payloads within proxy limits.
7. **Real-Time Studio Push, Downstream Re-Parsing & Audit Trail:**
   - `proxy.ts` emits `breakpoint_paused` (including `phase`, `responseStatusCode`, and `responseBody` for response pauses) and `breakpoint_resolved` over `TraceEventBus` (`/api/stream` SSE).
   - **Request mutation:** When `resolution.modifiedBody` is supplied, `proxy.ts` updates `parsedBody`, rebuilds `rawBodyBuf`, strips stale `content-encoding`, re-runs `parseProviderRequest()` (so mutated models, prompts, and tool schemas flow accurately into routing, context X-Ray, and SQLite), and tags the trace with `breakpoint-edited`.
   - **Response mutation:** When `resolution.modifiedBody` and/or `resolution.modifiedStatusCode` (validated `100..599` in `api.ts`) is supplied, `proxy.ts` re-serializes the response buffer, updates `finalHttpStatus`, re-runs `parseProviderResponse()` so SQLite traces and recorded cassettes reflect the delivered reply, sets `x-glassbox-breakpoint` (`response-edited`, `response-resumed`, `response-mocked`, or `response-aborted`), and tags the trace (`breakpoint-response-edited`, `breakpoint-response-resumed`, `breakpoint-response-mocked`, or `breakpoint-response-aborted`).

## Alternatives Considered

| Alternative | Why Rejected |
| --- | --- |
| **Fail-open (`resume`) on timeout** | Initially used in early drafts, but creates a dangerous footgun: if a developer arms a breakpoint to catch a destructive tool call or expensive loop and steps away, silently forwarding the uninspected call to a paid upstream API or delivering an unsafe reply violates the principle of least surprise and safety. |
| **Buffer full SSE responses to pause streaming replies** | Buffering every chunk of an upstream SSE stream before sending bytes to the client breaks Glassbox's core zero-buffering SSE pass-through invariant, destroys TTFT accuracy, and risks client stream idle timeouts. Restricting response-side breakpoints to non-streaming JSON/text responses keeps SSE streaming instant while unlocking full response mutation for standard calls. |
| **Persist paused requests to SQLite and poll from workers** | Adds write amplification and multi-process coordination complexity for a single-process local proxy; live HTTP `ServerResponse` handles are inherently bound to the handling process. |

## Consequences

### Positive
- True **bidirectional** live MitM debugging for OpenAI, Anthropic, Gemini, Azure OpenAI, AWS Bedrock Converse, Ollama, and HTTP MCP traffic—supporting both outbound request editing/mocking/aborting and inbound non-streaming response body + HTTP status code mutation.
- Response-side rules match against both declared input `tools` and LLM-emitted `outputToolCalls`, letting developers pause right when a model decides to call a dangerous tool (e.g., `drop_table` or `shell_exec`) and inspect or modify the tool arguments before the agent executes them.
- Fail-safe `408` timeout, shared `maxActive = 100` cap, and `abortIfPending` disconnect cleanup eliminate unbounded RAM growth, leaked sockets, and accidental unattended upstream spend.

### Negative & Known Limitations
- **Streaming SSE responses are not yet intercepted on the response side:** To preserve zero-buffering SSE latency and accurate TTFT metrics, response-side breakpoints (`phase: 'response'` or `'both'`) currently pause non-streaming JSON/text responses only; streaming SSE response interception is not yet buffered.
- **Unattended runs with armed breakpoints will time out (`408`):** Developers should disarm breakpoints before leaving long-running background agent jobs unattended.
- **Client-side HTTP timeouts still apply:** If the calling SDK configures a 10-second request timeout and the developer takes 25 seconds to edit the JSON, the caller aborts its connection (and `abortIfPending` immediately cleans up the breakpoint).
- **Single-process in-memory queue:** Paused requests and responses live in process RAM and are not shared across multiple Glassbox instances.
