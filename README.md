<div align="center">

# Glassbox

**Local-First AI Agent & LLM Reverse Proxy, Bidirectional In-Flight Breakpoint Debugger, Prompt Cache-Busting X-Ray & `cache_control` Linter, Stdio MCP Interceptor, Smart Model Gateway & CI Eval Studio.**

*Zero cloud lock-in · Zero runtime dependencies · Zero native C++ addons · ~292 KB release tarball (77 files, 0 `.map` files)*

[![CI](https://github.com/Pastalikek65/glassbox/actions/workflows/ci.yml/badge.svg)](https://github.com/Pastalikek65/glassbox/actions/workflows/ci.yml)
[![GitHub release](https://img.shields.io/github/v/release/Pastalikek65/glassbox?color=22d3ee&label=release)](https://github.com/Pastalikek65/glassbox/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg)](./LICENSE)
[![Node.js >= 22.13](https://img.shields.io/badge/Node.js-%3E%3D22.13-339933.svg)](https://nodejs.org)
[![Bun >= 1.1](https://img.shields.io/badge/Bun-%3E%3D1.1-f472b6.svg)](https://bun.sh)
[![Runtime Deps: 0](https://img.shields.io/badge/Runtime%20Deps-0-0ea5e9.svg)](./package.json)

<br />

<img src="./docs/assets/demo.gif" alt="Glassbox Studio live demo — Prompt Cache-Busting X-Ray, Execution DAG, and Interactive In-Flight Breakpoint JSON mutation" width="100%" />

*Live recording: detecting a line-3 timestamp busting prompt caching in `sess_research_loop`, arming an in-flight breakpoint on `deploy-agent`, mutating a destructive SQL prompt mid-flight before it hits upstream, and inspecting the resulting trace.*

</div>

---

## 30-Second Quickstart

Launch the full Studio UI immediately with pre-seeded multi-agent traces, a live prompt cache-busting session, `<thinking>` blocks, MCP JSON-RPC calls, PII redactions, and eval suites—**no API keys, no Docker, no database setup**:

Install directly from the latest [GitHub Release](https://github.com/Pastalikek65/glassbox/releases/latest) tarball:

```bash
npm install -g https://github.com/Pastalikek65/glassbox/releases/download/v1.0.0/glassbox-dev-1.0.0.tgz
glassbox demo
```

Or clone and run from source:

```bash
git clone https://github.com/Pastalikek65/glassbox.git
cd glassbox
bun install && bun run build
node dist/cli/index.js demo   # or: bun dist/cli/index.js demo
```

Open **`http://127.0.0.1:4318`** in your browser.

---

## Why Glassbox?

Production AI agents fail in ways standard HTTP logs and SaaS APM dashboards miss:

1. **Silent prompt cache invalidation & missing `cache_control` markers**: A dynamic timestamp or UUID in your system prompt, reordered `tools[]` schemas between turns, mutated early messages, or forgetting Anthropic's explicit `cache_control: { "type": "ephemeral" }` breakpoints silently multiply input spend 4–10× without throwing an error.
2. **No live bidirectional debugger for in-flight LLM calls**: When an agent is about to send a risky prompt—or when an upstream model returns a broken/dangerous tool call—you want to pause the HTTP request *before* upstream billing or pause the non-streaming response *before* your agent executes it, edit the JSON body or HTTP status code live, return a `$0` provider-accurate synthetic mock, or abort cleanly (with fail-safe `408` timeout abort).
3. **Context bloat & silent tool loops**: 14 unused tool schemas and uncompressed tool outputs routinely eat 70%+ of your context window, or an agent calls the same tool repeatedly with identical arguments until rate limits fire.
4. **Local privacy & zero-infra friction**: Debugging prompts containing customer PII, proprietary codebases, or staging credentials shouldn't require shipping traces to third-party clouds or spinning up Docker Compose + PostgreSQL + ClickHouse.

---

## 1-Line Integration Recipes

Start Glassbox once (`glassbox start`) or let `glassbox wrap` auto-start an ephemeral local proxy:

### Claude Code
```bash
ANTHROPIC_BASE_URL=http://127.0.0.1:4318 claude
# or zero-config wrapper with automatic session-scoped cost summary:
glassbox wrap -- claude
```

### Cursor (Stdio MCP Interception + Model Proxy)
Wrap any local stdio MCP server inside `.cursor/mcp.json` (or Claude Desktop / Windsurf) with verbatim byte passthrough and bidirectional JSON-RPC 2.0 correlation (including server-initiated `sampling`/`roots` and batch arrays):
```json
{
  "mcpServers": {
    "filesystem": {
      "command": "glassbox",
      "args": ["mcp-wrap", "--", "npx", "-y", "@modelcontextprotocol/server-filesystem", "."]
    }
  }
}
```
*(To also trace Cursor's OpenAI-compatible requests, set **Override OpenAI Base URL** to `http://127.0.0.1:4318/v1`.)*

### Codex CLI
```bash
OPENAI_BASE_URL=http://127.0.0.1:4318/v1 codex
# or:
glassbox wrap -- codex
```

### OpenAI SDK (TypeScript & Python)
```bash
# Zero code changes:
OPENAI_BASE_URL=http://127.0.0.1:4318/v1 python my_agent.py
```
```ts
import OpenAI from 'openai';
const client = new OpenAI({ baseURL: 'http://127.0.0.1:4318/v1' });
```

### Anthropic SDK (TypeScript & Python)
```bash
# Zero code changes:
ANTHROPIC_BASE_URL=http://127.0.0.1:4318 node my_claude_agent.mjs
```
```ts
import Anthropic from '@anthropic-ai/sdk';
const anthropic = new Anthropic({ baseURL: 'http://127.0.0.1:4318' });
```

### Azure OpenAI
```bash
AZURE_OPENAI_ENDPOINT=https://<resource>.openai.azure.com glassbox start
curl "http://127.0.0.1:4318/openai/deployments/gpt-4o/chat/completions?api-version=2024-10-21" \
  -H "api-key: $AZURE_OPENAI_API_KEY" -H "content-type: application/json" \
  -d '{"messages":[{"role":"user","content":"Hello Azure"}]}'
```
*(Automatically detects `provider: 'azure'`, extracts the deployment name when `body.model` is omitted, and scrubs `api-key` headers from storage without triggering false `PII_LEAK` alerts.)*

### AWS Bedrock Converse
```bash
AWS_BEDROCK_ENDPOINT=https://bedrock-runtime.us-east-1.amazonaws.com glassbox start
AWS_BEARER_TOKEN_BEDROCK=<bedrock-api-key> bun examples/bedrock-converse.ts
```
*(Routes `/model/<id>/converse` & `/converse-stream`, parses `toolConfig.tools`, `reasoningContent`, `toolUse`, and additive `cacheReadInputTokens`/`cacheWriteInputTokens` with 1.25× write billing and cross-region Claude/Amazon Nova pricing. See [examples/bedrock-converse.ts](./examples/bedrock-converse.ts).)*

### Vercel AI SDK (Native OTLP/HTTP Collector)
Point OpenTelemetry directly at Glassbox's built-in `POST /v1/traces` collector (supports plain and `gzip`/`deflate`-compressed OTLP/HTTP JSON)—no OTel Collector sidecar required:
```bash
OTEL_EXPORTER_OTLP_PROTOCOL=http/json OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:4318/v1/traces node app.mjs
```
*(Supports `ai.*` Vercel AI SDK spans, `gen_ai.*` OpenTelemetry GenAI semantic conventions, and `llm.*` OpenInference spans. Try `bun examples/vercel-otlp-demo.ts` with zero API keys, or `examples/cache-bust-repro.ts` to reproduce `CACHE_PREFIX_BROKEN`.)*

### 5-Line GitHub Actions PR Eval Gate
Add deterministic & LLM-judge eval gating with Job Summary output and a sticky PR report comment (`<!-- glassbox-eval-gate -->`) using the built-in composite action ([`.github/actions/eval-gate`](./.github/actions/eval-gate/action.yml))—zero external action dependencies:
```yaml
- uses: Pastalikek65/glassbox/.github/actions/eval-gate@v1.0.0
  with:
    suite: ./evals/agent-suite.json
    db: ./.glassbox/ci-traces.db
    comment-pr: 'true'
```
*(Pair with portable VCR cassette bundles via `glassbox cassettes export` / `glassbox cassettes import` and `strictReplay` mode for deterministic `$0` CI runs that fail fast with HTTP `404` on any unexpected live LLM call.)*

---

## Visual Tour

<details open>
<summary><strong>1. Live Traces, FTS5 Search & Context Window X-Ray</strong></summary>
<br />
Use the header switch to save a light or dark theme in this browser. Live Traces and Cost & Analytics share a local calendar range (today, 7 days, 30 days, or custom dates including the final day). Trace totals include every matching page. Analytics covers all providers and statuses for the latest 5,000 traces in the period. Model and provider rates divide recorded spend by calls or combined input and output tokens.

<img src="./docs/assets/studio-traces.png" alt="Glassbox Live Traces view with KPI ribbon, FTS5 search, multi-provider traces, and token/latency/cost breakdown" width="100%" />
</details>

<details open>
<summary><strong>2. Prompt Cache-Busting X-Ray (<code>CACHE_PREFIX_BROKEN</code>) &amp; Session Waterfall</strong></summary>
<br />
<img src="./docs/assets/cache-busting-xray.png" alt="Prompt Cache-Busting X-Ray highlighting exact diverging line 3 timestamp diff across consecutive agent turns" width="100%" />
</details>

<details>
<summary><strong>3. Interactive In-Flight Breakpoints (Live JSON Pause / Mutate / Mock / Abort)</strong></summary>
<br />
<img src="./docs/assets/inflight-breakpoint.png" alt="Interactive In-Flight Breakpoints pausing a destructive SQL agent call mid-flight with live JSON editor" width="100%" />
</details>

<details>
<summary><strong>4. Multi-Turn Agent Execution Graph (Interactive SVG DAG)</strong></summary>
<br />
<img src="./docs/assets/execution-dag.png" alt="Interactive SVG Execution DAG showing parent-child agent spans, costs, and failure propagation" width="100%" />
</details>

---

## Honest Comparison

Every tool below solves a real problem well. Glassbox is built specifically for **zero-infra, single-developer & CI local agent debugging** rather than replacing multi-tenant production SaaS observability stacks:

| Capability | **Glassbox** | **Langfuse** | **Arize Phoenix** | **LiteLLM** | **MCP Inspector** | **`claude-tap`** |
| --- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Zero-infra install (release tarball / source, 0 Docker, 0 runtime deps)** | **Yes** | No (PG + ClickHouse + Redis) | Partial (`pip` / Docker) | Partial (`pip` / Docker) | **Yes** | **Yes** |
| **Bidirectional In-Flight Breakpoints (Req & JSON Res Edit/Mock/Abort)** | **Yes** | No | No | No | Manual RPC only | No |
| **Full-Prefix Cache-Busting Diff & Anthropic `cache_control` Linter** | **Yes** | Token counters only | Token counters only | Token counters only | No | Cache metrics |
| **Bidirectional Stdio MCP Interceptor (`mcp-wrap`)** | **Yes** | No | No | No | Interactive client | No |
| **Zero-Config Command Wrapper (`wrap -- <cmd>`)** | **Yes** | No | No | No | No | Claude-only |
| **Native OTLP/HTTP Collector (`POST /v1/traces`)** | **Yes** (JSON + gzip) | **Yes** | **Yes** (gRPC + HTTP) | Export only | No | No |
| **Model Aliases & Cross-Model Failover Gateway** | **Yes** (local) | No | No | **Best-in-class** (100+ providers) | No | No |
| **Portable SHA-256 VCR Cassettes (`strictReplay` 404) & Chaos** | **Yes** | No | No | Caching only | No | No |
| **HAR 1.2 Export & Reusable GitHub PR Eval Action** | **Yes** | Partial (SDK evals) | Partial | No | No | No |
| **Multi-Tenant Team RBAC, Dashboards & Cloud Scale** | No (local-first) | **Best-in-class** | **Strong** | **Strong** (Enterprise) | No | No |
| **Storage Engine** | Native SQLite + FTS5 | Postgres + ClickHouse | SQLite / Postgres | Postgres + Redis | In-memory | Local logs |

**When to pick something else:**
- Use **Langfuse** or **Arize Phoenix** when you need multi-tenant team RBAC, millions of production traces/day, human annotation queues, and cloud dashboards.
- Use **LiteLLM** when you need an enterprise gateway routing across 100+ providers with virtual keys, org spend attribution, and load-balanced deployments.
- Use **Official MCP Inspector** when you want an interactive test client to manually craft and send MCP requests during server authoring.
- Use **Glassbox** when you want Chrome DevTools + Charles Proxy + Full-Prefix Cache-Busting X-Ray + Bidirectional Stdio MCP tracing + CI eval gating running locally in one second with zero infrastructure.

---

## Architecture & Decision Records

```mermaid
flowchart LR
    CLI["glassbox wrap / mcp-wrap"] --> Proxy
    SDK["Agent / SDK / OTel App<br/>(OpenAI · Anthropic · Gemini · Azure · Bedrock · Vercel AI · MCP)"] -->|"Proxy /v1 · /openai · /model · /mcp · OTLP /v1/traces"| Proxy["Glassbox Gateway & Proxy<br/>(413 Limit · SSRF+DNS · Auth · Budget 402 · Req/Res Breakpoints · Chaos · Routing/Failover · strictReplay)"]
    Proxy --> Redactor["PII & Secret Redactor<br/>(Luhn CC, API/Google/Azure Keys, JWT, Email, SSN, Cookies)"]
    Proxy --> XRay["Context X-Ray, Cache-Busting Diff & Linter<br/>(tools[] Order/Edit, System Diff, Message Prefix, cache_control Linter, Tool Loops)"]
    Proxy <-->|"WAL + busy_timeout + FTS5"| DB[("Native SQLite<br/>(bun:sqlite / node:sqlite)")]
    Proxy -->|"Zero-Buffer SSE + Abort + Failover"| Upstream["Upstream LLM APIs"]
    DB --> Studio["React 19 Studio UI (:4318)<br/>Live Stream · DAG · Req/Res Breakpoints · VCR Cassettes · Matrix Arena"]
    DB --> CLIOut["Glassbox CLI & CI Action<br/>wrap · mcp-wrap · stats · eval · export (HAR) · cassettes · doctor"]
```

Read [ARCHITECTURE.md](./ARCHITECTURE.md) for the full module map and request pipeline, or dive into the **Architectural Decision Records (ADRs)** documenting why core mechanisms were built this way—including rejected alternatives and honest constraints:

| ADR | Decision |
| --- | --- |
| [ADR-0001](./docs/adr/0001-dual-runtime-native-sqlite-fts5.md) | Dual-runtime native SQLite (`bun:sqlite` + unflagged `node:sqlite` on Node >= 22.13) + hardened FTS5 with zero C++ addons |
| [ADR-0002](./docs/adr/0002-stdio-mcp-transparent-interception.md) | Verbatim-byte bidirectional stdio MCP JSON-RPC 2.0 relay (incl. server-initiated RPCs, batch arrays & Windows `PATHEXT` resolution) |
| [ADR-0003](./docs/adr/0003-inflight-breakpoint-state-machine.md) | Bounded (`maxActive = 100`) fail-safe bidirectional request & non-streaming response breakpoint state machine (`modifiedStatusCode`, HTTP `408` timeout & disconnect cleanup) |
| [ADR-0004](./docs/adr/0004-prompt-cache-prefix-diffing.md) | Full-prefix cache-busting diffing (`tools[]`, `systemPrompt`, `messages`), Anthropic `cache_control` breakpoint linter, and Anthropic + AWS Bedrock Converse `cache_read`/`cache_write` (1.25×) billing |

---

## Full Capability Matrix

| Category | Capabilities |
| --- | --- |
| **Multi-Protocol Proxy & Ingest** | OpenAI (`/v1/chat/completions`, full `/v1/responses` JSON & SSE), **Azure OpenAI** (`/openai/deployments/*/chat/completions` with deployment extraction & `api-key` scrubbing), Anthropic (`/v1/messages` with `cache_read_input_tokens` + `cache_creation_input_tokens` 1.25× billing & `redacted_thinking`), **AWS Bedrock Converse** (`/model/<id>/converse` & `converse-stream`, `toolConfig`, `reasoningContent`, additive `cacheReadInputTokens`/`cacheWriteInputTokens` 1.25× billing & cross-region Claude/Nova pricing), Google Gemini (`/v1beta/*` JSON, SSE, JSON-array `:streamGenerateContent` & `thoughtsTokenCount`), Ollama (`/api/chat`, `/api/generate`), MCP HTTP (`/mcp`, Streamable HTTP SSE & batch arrays), **Bidirectional MCP Stdio (`mcp-wrap`)**, **Native OTLP/HTTP JSON (`POST /v1/traces`, plain + `gzip`/`deflate`)**, generic `/proxy/<url>` |
| **Live Debugging** | **Bidirectional Interactive In-Flight Breakpoints** (`phase: 'request' \| 'response' \| 'both'`: outbound request pause/JSON edit/resume, inbound non-streaming response JSON + `modifiedStatusCode` mutation with read-only Request Context preview, provider-aware `$0` synthetic mocks, manual abort, shared `maxActive = 100` cap, fail-safe `408` timeout & client-disconnect cleanup), **Live Streaming Trace Rows** (`trace_start` + throttled `trace_delta`), **Time-Travel Prompt Replay & Diff**, Side-by-Side Trace Compare |
| **Gateway & Reliability** | **Virtual Model Aliases**, **Automatic Failover Chains** on `408`/`429`/`5xx`, Exponential Retries, Smart Cost Auto-Downgrade, **Portable SHA-256 VCR Cassette Bundles (`$0 / 0ms`)** with CLI/API/Studio JSON export & import (`glassbox cassettes export\|import`), Cassette Inspector modal, and **`strictReplay` mode (HTTP `404` on miss)**, **Chaos Fault Injection** (latency, jitter, `Retry-After`, stream corruption) |
| **Diagnostics & Guardrails** | **Full-Prefix Prompt Cache-Busting Detector (`CACHE_PREFIX_BROKEN`)** covering `tools[]` schema order/edits, `systemPrompt` timestamps/UUIDs/request IDs, and `message_prefix` mutations; **Anthropic `cache_control` Breakpoint Linter** (`CACHE_CONTROL_MISSED` on ≥1,024 tokens with 0 markers & per-turn USD savings estimate + one-click copy snippet, `CACHE_CONTROL_INVALID` on >4 markers); Context Window X-Ray (`System`, `Tool Schemas`, `History`, `Tool Outputs`, `User`); `REPEATED_TOOL_LOOP` detection; **Budget Guardrails & HTTP 402 Circuit Breaker**; Deduplicated Webhook Alerts with configurable SSRF policy; **2026 Model Pricing Catalog** (incl. Bedrock cross-region Claude & Amazon Nova) |
| **Evals & Prompts** | **Eval Matrix Arena** (multi-model side-by-side grid with explicit Sandbox vs Live Provider toggle), **12 assertion types** including `llm_judge` (**real LLM-as-a-Judge** via OpenAI / Anthropic / Ollama plus clearly labeled offline heuristic fallback, `judgeMode: 'llm' \| 'heuristic'`), deterministic CI CLI gate (`glassbox eval`), **Reusable GitHub Action** (`.github/actions/eval-gate` with Job Summary & sticky PR comment), Versioned Prompt Library with `{{var}}` playground & LCS diffs |
| **Storage, Security & Export** | Dual-runtime native SQLite (`WAL`, `busy_timeout = 5000`, `synchronous = NORMAL`) + **hardened FTS5**, Projected SQL Queries, Transactional Retention Pruning (preserving starred traces) & `VACUUM`, **PII & Secret Redactor** (Luhn CC, API/Google keys, JWT, Email, SSN, Cookies — separated from header scrubbing incl. Azure `api-key`), **Hardened SSRF + DNS Guard (403)**, **Strict Localhost CORS & CSRF (403)**, Body/Stream Limit (413), `--auth-token` Bearer Gate (401 across `/api/*`, `/v1/traces`, `/proxy/*`), **HAR 1.2** (`glassbox export --format har`) / JSONL / OTLP / HTML / Markdown Exports |

---

## CLI Reference

| Command | Description |
| --- | --- |
| `glassbox demo [--port 4318]` | Seed rich multi-agent traces and launch Studio UI immediately |
| `glassbox start [--port 4318] [--mode passthrough\|record\|replay\|chaos] [--auth-token <secret>]` | Start reverse proxy, OTLP receiver & Web Studio UI |
| `glassbox wrap [--port 4318] [--agent <name>] [--session <id>] -- <cmd...>` | Zero-config wrapper injecting provider + OTLP env vars with session-scoped cost summary |
| `glassbox mcp-wrap [--url http://127.0.0.1:4318] [--session <id>] -- <mcp-cmd...>` | Verbatim bidirectional stdio JSON-RPC 2.0 MCP interceptor |
| `glassbox stats [--db <path>] [--json]` | Print cost, token, latency & reliability telemetry summary |
| `glassbox eval <suite.json> [--live] [--judge-model <m>] [--format table\|json\|markdown]` | Run deterministic & LLM/rubric CI eval suite (exits `1` on failure) |
| `glassbox export --format jsonl\|otlp\|html\|markdown\|har [--out <file>]` | Export captured traces as JSONL, OTLP JSON, HTML report, Markdown, or **HAR 1.2** |
| `glassbox cassettes <export\|import> [file] [--db <path>] [--out <file>]` | Export or import portable JSON VCR cassette bundles for deterministic CI replay |
| `glassbox doctor [--host 127.0.0.1] [--port 4318]` | Verify Node/Bun runtime, SQLite + FTS5 driver, built Studio UI, port, and env keys |

### Securing Shared / Remote Instances

By default Glassbox binds exclusively to `127.0.0.1`. When exposing on a private VPC or shared dev box:

```bash
glassbox start --host 0.0.0.0 --port 4318 --auth-token "my-team-secret"
# or: GLASSBOX_AUTH_TOKEN=my-team-secret glassbox start --host 0.0.0.0
```

When `--auth-token` / `GLASSBOX_AUTH_TOKEN` is active, constant-time Bearer token verification (`Authorization: Bearer <token>` or `x-glassbox-token`) is enforced across `/api/*` (except `/api/health`), `POST /v1/traces`, and `/proxy/*`. Query-string `?token=` auth is restricted strictly to `/api/stream` (EventSource) and `/api/export`, and Studio UI exports use authenticated `Blob` downloads. SSRF protection is enabled by default on `/proxy/*`, `x-glassbox-upstream`, fallback targets, and alert webhooks—blocking loopback, RFC1918/CGNAT CIDRs, IPv4-mapped IPv6 hex addresses, trailing-dot internal FQDNs, `169.254.169.254` metadata IPs, DNS-resolved private targets, and cross-origin HTTP redirects (`HTTP 403`); internal VPC alert webhooks can explicitly opt in via `settings.security.allowPrivateUpstreams`. Mutating API routes also reject cross-origin browser requests (`HTTP 403`).

---

## Limitations & Non-Goals

Glassbox intentionally stays focused and lightweight. Be aware of these explicit boundaries:

- **Not a multi-tenant production SaaS platform:** Built on single-node synchronous SQLite (`WAL` mode) for local workstations, CI pipelines, and small private dev boxes—not high-throughput multi-region telemetry ingestion or multi-user RBAC.
- **Node.js `>= 22.13.0` or Bun `>= 1.1.0` required:** Glassbox relies on built-in unflagged `node:sqlite` / `bun:sqlite` to avoid native C++ compilation (`node-gyp`). Older Node 18/20 runtimes are intentionally unsupported (Node `22.5`–`22.12` require `NODE_OPTIONS=--experimental-sqlite`).
- **OTLP/HTTP JSON only (no gRPC/protobuf yet):** `POST /v1/traces` accepts plain and `gzip`/`deflate`-compressed OTLP/HTTP JSON (`application/json`). Protobuf/gRPC (`:4317`) ingestion is not yet implemented (sending `application/x-protobuf` returns HTTP `415` with `OTEL_EXPORTER_OTLP_PROTOCOL=http/json` guidance).
- **Stdio `mcp-wrap` is observe-only:** To avoid breaking IDE MCP initialization timeouts, `mcp-wrap` relays newline-delimited JSON-RPC 2.0 frames verbatim without pausing or mutating payloads (use HTTP `/mcp` for live breakpoints/chaos).
- **Response-side breakpoints cover non-streaming responses only (fail-safe `408` timeout):** In-flight breakpoints support both outbound requests (`phase: 'request'`) and inbound non-streaming JSON/text responses (`phase: 'response'` / `'both'`), including live body and HTTP status code mutation (`modifiedStatusCode`), and fail-safe abort with HTTP `408` on `timeoutSec` expiry (5–600s) so armed breakpoints never silently trigger unattended paid calls. Streaming SSE response interception is not yet buffered/paused in order to preserve zero-buffering SSE pass-through latency. Disarm breakpoints before unattended background runs.
- **Token counts are heuristic:** Context X-Ray and cache waste calculations use a fast zero-dependency CJK/JSON-aware character heuristic (~4 chars/token) rather than bundling multi-MB BPE tokenizer vocabularies (provider-reported usage tokens are always used for billing when returned).

---

## Docker

```bash
docker compose up --build
```

Built via a deterministic multi-stage `Dockerfile` (`oven/bun:1-slim` builder → minimal non-root `node:22-alpine` runtime running as `USER node` with built-in `HEALTHCHECK`). Binds `127.0.0.1:4318:4318` by default with persistent SQLite + FTS5 storage mounted in `./data` and optional `GLASSBOX_AUTH_TOKEN` support.

---

## Contributing & Security

- Architecture overview: [ARCHITECTURE.md](./ARCHITECTURE.md) & [docs/adr/](./docs/adr/)
- Development guide & PR checklist: [CONTRIBUTING.md](./CONTRIBUTING.md)
- Vulnerability disclosures: [SECURITY.md](./SECURITY.md)

Licensed under the [MIT License](./LICENSE).

### Guardrail notifications

Set the webhook URL in Studio’s Guardrails settings and use the test button to check delivery.
Glassbox automatically sends Slack Block Kit messages to `hooks.slack.com` and Discord embeds
to `discord.com/api/webhooks/…` and `discordapp.com/api/webhooks/…`. Other receivers continue
to get `{ "event": "glassbox.guardrail.alert", "alert": … }`.

Rich messages include severity, rule, alert title, session ID, metric and threshold.
When a trace is available, open its link on the machine running Studio. The link uses
the local listening port and contains no authentication token. Remote viewers need
their own access to that port. Test notifications have no trace link.

### Studio dashboard

Studio opens on the Dashboard. Spend, tokens, latency and errors use the latest
5,000 traces at most. The activity chart shows up to 24 requests in start-time
order, with one point per request. Switch between latency, tokens and cost,
then select a point to inspect the trace. The spend chart combines identical
model names across providers. Select a recent session to open its timeline.
Guardrail links still open the matching trace directly.
