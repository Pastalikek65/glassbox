#!/usr/bin/env node
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { evaluateSuiteAgainstTraces, formatEvalMarkdown } from '../core/evaluator.js';
import {
  exportTracesToHtml,
  exportTracesToJsonl,
  exportTracesToOtlp,
} from '../core/exporter.js';
import { createDemoSeedData } from '../core/seed.js';
import type { EvalSuite, ProxyMode } from '../core/types.js';
import { GLASSBOX_VERSION } from '../core/version.js';
import { GlassboxStore } from '../db/store.js';
import { startServer } from '../server/index.js';
import { runMcpWrapCommand } from './mcp-wrap.js';
import { runWrapCommand } from './wrap.js';

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  magenta: '\x1b[35m',
};

interface ParsedArgs {
  command: string;
  positionals: string[];
  passthrough: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const args = argv.slice(2);
  const positionals: string[] = [];
  const passthrough: string[] = [];
  const flags: Record<string, string | boolean> = {};

  const sepIdx = args.indexOf('--');
  const ownArgs = sepIdx === -1 ? args : args.slice(0, sepIdx);
  if (sepIdx !== -1) {
    passthrough.push(...args.slice(sepIdx + 1));
  }

  for (let i = 0; i < ownArgs.length; i++) {
    const arg = ownArgs[i]!;
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = ownArgs[i + 1];
        if (next && !next.startsWith('-')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (arg === '-h') {
      flags.help = true;
    } else if (arg === '-v') {
      flags.version = true;
    } else if (arg === '-p' && ownArgs[i + 1]) {
      flags.port = ownArgs[++i]!;
    } else {
      positionals.push(arg);
    }
  }

  return {
    command: positionals[0] || 'help',
    positionals: positionals.slice(1),
    passthrough,
    flags,
  };
}

function defaultDbPath(): string {
  return path.resolve(process.cwd(), '.glassbox', 'glassbox.db');
}

function printBanner(
  url: string,
  mode: string,
  dbPath: string,
  authRequired: boolean,
  fts5Enabled: boolean,
): void {
  console.log('');
  console.log(`${C.cyan}${C.bold}  GLASSBOX${C.reset} ${C.dim}v${GLASSBOX_VERSION} — Local-First AI Agent & LLM Reverse Proxy${C.reset}`);
  console.log(`${C.dim}  ─────────────────────────────────────────────────────────────${C.reset}`);
  console.log(`  ${C.bold}Studio UI:${C.reset}      ${C.green}${url}${C.reset}`);
  console.log(`  ${C.bold}OpenAI Base:${C.reset}    ${C.cyan}${url}/v1${C.reset}`);
  console.log(`  ${C.bold}Anthropic Base:${C.reset} ${C.cyan}${url}${C.reset}`);
  console.log(`  ${C.bold}OTLP Receiver:${C.reset}  ${C.cyan}${url}/v1/traces${C.reset}`);
  console.log(`  ${C.bold}Proxy Mode:${C.reset}     ${C.magenta}${mode}${C.reset}  ${C.dim}(FTS5: ${fts5Enabled ? 'ON' : 'OFF'}${authRequired ? ' · Auth: ENABLED' : ''})${C.reset}`);
  console.log(`  ${C.bold}SQLite DB:${C.reset}      ${C.dim}${dbPath}${C.reset}`);
  console.log('');
  console.log(`${C.dim}  Zero-config wrap:${C.reset} glassbox wrap -- <your-agent-cmd>`);
  console.log(`${C.dim}  Press Ctrl+C to stop.${C.reset}`);
  console.log('');
}

function printHelp(): void {
  console.log(`
${C.cyan}${C.bold}glassbox${C.reset} v${GLASSBOX_VERSION} — Local-First AI Agent & LLM Reverse Proxy, Breakpoint Debugger & Eval Studio

${C.bold}USAGE:${C.reset}
  glassbox <command> [options]

${C.bold}COMMANDS:${C.reset}
  ${C.cyan}start${C.reset}                       Start the reverse proxy, OTLP receiver & Web Studio UI
  ${C.cyan}demo${C.reset}                        Seed rich multi-agent traces and launch Studio UI immediately
  ${C.cyan}wrap -- <cmd...>${C.reset}            Zero-config wrapper: injects proxy + OTel env vars & runs command
  ${C.cyan}mcp-wrap -- <mcp-cmd...>${C.reset}    Transparent stdio JSON-RPC 2.0 MCP interceptor & tracer
  ${C.cyan}stats${C.reset}                       Print summary cost, token, and latency metrics from SQLite
  ${C.cyan}eval <suite.json>${C.reset}           Run deterministic & rubric CI evals against recorded traces
  ${C.cyan}export${C.reset}                      Export traces as JSONL, OpenTelemetry OTLP JSON, or HTML report
  ${C.cyan}doctor${C.reset}                      Inspect runtime, SQLite FTS5, API keys, and port availability

${C.bold}OPTIONS:${C.reset}
  --port, -p <port>           Port to bind (default: 4318)
  --host <host>               Host interface to bind (default: 127.0.0.1)
  --db <path>                 SQLite database file path (default: ./.glassbox/glassbox.db)
  --mode <mode>               Proxy mode: passthrough | record | replay | chaos
  --auth-token <secret>       Protect /api/* routes with Bearer token (or GLASSBOX_AUTH_TOKEN)
  --url <http://...>          Target Glassbox URL for mcp-wrap (default: http://127.0.0.1:4318)
  --agent <name>              Agent name tag for wrap / mcp-wrap
  --session <id>              Session ID override for wrap / mcp-wrap
  --format <fmt>              Output format (eval: table|json|markdown; export: jsonl|otlp|html)
  --out <file>                Write export output to file instead of stdout
  --json                      Emit JSON output (for stats)
  --help, -h                  Show this help message
`);
}

async function cmdStart(flags: Record<string, string | boolean>, isDemo = false): Promise<void> {
  const port = flags.port ? Number(flags.port) : 4318;
  const host = typeof flags.host === 'string' ? flags.host : '127.0.0.1';
  const dbPath =
    typeof flags.db === 'string'
      ? path.resolve(flags.db)
      : isDemo
        ? path.resolve(process.cwd(), '.glassbox', 'demo.db')
        : defaultDbPath();
  const mode =
    typeof flags.mode === 'string'
      ? (flags.mode as ProxyMode)
      : undefined;
  const authToken =
    typeof flags['auth-token'] === 'string' ? flags['auth-token'] : undefined;

  const instance = await startServer({ port, host, dbPath, mode, authToken });

  if (isDemo) {
    const existing = instance.store.listTraces({ limit: 1 }).total;
    if (existing === 0) {
      const demo = createDemoSeedData();
      instance.store.seedDemoData(demo);
      console.log(
        `${C.green}  Seeded ${demo.traces.length} traces, ${demo.cassettes.length} cassettes, and ${demo.suites.length} eval suites.${C.reset}`,
      );
    }
  }

  const settings = instance.store.getSettings();
  printBanner(
    instance.url,
    settings.proxyMode,
    dbPath,
    instance.authRequired,
    instance.store.fts5Enabled,
  );

  const shutdown = async () => {
    console.log(`\n${C.dim}Shutting down Glassbox...${C.reset}`);
    await instance.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

function cmdStats(flags: Record<string, string | boolean>): void {
  const demoDbPath = path.resolve(process.cwd(), '.glassbox', 'demo.db');
  const dbPath =
    typeof flags.db === 'string'
      ? path.resolve(flags.db)
      : fs.existsSync(defaultDbPath())
        ? defaultDbPath()
        : demoDbPath;
  if (!fs.existsSync(dbPath)) {
    console.error(`${C.red}Database not found:${C.reset} ${dbPath}`);
    console.error(`Run ${C.cyan}glassbox demo${C.reset} or ${C.cyan}glassbox start${C.reset} first.`);
    process.exit(1);
  }

  const store = new GlassboxStore(dbPath);
  const analytics = store.getAnalytics();
  store.close();

  if (flags.json) {
    console.log(JSON.stringify(analytics, null, 2));
    return;
  }

  const t = analytics.totals;
  console.log(`\n${C.cyan}${C.bold}Glassbox Telemetry Summary${C.reset} ${C.dim}(${dbPath})${C.reset}`);
  console.log(`${C.dim}────────────────────────────────────────────────────${C.reset}`);
  console.log(`  Traces:       ${C.bold}${t.totalTraces}${C.reset} across ${t.totalSessions} session(s)`);
  console.log(`  Total Cost:   ${C.green}$${t.totalCostUsd.toFixed(5)}${C.reset}  (Saved by cache: $${t.savedCostUsd.toFixed(5)})`);
  console.log(`  Tokens:       ${t.totalInputTokens.toLocaleString()} in / ${t.totalOutputTokens.toLocaleString()} out (${t.totalCachedTokens.toLocaleString()} cached)`);
  console.log(`  Latency:      avg ${t.avgDurationMs}ms | p50 ${t.p50DurationMs}ms | p95 ${t.p95DurationMs}ms | avg TTFT ${t.avgTtftMs}ms`);
  console.log(`  Reliability:  error rate ${t.errorRatePct}% | cache hit rate ${t.cacheHitRatePct}% | PII redactions ${t.totalRedactions}`);

  if (analytics.byModel.length > 0) {
    console.log(`\n${C.bold}  By Model:${C.reset}`);
    for (const m of analytics.byModel) {
      console.log(
        `    ${C.cyan}${m.model.padEnd(24)}${C.reset} ${String(m.traces).padStart(4)} calls  ${m.avgDurationMs}ms avg  $${m.costUsd.toFixed(5)}`,
      );
    }
  }
  console.log('');
}

function cmdEval(positionals: string[], flags: Record<string, string | boolean>): void {
  const suiteFile = positionals[0];
  if (!suiteFile) {
    console.error(`${C.red}Missing eval suite path.${C.reset} Usage: glassbox eval <suite.json>`);
    process.exit(1);
  }

  const resolvedSuite = path.resolve(suiteFile);
  if (!fs.existsSync(resolvedSuite)) {
    console.error(`${C.red}Eval suite file not found:${C.reset} ${resolvedSuite}`);
    process.exit(1);
  }

  const rawSuite = JSON.parse(fs.readFileSync(resolvedSuite, 'utf8')) as EvalSuite;
  const dbPath =
    typeof flags.db === 'string'
      ? path.resolve(flags.db)
      : fs.existsSync(defaultDbPath())
        ? defaultDbPath()
        : path.resolve(process.cwd(), '.glassbox', 'demo.db');

  let store: GlassboxStore;
  let traces;
  if (fs.existsSync(dbPath)) {
    store = new GlassboxStore(dbPath);
    traces = store.getAllTraces(500);
  } else {
    store = new GlassboxStore(':memory:');
    const demo = createDemoSeedData();
    store.seedDemoData(demo);
    traces = demo.traces;
  }

  const run = evaluateSuiteAgainstTraces(rawSuite, traces);
  if (fs.existsSync(dbPath)) {
    store.insertEvalRun(run);
  }
  store.close();

  const format = typeof flags.format === 'string' ? flags.format.toLowerCase() : 'table';
  if (format === 'json') {
    console.log(JSON.stringify(run, null, 2));
  } else if (format === 'markdown' || format === 'md') {
    console.log(formatEvalMarkdown(run));
  } else {
    console.log(`\n${C.cyan}${C.bold}Eval Suite:${C.reset} ${run.suiteName}`);
    console.log(`${C.dim}────────────────────────────────────────────────────────────${C.reset}`);
    for (const cr of run.caseResults) {
      const badge = cr.passed ? `${C.green}PASS${C.reset}` : `${C.red}FAIL${C.reset}`;
      console.log(`  [${badge}] ${cr.caseName} ${C.dim}(${cr.durationMs}ms, $${cr.costUsd.toFixed(5)})${C.reset}`);
      for (const a of cr.assertions) {
        const icon = a.passed ? `${C.green}✓${C.reset}` : `${C.red}✗${C.reset}`;
        console.log(`     ${icon} ${a.message}`);
      }
    }
    console.log(
      `\n  Summary: ${run.passedCases}/${run.totalCases} passed (${run.passRatePct}%) · Total cost $${run.totalCostUsd.toFixed(5)}\n`,
    );
  }

  process.exit(run.failedCases > 0 ? 1 : 0);
}

function cmdExport(flags: Record<string, string | boolean>): void {
  const format = typeof flags.format === 'string' ? flags.format.toLowerCase() : 'jsonl';
  const dbPath =
    typeof flags.db === 'string'
      ? path.resolve(flags.db)
      : fs.existsSync(defaultDbPath())
        ? defaultDbPath()
        : path.resolve(process.cwd(), '.glassbox', 'demo.db');

  if (!fs.existsSync(dbPath)) {
    console.error(`${C.red}Database not found:${C.reset} ${dbPath}`);
    process.exit(1);
  }

  const store = new GlassboxStore(dbPath);
  const traces = store.getAllTraces(2000);
  store.close();

  const content =
    format === 'otlp'
      ? exportTracesToOtlp(traces)
      : format === 'html'
        ? exportTracesToHtml(traces)
        : exportTracesToJsonl(traces);

  if (typeof flags.out === 'string') {
    const outPath = path.resolve(flags.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, content, 'utf8');
    console.log(`${C.green}Exported ${traces.length} traces (${format}) -> ${outPath}${C.reset}`);
  } else {
    process.stdout.write(content);
  }
}

async function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => {
      srv.close(() => resolve(true));
    });
  });
}

