# ADR-0004: Full-Prefix Prompt Cache-Busting Diffing & Anthropic `cache_control` Linting

- **Status:** Accepted (Updated with Anthropic `cache_control` Breakpoint Linter & AWS Bedrock Converse Cache Tracking)
- **Date:** 2026-12-07
- **Modules:** `src/core/cache-analyzer.ts`, `src/core/parsers/anthropic.ts`, `src/core/parsers/bedrock.ts`, `src/core/pricing.ts`, `src/server/proxy.ts`, `src/db/store.ts`

## Context

Prompt caching (Anthropic `cache_control`, AWS Bedrock Converse prompt caching, OpenAI/Azure automatic KV prefix caching, Gemini context caching) discounts repeated input prefixes by 50%–90% and cuts TTFT significantly. In multi-turn agent loops, however, prompt caching frequently fails or breaks **silently** in two distinct ways:
1. **Prefix divergence across consecutive turns:**
   - A developer interpolates `Current timestamp: ${new Date().toISOString()}`, a per-request `UUID`, or a `trace_id` near the top of the system prompt.
   - Dynamic tool registries reorder `tools[]` declarations between turns (`tool_schema_order`) or mutate a tool's description/schema (`tool_schema_edit`), invalidating the entire downstream KV cache (tools sit at the very front of Anthropic and OpenAI prompt cache prefixes).
   - An agent rewrites or mutates an earlier user/assistant message in the conversation history (`message_prefix`) instead of strictly appending.
2. **Misconfigured explicit cache markers on Anthropic Messages API:**
   - Unlike OpenAI's automatic KV caching, Anthropic requires explicit `cache_control: { "type": "ephemeral" }` breakpoints—so large prompts (`>= 1024` tokens) with `0` markers leave 90% input discounts on the table without any API warning.
   - Declaring more than Anthropic's hard limit of **4** `cache_control` breakpoints across `system`, `tools`, and `messages` triggers an HTTP `400` rejection.

Relying solely on provider-reported `cached_tokens` telemetry is insufficient for debugging because:
1. Providers report *that* `cached_tokens === 0`, never *why* or *at which exact prefix section/line* the cache diverged.
2. Some providers/endpoints (Ollama, older OpenAI-compatible gateways, streaming responses without `stream_options.include_usage`) omit cached token counts altogether.
3. On both **Anthropic Messages API** (`cache_read_input_tokens` / `cache_creation_input_tokens`) and **AWS Bedrock Converse** (`cacheReadInputTokens` / `cacheWriteInputTokens`), base `input_tokens` / `inputTokens` excludes cached reads and cache writes (which carry a 1.25× write surcharge), causing naive calculators to under-report total input tokens and miscompute cache economics.

## Decision

We implemented a deterministic, zero-dependency **full-prefix consecutive-turn analyzer** paired with an **Anthropic `cache_control` Breakpoint Linter** in `src/core/cache-analyzer.ts` and accurate provider cache read/write billing across `src/core/parsers/anthropic.ts`, `src/core/parsers/bedrock.ts`, and `src/core/pricing.ts`, running inline during trace finalization/persistence (`finalizeTrace()` and `persistTraceAndGuardrails()` in `src/server/proxy.ts`) and across full sessions in `GlassboxStore.getSessionWaterfall()`.

### 1. Consecutive-Turn Full-Prefix Detection (`analyzePromptCacheBreak(prev, curr)`)

1. **Eligibility & Comparison Guard:**
   - Skips comparisons across different `provider`, `model`, or `agentName` values, and skips `mcp` / `mcp:*` traces or error turns so multi-agent handoffs or failed requests never emit false positives.
2. **Ordered Full-Prefix Inspection (matching provider KV prefix order):**
   - **Stage A — `tools[]` Schema Prefix (`tool_schema_order` / `tool_schema_edit`):** Compares serialized tool definitions between consecutive turns. If the exact same tool set appears in a different order, flags `tool_schema_order`; if a tool schema/description mutated in place, flags `tool_schema_edit` with the diverging tool diff snippet.
   - **Stage B — `systemPrompt` Prefix (`timestamp` / `uuid` / `request_id` / `dynamic_edit`):**
     - Requires both trimmed system prompts to be at least `80` characters; skips if identical.
     - Runs $O(N)$ forward prefix scan (`divergeOffset`) + backward suffix scan (`suffixMatch`) so a dynamic token on line 1 of a 3,000-character prompt is still recognized as the same template (`overlapRatio >= 0.55`).
     - Computes exact `divergeLine` and extracts a localized window (`prevSnippet`, `currSnippet`) classified via targeted regexes (`timestamp`, `uuid`, `request_id`, or `dynamic_edit`).
   - **Stage C — Shared Conversation `messages` Prefix (`message_prefix`):** When `tools[]` and `systemPrompt` match intact, inspects the shared prefix of prior `messages[0..k]` to detect in-place edits or rewrites to earlier conversation turns that invalidate cached history.
3. **Accurate Downstream Waste Estimation:**
   - Calculates downstream invalidated prefix tokens (accounting for all tokens following the divergence point and factoring in `curr.cachedTokens` when reported by the provider) and emits a structured `CACHE_PREFIX_BROKEN` diagnostic warning with culprit category, line/section, wasted token/USD estimate, and remediation advice.

