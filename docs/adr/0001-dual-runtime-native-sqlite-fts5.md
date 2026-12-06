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

We built a minimal 80-line runtime bridge in `src/db/sqlite-adapter.ts` that exposes a unified synchronous interface (`SqliteDatabase` / `SqliteStatement`) backed exclusively by built-in runtime engines:

1. **Under Bun (`typeof globalThis.Bun !== 'undefined'`):** Dynamically loads `bun:sqlite` via `createRequire(import.meta.url)` and adapts `db.query(sql)` (normalizing `null` row results from `.get()` to `undefined`).
2. **Under Node.js (`>= 22.5.0`):** Dynamically loads `node:sqlite` (`DatabaseSync`) via `createRequire(import.meta.url)`.
3. **Engine Pragmas:** Both drivers execute `PRAGMA journal_mode = WAL;` and `PRAGMA foreign_keys = ON;` on open to enable concurrent reads during SSE streaming writes.
4. **Native FTS5 Full-Text Search:** `GlassboxStore.migrate()` creates a virtual table `traces_fts USING fts5(trace_id UNINDEXED, agent_name, model, session_id, system_prompt, messages_text, output_text, tags_text, notes)`.
   - If the runtime SQLite build lacks FTS5, `this.fts5Enabled` degrades cleanly to `false` and `listTraces()` falls back to parameterized `LIKE` filtering without crashing.
   - Indexed columns are truncated to safe bounds (`system_prompt` 16 KB, `messages_text` and `output_text` 24 KB) during `syncTraceFts()` so massive tool outputs do not bloat the inverted index.
5. **Storage Hygiene:** `GlassboxStore` includes idempotent column migrations via `PRAGMA table_info(traces)`, retention pruning (`pruneTraces()` enforcing `maxAgeDays` and `maxTraces` while honoring `keepStarred = true`), and explicit `VACUUM` space reclamation.

## Alternatives Considered

| Alternative | Why Rejected |
| --- | --- |
| **`better-sqlite3`** | Requires native C++ compilation (`node-gyp`) whenever prebuilt binaries lag behind a Node.js release or platform; breaks the zero-runtime-dependency invariant. |
| **PostgreSQL / ClickHouse via Docker** | Violates instant zero-config local DX (`npx glassbox-dev demo`). Adds 500 MB–2 GB of container overhead for single-developer workflows. |
| **`sql.js` (SQLite compiled to WASM)** | Loads the entire database into JS heap memory and requires rewriting the full DB file on flush—unsuitable for continuously streaming agent traces. |
| **Flat JSONL files** | Fast to append, but slow for filtered pagination, server-side sorting (`cost_usd`, `duration_ms`), session waterfalls, and full-text search. |

## Consequences

### Positive
- **Zero runtime npm dependencies and zero C++ build steps** across Windows, macOS, and Linux (`npm pack` tarball is ~271 KB including the prebuilt React 19 Studio UI).
- Identical compiled ESM (`dist/`) runs unchanged under both Node.js `>=22.5` and Bun `>=1.1`.
- Sub-millisecond full-text trace search across thousands of agent turns with zero external indexer.

### Negative & Known Limitations
- **Minimum Node.js floor is `22.5.0`** (where `node:sqlite` landed). On Node `22.5`–`22.13`, Node emits an `ExperimentalWarning` on stderr when loading `node:sqlite`; this is silenced on newer Node 22/24 releases.
- **Synchronous SQLite calls:** Both `bun:sqlite` and `node:sqlite` execute synchronously on the main thread. For local single-developer and CI workloads (tens to hundreds of requests/sec), WAL-mode writes take <1 ms, but Glassbox is explicitly not intended as a multi-tenant high-throughput SaaS ingestion cluster.
- **No external FTS5 triggers:** `traces_fts` is synchronized explicitly from application methods (`insertTrace`, `updateTraceMeta`, `deleteTrace`, `clearTraces`). External manual SQL edits to `traces` will not update `traces_fts` until rebuilt.