async function cmdDoctor(flags: Record<string, string | boolean>): Promise<void> {
  const port = flags.port ? Number(flags.port) : 4318;
  const isBun = typeof (globalThis as Record<string, unknown>).Bun !== 'undefined';
  const runtime = isBun
    ? `Bun ${(globalThis as { Bun?: { version?: string } }).Bun?.version ?? ''}`
    : `Node ${process.version}`;

  let sqliteOk = false;
  let fts5Ok = false;
  try {
    const mem = new GlassboxStore(':memory:');
    fts5Ok = mem.fts5Enabled;
    mem.close();
    sqliteOk = true;
  } catch {
    sqliteOk = false;
  }

  const portFree = await isPortFree(port);

  console.log(`\n${C.cyan}${C.bold}Glassbox v${GLASSBOX_VERSION} Environment Doctor${C.reset}`);
  console.log(`${C.dim}────────────────────────────────────────${C.reset}`);
  console.log(`  Runtime:         ${C.green}✓${C.reset} ${runtime}`);
  console.log(`  SQLite Engine:   ${sqliteOk ? `${C.green}✓${C.reset} Native zero-addon driver ready` : `${C.red}✗${C.reset} Failed`}`);
  console.log(`  SQLite FTS5:     ${fts5Ok ? `${C.green}✓${C.reset} Full-text search index supported` : `${C.yellow}!${C.reset} Fallback LIKE mode`}`);
  console.log(`  Port ${port}:       ${portFree ? `${C.green}✓${C.reset} Available` : `${C.yellow}!${C.reset} In use`}`);
  console.log(`  OPENAI_API_KEY:  ${process.env.OPENAI_API_KEY ? `${C.green}✓${C.reset} Set` : `${C.dim}- Not set (passthrough uses client key)${C.reset}`}`);
  console.log(`  ANTHROPIC_KEY:   ${process.env.ANTHROPIC_API_KEY ? `${C.green}✓${C.reset} Set` : `${C.dim}- Not set (passthrough uses client key)${C.reset}`}`);
  console.log(`  GEMINI_API_KEY:  ${process.env.GEMINI_API_KEY ? `${C.green}✓${C.reset} Set` : `${C.dim}- Not set (passthrough uses client key)${C.reset}`}`);
  console.log('');
}