### 2. Anthropic `cache_control` Breakpoint Linter (`lintAnthropicCacheControl`)

Invoked inside `finalizeTrace()` for every `provider === 'anthropic'` request (`lintAnthropicCacheControl(requestBody, analysis.breakdown.totalInputTokens, model)`):

1. **Structural Marker Walk:** Counts `cache_control` object markers across top-level `body.cache_control`, `system[]` content blocks, `tools[]` entries, and `messages[].content[]` blocks.
2. **Excess Marker Violation (`CACHE_CONTROL_INVALID`, `severity: 'critical'`):** When `cacheControlCount > 4`, emits a critical diagnostic warning explaining Anthropic's hard 4-breakpoint maximum (which causes HTTP `400` rejections) and recommending placement on the last tool definition, static system prompt end, and up to 2 stable conversation turns.
3. **Missing Marker Opportunity (`CACHE_CONTROL_MISSED`, `severity: 'warn'`):** When `cacheControlCount === 0` and `estimatedPromptTokens >= 1024`, resolves the model's exact pricing delta via `resolveModelPricing(model, 'anthropic')` (`inputPer1M - cachedInputPer1M`), calculates estimated per-turn USD savings on cache hits, and emits a warning with a copy-paste `cache_control: { "type": "ephemeral" }` recommendation (rendered with a one-click copy action in Studio's `TraceInspectorDrawer`).
4. **Valid Configuration (1–4 markers):** Emits zero linter warnings.

### 3. Anthropic & AWS Bedrock Converse Cache Read/Write Billing

- **Anthropic (`src/core/parsers/anthropic.ts`):** Extracts `cache_read_input_tokens` and `cache_creation_input_tokens` across JSON responses and SSE (`message_start`/`message_delta`), setting `inputTokens = uncachedInput + cacheRead + cacheCreation`, `cachedTokens = cacheRead`, and `cacheCreationTokens = cacheCreation`.
- **AWS Bedrock Converse (`src/core/parsers/bedrock.ts`):** Extracts `usage.cacheReadInputTokens` and `usage.cacheWriteInputTokens` (plus snake_case variants) across both non-streaming JSON responses and Converse stream `metadata.usage` frames, applying the same additive total (`inputTokens = uncachedInput + cacheReadInputTokens + cacheWriteInputTokens`) and mapping them to `cachedTokens` and `cacheCreationTokens`.
- **Unified Pricing (`src/core/pricing.ts`):** Normalizes Bedrock cross-region prefixes (`us.`, `eu.`, `ap.`, `global.`, etc.) and version/context suffixes (`-v1:0`, `:0`, `:0:300k`), and `calculateCost(..., cacheCreationTokens)` bills cache reads at `cachedInputPer1M` and cache creation/write tokens at `1.25 × inputPer1M`.

## Alternatives Considered

| Alternative | Why Rejected |
| --- | --- |
| **System-prompt-only diffing** | Misses two major real-world causes of agent cache misses: dynamic `tools[]` array reordering (e.g., non-deterministic MCP tool discovery) and in-place history mutations. |
| **Alert only when provider `cached_tokens == 0`** | Cannot localize *where* the prefix diverged, cannot distinguish missing `cache_control` markers from broken prefixes, and fails when providers omit cache telemetry. |
| **Exact BPE tokenization (`tiktoken`)** | Adds multi-megabyte WASM/dictionary assets and runtime dependencies; character/CJK/JSON-aware heuristic estimation is sufficient for directional waste and savings diagnostics while preserving zero runtime dependencies. |

## Consequences

### Positive
- Pinpoints exact prefix breaks across **`tools[]` ordering/edits, `systemPrompt` mutations, and `message_prefix` rewrites** in <0.5 ms per turn with zero external dependencies.
- Catches both **unconfigured caching** (`CACHE_CONTROL_MISSED` with per-turn USD savings estimate) and **HTTP 400-inducing over-marking** (`CACHE_CONTROL_INVALID`) on Anthropic requests before production bills climb.
- Accurately accounts for cache reads and 1.25× cache writes across both **Anthropic Messages** and **AWS Bedrock Converse**, eliminating cross-agent/cross-model/MCP false positives and surfacing metrics in both `TraceInspectorDrawer` and `SessionsView`.

### Negative & Known Limitations
- **Estimated, not invoiced, waste/savings:** `estimatedWastedUsd` and `CACHE_CONTROL_MISSED` savings use heuristic token counts (~4 chars/token with CJK/JSON adjustments) rather than bundled BPE vocabularies, and do not model model-specific per-block minimum thresholds (e.g., 1,024 vs 2,048 tokens on smaller Claude variants) or ephemeral TTL expirations (5-minute / 1-hour windows).
- **Linter scope:** `lintAnthropicCacheControl` validates marker presence (`0` on ≥1,024 tokens) and count bounds (`> 4`) on Anthropic Messages requests; it does not yet simulate Anthropic's exact prefix-block byte boundaries or Bedrock `cachePoint` placement rules.
