<div align="center">

# Glassbox

**Local-First AI Agent & LLM Reverse Proxy, Interactive In-Flight Breakpoint Debugger, Prompt Cache-Busting X-Ray, Stdio MCP Interceptor, Smart Model Gateway & CI Eval Studio.**

*Zero cloud lock-in · Zero runtime dependencies · Zero native C++ addons · ~275 KB npm tarball*

[![CI](https://github.com/Pastalikek65/glassbox/actions/workflows/ci.yml/badge.svg)](https://github.com/Pastalikek65/glassbox/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/glassbox-dev?color=22d3ee&label=npm%20glassbox-dev)](https://www.npmjs.com/package/glassbox-dev)
[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg)](./LICENSE)
[![Node.js >= 22.5](https://img.shields.io/badge/Node.js-%3E%3D22.5-339933.svg)](https://nodejs.org)
[![Bun >= 1.1](https://img.shields.io/badge/Bun-%3E%3D1.1-f472b6.svg)](https://bun.sh)
[![Runtime Deps: 0](https://img.shields.io/badge/Runtime%20Deps-0-0ea5e9.svg)](./package.json)

<br />

<img src="./docs/assets/demo.gif" alt="Glassbox Studio live demo — Prompt Cache-Busting X-Ray, Execution DAG, and Interactive In-Flight Breakpoint JSON mutation" width="100%" />

*Live recording: detecting a line-3 timestamp busting prompt caching in `sess_research_loop`, arming an in-flight breakpoint on `deploy-agent`, mutating a destructive SQL prompt mid-flight before it hits upstream, and inspecting the resulting trace.*

</div>

---

## 30-Second Quickstart

Launch the full Studio UI immediately with pre-seeded multi-agent traces, a live prompt cache-busting session, `<thinking>` blocks, MCP JSON-RPC calls, PII redactions, and eval suites—**no API keys, no Docker, no database setup**:

```bash
npx glassbox-dev demo
```

Or run with Bun:

```bash
bunx glassbox-dev demo
```

Open **`http://127.0.0.1:4318`** in your browser.

To run from source:

```bash
git clone https://github.com/Pastalikek65/glassbox.git
cd glassbox
bun install && bun run build
node dist/cli/index.js demo   # or: bun dist/cli/index.js demo
```

---

## Why Glassbox?

Production AI agents fail in ways standard HTTP logs and SaaS APM dashboards miss:

1. **Silent prompt cache invalidation**: A single dynamic timestamp or UUID near the top of your system prompt breaks Anthropic/OpenAI KV prefix caching and multiplies input spend 4–10× without throwing an error.
2. **No live debugger for in-flight LLM calls**: When an agent is about to execute a risky tool call or send a malformed prompt, you want to pause the HTTP request *before* upstream billing—edit the JSON live, return a `$0` synthetic mock to test downstream branches, or abort cleanly.
3. **Context bloat & silent tool loops**: 14 unused tool schemas and uncompressed tool outputs routinely eat 70%+ of your context window, or an agent calls the same tool repeatedly with identical arguments until rate limits fire.
4. **Local privacy & zero-infra friction**: Debugging prompts containing customer PII, proprietary codebases, or staging credentials shouldn't require shipping traces to third-party clouds or spinning up Docker Compose + PostgreSQL + ClickHouse.

---

## 1-Line Integration Recipes

Start Glassbox once (`glassbox start`) or let `glassbox wrap` auto-start an ephemeral local proxy:

### Claude Code
```bash
ANTHROPIC_BASE_URL=http://127.0.0.1:4318 claude
# or zero-config wrapper with automatic post-run cost summary:
glassbox wrap -- claude
```

### Cursor (Stdio MCP Interception + Model Proxy)
Wrap any local stdio MCP server inside `.cursor/mcp.json` (or Claude Desktop / Windsurf) without corrupting stdout JSON-RPC framing:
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

### Vercel AI SDK (Native OTLP/HTTP Collector)
Point OpenTelemetry directly at Glassbox's built-in `POST /v1/traces` collector—no OTel Collector sidecar required:
```bash
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:4318/v1/traces node app.mjs
```
*(Supports `ai.*` Vercel AI SDK spans, `gen_ai.*` OpenTelemetry GenAI semantic conventions, and `llm.*` OpenInference spans.)*

---

## Visual Tour

<details open>
<summary><strong>1. Live Traces, FTS5 Search & Context Window X-Ray</strong></summary>
<br />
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
| **Zero-infra install (`npx`, 0 Docker, 0 runtime deps)** | **Yes** | No (PG + ClickHouse + Redis) | Partial (`pip` / Docker) | Partial (`pip` / Docker) | **Yes** | **Yes** |
| **Interactive In-Flight Breakpoints (Edit / Mock / Abort)** | **Yes** | No | No | No | Manual RPC only | No |
| **Prompt Cache-Busting Prefix Diff (`CACHE_PREFIX_BROKEN`)** | **Yes** | Token counters only | Token counters only | Token counters only | No | Cache metrics |
| **Stdio MCP Interceptor (`mcp-wrap`)** | **Yes** | No | No | No | Interactive client | No |
| **Zero-Config Command Wrapper (`wrap -- <cmd>`)** | **Yes** | No | No | No | No | Claude-only |
| **Native OTLP/HTTP Collector (`POST /v1/traces`)** | **Yes** (JSON) | **Yes** | **Yes** (gRPC + HTTP) | Export only | No | No |
| **Model Aliases & Cross-Model Failover Gateway** | **Yes** (local) | No | No | **Best-in-class** (100+ providers) | No | No |
| **SHA-256 Cassette Record/Replay & Chaos Faults** | **Yes** | No | No | Caching only | No | No |
| **Multi-Tenant Team RBAC, Dashboards & Cloud Scale** | No (local-first) | **Best-in-class** | **Strong** | **Strong** (Enterprise) | No | No |
| **Storage Engine** | Native SQLite + FTS5 | Postgres + ClickHouse | SQLite / Postgres | Postgres + Redis | In-memory | Local logs |

**When to pick something else:**
- Use **Langfuse** or **Arize Phoenix** when you need multi-tenant team RBAC, millions of production traces/day, human annotation queues, and cloud dashboards.
- Use **LiteLLM** when you need an enterprise gateway routing across 100+ providers with virtual keys, org spend attribution, and load-balanced deployments.
- Use **Official MCP Inspector** when you want an interactive test client to manually craft and send MCP requests during server authoring.
- Use **Glassbox** when you want Chrome DevTools + Charles Proxy + Cache-Busting X-Ray + Stdio MCP tracing + CI eval gating running locally in one second with zero infrastructure.

---

## Architecture & Decision Records

```mermaid
flowchart LR
    CLI["glassbox wrap / mcp-wrap"] --> Proxy
    SDK["Agent / SDK / OTel App<br/>(OpenAI · Anthropic · Gemini · Vercel AI · MCP)"] -->|"Proxy /v1 · /mcp · OTLP /v1/traces"| Proxy["Glassbox Gateway & Proxy<br/>(413 Limit · SSRF · Budget 402 · Breakpoints · Chaos · Routing/Failover · Replay)"]
    Proxy --> Redactor["PII & Secret Redactor<br/>(Luhn CC, API Keys, JWT, Email, SSN)"]
    Proxy --> XRay["Context X-Ray & Cache-Busting Analyzer<br/>(Prefix Diff, Tool Loops, Token Buckets)"]
    Proxy <-->|"WAL + FTS5 + Cassettes"| DB[("Native SQLite<br/>(bun:sqlite / node:sqlite)")]
    Proxy -->|"Zero-Buffer SSE + Failover"| Upstream["Upstream LLM APIs"]
    DB --> Studio["React 19 Studio UI (:4318)<br/>Live Stream · DAG · Breakpoints · Gateway · Matrix Arena"]
    DB --> CLIOut["Glassbox CLI<br/>wrap · mcp-wrap · stats · eval · export · doctor"]
```

Read [ARCHITECTURE.md](./ARCHITECTURE.md) for the full module map and request pipeline, or dive into the **Architectural Decision Records (ADRs)** documenting why core mechanisms were built this way—including rejected alternatives and known constraints:

| ADR | Decision |
| --- | --- |
| [ADR-0001](./docs/adr/0001-dual-runtime-native-sqlite-fts5.md) | Dual-runtime native SQLite (`bun:sqlite` + `node:sqlite`) + FTS5 with zero C++ addons |
| [ADR-0002](./docs/adr/0002-stdio-mcp-transparent-interception.md) | Transparent stdio MCP JSON-RPC 2.0 relay without stdout frame corruption |
| [ADR-0003](./docs/adr/0003-inflight-breakpoint-state-machine.md) | In-flight breakpoint state machine, memory bounds, and fail-open timeout safety |
| [ADR-0004](./docs/adr/0004-prompt-cache-prefix-diffing.md) | Consecutive-turn prompt cache prefix/suffix diffing and wasted-cost estimation |

---

## Full Capability Matrix

| Category | Capabilities |
| --- | --- |
| **Multi-Protocol Proxy & Ingest** | OpenAI (`/v1/chat/completions`, `/v1/responses`), Anthropic (`/v1/messages`), Google Gemini (`/v1beta/*`), Ollama, MCP HTTP (`/mcp`), **MCP Stdio (`mcp-wrap`)**, **Native OTLP/HTTP JSON (`POST /v1/traces`)**, generic `/proxy/<url>` |
| **Live Debugging** | **In-Flight Breakpoints** (Pause / Live JSON Edit & Resume / `$0` Synthetic Mock / Abort), **Live Streaming Trace Rows** (`trace_start` + throttled `trace_delta`), **Time-Travel Prompt Replay & Diff**, Side-by-Side Trace Compare |
| **Gateway & Reliability** | **Virtual Model Aliases**, **Automatic Failover Chains** on `408`/`429`/`5xx`, Exponential Retries, Smart Cost Auto-Downgrade, **SHA-256 Cassette Record/Replay (`$0 / 0ms`)**, **Chaos Fault Injection** |
| **Diagnostics & Guardrails** | **Prompt Cache-Busting Detector (`CACHE_PREFIX_BROKEN`)**, Context Window X-Ray (`System`, `Tool Schemas`, `History`, `Tool Outputs`, `User`), `REPEATED_TOOL_LOOP` detection, **Budget Guardrails & HTTP 402 Circuit Breaker**, Webhook Alerts |
| **Evals & Prompts** | **Eval Matrix Arena** (multi-model side-by-side grid), **12 assertion types** including `llm_judge` rubric scoring, deterministic CI CLI gate (`glassbox eval`), Versioned Prompt Library with `{{var}}` playground & LCS diffs |
| **Storage, Security & Export** | Dual-runtime native SQLite + **FTS5**, Retention Pruning (preserving starred traces) & `VACUUM`, **PII & Secret Redactor** (Luhn CC, API Keys, JWT, Email, SSN), **SSRF Guard (403)**, Body Limit (413), `--auth-token` Bearer Gate (401), JSONL / OTLP / HTML Exports |

---

## CLI Reference

| Command | Description |
| --- | --- |
| `glassbox demo [--port 4318]` | Seed rich multi-agent traces and launch Studio UI immediately |
| `glassbox start [--port 4318] [--mode passthrough\|record\|replay\|chaos] [--auth-token <secret>]` | Start reverse proxy, OTLP receiver & Web Studio UI |
| `glassbox wrap [--port 4318] [--agent <name>] [--session <id>] -- <cmd...>` | Zero-config wrapper injecting provider + OTLP env vars |
| `glassbox mcp-wrap [--url http://127.0.0.1:4318] [--session <id>] -- <mcp-cmd...>` | Transparent stdio JSON-RPC 2.0 MCP interceptor |
| `glassbox stats [--db <path>] [--json]` | Print cost, token, latency & reliability telemetry summary |
| `glassbox eval <suite.json> [--format table\|json\|markdown]` | Run deterministic CI eval suite (exits `1` on failure) |
| `glassbox export --format jsonl\|otlp\|html [--out <file>]` | Export captured traces as JSONL, OTLP JSON, or HTML report |
| `glassbox doctor` | Verify Node/Bun runtime, SQLite + FTS5 driver, port, and env keys |

### Securing Shared / Remote Instances

By default Glassbox binds exclusively to `127.0.0.1`. When exposing on a private VPC or shared dev box:

```bash
glassbox start --host 0.0.0.0 --port 4318 --auth-token "my-team-secret"
# or: GLASSBOX_AUTH_TOKEN=my-team-secret glassbox start --host 0.0.0.0
```

All `/api/*` routes (except `/api/health`) enforce constant-time Bearer token verification (`Authorization: Bearer <token>` or `x-glassbox-token`), and the Studio UI presents an Unlock modal. SSRF protection is enabled by default on `/proxy/*` and `x-glassbox-upstream`, blocking loopback, RFC1918 private CIDRs, and `169.254.169.254` metadata IPs (`HTTP 403`).

---

## Limitations & Non-Goals

Glassbox intentionally stays focused and lightweight. Be aware of these explicit boundaries:

- **Not a multi-tenant production SaaS platform:** Built on single-node synchronous SQLite (`WAL` mode) for local workstations, CI pipelines, and small private dev boxes—not high-throughput multi-region telemetry ingestion or multi-user RBAC.
- **Node.js `>= 22.5.0` or Bun `>= 1.1.0` required:** Glassbox relies on built-in `node:sqlite` / `bun:sqlite` to avoid native C++ compilation (`node-gyp`). Older Node 18/20 runtimes are intentionally unsupported.
- **OTLP/HTTP JSON only (no gRPC/protobuf yet):** `POST /v1/traces` accepts standard OTLP/HTTP JSON (`application/json`). Protobuf/gRPC (`:4317`) ingestion is not yet implemented.
- **Stdio `mcp-wrap` is observe-only:** To avoid breaking IDE MCP initialization timeouts, `mcp-wrap` relays newline-delimited JSON-RPC 2.0 frames immediately without pausing or mutating payloads (use HTTP `/mcp` for live breakpoints/chaos).
- **Pre-request breakpoints & fail-open timeouts:** In-flight breakpoints pause outbound requests before upstream dispatch and automatically fail-open (`resume`) after `timeoutSec` (5–600s) so unattended agent jobs never deadlock. Client-side HTTP timeouts still govern how long a caller waits.
- **Cache-busting & token estimates are heuristic:** `CACHE_PREFIX_BROKEN` diffs consecutive `systemPrompt` strings within a session (it does not yet diff dynamic `tools[]` schema reordering) and estimates token counts via a fast zero-dependency character heuristic (~4 chars/token) rather than bundling BPE tokenizer vocabularies.

---

## Docker

```bash
docker compose up --build
```

Runs on `http://localhost:4318` using `node:22-alpine` with persistent SQLite + FTS5 storage mounted in `./data`.

---

## Contributing & Security

- Architecture overview: [ARCHITECTURE.md](./ARCHITECTURE.md) & [docs/adr/](./docs/adr/)
- Development guide & PR checklist: [CONTRIBUTING.md](./CONTRIBUTING.md)
- Vulnerability disclosures: [SECURITY.md](./SECURITY.md)

Licensed under the [MIT License](./LICENSE).
