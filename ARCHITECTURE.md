# Glassbox Architecture (v1.0)

Glassbox is designed around four strict engineering constraints:
1. **Zero native C++ dependencies** — works out-of-the-box on Windows, macOS, and Linux via built-in `bun:sqlite` or Node.js `node:sqlite`, including native **SQLite FTS5** full-text search.
2. **Zero proxy buffering latency** — SSE streams are forwarded chunk-by-chunk as bytes arrive from upstream while parsing deltas and emitting throttled live UI updates in parallel.
3. **Privacy & security by default** — secrets and PII are redacted before touching SQLite; SSRF protection guards `/proxy/*` targets; optional constant-time Bearer token auth protects `/api/*`.
4. **Protocol-agnostic local observability** — supports direct reverse proxying (OpenAI, Anthropic, Gemini, Ollama, MCP HTTP), zero-config wrapping (`glassbox wrap`), transparent stdio MCP interception (`glassbox mcp-wrap`), and native OpenTelemetry OTLP/HTTP ingestion (`POST /v1/traces`).

## Module Map

```text
src/
├── core/
│   ├── types.ts          # Canonical domain types (Trace, Breakpoint, Routing, Matrix, OTLP, DB Health)
│   ├── security.ts       # SSRF URL/IP guard, constant-time auth token verification, trusted host registry
│   ├── pricing.ts        # Built-in model catalog + runtime custom pricing overrides & context limits
│   ├── tokenizer.ts      # Prompt bucket breakdown & automated diagnostic rules
│   ├── cache-analyzer.ts # Consecutive-turn system prompt prefix diff & cache-busting detection
│   ├── routing.ts        # Model aliasing, smart cost auto-downgrade, retryable HTTP & failover helpers
│   ├── otlp-ingest.ts    # Native OpenTelemetry OTLP/HTTP JSON span parser (gen_ai.*, ai.*, llm.*)
│   ├── guardrails.ts     # Pre-request HTTP 402 circuit breaker & post-trace budget/loop/PII alerts
│   ├── redactor.ts       # Secret & PII masker (API keys, JWT, email, Luhn CC, SSN)
│   ├── diff.ts           # Line-level LCS diff + cost/latency/token deltas
│   ├── recorder.ts       # Canonical SHA-256 cassette cache key generator
│   ├── chaos.ts          # Probabilistic HTTP fault injection & error envelopes
│   ├── evaluator.ts      # 12 assertion types (incl. llm_judge rubric scorer) & CI reporters
│   ├── exporter.ts       # JSONL, OpenTelemetry OTLP, and standalone HTML exporters
│   ├── seed.ts           # Multi-agent demo dataset generator
│   └── parsers/
│       ├── openai.ts     # Chat Completions + Responses API JSON/SSE parser
│       ├── anthropic.ts  # Messages API + thinking/tool_use JSON/SSE parser
│       ├── gemini.ts     # generateContent + streamGenerateContent JSON/SSE parser
│       ├── mcp.ts        # MCP JSON-RPC 2.0 request/response parser
│       └── index.ts      # Provider auto-detection & unified parser facade
├── db/
│   ├── sqlite-adapter.ts # Dual-runtime native SQLite bridge (bun:sqlite / node:sqlite)
│   └── store.ts          # Migrations, FTS5 sync, server pagination/sorting, prune, VACUUM, waterfall
├── server/
│   ├── events.ts         # Live SSE event bus (trace_start, trace_delta, trace, breakpoint_*, alert)
│   ├── breakpoints.ts    # In-flight request pause/mutate/mock/abort state machine with auto-timeout
│   ├── proxy.ts          # Reverse proxy pipeline (Body Limit -> SSRF -> Budget 402 -> Breakpoint -> Chaos -> Routing/Failover -> Replay -> Upstream SSE -> Cache Analyzer -> Store)
│   ├── api.ts            # Studio REST API, Time-Travel Replay, Eval Matrix Arena, Breakpoints, DB Health, MCP Ingest
│   ├── static.ts         # Static SPA asset server with path-traversal protection
│   └── index.ts          # Unified HTTP server (/v1/traces OTLP, proxy paths, auth-gated /api/*, static UI)
├── cli/
│   ├── wrap.ts           # Zero-config `glassbox wrap -- <cmd>` env injector & post-run summary
│   ├── mcp-wrap.ts       # Transparent stdio JSON-RPC 2.0 `glassbox mcp-wrap -- <mcp-cmd>` relay
│   └── index.ts          # ANSI-styled CLI entrypoint (start, demo, wrap, mcp-wrap, stats, eval, export, doctor)
└── index.ts              # Programmatic TypeScript library exports

web/src/
├── lib/                  # Typed API client (Bearer auth + UnauthorizedError), snippets, types
└── components/
    ├── Layout.tsx        # Sidebar navigation (11 views), live SSE indicator, proxy mode switcher
    ├── TracesView.tsx    # Live streaming rows, FTS5 search, sortable server-paginated table
    ├── traces/           # Modular Inspector Drawer, MarkdownRenderer, JsonTreeViewer, QuickStartCards
    ├── BreakpointsView.tsx & BreakpointInterceptModal.tsx
    ├── GatewayRoutingView.tsx
    ├── SessionsView.tsx  # Gantt Waterfall + Interactive SVG Execution DAG + Cache-Busting Health
    ├── EvalsView.tsx     # CI Eval Studio + Eval Matrix Arena + llm_judge rubric assertions
    ├── CompareView.tsx, ReplayView.tsx, PromptsView.tsx, GuardrailsView.tsx, ChaosCassettesView.tsx, AnalyticsView.tsx
    └── SettingsModal.tsx # PII Redaction, DB Health + Retention Prune/VACUUM, Security Hardening & Exports
```

