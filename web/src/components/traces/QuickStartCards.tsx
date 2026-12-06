import React, { useState } from 'react';
import { Check, Copy, Sparkles, Terminal } from 'lucide-react';

interface QuickStartCardsProps {
  onSeedDemo?: () => void;
  compact?: boolean;
}

type IntegrationTab = 'wrap' | 'openai' | 'anthropic' | 'otel' | 'mcp';

export function QuickStartCards({ onSeedDemo, compact = false }: QuickStartCardsProps) {
  const [tab, setTab] = useState<IntegrationTab>('wrap');
  const [copied, setCopied] = useState(false);

  const origin = window.location.origin;

  const snippets: Record<IntegrationTab, { title: string; subtitle: string; code: string }> = {
    wrap: {
      title: 'Zero-Config CLI Wrapper (Recommended)',
      subtitle: 'Auto-injects OpenAI, Anthropic, Gemini, Ollama & OTel env vars into any command.',
      code: `# Works with Python, Node, Go, Rust, CrewAI, LangChain, Codex, etc.
glassbox wrap -- python my_agent.py

# Attach to a named session and agent
glassbox wrap --agent coding-agent --session sess_dev -- bun run agent.ts`,
    },
    openai: {
      title: 'OpenAI SDK (TypeScript & Python)',
      subtitle: 'Point baseURL to Glassbox — zero code refactor required.',
      code: `// TypeScript
import OpenAI from "openai";
const client = new OpenAI({
  baseURL: "${origin}/v1",
  defaultHeaders: {
    "x-glassbox-session": "sess_checkout_01",
    "x-glassbox-agent": "billing-agent",
  },
});

# Python
# OPENAI_BASE_URL=${origin}/v1 python app.py`,
    },
    anthropic: {
      title: 'Anthropic Claude SDK',
      subtitle: 'Captures Extended Thinking blocks, tool_use, prompt caching & streaming TTFT.',
      code: `import Anthropic from "@anthropic-ai/sdk";

const anthropic = new Anthropic({
  baseURL: "${origin}",
  defaultHeaders: {
    "x-glassbox-session": "sess_refactor_01",
    "x-glassbox-agent": "claude-coder",
  },
});`,
    },
    otel: {
      title: 'Native OpenTelemetry OTLP Receiver',
      subtitle: 'Vercel AI SDK, LangChain, CrewAI & OpenInference export directly to /v1/traces.',
      code: `# Point any OTLP/HTTP JSON exporter straight to Glassbox
export OTEL_EXPORTER_OTLP_ENDPOINT="${origin}"
export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="${origin}/v1/traces"

// Vercel AI SDK
const result = await generateText({
  model: openai("gpt-4.1"),
  prompt: "Summarize Q4 metrics",
  experimental_telemetry: { isEnabled: true, functionId: "q4-summarizer" },
});`,
    },
    mcp: {
      title: 'MCP Stdio Interceptor (Claude Desktop / Cursor)',
      subtitle: 'Transparent JSON-RPC 2.0 pipe that traces every tools/list and tools/call.',
      code: `# Wrap any local stdio MCP server without touching its code
glassbox mcp-wrap -- npx -y @modelcontextprotocol/server-filesystem .

# Or point HTTP MCP clients to ${origin}/mcp`,
    },
  };

  const active = snippets[tab];

  const handleCopy = () => {
    navigator.clipboard?.writeText(active.code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div
      className={`rounded-2xl border border-slate-800 bg-[#0b1018] ${
        compact ? 'p-4' : 'p-6'
      } space-y-4`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="text-sm font-semibold text-white flex items-center gap-2">
            <Terminal className="w-4 h-4 text-cyan-400" />
            Connect Your AI Agent in 10 Seconds
          </div>
          <div className="text-xs text-slate-400 mt-0.5">
            Capture HTTP LLM calls, native OpenTelemetry OTLP spans, and stdio MCP JSON-RPC traffic locally.
          </div>
        </div>
        {onSeedDemo && (
          <button
            onClick={onSeedDemo}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-200 border border-cyan-500/30 cursor-pointer"
          >
            <Sparkles className="w-3.5 h-3.5" />
            Load Demo Traces
          </button>
        )}
      </div>

      <div className="flex flex-wrap gap-1.5">
        {(
          [
            ['wrap', 'glassbox wrap'],
            ['openai', 'OpenAI SDK'],
            ['anthropic', 'Anthropic SDK'],
            ['otel', 'OTel / Vercel AI'],
            ['mcp', 'MCP Stdio'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            onClick={() => setTab(id)}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer ${
              tab === id
                ? 'bg-cyan-500/15 border-cyan-500/35 text-cyan-200'
                : 'bg-slate-900/80 border-slate-800 text-slate-400 hover:text-slate-200'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="rounded-xl border border-slate-800 bg-[#06090f] overflow-hidden">
        <div className="px-3.5 py-2 border-b border-slate-800/80 bg-slate-900/60 flex items-center justify-between gap-2">
          <div>
            <div className="text-xs font-semibold text-slate-200">{active.title}</div>
            <div className="text-[11px] text-slate-400">{active.subtitle}</div>
          </div>
          <button
            onClick={handleCopy}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-slate-800 hover:bg-slate-700 text-xs text-cyan-200 cursor-pointer shrink-0"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
        <pre className="p-3.5 text-xs font-mono text-cyan-100/90 overflow-x-auto leading-relaxed">
          {active.code}
        </pre>
      </div>
    </div>
  );
}
