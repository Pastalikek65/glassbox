import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Ban,
  Bug,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  PauseCircle,
  Play,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
  Wand2,
} from 'lucide-react';
import { api } from '../lib/api';
import type {
  BreakpointPhase,
  BreakpointResolution,
  BreakpointRule,
  GlassboxSettings,
  PendingBreakpoint,
  Provider,
} from '../lib/types';
import { BreakpointPhaseBadge, ProviderBadge } from './Badges';

interface BreakpointsViewProps {
  settings: GlassboxSettings;
  pending: PendingBreakpoint[];
  onUpdateSettings: (patch: Partial<GlassboxSettings>) => Promise<void>;
  onRefreshPending: () => void;
  onNotify: (tone: 'info' | 'success' | 'warn' | 'error', title: string, detail?: string) => void;
}

interface PendingDraft {
  bodyDraft: string;
  modifiedStatusCode: string;
  mockDraft: string;
  mockStatusCode: number;
}

function buildProviderMockTemplate(pending: PendingBreakpoint): unknown {
  const text = 'Mocked response injected live from Glassbox Breakpoint Debugger.';
  if (pending.provider === 'anthropic') {
    return {
      id: `msg_mock_${pending.traceId}`,
      type: 'message',
      role: 'assistant',
      model: pending.model,
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 24, output_tokens: 14 },
    };
  }
  if (pending.provider === 'gemini') {
    return {
      candidates: [
        {
          index: 0,
          content: { role: 'model', parts: [{ text }] },
          finishReason: 'STOP',
        },
      ],
      usageMetadata: {
        promptTokenCount: 24,
        candidatesTokenCount: 14,
        totalTokenCount: 38,
      },
      modelVersion: pending.model,
    };
  }
  if (pending.provider === 'ollama') {
    return {
      model: pending.model,
      created_at: new Date().toISOString(),
      message: { role: 'assistant', content: text },
      done: true,
      prompt_eval_count: 24,
      eval_count: 14,
    };
  }
  if (pending.provider === 'bedrock') {
    return {
      output: {
        message: {
          role: 'assistant',
          content: [{ text }],
        },
      },
      stopReason: 'end_turn',
      usage: { inputTokens: 24, outputTokens: 14, totalTokens: 38 },
    };
  }
  if (pending.provider === 'mcp') {
    const reqObj =
      pending.requestBody && typeof pending.requestBody === 'object'
        ? (pending.requestBody as Record<string, unknown>)
        : {};
    return {
      jsonrpc: '2.0',
      id: reqObj.id ?? 1,
      result: {
        content: [{ type: 'text', text }],
      },
    };
  }
  return {
    id: `mock_${pending.traceId}`,
    object: 'chat.completion',
    model: pending.model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: text },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 24, completion_tokens: 14, total_tokens: 38 },
  };
}

function buildInitialDraft(p: PendingBreakpoint): PendingDraft {
  const isResponse = p.phase === 'response';
  return {
    bodyDraft: JSON.stringify((isResponse ? p.responseBody : p.requestBody) ?? {}, null, 2),
    modifiedStatusCode: String(p.responseStatusCode ?? 200),
    mockDraft: JSON.stringify(buildProviderMockTemplate(p), null, 2),
    mockStatusCode: 200,
  };
}

