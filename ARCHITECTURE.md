# Glassbox Architecture (v1.0)

Glassbox is designed around four strict engineering constraints:
1. **Zero native C++ dependencies** — works out-of-the-box on Windows, macOS, and Linux via built-in `bun:sqlite` or unflagged Node.js `node:sqlite` (`>= 22.13.0`), including hardened native **SQLite FTS5** full-text search.
2. **Zero proxy buffering latency** — SSE streams are forwarded chunk-by-chunk as bytes arrive from upstream while parsing incremental deltas (with per-stream line buffering) and emitting throttled live UI updates in parallel, wired to client disconnect `AbortController`s.
3. **Defense-in-depth local privacy & security by default** — secrets and PII are redacted before touching SQLite (with header secret scrubbing—including Azure `api-key`—separated from payload PII alerts); hardened exact-origin + IPv6/DNS SSRF protection guards proxy, fallback, and webhook targets (with configurable `allowPrivateUpstreams` opt-in for internal VPC webhooks); strict localhost/same-origin CORS + CSRF protection guards mutating API routes; optional constant-time Bearer token auth protects `/api/*`, `POST /v1/traces`, and `/proxy/*`.
4. **Protocol-agnostic local observability** — supports direct reverse proxying (OpenAI Chat Completions & Responses API, Anthropic, Google Gemini, **Azure OpenAI**, **AWS Bedrock Converse**, Ollama, MCP HTTP + Streamable HTTP SSE), zero-config wrapping (`glassbox wrap`), verbatim bidirectional stdio MCP interception (`glassbox mcp-wrap`), and native OpenTelemetry OTLP/HTTP JSON ingestion (`POST /v1/traces`, plain or `gzip`/`deflate`).

## Module Map

