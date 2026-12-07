import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  CheckCheck,
  ExternalLink,
  Send,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { api, formatRelativeTime } from '../lib/api';
import type { GlassboxSettings, GuardrailAlert, GuardrailConfig } from '../lib/types';

interface GuardrailsViewProps {
  settings: GlassboxSettings;
  alerts: GuardrailAlert[];
  onUpdateSettings: (patch: Partial<GlassboxSettings>) => Promise<void>;
  onInspectSession: (sessionId: string) => void;
  onAlertsChanged: () => void;
  onNotify: (tone: 'info' | 'success' | 'warn' | 'error', title: string, detail?: string) => void;
}

export function GuardrailsView({
  settings,
  alerts,
  onUpdateSettings,
  onInspectSession,
  onAlertsChanged,
  onNotify,
}: GuardrailsViewProps) {
  const [cfg, setCfg] = useState<GuardrailConfig>(settings.guardrails);
  const [sessionCapDraft, setSessionCapDraft] = useState(String(settings.guardrails.maxSessionCostUsd));
  const [dailyCapDraft, setDailyCapDraft] = useState(String(settings.guardrails.maxDailyCostUsd));
  const [toolLoopDraft, setToolLoopDraft] = useState(String(settings.guardrails.maxRepeatedToolCalls));
  const [testingWebhook, setTestingWebhook] = useState(false);

  useEffect(() => {
    setCfg(settings.guardrails);
    setSessionCapDraft(String(settings.guardrails.maxSessionCostUsd));
    setDailyCapDraft(String(settings.guardrails.maxDailyCostUsd));
    setToolLoopDraft(String(settings.guardrails.maxRepeatedToolCalls));
  }, [settings.guardrails]);

  const saveCfg = async (next: GuardrailConfig, showToast = false) => {
    setCfg(next);
    try {
      await onUpdateSettings({ guardrails: next });
      if (showToast) {
        onNotify('success', 'Guardrail policy saved');
      }
    } catch {
      // handled by App toast
    }
  };

  const buildMergedConfig = (): GuardrailConfig => {
    const maxSessionCostUsd = Number.isFinite(Number(sessionCapDraft))
      ? Math.max(0, Number(sessionCapDraft))
      : cfg.maxSessionCostUsd;
    const maxDailyCostUsd = Number.isFinite(Number(dailyCapDraft))
      ? Math.max(0, Number(dailyCapDraft))
      : cfg.maxDailyCostUsd;
    const maxRepeatedToolCalls = Number.isFinite(Number(toolLoopDraft))
      ? Math.max(1, Math.min(20, Math.round(Number(toolLoopDraft))))
      : cfg.maxRepeatedToolCalls;
    return {
      ...cfg,
      maxSessionCostUsd,
      maxDailyCostUsd,
      maxRepeatedToolCalls,
    };
  };

  const commitPolicy = async (showToast = false) => {
    const next = buildMergedConfig();
    setSessionCapDraft(String(next.maxSessionCostUsd));
    setDailyCapDraft(String(next.maxDailyCostUsd));
    setToolLoopDraft(String(next.maxRepeatedToolCalls));
    await saveCfg(next, showToast);
  };

  const handleTestWebhook = async () => {
    setTestingWebhook(true);
    try {
      const res = await api.testWebhook(cfg.webhookUrl);
      if (res.ok) {
        onNotify('success', 'Webhook delivered', `HTTP ${res.status ?? 200}`);
      } else {
        onNotify('error', 'Webhook delivery failed', res.error);
      }
    } catch (err) {
      onNotify('error', 'Webhook delivery failed', (err as Error).message);
    } finally {
      setTestingWebhook(false);
    }
  };

  const handleAckAll = async () => {
    try {
      await api.acknowledgeAllAlerts();
      onAlertsChanged();
      onNotify('info', 'All guardrail alerts acknowledged');
    } catch (err) {
      onNotify('error', 'Failed to acknowledge alerts', (err as Error).message);
    }
  };

  const handleClearAlerts = async () => {
    if (!window.confirm('Clear all guardrail alerts?')) return;
    try {
      await api.clearAlerts();
      onAlertsChanged();
      onNotify('info', 'Guardrail alerts cleared');
    } catch (err) {
      onNotify('error', 'Failed to clear alerts', (err as Error).message);
    }
  };

  const handleAckOne = async (id: string) => {
    try {
      await api.acknowledgeAlert(id);
      onAlertsChanged();
    } catch (err) {
      onNotify('error', 'Failed to acknowledge alert', (err as Error).message);
    }
  };

  return (
    <div className="space-y-6">
      {/* Policy Rules Card */}
      <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-white flex items-center gap-2">
              <ShieldAlert className="w-4.5 h-4.5 text-cyan-400" />
              Budget Guardrails & Auto-Circuit Breaker
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Prevent runaway agent spend, infinite tool loops, and credential leaks with real-time alerts and optional HTTP 402 blocking.
            </p>
          </div>

          <label className="flex items-center gap-2 px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs font-medium text-slate-200 cursor-pointer">
            <input
              type="checkbox"
              checked={cfg.enabled}
              onChange={(e) => void saveCfg({ ...buildMergedConfig(), enabled: e.target.checked })}
              className="accent-cyan-400"
            />
            Guardrails Active
          </label>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 text-xs pt-1">
          <div>
            <label className="block text-slate-400 mb-1">Max Session Cost (USD)</label>
            <input
              type="number"
              min={0}
              step={0.05}
              value={sessionCapDraft}
              onChange={(e) => setSessionCapDraft(e.target.value)}
              onBlur={() => void commitPolicy(false)}
              className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 font-mono text-slate-100"
            />
          </div>
          <div>
            <label className="block text-slate-400 mb-1">Max Daily Cost (USD)</label>
            <input
              type="number"
              min={0}
              step={0.5}
              value={dailyCapDraft}
              onChange={(e) => setDailyCapDraft(e.target.value)}
              onBlur={() => void commitPolicy(false)}
              className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 font-mono text-slate-100"
            />
          </div>
          <div>
            <label className="block text-slate-400 mb-1">Repeated Tool Loop Threshold</label>
            <input
              type="number"
              min={1}
              max={20}
              value={toolLoopDraft}
              onChange={(e) => setToolLoopDraft(e.target.value)}
              onBlur={() => void commitPolicy(false)}
              className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 font-mono text-slate-100"
            />
          </div>
          <div className="flex flex-col justify-end gap-2">
            <label className="flex items-center gap-2 text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={cfg.alertOnPiiLeak}
                onChange={(e) =>
                  void saveCfg({ ...buildMergedConfig(), alertOnPiiLeak: e.target.checked })
                }
                className="accent-cyan-400"
              />
              Alert on PII / Secret Leak
            </label>
            <label className="flex items-center gap-2 text-amber-200 cursor-pointer">
              <input
                type="checkbox"
                checked={cfg.blockOnBudgetExceeded}
                onChange={(e) =>
                  void saveCfg({
                    ...buildMergedConfig(),
                    blockOnBudgetExceeded: e.target.checked,
                  })
                }
                className="accent-amber-400"
              />
              Block with HTTP 402 on Cap
            </label>
          </div>
        </div>

        {/* Webhook URL */}
        <div className="pt-2 border-t border-slate-800/80 flex flex-wrap items-center gap-2.5 text-xs">
          <input
            value={cfg.webhookUrl}
            onChange={(e) => setCfg({ ...cfg, webhookUrl: e.target.value })}
            placeholder="Optional Webhook URL (Slack / Discord / PagerDuty JSON endpoint)"
            className="flex-1 min-w-[260px] px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 font-mono text-slate-200"
          />
          <button
            type="button"
            onClick={() => void commitPolicy(true)}
            className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
          >
            Save Policy
          </button>
          <button
            type="button"
            onClick={handleTestWebhook}
            disabled={!cfg.webhookUrl.trim() || testingWebhook}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-200 border border-cyan-500/30 disabled:opacity-40 cursor-pointer"
          >
            <Send className="w-3.5 h-3.5" />
            {testingWebhook ? 'Sending...' : 'Test Webhook'}
          </button>
        </div>
      </div>

      {/* Live Alerts Feed (fed directly from App SSE state) */}
      <div className="rounded-xl border border-slate-800 bg-[#0c1018] overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between">
          <div className="text-sm font-semibold text-white flex items-center gap-2">
            <Bell className="w-4 h-4 text-amber-400" />
            Live Guardrail Alerts ({alerts.length})
          </div>
          <div className="flex items-center gap-2">
            {alerts.some((a) => !a.acknowledged) && (
              <button
                type="button"
                onClick={handleAckAll}
                className="flex items-center gap-1 px-2.5 py-1 rounded text-xs text-cyan-200 hover:bg-cyan-500/10 border border-slate-800 cursor-pointer"
              >
                <CheckCheck className="w-3.5 h-3.5" />
                Acknowledge All
              </button>
            )}
            {alerts.length > 0 && (
              <button
                type="button"
                onClick={handleClearAlerts}
                className="flex items-center gap-1 px-2.5 py-1 rounded text-xs text-rose-300 hover:bg-rose-500/10 border border-slate-800 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Clear
              </button>
            )}
          </div>
        </div>

        {alerts.length === 0 ? (
          <div className="p-10 text-center text-xs text-slate-400 flex flex-col items-center gap-2">
            <ShieldCheck className="w-7 h-7 text-emerald-400/70" />
            All clear — no guardrail alerts triggered.
          </div>
        ) : (
          <div className="divide-y divide-slate-800/70">
            {alerts.map((a) => (
              <div
                key={a.id}
                className={`p-4 flex flex-wrap items-start justify-between gap-4 text-xs ${
                  a.acknowledged ? 'opacity-65' : 'bg-slate-900/30'
                }`}
              >
                <div className="space-y-1 flex-1 min-w-[260px]">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full font-mono text-[10px] border ${
                        a.severity === 'critical'
                          ? 'bg-rose-500/15 text-rose-300 border-rose-500/35'
                          : 'bg-amber-500/15 text-amber-300 border-amber-500/35'
                      }`}
                    >
                      <AlertTriangle className="w-3 h-3" />
                      {a.rule}
                    </span>
                    <span className="font-semibold text-white">{a.title}</span>
                    <span className="text-slate-500">{formatRelativeTime(a.createdAt)}</span>
                  </div>
                  <div className="text-slate-300">{a.message}</div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {a.sessionId && (
                    <button
                      type="button"
                      onClick={() => onInspectSession(a.sessionId!)}
                      className="flex items-center gap-1 px-2.5 py-1 rounded bg-slate-900 hover:bg-slate-800 border border-slate-800 text-cyan-300 cursor-pointer"
                    >
                      <ExternalLink className="w-3 h-3" />
                      Session
                    </button>
                  )}
                  {!a.acknowledged && (
                    <button
                      type="button"
                      onClick={() => void handleAckOne(a.id)}
                      className="px-2.5 py-1 rounded bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/30 cursor-pointer"
                    >
                      Acknowledge
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
