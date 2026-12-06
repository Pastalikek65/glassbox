# ADR-0004: Consecutive-Turn Prompt Cache-Busting Prefix Diffing (`CACHE_PREFIX_BROKEN`)

- **Status:** Accepted
- **Date:** 2026-12-07
- **Modules:** `src/core/cache-analyzer.ts`, `src/server/proxy.ts`, `src/db/store.ts`

## Context

Prompt caching (Anthropic `cache_control`, OpenAI automatic KV prefix caching, Gemini context caching) discounts repeated input prefixes by 50%–90% and cuts TTFT significantly. In multi-turn agent loops, however, prompt caching frequently breaks **silently**: a developer interpolates `Current timestamp: ${new Date().toISOString()}`, a per-request `UUID`, or a `trace_id` near the top of the system prompt, invalidating the entire downstream KV prefix on every single turn.

Relying solely on provider-reported `cached_tokens` telemetry is insufficient for debugging because:
1. Providers report *that* `cached_tokens === 0`, never *why* or *at which line/character* the prefix diverged.
2. Some providers/endpoints (Ollama, older OpenAI-compatible gateways, streaming responses without `stream_options.include_usage`) omit cached token counts altogether.
3. Teams often notice the bug only weeks later on their monthly invoice.

## Decision

We implemented a deterministic, zero-dependency consecutive-turn prefix analyzer in `src/core/cache-analyzer.ts` that runs both inline during proxy trace persistence (`persistTraceAndGuardrails()` in `src/server/proxy.ts`) and across full sessions in `GlassboxStore.getSessionWaterfall()`.

### Detection Algorithm (`analyzePromptCacheBreak(prev, curr)`)

1. **Minimum Prefix Guard:** Trimmed `prev.systemPrompt` and `curr.systemPrompt` must both be at least `80` characters so trivial prompts are ignored.
2. **Exact-Match Fast Path:** If `prevSys === currSys`, the prefix is 100% cache-intact → return `null`.
3. **Dual Prefix + Suffix Overlap Check:**
   - Scan forward from index `0` to locate the first diverging character offset (`divergeOffset`).
   - Scan backward from the end of both strings to measure shared trailing instructions (`suffixMatch`), ensuring a dynamic timestamp near line 1 of a 3,000-character prompt is still recognized as the same template.
   - Compute `overlapRatio = (divergeOffset + suffixMatch) / Math.max(prevSys.length, currSys.length)`.
   - If `overlapRatio < 0.55`, treat the change as an intentional switch to a different system prompt template (e.g., planner → summarizer) rather than a subtle cache bust, and return `null`.
4. **Exact Line & Culprit Classification:**
   - Compute `divergeLine` by counting newlines before `divergeOffset`.
   - Extract a localized window `[divergeOffset - 24, divergeOffset + 64]` from both turns (`prevSnippet`, `currSnippet`).
   - Classify `suspectedPattern` via targeted regex patterns:
     - `timestamp` — ISO-8601 timestamps or labels like `Current time:` / `timestamp:`
     - `uuid` — RFC 4122 UUIDs
     - `request_id` — `request_id`, `trace_id`, `session_nonce`, `correlation_id`, `run_id`
     - `dynamic_edit` — any other localized mutation inside a shared template
5. **Wasted Token & Cost Estimation:**
   - `wastedTokens = Math.max(estimateTokens(currSys.slice(divergeOffset)), Math.round(estimateTokens(currSys) * 0.65))`
   - Look up per-model rates via `resolveModelPricing(curr.model, curr.provider)` (respecting custom pricing overrides) and compute `perTokenDelta = Math.max(0, inputPer1M - cachedInputPer1M) / 1_000_000`.
   - Emit a structured `CACHE_PREFIX_BROKEN` diagnostic warning with exact line number, culprit category, wasted token/USD estimate, and actionable remediation advice.

## Alternatives Considered

| Alternative | Why Rejected |
| --- | --- |
| **Alert only when provider `cached_tokens == 0`** | Cannot localize *where* the prompt diverged, produces false positives on short prompts below provider cache thresholds (e.g., <1,024 tokens), and fails when providers omit cache telemetry. |
| **Full Myers / LCS diff over the entire multi-turn message array on every request** | $O(N \cdot M)$ memory/CPU spikes on 100k-token conversations; prefix + suffix scanning is strictly $O(N)$ linear time and <0.2 ms per turn. |
| **Exact BPE tokenization (`tiktoken`)** | Adds multi-megabyte WASM/dictionary assets and runtime dependencies; character-based estimation (~4 chars/token) is sufficient for directional waste diagnostics while keeping zero runtime dependencies. |

## Consequences

### Positive
- Pinpoints the exact line, character offset, and diff snippet (`prevSnippet` vs `currSnippet`) causing silent prompt cache invalidation in <0.2 ms per turn.
- Works across all providers (Anthropic, OpenAI, Gemini, Ollama, OTLP-ingested spans) regardless of whether the provider exposes cache read counters.
- Surfaces both per-trace (`TraceInspectorDrawer`) and aggregated session waste (`SessionsView` Cache-Busting Health banner).

### Negative & Known Limitations
- **System prompt scope only:** Currently compares `systemPrompt` between consecutive turns in the same `sessionId`. Dynamic reordering of `tools[]` schemas or mutations inside early user/assistant messages can also bust KV caches and are not yet diffed (tracked as a future enhancement).
- **Estimated, not billed, waste:** `estimatedWastedUsd` reflects the invalidated system prompt slice using heuristic token counts and does not model provider-specific minimum cacheable prefix thresholds (e.g., 1,024 tokens on OpenAI/Anthropic) or TTL expirations (5-minute ephemeral windows).
- **Consecutive-turn pairing:** Compares turn $N$ strictly against turn $N-1$ in `sessionId`. Interleaved multi-agent calls sharing one `sessionId` with alternating system prompts will fall below the `0.55` overlap threshold and skip detection rather than cross-comparing turn $N$ against turn $N-2$.
