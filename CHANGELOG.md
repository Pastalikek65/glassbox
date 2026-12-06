# Changelog

All notable changes to Glassbox (`glassbox-dev`) are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-12-07

First public open-source release of **Glassbox** (`glassbox-dev`) — a zero-runtime-dependency, local-first AI agent reverse proxy, interactive breakpoint debugger, prompt cache-busting X-ray, stdio MCP interceptor, smart failover gateway, native OTLP collector, and CI eval studio.

### Core Proxy & Protocol Support
- **Multi-Provider Reverse Proxy**: OpenAI (`/v1/chat/completions`, `/v1/responses`), Anthropic (`/v1/messages`), Google Gemini (`/v1beta/*`), Ollama, MCP HTTP (`/mcp`), and generic `/proxy/*` targets with zero-buffering SSE pass-through, TTFT/TPS capture, `<thinking>` extraction, and streamed tool-call reassembly.
- **Zero-Config CLI Wrappers**:
  - `glassbox wrap -- <cmd>` attaches to a running server or spawns an ephemeral instance, injects `OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`, `GEMINI_API_BASE_URL`, `OLLAMA_HOST`, and `OTEL_EXPORTER_OTLP_*`, and prints a post-run cost/token telemetry summary.
  - `glassbox mcp-wrap -- <mcp-cmd>` transparently relays local stdio JSON-RPC 2.0 MCP frames while forwarding correlated request/response traces to `POST /api/ingest/mcp`.
- **Native OpenTelemetry OTLP/HTTP Receiver (`POST /v1/traces`)**: Ingests OTLP/HTTP JSON spans from Vercel AI SDK (`ai.*`), OpenTelemetry GenAI (`gen_ai.*`), and OpenInference (`llm.*`) directly into SQLite with automatic parent-child DAG correlation.

### Live Debugging, Diagnostics & Reliability
- **Interactive In-Flight Breakpoints**: Rule-based live request interception (provider, model, agent, tool name) with in-browser JSON editing & resume, synthetic mock responses (zero upstream spend), or clean abort with automatic timeout safety.
- **Prompt Cache-Busting Detector (`CACHE_PREFIX_BROKEN`)**: Compares consecutive system prompt prefixes across turns, identifies exact diverging lines/offsets (`timestamp`, `uuid`, `request_id`, `dynamic_edit`), and estimates wasted uncached tokens and USD.
- **Context Window X-Ray & Automated Diagnostics**: Token bucket breakdown (`System`, `Tool Schemas`, `History`, `Tool Outputs`, `User`) with automated warnings (`TOOL_SCHEMA_BLOAT`, `TOOL_OUTPUT_BLOAT`, `CONTEXT_PRESSURE`, `REPEATED_TOOL_LOOP`, `HIGH_COST_CALL`, `EMPTY_RESPONSE`, `PII_DETECTED`, `CACHE_PREFIX_BROKEN`).
- **Smart Model Gateway**: Logical model aliases, automatic cross-model failover chains on `408`/`429`/`5xx`, exponential backoff retries, smart cost auto-downgrade for short simple turns, and custom per-1M token pricing overrides.
- **Deterministic Cassette Record/Replay & Chaos Proxy**: SHA-256 canonical prompt hashing for `$0 / 0ms` replay plus probabilistic latency/fault injection.
- **Budget Guardrails & HTTP 402 Circuit Breaker**: Configurable session/daily spend limits, repeated tool-loop alerts, PII alerts, webhook notifications, and optional pre-request HTTP `402` blocking.

### Evals, Prompt Library, Storage & Studio UI
- **CI Eval Studio & Matrix Arena**: 12 assertion types (including `llm_judge` rubric scoring), side-by-side multi-model Matrix Arena (`POST /api/evals/matrix`), and deterministic CLI gate (`glassbox eval <suite.json>`).
- **Versioned Prompt Library & Time-Travel Replay**: SQLite-backed prompt templates with commit history, line-level LCS diffs, `{{variable}}` interpolation playground, and side-by-side trace comparison.
- **Dual-Runtime Native SQLite + FTS5 Storage**: Zero C++ addons (`bun:sqlite` under Bun, `node:sqlite` under Node.js `>=22.5`), WAL mode, instant FTS5 full-text search, server-side sorting/pagination, retention pruning (preserving starred traces), and `VACUUM`.
- **Security Hardening**: Automatic header & payload PII/secret redaction (Luhn credit cards, API keys, JWTs, emails, SSNs), SSRF guard (HTTP `403`), `maxBodyBytes` limit (HTTP `413`), and optional constant-time `--auth-token` Bearer authentication (HTTP `401`) with Studio Unlock UI.
- **React 19 + Tailwind CSS v4 Studio UI**: 11 DevTools views, live SSE token streaming rows, interactive SVG Session Execution DAG, Markdown + syntax-highlighted renderer, searchable JSON Tree Viewer, `Ctrl+K` Command Palette, and JSONL / OTLP / HTML exporters.
