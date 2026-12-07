# ADR-0004: Full-Prefix Prompt Cache-Busting Diffing (`CACHE_PREFIX_BROKEN`)

- **Status:** Accepted
- **Date:** 2026-12-07
- **Modules:** `src/core/cache-analyzer.ts`, `src/core/parsers/anthropic.ts`, `src/core/pricing.ts`, `src/server/proxy.ts`, `src/db/store.ts`

## Context

Prompt caching (Anthropic `cache_control`, OpenAI automatic KV prefix caching, Gemini context caching) discounts repeated input prefixes by 50%–90% and cuts TTFT significantly. In multi-turn agent loops, however, prompt caching frequently breaks **silently** across any part of the KV prefix—not just the system prompt:
- A developer interpolates `Current timestamp: ${new Date().toISOString()}`, a per-request `UUID`, or a `trace_id` near the top of the system prompt.
- Dynamic tool registries reorder `tools[]` declarations between turns (`tool_schema_order`) or mutate a tool's description/schema (`tool_schema_edit`), invalidating the entire downstream KV cache (tools sit at the very front of Anthropic and OpenAI prompt cache prefixes).
- An agent rewrites or mutates an earlier user/assistant message in the conversation history (`message_prefix`) instead of strictly appending.

Relying solely on provider-reported `cached_tokens` telemetry is insufficient for debugging because:
1. Providers report *that* `cached_tokens === 0`, never *why* or *at which exact prefix section/line* the cache diverged.
2. Some providers/endpoints (Ollama, older OpenAI-compatible gateways, streaming responses without `stream_options.include_usage`) omit cached token counts altogether.
3. On Anthropic, `usage.input_tokens` excludes both `cache_read_input_tokens` and `cache_creation_input_tokens` (which carry a 1.25× write surcharge), causing naive calculators to under-report total input tokens and miscompute cache economics.

## Decision

We implemented a deterministic, zero-dependency **full-prefix consecutive-turn analyzer** in `src/core/cache-analyzer.ts` paired with accurate provider cache billing in `src/core/parsers/anthropic.ts` and `src/core/pricing.ts`, running both inline during proxy trace persistence (`persistTraceAndGuardrails()` in `src/server/proxy.ts`) and across full sessions in `GlassboxStore.getSessionWaterfall()`.

### Detection Algorithm (`analyzePromptCacheBreak(prev, curr)`)

1. **Eligibility & Comparison Guard:**
   - Skips comparisons across different `provider`, `model`, or `agentName` values, and skips `mcp` / `mcp:*` traces or error turns so multi-agent handoffs or failed requests never emit false positives.
2. **Ordered Full-Prefix Inspection (matching provider KV prefix order):**
   - **Stage A — `tools[]` Schema Prefix (`tool_schema_order` / `tool_schema_edit`):** Compares serialized tool definitions between consecutive turns. If the exact same tool set appears in a different order, flags `tool_schema_order`; if a tool schema/description mutated in place, flags `tool_schema_edit` with the diverging tool diff snippet.
   - **Stage B — `systemPrompt` Prefix (`timestamp` / `uuid` / `request_id` / `dynamic_edit`):**
     - Requires both trimmed system prompts to be at least `80` characters; skips if identical.
     - Runs $O(N)$ forward prefix scan (`divergeOffset`) + backward suffix scan (`suffixMatch`) so a dynamic token on line 1 of a 3,000-character prompt is still recognized as the same template (`overlapRatio >= 0.55`).
     - Computes exact `divergeLine` and extracts a localized window (`prevSnippet`, `currSnippet`) classified via targeted regexes (`timestamp`, `uuid`, `request_id`, or `dynamic_edit`).
   - **Stage C — Shared Conversation `messages` Prefix (`message_prefix`):** When `tools[]` and `systemPrompt` match intact, inspects the shared prefix of prior `messages[0..k]` to detect in-place edits or rewrites to earlier conversation turns that invalidate cached history.
3. **Accurate Downstream Waste & Provider Cache Billing:**
   - Calculates downstream invalidated prefix tokens (accounting for all tokens following the divergence point and factoring in `curr.cachedTokens` when reported by the provider).
   - `anthropic.ts` extracts both `cache_read_input_tokens` and `cache_creation_input_tokens` (JSON & SSE `message_start`/`message_delta`), setting `inputTokens = uncachedInput + cacheRead + cacheCreation`, `cachedTokens = cacheRead`, and `cacheCreationTokens = cacheCreation`.
   - `calculateCost(..., cacheCreationTokens)` bills cache reads at `cachedInputPer1M` and Anthropic cache creation writes at `1.25 × inputPer1M`.
   - Emits a structured `CACHE_PREFIX_BROKEN` diagnostic warning with exact culprit category, line/section, wasted token/USD estimate, and remediation advice.

## Alternatives Considered

| Alternative | Why Rejected |
| --- | --- |
| **System-prompt-only diffing** | Misses two major real-world causes of agent cache misses: dynamic `tools[]` array reordering (e.g., non-deterministic MCP tool discovery) and in-place history mutations. |
| **Alert only when provider `cached_tokens == 0`** | Cannot localize *where* the prefix diverged, produces false positives on short prompts below provider cache thresholds, and fails when providers omit cache telemetry. |
| **Exact BPE tokenization (`tiktoken`)** | Adds multi-megabyte WASM/dictionary assets and runtime dependencies; character/CJK/JSON-aware heuristic estimation is sufficient for directional waste diagnostics while preserving zero runtime dependencies. |

## Consequences

### Positive
- Pinpoints exact prefix breaks across **`tools[]` ordering/edits, `systemPrompt` mutations, and `message_prefix` rewrites** in <0.5 ms per turn with zero external dependencies.
- Eliminates cross-agent/cross-model/MCP false positives and accurately accounts for Anthropic `cache_read_input_tokens` + `cache_creation_input_tokens` (1.25×) billing.
- Works across all providers (Anthropic, OpenAI, Gemini, Ollama, OTLP-ingested spans) and surfaces both per-trace (`TraceInspectorDrawer`) and aggregated session waste (`SessionsView` Cache-Busting Health banner).

### Negative & Known Limitations
- **Estimated, not invoiced, waste:** `estimatedWastedUsd` uses heuristic token counts (~4 chars/token with CJK/JSON adjustments) rather than bundled BPE vocabularies, and does not model provider-specific minimum cacheable prefix thresholds (e.g., 1,024 tokens) or ephemeral TTL expirations (5-minute windows).
- **Explicit `cache_control` breakpoint placement:** Diffs full prefix stability rather than simulating Anthropic's explicit 4-block `cache_control` marker placement rules.