async function main(): Promise<void> {
  const { command, positionals, passthrough, flags } = parseArgs(process.argv);

  if (flags.version) {
    console.log(`glassbox-dev v${GLASSBOX_VERSION}`);
    return;
  }
  if (flags.help || command === 'help') {
    printHelp();
    return;
  }

  switch (command) {
    case 'start':
      await cmdStart(flags, false);
      break;
    case 'demo':
      await cmdStart(flags, true);
      break;
    case 'wrap': {
      const targetCmd = passthrough.length > 0 ? passthrough : positionals;
      const code = await runWrapCommand({
        port: flags.port ? Number(flags.port) : 4318,
        host: typeof flags.host === 'string' ? flags.host : '127.0.0.1',
        dbPath: typeof flags.db === 'string' ? path.resolve(flags.db) : defaultDbPath(),
        mode: typeof flags.mode === 'string' ? (flags.mode as ProxyMode) : undefined,
        agentName: typeof flags.agent === 'string' ? flags.agent : undefined,
        sessionId: typeof flags.session === 'string' ? flags.session : undefined,
        authToken:
          typeof flags['auth-token'] === 'string'
            ? flags['auth-token']
            : process.env.GLASSBOX_AUTH_TOKEN,
        command: targetCmd,
      });
      process.exit(code);
      break;
    }
    case 'mcp-wrap': {
      const targetCmd = passthrough.length > 0 ? passthrough : positionals;
      const code = await runMcpWrapCommand({
        glassboxUrl:
          typeof flags.url === 'string'
            ? flags.url
            : `http://127.0.0.1:${flags.port ? Number(flags.port) : 4318}`,
        sessionId: typeof flags.session === 'string' ? flags.session : undefined,
        agentName: typeof flags.agent === 'string' ? flags.agent : undefined,
        authToken:
          typeof flags['auth-token'] === 'string'
            ? flags['auth-token']
            : typeof flags.token === 'string'
              ? flags.token
              : process.env.GLASSBOX_AUTH_TOKEN,
        command: targetCmd,
      });
      process.exit(code);
      break;
    }
    case 'stats':
      cmdStats(flags);
      break;
    case 'eval':
      cmdEval(positionals, flags);
      break;
    case 'export':
      cmdExport(flags);
      break;
    case 'doctor':
      await cmdDoctor(flags);
      break;
    default:
      console.error(`${C.red}Unknown command:${C.reset} ${command}`);
      printHelp();
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(`${C.red}Fatal error:${C.reset} ${(err as Error).message}`);
  process.exit(1);
});
