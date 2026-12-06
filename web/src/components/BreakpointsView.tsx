import React, { useEffect, useState } from 'react';
import {
  Ban,
  Bug,
  PauseCircle,
  Play,
  Plus,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { api } from '../lib/api';
import type {
  BreakpointRule,
  GlassboxSettings,
  PendingBreakpoint,
  Provider,
} from '../lib/types';
import { ProviderBadge } from './Badges';

interface BreakpointsViewProps {
  settings: GlassboxSettings;
  pending: PendingBreakpoint[];
  onUpdateSettings: (patch: Partial<GlassboxSettings>) => Promise<void>;
  onRefreshPending: () => void;
  onNotify: (tone: 'info' | 'success' | 'warn' | 'error', title: string, detail?: string) => void;
}

export function BreakpointsView({
  settings,
  pending,
  onUpdateSettings,
  onRefreshPending,
  onNotify,
}: BreakpointsViewProps) {
  const bp = settings.breakpoints;

  // New Rule Form
  const [ruleName, setRuleName] = useState('');
  const [ruleProvider, setRuleProvider] = useState<Provider | 'all'>('all');
  const [modelContains, setModelContains] = useState('');
  const [agentContains, setAgentContains] = useState('');
  const [toolNameContains, setToolNameContains] = useState('');

  // Active Pending Editor
  const [selectedPendingId, setSelectedPendingId] = useState<string | null>(
    pending[0]?.id ?? null,
  );
  const [bodyDraft, setBodyDraft] = useState('');
  const [mockDraft, setMockDraft] = useState('');
  const [mockMode, setMockMode] = useState(false);
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [resolving, setResolving] = useState(false);
  const [nowMs, setNowMs] = useState(Date.now());

  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    if (pending.length === 0) {
      setSelectedPendingId(null);
      return;
    }
    if (!selectedPendingId || !pending.some((p) => p.id === selectedPendingId)) {
      setSelectedPendingId(pending[0]!.id);
    }
  }, [pending, selectedPendingId]);

  const activePending = pending.find((p) => p.id === selectedPendingId) ?? null;

  useEffect(() => {
    if (!activePending) return;
    setBodyDraft(JSON.stringify(activePending.requestBody ?? {}, null, 2));
    setMockDraft(
      JSON.stringify(
        {
          id: `mock_${activePending.traceId}`,
          object: 'chat.completion',
          model: activePending.model,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: 'Mocked response injected live from Glassbox Breakpoint Debugger.',
              },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 24, completion_tokens: 14, total_tokens: 38 },
        },
        null,
        2,
      ),
    );
    setJsonError(null);
    setMockMode(false);
  }, [activePending?.id]);

  const handleAddRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ruleName.trim()) return;
    const nextRule: BreakpointRule = {
      id: `bp_rule_${Date.now().toString(36)}`,
      name: ruleName.trim(),
      enabled: true,
      provider: ruleProvider,
      modelContains: modelContains.trim(),
      agentContains: agentContains.trim(),
      toolNameContains: toolNameContains.trim(),
    };
    await onUpdateSettings({
      breakpoints: {
        ...bp,
        enabled: true,
        rules: [...bp.rules, nextRule],
      },
    });
    setRuleName('');
    setModelContains('');
    setAgentContains('');
    setToolNameContains('');
    onNotify('success', 'Breakpoint rule added', nextRule.name);
  };

  const handleToggleRule = async (id: string) => {
    await onUpdateSettings({
      breakpoints: {
        ...bp,
        rules: bp.rules.map((r) => (r.id === id ? { ...r, enabled: !r.enabled } : r)),
      },
    });
  };

  const handleDeleteRule = async (id: string) => {
    await onUpdateSettings({
      breakpoints: {
        ...bp,
        rules: bp.rules.filter((r) => r.id !== id),
      },
    });
  };

  const handleResolve = async (action: 'resume' | 'mock' | 'abort') => {
    if (!activePending) return;
    setJsonError(null);
    setResolving(true);
    try {
      if (action === 'resume') {
        let modifiedBody: unknown;
        try {
          modifiedBody = JSON.parse(bodyDraft);
        } catch (err) {
          setJsonError(`Invalid Request JSON: ${(err as Error).message}`);
          return;
        }
        await api.resolveBreakpoint(activePending.id, { action: 'resume', modifiedBody });
        onNotify('success', 'Request resumed & forwarded upstream', activePending.traceId);
      } else if (action === 'mock') {
        let mockBody: unknown;
        try {
          mockBody = JSON.parse(mockDraft);
        } catch (err) {
          setJsonError(`Invalid Mock JSON: ${(err as Error).message}`);
          return;
        }
        await api.resolveBreakpoint(activePending.id, {
          action: 'mock',
          mockStatusCode: 200,
          mockBody,
        });
        onNotify('info', 'Injected mock response', activePending.traceId);
      } else {
        await api.resolveBreakpoint(activePending.id, {
          action: 'abort',
          abortStatusCode: 499,
          abortMessage: 'Aborted live in Glassbox Breakpoints Studio',
        });
        onNotify('warn', 'In-flight request aborted', activePending.traceId);
      }
      onRefreshPending();
    } finally {
      setResolving(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-4 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-white flex items-center gap-2">
            <Bug className="w-4.5 h-4.5 text-rose-400" />
            Interactive In-Flight Breakpoints
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            Pause live LLM requests before they hit upstream providers, mutate prompts/model/tool args on the fly, inject mock responses, or abort.
          </p>
        </div>

        <div className="flex items-center gap-4">
          <div className="flex items-center gap-2 text-xs">
            <span className="text-slate-400">Auto-Resume Timeout:</span>
            <input
              type="number"
              min={10}
              max={600}
              value={bp.timeoutSec}
              onChange={(e) =>
                onUpdateSettings({
                  breakpoints: { ...bp, timeoutSec: Number(e.target.value) || 120 },
                })
              }
              className="w-20 px-2 py-1 rounded-lg bg-slate-950 border border-slate-800 font-mono text-slate-200"
            />
            <span className="text-slate-500">sec</span>
          </div>

          <button
            onClick={() =>
              onUpdateSettings({ breakpoints: { ...bp, enabled: !bp.enabled } })
            }
            className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold border transition-colors cursor-pointer ${
              bp.enabled
                ? 'bg-rose-500/20 border-rose-500/40 text-rose-200'
                : 'bg-slate-900 border-slate-700 text-slate-400'
            }`}
          >
            {bp.enabled ? 'Breakpoints ARMED' : 'Breakpoints Disarmed'}
          </button>
        </div>
      </div>

      {/* Live Paused Queue */}
      <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-4 space-y-4">
        <div className="flex items-center justify-between">
          <div className="text-xs font-semibold uppercase tracking-wider text-slate-300 flex items-center gap-2">
            <PauseCircle
              className={`w-4 h-4 ${
                pending.length > 0 ? 'text-rose-400 animate-pulse' : 'text-slate-500'
              }`}
            />
            Paused In-Flight Requests ({pending.length})
          </div>
          {pending.length > 0 && (
            <span className="text-[11px] font-mono text-rose-300">
              HTTP clients are waiting for your decision
            </span>
          )}
        </div>

        {pending.length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-800 bg-slate-950/50 p-6 text-center space-y-2">
            <div className="text-xs text-slate-400">
              No requests currently paused. Arm breakpoints and enable a rule below to intercept matching LLM traffic live.
            </div>
            <div className="text-[11px] font-mono text-slate-500">
              Tip: Send traffic via <span className="text-cyan-400/90">glassbox wrap -- &lt;cmd&gt;</span> or <span className="text-cyan-400/90">POST {window.location.origin}/v1/chat/completions</span>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            <div className="lg:col-span-4 space-y-2">
              {pending.map((p) => {
                const remainSec = Math.max(
                  0,
                  Math.ceil((new Date(p.expiresAt).getTime() - nowMs) / 1000),
                );
                const selected = p.id === activePending?.id;
                return (
                  <button
                    key={p.id}
                    onClick={() => setSelectedPendingId(p.id)}
                    className={`w-full text-left rounded-xl border p-3 space-y-1.5 cursor-pointer ${
                      selected
                        ? 'bg-rose-500/12 border-rose-500/40'
                        : 'bg-slate-950/70 border-slate-800 hover:border-slate-700'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <ProviderBadge provider={p.provider} />
                      <span className="font-mono text-[10px] text-rose-300">
                        {remainSec}s left
                      </span>
                    </div>
                    <div className="font-mono text-xs text-white font-semibold truncate">
                      {p.model}
                    </div>
                    <div className="text-[11px] text-slate-400 truncate">
                      Rule: {p.ruleName} · Agent: {p.agentName}
                    </div>
                  </button>
                );
              })}
            </div>

            {activePending && (
              <div className="lg:col-span-8 rounded-xl border border-rose-500/30 bg-[#080c14] p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs">
                    <span className="font-mono text-rose-300 font-semibold">
                      {activePending.method} {activePending.endpoint}
                    </span>
                    <span className="text-slate-500 ml-2 font-mono">
                      ({activePending.traceId})
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={() => setMockMode(false)}
                      className={`px-2.5 py-1 rounded text-[11px] font-medium cursor-pointer ${
                        !mockMode
                          ? 'bg-cyan-500/20 text-cyan-200 border border-cyan-500/35'
                          : 'bg-slate-900 text-slate-400 border border-slate-800'
                      }`}
                    >
                      Edit Request JSON
                    </button>
                    <button
                      onClick={() => setMockMode(true)}
                      className={`px-2.5 py-1 rounded text-[11px] font-medium cursor-pointer ${
                        mockMode
                          ? 'bg-violet-500/20 text-violet-200 border border-violet-500/35'
                          : 'bg-slate-900 text-slate-400 border border-slate-800'
                      }`}
                    >
                      Mock Response JSON
                    </button>
                  </div>
                </div>

                {jsonError && (
                  <div className="rounded-lg border border-rose-500/40 bg-rose-950/30 px-3 py-2 text-xs text-rose-200 font-mono">
                    {jsonError}
                  </div>
                )}

                <textarea
                  rows={12}
                  value={mockMode ? mockDraft : bodyDraft}
                  onChange={(e) =>
                    mockMode ? setMockDraft(e.target.value) : setBodyDraft(e.target.value)
                  }
                  className="w-full p-3 rounded-lg bg-[#05080f] border border-slate-800 font-mono text-xs text-cyan-100 focus:outline-none focus:border-cyan-500/50"
                />

                <div className="flex flex-wrap items-center justify-end gap-2">
                  <button
                    disabled={resolving}
                    onClick={() => handleResolve('abort')}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-rose-500/15 hover:bg-rose-500/25 text-rose-200 border border-rose-500/35 cursor-pointer"
                  >
                    <Ban className="w-3.5 h-3.5" />
                    Abort (499)
                  </button>
                  <button
                    disabled={resolving}
                    onClick={() => handleResolve('mock')}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-violet-500/15 hover:bg-violet-500/25 text-violet-200 border border-violet-500/35 cursor-pointer"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    Return Mock Response
                  </button>
                  <button
                    disabled={resolving}
                    onClick={() => handleResolve('resume')}
                    className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-xs font-semibold bg-emerald-500 hover:bg-emerald-400 text-slate-950 cursor-pointer"
                  >
                    <Play className="w-3.5 h-3.5 fill-current" />
                    Resume & Forward Upstream
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Breakpoint Rules Manager */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        <div className="lg:col-span-7 rounded-xl border border-slate-800 bg-[#0c1018] p-4 space-y-3">
          <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Intercept Rules ({bp.rules.length})
          </div>
          {bp.rules.length === 0 ? (
            <div className="text-xs text-slate-500 py-4 text-center">No breakpoint rules defined.</div>
          ) : (
            <div className="space-y-2">
              {bp.rules.map((r) => (
                <div
                  key={r.id}
                  className="rounded-lg border border-slate-800 bg-slate-950/70 p-3 flex items-center justify-between gap-3 text-xs"
                >
                  <div className="space-y-1 min-w-0">
                    <div className="font-medium text-slate-100 flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={r.enabled}
                        onChange={() => handleToggleRule(r.id)}
                        className="accent-rose-400 cursor-pointer"
                      />
                      <span className={r.enabled ? 'text-white' : 'text-slate-500 line-through'}>
                        {r.name}
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-1.5 pl-5 font-mono text-[10px] text-slate-400">
                      <span className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-800">
                        provider={r.provider || 'all'}
                      </span>
                      {r.modelContains && (
                        <span className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-800 text-cyan-300">
                          model~"{r.modelContains}"
                        </span>
                      )}
                      {r.agentContains && (
                        <span className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-800 text-emerald-300">
                          agent~"{r.agentContains}"
                        </span>
                      )}
                      {r.toolNameContains && (
                        <span className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-800 text-amber-300">
                          tool~"{r.toolNameContains}"
                        </span>
                      )}
                    </div>
                  </div>
                  <button
                    onClick={() => handleDeleteRule(r.id)}
                    className="p-1.5 rounded text-slate-500 hover:text-rose-300 hover:bg-rose-500/10 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <form
          onSubmit={handleAddRule}
          className="lg:col-span-5 rounded-xl border border-slate-800 bg-[#0c1018] p-4 space-y-3"
        >
          <div className="text-xs font-semibold uppercase tracking-wider text-cyan-300 flex items-center gap-1.5">
            <Plus className="w-3.5 h-3.5" />
            Add Breakpoint Rule
          </div>
          <div className="space-y-2.5 text-xs">
            <div>
              <label className="block text-slate-400 mb-1">Rule Name</label>
              <input
                required
                value={ruleName}
                onChange={(e) => setRuleName(e.target.value)}
                placeholder="e.g. Pause destructive SQL tool calls"
                className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-slate-200"
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-slate-400 mb-1">Provider</label>
                <select
                  value={ruleProvider}
                  onChange={(e) => setRuleProvider(e.target.value as Provider | 'all')}
                  className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-slate-200"
                >
                  <option value="all">Any Provider</option>
                  <option value="openai">OpenAI</option>
                  <option value="anthropic">Anthropic</option>
                  <option value="gemini">Gemini</option>
                  <option value="ollama">Ollama</option>
                  <option value="mcp">MCP</option>
                </select>
              </div>
              <div>
                <label className="block text-slate-400 mb-1">Model Contains</label>
                <input
                  value={modelContains}
                  onChange={(e) => setModelContains(e.target.value)}
                  placeholder="gpt-4.1"
                  className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 font-mono text-slate-200"
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-slate-400 mb-1">Agent Contains</label>
                <input
                  value={agentContains}
                  onChange={(e) => setAgentContains(e.target.value)}
                  placeholder="coding-agent"
                  className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 font-mono text-slate-200"
                />
              </div>
              <div>
                <label className="block text-slate-400 mb-1">Tool Name Contains</label>
                <input
                  value={toolNameContains}
                  onChange={(e) => setToolNameContains(e.target.value)}
                  placeholder="delete_record"
                  className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 font-mono text-slate-200"
                />
              </div>
            </div>
            <button
              type="submit"
              className="w-full py-2 rounded-lg text-xs font-semibold bg-cyan-500 hover:bg-cyan-400 text-slate-950 cursor-pointer"
            >
              Add & Arm Rule
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
