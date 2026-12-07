# ADR-0001: Dual-Runtime Native SQLite + FTS5 Storage (`bun:sqlite` and `node:sqlite`)

- **Status:** Accepted
- **Date:** 2026-12-07
- **Modules:** `src/db/sqlite-adapter.ts`, `src/db/store.ts`

## Context

Glassbox is designed to start in under one second via `npx glassbox-dev demo` or `glassbox wrap -- <cmd>` on developer laptops and ephemeral CI runners across Windows, macOS, and Linux. At the same time, it needs durable local storage for structured traces, multi-turn session waterfalls, SHA-256 replay cassettes, versioned prompts, eval suites, and sub-millisecond full-text search across large prompts and tool outputs.

Traditional local observability tools hit one of two friction walls:
1. **Service-based backends (PostgreSQL, ClickHouse, Redis):** Require Docker Compose, port management, and multi-hundred-megabyte container pulls before a developer can inspect a single prompt.
2. **Native C++ Node addons (`better-sqlite3`, `sqlite3`):** Require prebuilt N-API binaries for every OS/arch/ABI combination or fall back to `node-gyp` + Python + C++ toolchains, frequently failing on Windows, Alpine Linux containers, and freshly released Node major versions.

## Decision

We built a minimal runtime bridge in `src/db/sqlite-adapter.ts` that exposes a unified synchronous interface (`SqliteDatabase` / `SqliteStatement`) backed exclusively by built-in runtime engines:

1. **Under Bun (`typeof globalThis.Bun !== 'undefined'`):** Dynamically loads `bun:sqlite` via `createRequire(import.meta.url)` and adapts `db.query(sql)` (normalizing `null` row results from `.get()` to `undefined`).
2. **Under Node.js (`>= 22.13.0`):** Dynamically loads built-in unflagged `node:sqlite` (`DatabaseSync`) via `createRequire(import.meta.url)`.
3. **Engine Pragmas:** Both drivers configure:
   - `PRAGMA journal_mode = WAL;` — concurrent reads alongside live SSE streaming writes.
   - `PRAGMA busy_timeout = 5000;` — eliminates transient `SQLITE_BUSY` errors when CLI commands (`stats`, `export`, `eval`) access the database alongside a running proxy.
   - `PRAGMA synchronous = NORMAL;` — balances WAL crash safety with fast local write latency.
   - `PRAGMA foreign_keys = ON;`
4. **Hardened Native FTS5 Full-Text Search:** `GlassboxStore.migrate()` creates a virtual table `traces_fts USING fts5(trace_id UNINDEXED, agent_name, model, session_id, system_prompt, messages_text, output_text, tags_text, notes)`.
   - `buildSafeFtsQuery()` strips NUL/control bytes and splits FTS5 punctuation (`:`, `-`, `"`, `*`, parentheses, etc.) into quoted prefix tokens so queries like `routed:alias`, `gpt-4.1`, or malformed quotes never trigger SQLite syntax errors.
   - Queries execute inside a `try/catch` that falls back cleanly to escaped parameterized `LIKE` filtering if FTS5 is unavailable or rejects a query.
   - Indexed columns are truncated to safe bounds (`system_prompt` 16 KB, `messages_text` and `output_text` 24 KB) during `syncTraceFts()` so massive tool outputs do not bloat the inverted index.
5. **Projected SQL Queries & Transactional Hygiene:**
   - High-frequency endpoints (`/api/health` via `countTraces()`, `listTraces()`, `listSessions()`, `getSessionWaterfall()`, `getAnalytics()`, `getSessionSummary()`) use explicit column projections rather than `SELECT *` full-table deserialization of multi-megabyte request/response blobs.
   - `GlassboxStore` applies idempotent column migrations via `PRAGMA table_info(traces)` (including `starred`, `notes`, and `cache_creation_tokens`), executes `pruneTraces()` and `seedDemoData()` inside atomic SQLite transactions, and supports explicit `VACUUM` space reclamation.
6. **Dual-Runtime Verification:** CI verifies both `bun:sqlite` (via `bun test`) and `node:sqlite` (via `node --test` and packed tarball CLI execution under Node.js 22 across Linux, macOS, and Windows).

## Alternatives Considered

| Alternative | Why Rejected |
| --- | --- |
| **`better-sqlite3`** | Requires native C++ compilation (`node-gyp`) whenever prebuilt binaries lag behind a Node.js release or platform; breaks the zero-runtime-dependency invariant. |
| **PostgreSQL / ClickHouse via Docker** | Violates instant zero-config local DX (`npx glassbox-dev demo`). Adds 500 MB–2 GB of container overhead for single-developer workflows. |
| **`sql.js` (SQLite compiled to WASM)** | Loads the entire database into JS heap memory and requires rewriting the full DB file on flush—unsuitable for continuously streaming agent traces. |
| **Flat JSONL files** | Fast to append, but slow for filtered pagination, server-side sorting (`cost_usd`, `duration_ms`), session waterfalls, and full-text search. |

## Consequences

### Positive
- **Zero runtime npm dependencies and zero C++ build steps** across Windows, macOS, and Linux (`npm pack` tarball is ~292 KB across 77 files with 0 `.map` files, including the prebuilt React 19 Studio UI).
- Identical compiled ESM (`dist/`) runs unchanged and is tested under both Node.js `>= 22.13.0` (`node:sqlite`) and Bun `>= 1.1.0` (`bun:sqlite`).
- Sub-millisecond full-text trace search and projected listing queries across thousands of agent turns with zero external indexer.

### Negative & Known Limitations
- **Minimum Node.js floor is `22.13.0`** (where `node:sqlite` became available without `--experimental-sqlite`; Node `22.5`–`22.12` require `NODE_OPTIONS=--experimental-sqlite`). Older Node 18/20 runtimes are intentionally unsupported.
- **Synchronous SQLite calls:** Both `bun:sqlite` and `node:sqlite` execute synchronously on the main thread. For local single-developer and CI workloads (tens to hundreds of requests/sec), WAL-mode writes take <1 ms, but Glassbox is explicitly not intended as a multi-tenant high-throughput SaaS ingestion cluster.
- **No external FTS5 triggers:** `traces_fts` is synchronized explicitly from application methods (`insertTrace`, `updateTraceMeta`, `deleteTrace`, `pruneTraces`, `clearTraces`). External manual SQL edits to `traces` will not update `traces_fts` until rebuilt.
