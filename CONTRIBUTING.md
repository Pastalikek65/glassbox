# Contributing to Glassbox

Thank you for helping improve [Glassbox](https://github.com/Pastalikek65/glassbox)!

## Development Setup

```bash
git clone https://github.com/Pastalikek65/glassbox.git
cd glassbox
bun install
bun run typecheck
bun test
bun run build
```

You can also run the built CLI directly under **Node.js >= 22.5**:

```bash
node dist/cli/index.js doctor
node dist/cli/index.js demo
```

For active UI + backend development in two terminals:

```bash
# Terminal 1: Watch backend server
bun run dev:server

# Terminal 2: Vite HMR dev server (proxies /api -> :4318)
bun run dev:web
```

## Architecture & Decision Records

Before proposing large structural changes, read:
- [ARCHITECTURE.md](./ARCHITECTURE.md) — module boundaries and reverse proxy request pipeline
- [docs/adr/](./docs/adr/) — Architectural Decision Records explaining key design tradeoffs

## Coding Standards

- **Zero runtime dependencies & zero native C++ addons**: Keep `src/` free of third-party runtime packages and `node-gyp` addons so `npx glassbox-dev demo` stays instant-install across Windows, macOS, and Linux.
- **Dual-runtime ESM compatibility**: All relative TypeScript imports in `src/` must use `.js` extensions (`NodeNext` resolution) so compiled output runs identically on both Node.js `>=22.5` and Bun `>=1.1`.
- **Tests required**: Every new provider parser, redaction rule, diagnostic warning, or API route must include unit or E2E tests in `tests/`.
- **Pre-PR verification**: Run `bun run typecheck && bun test && bun run build` and verify `node dist/cli/index.js doctor` before opening a PR at https://github.com/Pastalikek65/glassbox/pulls.