## Reverse Proxy Request Pipeline (`src/server/proxy.ts`)

1. **Body Ingestion & Size Guard**: Reads raw request body enforcing `settings.security.maxBodyBytes` (returns HTTP `413` on overflow).
2. **Provider Classification & SSRF Guard**: Detects provider (`openai`, `anthropic`, `gemini`, `ollama`, `mcp`, `custom`), resolves upstream target, and validates against `validateProxyTargetUrl()` (blocking loopback, RFC1918 private CIDRs, and `169.254.0.0/16` metadata endpoints unless explicitly permitted or configured in `settings.upstreams`).
3. **Pre-Request Budget Circuit Breaker**: Evaluates session/daily USD guardrails; if `blockOnBudgetExceeded` is enabled and threshold is exceeded, short-circuits with HTTP `402`.
4. **Interactive In-Flight Breakpoint Gate**: Matches active `BreakpointRule`s; if hit, pauses the HTTP promise in `BreakpointManager`, emits `breakpoint_paused` over SSE, and awaits developer resolution (`resume` with optional mutated JSON body, synthetic `mock` response, or `abort`).
5. **Chaos Injection Gate**: When in `chaos` mode (or `chaos.enabled`), applies artificial latency/jitter and probabilistically returns provider-accurate `429`/`500`/`503` envelopes.
6. **Smart Model Routing & Aliasing**: Applies model aliases (`routing.aliases`), optional smart cost auto-downgrade for simple short turns, and resolves fallback chain candidates (`routing.fallbackChains`).
7. **Deterministic Cassette Replay**: In `replay` mode, hashes the canonical normalized prompt with SHA-256 and returns matching SQLite cassettes at `$0.00` (`x-glassbox-cache: HIT`).
8. **Upstream Execution with Retries & Cross-Model Failover**: Attempts primary model with exponential backoff retries on `408`/`429`/`5xx`, seamlessly advancing through fallback models on exhaustion and tagging `fallback:<from>-><to>`.
9. **Zero-Latency SSE Streaming**: Pipes upstream SSE chunks immediately to the caller while emitting `trace_start` and throttled (100ms) `trace_delta` events to the Studio UI.
10. **Post-Processing, Prompt Cache-Busting Analysis & Storage**:
    - Masks secrets/PII via `redactJson` before persistence.
    - Runs Context Window X-Ray (`analyzeContext`) and consecutive-turn Prompt Cache-Busting comparison (`analyzePromptCacheBreak`).
    - Persists `TraceRecord` to SQLite + FTS5 index, evaluates post-trace guardrails, triggers periodic retention pruning if enabled, and broadcasts final `trace` event over `/api/stream`.