```text
src/
├── core/
│   ├── types.ts          # Canonical domain types (Provider incl. azure/bedrock, BreakpointPhase/modifiedStatusCode, CACHE_CONTROL_* diagnostics, Routing, Matrix, OTLP, strictReplay, DB Health)
│   ├── security.ts       # Exact-origin + IPv6 hex + DNS SSRF guard, localhost CORS/CSRF check, constant-time auth token verification
│   ├── pricing.ts        # 2026 model catalog + AWS Bedrock cross-region normalization (Claude & Amazon Nova) + 1.25x cache creation/write billing + custom overrides
│   ├── tokenizer.ts      # CJK/JSON-aware prompt bucket breakdown & automated diagnostic rules (incl. current-turn REPEATED_TOOL_LOOP)
│   ├── cache-analyzer.ts # Full-prefix consecutive-turn diffing (tools[] order/edit, systemPrompt, message_prefix) + Anthropic cache_control breakpoint linter (lintAnthropicCacheControl)
│   ├── routing.ts        # Model aliasing, smart cost auto-downgrade, same-protocol failover safety & retryable HTTP helpers
│   ├── otlp-ingest.ts    # Native OTLP/HTTP JSON span parser (gen_ai.*, ai.*, llm.*, kvlist/bytes, exception events, tool calls)
│   ├── guardrails.ts     # Pre-request HTTP 402 circuit breaker, post-trace budget/loop/PII alerts, alert dedup & SSRF-configurable webhooks
│   ├── redactor.ts       # Secret & PII masker (API/Google keys, JWT, email, Luhn CC, SSN, cookies; DAG-safe WeakSet)
│   ├── diff.ts           # Prefix/suffix-trimmed LCS line diff + cost/latency/token deltas
│   ├── recorder.ts       # Canonical SHA-256 cassette cache key generator (normalizing volatile toolCallIds & generation params)
│   ├── chaos.ts          # Probabilistic HTTP fault injection, Retry-After hints, stream corruption & provider-accurate error envelopes
│   ├── evaluator.ts      # 12 assertion types (incl. real async LLM-as-a-Judge + transparent offline heuristic fallback) & CI reporters
│   ├── exporter.ts       # Collision-free SHA-256 OTLP, JSONL, standalone HTML, Markdown, and HAR 1.2 (exportTracesToHar) exporters
│   ├── seed.ts           # Multi-agent demo dataset generator (with valid streamed SSE cassettes)
│   └── parsers/
│       ├── openai.ts     # Chat Completions + Responses API JSON/SSE parser + Azure deployment name extraction from /openai/deployments/<name>/
│       ├── anthropic.ts  # Messages API + thinking/redacted_thinking/tool_use + cache_read/cache_creation token accounting (JSON & SSE)
│       ├── gemini.ts     # generateContent + streamGenerateContent (SSE & JSON-array), thoughtsTokenCount & snake_case REST support
│       ├── bedrock.ts    # AWS Bedrock Converse & converse-stream parser (URL-decoded model ID, toolConfig, reasoningContent, toolUse, additive cacheRead/cacheWrite tokens)
│       ├── mcp.ts        # MCP JSON-RPC 2.0 request/response, batch arrays, result.isError & Streamable HTTP SSE parser
│       └── index.ts      # Path-prioritized provider auto-detection (Bedrock, Azure, Anthropic, Gemini, OpenAI, Ollama, MCP) & unified parser facade
├── db/
│   ├── sqlite-adapter.ts # Dual-runtime native SQLite bridge (bun:sqlite / node:sqlite) with WAL, busy_timeout=5000, synchronous=NORMAL
│   └── store.ts          # Idempotent migrations, hardened FTS5 + LIKE fallback, projected SQL queries, transactional importCassettes/prune/seed, VACUUM, waterfall
├── server/
│   ├── events.ts         # Bounded live SSE event bus (100 client cap, >2MB stalled-client eviction, lightweight TraceSummary broadcasts)
│   ├── breakpoints.ts    # Bounded (maxActive=100, HTTP 503) fail-safe (HTTP 408 timeout + disconnect abort) bidirectional request & response breakpoint state machine
│   ├── proxy.ts          # Reverse proxy pipeline (413/gzip -> SSRF+DNS -> Budget 402 -> Req Breakpoint -> Chaos -> Routing/Failover -> strictReplay -> Upstream -> Res Breakpoint -> Cache X-Ray/Linter -> Store)
│   ├── api.ts            # Localhost-CORS/CSRF-hardened Studio REST API, Replay, Matrix Arena, Breakpoints (modifiedStatusCode), Cassette Export/Import, HAR 1.2 Export, DB Health, MCP Ingest
│   ├── static.ts         # Static SPA asset server with path-traversal protection
│   └── index.ts          # Unified HTTP server (gzipped /v1/traces OTLP + 415 protobuf hint, proxy paths, auth gates, defaultSessionId/AgentName, closeAllConnections)
├── cli/
│   ├── wrap.ts           # Zero-config `glassbox wrap -- <cmd>` (Windows PATHEXT resolution, signal forwarding, session-scoped summary)
│   ├── mcp-wrap.ts       # Verbatim-byte bidirectional stdio JSON-RPC 2.0 `glassbox mcp-wrap -- <mcp-cmd>` relay (incl. batch & server RPCs)
│   └── index.ts          # ANSI-styled CLI entrypoint (start, demo, wrap, mcp-wrap, stats, eval, export [incl. har], cassettes [export|import], doctor)
└── index.ts              # Programmatic TypeScript library exports

web/src/
├── main.tsx              # React 19 root wrapped in GlassboxErrorBoundary (Copy Error + Reload)
├── lib/                  # Typed API client (Bearer auth + Blob downloads + AbortSignal + importCassettes), shell-safe snippets (incl. Azure & Bedrock), synced types
└── components/
    ├── Layout.tsx        # Collapsible responsive sidebar (11 views), live SSE indicator, proxy mode switcher, ARIA-labeled controls
    ├── TracesView.tsx    # Decoupled SSE + 250ms debounced FTS5 search, multi-provider filter (incl. Azure & Bedrock), sortable server-paginated table
    ├── traces/           # Modular Inspector Drawer (cache write/read metrics, CACHE_CONTROL_* copy snippets), safe MarkdownRenderer, paginated JsonTreeViewer, QuickStartCards
    ├── BreakpointsView.tsx & BreakpointInterceptModal.tsx  # Bidirectional Req/Res/Both rules, modifiedStatusCode editor, Request Context preview, provider mock templates
    ├── GatewayRoutingView.tsx
    ├── SessionsView.tsx  # Gantt Waterfall + Interactive SVG Execution DAG (direct span Inspect) + Cache-Busting Health
    ├── EvalsView.tsx     # CI Eval Studio + Eval Matrix Arena (explicit Sandbox vs Live toggle + judgeMode badges)
    ├── ChaosCassettesView.tsx  # Chaos controls, Strict Replay (404) toggle, Cassette JSON Export/Import & Cassette Inspector dialog
    ├── CompareView.tsx, ReplayView.tsx, PromptsView.tsx, GuardrailsView.tsx, AnalyticsView.tsx
    └── SettingsModal.tsx # Upstreams (incl. Azure & Bedrock), PII Redaction, DB Health + Prune/VACUUM, Security Hardening, HAR 1.2 & Markdown Blob Exports

.github/actions/eval-gate/
└── action.yml            # Zero-external-action composite GitHub Action running `glassbox eval --format markdown`, Job Summary & sticky PR comment
examples/
├── bedrock-converse.ts   # AWS Bedrock Converse API tracing example (toolConfig + inferenceConfig)
├── cache-bust-repro.ts   # Reproducible CACHE_PREFIX_BROKEN demo script
└── vercel-otlp-demo.ts   # Zero-API-key OTLP/HTTP trace ingestion demo
```

## Reverse Proxy Request Pipeline (`src/server/proxy.ts`)