export function BreakpointsView({
  settings,
  pending,
  onUpdateSettings,
  onRefreshPending,
  onNotify,
}: BreakpointsViewProps) {
  const bp = settings.breakpoints;

  // Debounced/blur-saved timeout draft (prevents PATCH-per-keystroke snap-back)
  const [timeoutDraft, setTimeoutDraft] = useState(String(bp.timeoutSec));
  useEffect(() => {
    setTimeoutDraft(String(bp.timeoutSec));
  }, [bp.timeoutSec]);

  // New Rule Form
  const [ruleName, setRuleName] = useState('');
  const [rulePhase, setRulePhase] = useState<BreakpointPhase>('request');
  const [ruleProvider, setRuleProvider] = useState<Provider | 'all'>('all');
  const [modelContains, setModelContains] = useState('');
  const [agentContains, setAgentContains] = useState('');
  const [toolNameContains, setToolNameContains] = useState('');

  // Active Pending Editor with per-breakpoint draft persistence
  const [selectedPendingId, setSelectedPendingId] = useState<string | null>(
    pending[0]?.id ?? null,
  );
  const [draftsById, setDraftsById] = useState<Record<string, PendingDraft>>({});
  const [mockMode, setMockMode] = useState(false);
  const [showRequestContext, setShowRequestContext] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [resolving, setResolving] = useState(false);
  const [nowMs, setNowMs] = useState(Date.now());
  const expiredRefreshIdsRef = useRef<Set<string>>(new Set());

  // Only tick countdown timer while breakpoints are actually paused
  useEffect(() => {
    if (pending.length === 0) return;
    setNowMs(Date.now());
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, [pending.length]);

  // Auto-refresh pending queue once when an item's countdown hits 0
  useEffect(() => {
    if (pending.length === 0) {
      expiredRefreshIdsRef.current.clear();
      return;
    }
    let needsRefresh = false;
    for (const p of pending) {
      const rem = new Date(p.expiresAt).getTime() - nowMs;
      if (rem <= 0 && !expiredRefreshIdsRef.current.has(p.id)) {
        expiredRefreshIdsRef.current.add(p.id);
        needsRefresh = true;
      }
    }
    if (needsRefresh) {
      onRefreshPending();
    }
  }, [pending, nowMs, onRefreshPending]);

  // Sync selected pending ID and prune drafts for resolved items
  useEffect(() => {
    const activeIds = new Set(pending.map((p) => p.id));
    setDraftsById((prev) => {
      let changed = false;
      const next: Record<string, PendingDraft> = {};
      for (const p of pending) {
        if (prev[p.id]) {
          next[p.id] = prev[p.id]!;
        } else {
          next[p.id] = buildInitialDraft(p);
          changed = true;
        }
      }
      for (const existingId of Object.keys(prev)) {
        if (!activeIds.has(existingId)) changed = true;
      }
      return changed ? next : prev;
    });

    if (pending.length === 0) {
      setSelectedPendingId(null);
      return;
    }
    if (!selectedPendingId || !activeIds.has(selectedPendingId)) {
      setSelectedPendingId(pending[0]!.id);
    }
  }, [pending, selectedPendingId]);

  const activePending = pending.find((p) => p.id === selectedPendingId) ?? null;
  const activeDraft: PendingDraft | null = activePending
    ? draftsById[activePending.id] ?? buildInitialDraft(activePending)
    : null;
  const isResponsePhase = activePending?.phase === 'response';

  useEffect(() => {
    setShowRequestContext(false);
  }, [activePending?.id]);

  const updateActiveDraft = (patch: Partial<PendingDraft>) => {
    if (!activePending || !activeDraft) return;
    setActionError(null);
    setDraftsById((prev) => ({
      ...prev,
      [activePending.id]: { ...activeDraft, ...patch },
    }));
  };

  // Live JSON syntax validation on active editor tab
  const liveJsonCheck = useMemo(() => {
    if (!activeDraft) return { valid: true as const, error: null as string | null };
    const text = mockMode ? activeDraft.mockDraft : activeDraft.bodyDraft;
    try {
      JSON.parse(text);
      return { valid: true as const, error: null as string | null };
    } catch (err) {
      return { valid: false as const, error: (err as Error).message };
    }
  }, [activeDraft, mockMode]);

  const commitTimeout = async () => {
    const parsed = Math.max(10, Math.min(600, Math.round(Number(timeoutDraft) || 120)));
    setTimeoutDraft(String(parsed));
    if (parsed !== bp.timeoutSec) {
      try {
        await onUpdateSettings({ breakpoints: { ...bp, timeoutSec: parsed } });
      } catch {
        setTimeoutDraft(String(bp.timeoutSec));
      }
    }
  };

  const handleFormatJson = () => {
    if (!activeDraft) return;
    const key = mockMode ? 'mockDraft' : 'bodyDraft';
    try {
      const formatted = JSON.stringify(JSON.parse(activeDraft[key]), null, 2);
      updateActiveDraft({ [key]: formatted });
    } catch (err) {
      setActionError(`Cannot format invalid JSON: ${(err as Error).message}`);
    }
  };

  const handleResetDraft = () => {
    if (!activePending) return;
    if (mockMode) {
      updateActiveDraft({
        mockDraft: JSON.stringify(buildProviderMockTemplate(activePending), null, 2),
        mockStatusCode: 200,
      });
    } else if (activePending.phase === 'response') {
      updateActiveDraft({
        bodyDraft: JSON.stringify(activePending.responseBody ?? {}, null, 2),
        modifiedStatusCode: String(activePending.responseStatusCode ?? 200),
      });
    } else {
      updateActiveDraft({
        bodyDraft: JSON.stringify(activePending.requestBody ?? {}, null, 2),
      });
    }
  };

  const handleAddRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ruleName.trim()) return;
    const nextRule: BreakpointRule = {
      id: `bp_rule_${Date.now().toString(36)}`,
      name: ruleName.trim(),
      enabled: true,
      phase: rulePhase,
      provider: ruleProvider,
      modelContains: modelContains.trim(),
      agentContains: agentContains.trim(),
      toolNameContains: toolNameContains.trim(),
    };
    try {
      await onUpdateSettings({
        breakpoints: {
          ...bp,
          enabled: true,
          rules: [...bp.rules, nextRule],
        },
      });
      setRuleName('');
      setRulePhase('request');
      setModelContains('');
      setAgentContains('');
      setToolNameContains('');
      onNotify('success', 'Breakpoint rule added', nextRule.name);
    } catch {
      // error toast handled by App
    }
  };

  const handleToggleRule = async (id: string) => {
    try {
      await onUpdateSettings({
        breakpoints: {
          ...bp,
          rules: bp.rules.map((r) => (r.id === id ? { ...r, enabled: !r.enabled } : r)),
        },
      });
    } catch {
      // handled
    }
  };

  const handleDeleteRule = async (id: string) => {
    try {
      await onUpdateSettings({
        breakpoints: {
          ...bp,
          rules: bp.rules.filter((r) => r.id !== id),
        },
      });
    } catch {
      // handled
    }
  };

  const handleResolve = async (action: 'resume' | 'mock' | 'abort') => {
    if (!activePending || !activeDraft) return;
    setActionError(null);
    setResolving(true);
    try {
      if (action === 'resume') {
        const isResponse = activePending.phase === 'response';
        let modifiedBody: unknown;
        try {
          modifiedBody = JSON.parse(activeDraft.bodyDraft);
        } catch (err) {
          setActionError(
            `Invalid ${isResponse ? 'Response' : 'Request'} JSON: ${(err as Error).message}`,
          );
          setMockMode(false);
          return;
        }
        const statusCode = Math.max(
          100,
          Math.min(
            599,
            Math.round(
              Number(activeDraft.modifiedStatusCode) || activePending.responseStatusCode || 200,
            ),
          ),
        );
        const resolution: BreakpointResolution = isResponse
          ? { action: 'resume', modifiedBody, modifiedStatusCode: statusCode }
          : { action: 'resume', modifiedBody };
        await api.resolveBreakpoint(activePending.id, resolution);
        onNotify(
          'success',
          isResponse
            ? `Modified response delivered (HTTP ${statusCode})`
            : 'Request resumed & forwarded upstream',
          activePending.traceId,
        );
      } else if (action === 'mock') {
        let mockBody: unknown;
        try {
          mockBody = JSON.parse(activeDraft.mockDraft);
        } catch (err) {
          setActionError(`Invalid Mock JSON: ${(err as Error).message}`);
          setMockMode(true);
          return;
        }
        await api.resolveBreakpoint(activePending.id, {
          action: 'mock',
          mockStatusCode: activeDraft.mockStatusCode,
          mockBody,
        });
        onNotify(
          'info',
          `Injected mock response (HTTP ${activeDraft.mockStatusCode})`,
          activePending.traceId,
        );
      } else {
        await api.resolveBreakpoint(activePending.id, {
          action: 'abort',
          abortStatusCode: 499,
          abortMessage: 'Aborted live in Glassbox Breakpoints Studio',
        });
        onNotify('warn', 'In-flight request aborted', activePending.traceId);
      }
      onRefreshPending();
    } catch (err) {
      const msg = (err as Error).message;
      setActionError(msg);
      onNotify('error', 'Failed to resolve breakpoint', msg);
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
            Pause live LLM requests before upstream dispatch or intercept inbound responses before client delivery — mutate payloads, status codes, inject mocks, or abort.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-4">
          <div className="flex items-center gap-2 text-xs">
            <label htmlFor="bp-timeout-sec" className="text-slate-400">
              Auto-Resume Timeout:
            </label>
            <input
              id="bp-timeout-sec"
              type="number"
              min={10}
              max={600}
              value={timeoutDraft}
              onChange={(e) => setTimeoutDraft(e.target.value)}
              onBlur={() => void commitTimeout()}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void commitTimeout();
              }}
              className="w-20 px-2 py-1 rounded-lg bg-slate-950 border border-slate-800 font-mono text-slate-200"
            />
            <span className="text-slate-500">sec</span>
          </div>

          <button
            type="button"
            onClick={() =>
              void onUpdateSettings({ breakpoints: { ...bp, enabled: !bp.enabled } }).catch(
                () => undefined,
              )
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
            Paused In-Flight Intercepts ({pending.length})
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
              Tip: Send traffic via <span className="text-cyan-400/90">glassbox wrap -- &lt;cmd&gt;</span> or{' '}
              <span className="text-cyan-400/90">POST {window.location.origin}/v1/chat/completions</span>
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
                const pIsResponse = p.phase === 'response';
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => setSelectedPendingId(p.id)}
                    className={`w-full text-left rounded-xl border p-3 space-y-1.5 cursor-pointer ${
                      selected
                        ? pIsResponse
                          ? 'bg-violet-500/12 border-violet-500/45'
                          : 'bg-rose-500/12 border-rose-500/40'
                        : 'bg-slate-950/70 border-slate-800 hover:border-slate-700'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <BreakpointPhaseBadge phase={p.phase ?? 'request'} />
                        {pIsResponse && (
                          <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-cyan-500/12 border border-cyan-500/35 text-cyan-200">
                            HTTP {p.responseStatusCode ?? 200}
                          </span>
                        )}
                        <ProviderBadge provider={p.provider} />
                      </div>
                      <span
                        className={`font-mono text-[10px] shrink-0 ${
                          remainSec <= 15 ? 'text-rose-400 font-bold' : 'text-rose-300'
                        }`}
                      >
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

            {activePending && activeDraft && (
              <div
                className={`lg:col-span-8 rounded-xl border bg-[#080c14] p-4 space-y-3 ${
                  isResponsePhase ? 'border-violet-500/35' : 'border-rose-500/30'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs flex items-center gap-2 flex-wrap">
                    <BreakpointPhaseBadge phase={activePending.phase ?? 'request'} />
                    {isResponsePhase && (
                      <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-cyan-500/12 border border-cyan-500/35 text-cyan-200 font-semibold">
                        HTTP {activePending.responseStatusCode ?? 200}
                      </span>
                    )}
                    <span
                      className={`font-mono font-semibold ${
                        isResponsePhase ? 'text-violet-300' : 'text-rose-300'
                      }`}
                    >
                      {activePending.method} {activePending.endpoint}
                    </span>
                    <span className="text-slate-500 font-mono">({activePending.traceId})</span>
                    <ProviderBadge provider={activePending.provider} />
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setMockMode(false)}
                      className={`px-2.5 py-1 rounded text-[11px] font-medium cursor-pointer ${
                        !mockMode
                          ? 'bg-cyan-500/20 text-cyan-200 border border-cyan-500/35'
                          : 'bg-slate-900 text-slate-400 border border-slate-800'
                      }`}
                    >
                      {isResponsePhase ? 'Edit Response JSON' : 'Edit Request JSON'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setMockMode(true)}
                      className={`px-2.5 py-1 rounded text-[11px] font-medium cursor-pointer ${
                        mockMode
                          ? 'bg-violet-500/20 text-violet-200 border border-violet-500/35'
                          : 'bg-slate-900 text-slate-400 border border-slate-800'
                      }`}
                    >
                      Mock Response ({activePending.provider})
                    </button>
                  </div>
                </div>

                {/* Collapsible Read-Only Request Context for Response Breakpoints */}
                {isResponsePhase && (
                  <div className="rounded-lg border border-slate-800 bg-slate-950/70 overflow-hidden">
                    <button
                      type="button"
                      aria-expanded={showRequestContext}
                      onClick={() => setShowRequestContext((prev) => !prev)}
                      className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left text-[11px] text-slate-300 hover:bg-slate-900/60 cursor-pointer"
                    >
                      <span className="flex items-center gap-1.5 font-medium">
                        {showRequestContext ? (
                          <ChevronDown className="w-3.5 h-3.5 text-cyan-400" />
                        ) : (
                          <ChevronRight className="w-3.5 h-3.5 text-slate-500" />
                        )}
                        Request Context (Read-Only)
                      </span>
                      <span className="font-mono text-[10px] text-slate-500">
                        {activePending.agentName} · {activePending.model}
                      </span>
                    </button>
                    {showRequestContext && (
                      <pre className="p-3 border-t border-slate-800 bg-[#05080f] font-mono text-[11px] text-slate-300 max-h-48 overflow-auto whitespace-pre-wrap break-words">
                        {JSON.stringify(activePending.requestBody ?? {}, null, 2)}
                      </pre>
                    )}
                  </div>
                )}

                {/* Live Validation & Editor Toolbar */}
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                  <div className="flex flex-wrap items-center gap-2">
                    {liveJsonCheck.valid ? (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/25 text-emerald-300 font-mono">
                        <CheckCircle2 className="w-3 h-3" />
                        Valid JSON
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-rose-500/15 border border-rose-500/35 text-rose-300 font-mono">
                        <AlertCircle className="w-3 h-3" />
                        Syntax Error
                      </span>
                    )}

                    {!mockMode && isResponsePhase && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <label
                          htmlFor="bp-modified-status"
                          className="text-slate-400"
                        >
                          HTTP Status:
                        </label>
                        <input
                          id="bp-modified-status"
                          type="number"
                          min={100}
                          max={599}
                          aria-label="Modified response HTTP status code"
                          value={activeDraft.modifiedStatusCode}
                          onChange={(e) =>
                            updateActiveDraft({
                              modifiedStatusCode: e.target.value,
                            })
                          }
                          onBlur={() => {
                            const parsed = Number(activeDraft.modifiedStatusCode);
                            const clamped = Number.isFinite(parsed) && parsed > 0
                              ? Math.max(100, Math.min(599, Math.round(parsed)))
                              : activePending.responseStatusCode ?? 200;
                            updateActiveDraft({ modifiedStatusCode: String(clamped) });
                          }}
                          className="w-20 px-2 py-0.5 rounded bg-slate-950 border border-slate-800 font-mono text-cyan-200 focus:outline-none focus:border-cyan-500/50"
                        />
                        <div className="flex items-center gap-1">
                          {[200, 400, 429, 500, 503].map((code) => (
                            <button
                              key={code}
                              type="button"
                              onClick={() => updateActiveDraft({ modifiedStatusCode: String(code) })}
                              className={`px-1.5 py-0.5 rounded font-mono text-[10px] border cursor-pointer ${
                                Number(activeDraft.modifiedStatusCode) === code
                                  ? 'bg-cyan-500/20 border-cyan-500/40 text-cyan-200'
                                  : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                              }`}
                            >
                              {code}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    {mockMode && (
                      <div className="flex items-center gap-1.5">
                        <span className="text-slate-400">HTTP Status:</span>
                        <select
                          aria-label="Mock HTTP status code"
                          value={activeDraft.mockStatusCode}
                          onChange={(e) =>
                            updateActiveDraft({ mockStatusCode: Number(e.target.value) })
                          }
                          className="px-2 py-0.5 rounded bg-slate-950 border border-slate-800 font-mono text-violet-200"
                        >
                          <option value={200}>200 OK</option>
                          <option value={400}>400 Bad Request</option>
                          <option value={429}>429 Rate Limit</option>
                          <option value={500}>500 Server Error</option>
                          <option value={503}>503 Overloaded</option>
                        </select>
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={handleFormatJson}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-300 cursor-pointer"
                    >
                      <Wand2 className="w-3 h-3 text-cyan-400" />
                      Format
                    </button>
                    <button
                      type="button"
                      onClick={handleResetDraft}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-300 cursor-pointer"
                    >
                      <RotateCcw className="w-3 h-3" />
                      Reset
                    </button>
                  </div>
                </div>

                {(!liveJsonCheck.valid || actionError) && (
                  <div className="rounded-lg border border-rose-500/40 bg-rose-950/30 px-3 py-2 text-xs text-rose-200 font-mono">
                    {actionError || liveJsonCheck.error}
                  </div>
                )}

                <textarea
                  rows={12}
                  spellCheck={false}
                  aria-label={
                    mockMode
                      ? 'Mock response JSON'
                      : isResponsePhase
                        ? 'Response payload JSON'
                        : 'Request payload JSON'
                  }
                  value={mockMode ? activeDraft.mockDraft : activeDraft.bodyDraft}
                  onChange={(e) =>
                    updateActiveDraft(
                      mockMode ? { mockDraft: e.target.value } : { bodyDraft: e.target.value },
                    )
                  }
                  className="w-full p-3 rounded-lg bg-[#05080f] border border-slate-800 font-mono text-xs text-cyan-100 focus:outline-none focus:border-cyan-500/50"
                />

                <div className="flex flex-wrap items-center justify-end gap-2">
                  <button
                    type="button"
                    disabled={resolving}
                    onClick={() => handleResolve('abort')}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-rose-500/15 hover:bg-rose-500/25 text-rose-200 border border-rose-500/35 disabled:opacity-50 cursor-pointer"
                  >
                    <Ban className="w-3.5 h-3.5" />
                    Abort (499)
                  </button>
                  <button
                    type="button"
                    disabled={resolving || (mockMode && !liveJsonCheck.valid)}
                    onClick={() => handleResolve('mock')}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border disabled:opacity-50 cursor-pointer ${
                      mockMode
                        ? 'bg-violet-500 hover:bg-violet-400 text-slate-950 border-violet-400 font-semibold'
                        : 'bg-violet-500/15 hover:bg-violet-500/25 text-violet-200 border-violet-500/35'
                    }`}
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    Return Mock ({activeDraft.mockStatusCode})
                  </button>
                  <button
                    type="button"
                    disabled={resolving || (!mockMode && !liveJsonCheck.valid)}
                    onClick={() => handleResolve('resume')}
                    className={`inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-xs font-semibold disabled:opacity-50 cursor-pointer ${
                      !mockMode
                        ? 'bg-emerald-500 hover:bg-emerald-400 text-slate-950'
                        : 'bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-200 border border-emerald-500/35'
                    }`}
                  >
                    <Play className="w-3.5 h-3.5 fill-current" />
                    {isResponsePhase ? 'Deliver Modified Response' : 'Resume & Forward Upstream'}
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
                    <div className="font-medium text-slate-100 flex flex-wrap items-center gap-2">
                      <input
                        type="checkbox"
                        checked={r.enabled}
                        onChange={() => handleToggleRule(r.id)}
                        aria-label={`Toggle rule ${r.name}`}
                        className="accent-rose-400 cursor-pointer"
                      />
                      <span className={r.enabled ? 'text-white' : 'text-slate-500 line-through'}>
                        {r.name}
                      </span>
                      <BreakpointPhaseBadge phase={r.phase ?? 'request'} compact />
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
                    type="button"
                    aria-label={`Delete rule ${r.name}`}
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
            <div>
              <label htmlFor="bp-rule-phase" className="block text-slate-400 mb-1">
                Phase
              </label>
              <select
                id="bp-rule-phase"
                value={rulePhase}
                onChange={(e) => setRulePhase(e.target.value as BreakpointPhase)}
                className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-slate-200"
              >
                <option value="request">Request (Outbound)</option>
                <option value="response">Response (Inbound)</option>
                <option value="both">Both (Request + Response)</option>
              </select>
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
                  <option value="azure">Azure</option>
                  <option value="bedrock">Bedrock</option>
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