1. **Body Ingestion, Decompression & Size Guard**: Reads raw request body enforcing `settings.security.maxBodyBytes` (returns HTTP `413` on overflow) and decompresses incoming `gzip`/`deflate`/`br` JSON payloads when needed.
2. **Provider Classification, Auth & Hardened SSRF Guard**: Detects provider (`bedrock`, `azure`, `anthropic`, `gemini`, `openai`, `ollama`, `mcp`, `custom`), matches `/openai/deployments/` and `/model/<id>/converse(-stream)?` in `isProxyPath()`, enforces Bearer auth on `/proxy/*` when `--auth-token` is enabled, resolves upstream target (including `AZURE_OPENAI_ENDPOINT` / `AWS_BEDROCK_ENDPOINT`), and validates against `validateProxyTargetUrlWithDns()` (exact-origin trust on configured native provider routes only—never `/proxy/*` or `x-glassbox-upstream`; blocks loopback, RFC1918/CGNAT, IPv4-mapped IPv6 hex, trailing-dot internal hosts, metadata IPs, and private DNS resolutions with HTTP `403`).
3. **Pre-Request Budget Circuit Breaker**: Evaluates session/daily USD guardrails; if `blockOnBudgetExceeded` is enabled and threshold is exceeded, short-circuits with HTTP `402`.
4. **Bounded Interactive Request-Side Breakpoint Gate (`phase: 'request' | 'both'`)**: Matches active `BreakpointRule`s for the request phase; enforces shared `maxActive = 100` (HTTP `503` if full), pauses via `pauseRequest()`, emits `breakpoint_paused` over SSE, wires client disconnect to `abortIfPending`, and awaits resolution (`resume` with optional mutated JSON body, provider-aware `$0` synthetic `mock`, manual `abort`, or fail-safe HTTP `408` timeout abort).
5. **Chaos Injection Gate**: When in `chaos` mode (or `chaos.enabled`), applies artificial latency/jitter, optional `corruptStream` disruption, and probabilistically returns provider-accurate `429`/`500`/`503` envelopes with `Retry-After` hints.
6. **Smart Model Routing & Aliasing**: Applies model aliases (`routing.aliases`), optional smart cost auto-downgrade for simple short turns, and resolves same-protocol-safe fallback chain candidates (`routing.fallbackChains`, incl. Gemini URL path model rewrites).
7. **Deterministic Cassette Replay (`strictReplay` support)**: In `replay` mode, hashes the canonical normalized prompt (normalized `toolCallId`s + generation params) with SHA-256 and returns matching SQLite cassettes at `$0.00` (`x-glassbox-cache: HIT`). When `settings.security.strictReplay` is enabled, a cassette miss returns HTTP `404` instead of falling through to live paid upstream APIs. Cassettes can be exported/imported across machines and CI runners via `glassbox cassettes export|import` or `/api/cassettes/{export,import}`.
8. **Upstream Execution with Abort, Retries & Failover**: Re-validates each fallback `candidateUrl` against SSRF, dispatches with `redirect: 'manual'`, client-disconnect `AbortController`, and `upstreamTimeoutMs`, retrying on `408`/`429`/`5xx` with exponential backoff before advancing through fallback candidates (`fallback:<from>-><to>`).
9. **Zero-Latency SSE Streaming**: Pipes upstream SSE chunks immediately to the caller (capping recorded cassette chunks by `maxBodyBytes`) while running a per-stream line buffer to emit `trace_start` and throttled (100ms) `trace_delta` events; emits clean SSE `event: error` frames on mid-stream upstream failures.
10. **Bounded Interactive Response-Side Breakpoint Gate (`phase: 'response' | 'both'`)**: For non-streaming JSON/text responses, after parsing `outputText` and `outputToolCalls` and before delivering bytes to the caller or recording cassettes, evaluates response-phase rules (matching both declared request `tools` and returned `outputToolCalls`), pauses via `pauseResponse()` under the same `maxActive = 100` / `abortIfPending` / `408` timeout invariants, and supports live body + `modifiedStatusCode` mutation (`x-glassbox-breakpoint: response-edited`), synthetic mocking (`response-mocked`), aborting (`response-aborted`), or unmodified delivery (`response-resumed`).
11. **Post-Processing, Full-Prefix Cache Analysis, `cache_control` Linting & Storage**:
    - Scrubs header secrets (including Azure `api-key` → `[REDACTED:HEADER_SECRET]`) separately from payload PII/secret redaction (`redactJson`, covering `messages`, `tools`, `outputToolCalls`, and OTLP spans) so standard auth headers never trigger fake `PII_LEAK` alerts.
    - Runs Context Window X-Ray (`analyzeContext`), Anthropic & Bedrock Converse `cache_read` + `cache_creation`/`cacheWrite` (1.25×) billing, the Anthropic `cache_control` Breakpoint Linter (`lintAnthropicCacheControl` → `CACHE_CONTROL_MISSED` / `CACHE_CONTROL_INVALID`), and full-prefix consecutive-turn Prompt Cache-Busting comparison (`analyzePromptCacheBreak` across `tools[]`, `systemPrompt`, and `message_prefix`).
    - Persists `TraceRecord` to SQLite + FTS5 index, evaluates deduplicated post-trace guardrails (dispatching alert webhooks with `settings.security.allowPrivateUpstreams` SSRF policy), triggers periodic atomic retention pruning if enabled, and broadcasts a lightweight `TraceSummary` `trace` event over `/api/stream`.
