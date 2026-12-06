import React, { useEffect, useState } from 'react';
import {
  Database,
  Download,
  HardDrive,
  KeyRound,
  Shield,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  api,
  buildAuthorizedUrl,
  getStoredAuthToken,
  setStoredAuthToken,
} from '../lib/api';
import type { DbHealthStats, GlassboxSettings, RedactionRuleId } from '../lib/types';

interface SettingsModalProps {
  settings: GlassboxSettings;
  onUpdateSettings: (patch: Partial<GlassboxSettings>) => Promise<void>;
  onClose: () => void;
  onDataChanged?: () => void;
}

const RULE_LABELS: Record<RedactionRuleId, string> = {
  openai_key: 'OpenAI Keys (sk-...)',
  anthropic_key: 'Anthropic Keys (sk-ant-...)',
  github_token: 'GitHub Tokens (ghp_ / github_pat_)',
  aws_key: 'AWS Access Keys (AKIA...)',
  jwt: 'JSON Web Tokens (eyJ...)',
  bearer_token: 'Bearer Auth Headers',
  email: 'Email Addresses',
  credit_card: 'Credit Cards (Luhn verified)',
  ssn: 'US Social Security Numbers',
};

function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B (in-memory)';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function SettingsModal({
  settings,
  onUpdateSettings,
  onClose,
  onDataChanged,
}: SettingsModalProps) {
  const [testInput, setTestInput] = useState(
    'User alice@acme.io sent OpenAI key sk-proj-1234567890abcdefghij123456',
  );
  const [testOutput, setTestOutput] = useState<{
    redacted: string;
    redactionCount: number;
    categories: string[];
  } | null>(null);

  const [upstreams, setUpstreams] = useState(settings.upstreams);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [dbHealth, setDbHealth] = useState<DbHealthStats | null>(null);
  const [maintenanceMsg, setMaintenanceMsg] = useState<string | null>(null);
  const [tokenInput, setTokenInput] = useState(getStoredAuthToken());

  useEffect(() => {
    api.getDbHealth().then(setDbHealth).catch(() => undefined);
  }, []);

  const toggleRule = async (id: RedactionRuleId) => {
    await onUpdateSettings({
      redaction: {
        ...settings.redaction,
        rules: {
          ...settings.redaction.rules,
          [id]: !settings.redaction.rules[id],
        },
      },
    });
  };

  const runRedactTest = async () => {
    const res = await api.testRedaction(testInput);
    setTestOutput(res);
  };

  const saveUpstreams = async () => {
    await onUpdateSettings({ upstreams });
    setSavedNotice('Upstreams saved!');
    setTimeout(() => setSavedNotice(null), 1800);
  };

  const handlePruneNow = async () => {
    const res = await api.pruneDb(settings.retention);
    setDbHealth(res.health);
    setMaintenanceMsg(`Pruned ${res.deletedCount} old trace(s); ${res.remainingCount} kept.`);
    onDataChanged?.();
  };

  const handleVacuum = async () => {
    const res = await api.vacuumDb();
    setDbHealth(res.health);
    setMaintenanceMsg(
      `VACUUM complete (${formatBytes(res.beforeBytes)} → ${formatBytes(res.afterBytes)}).`,
    );
  };

  const handleSaveAuthToken = () => {
    setStoredAuthToken(tokenInput);
    setSavedNotice('Studio API token updated in browser storage.');
    setTimeout(() => setSavedNotice(null), 2000);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-xs p-4">
      <div className="w-full max-w-2xl rounded-2xl border border-slate-800 bg-[#0b0f17] shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between">
          <div className="font-semibold text-sm text-white flex items-center gap-2">
            <Shield className="w-4 h-4 text-cyan-400" />
            Security, Database Retention, PII Redaction & Export
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 overflow-y-auto space-y-6">
          {/* Database Health & Retention */}
          <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-950/60 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-semibold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
                <Database className="w-3.5 h-3.5 text-cyan-400" />
                SQLite Storage Health & Retention
              </div>
              {dbHealth && (
                <div className="flex items-center gap-2 text-[11px] font-mono">
                  <span
                    className={`px-2 py-0.5 rounded border ${
                      dbHealth.fts5Enabled
                        ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300'
                        : 'bg-slate-800 border-slate-700 text-slate-400'
                    }`}
                  >
                    FTS5: {dbHealth.fts5Enabled ? 'ACTIVE' : 'FALLBACK'}
                  </span>
                  <span className="text-slate-300">{formatBytes(dbHealth.dbSizeBytes)}</span>
                </div>
              )}
            </div>

            {dbHealth && (
              <div className="grid grid-cols-4 gap-2 text-[11px] font-mono">
                <div className="rounded bg-slate-900/90 border border-slate-800 p-2">
                  <div className="text-slate-500">Traces</div>
                  <div className="text-white font-semibold">{dbHealth.counts.traces}</div>
                </div>
                <div className="rounded bg-slate-900/90 border border-slate-800 p-2">
                  <div className="text-slate-500">Sessions</div>
                  <div className="text-white font-semibold">{dbHealth.counts.sessions}</div>
                </div>
                <div className="rounded bg-slate-900/90 border border-slate-800 p-2">
                  <div className="text-slate-500">Cassettes</div>
                  <div className="text-white font-semibold">{dbHealth.counts.cassettes}</div>
                </div>
                <div className="rounded bg-slate-900/90 border border-slate-800 p-2">
                  <div className="text-slate-500">Prompts / Suites</div>
                  <div className="text-white font-semibold">
                    {dbHealth.counts.prompts} / {dbHealth.counts.evalSuites}
                  </div>
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs pt-1">
              <div>
                <label className="block text-slate-400 mb-1">Max Age (days)</label>
                <input
                  type="number"
                  min={1}
                  max={365}
                  value={settings.retention.maxAgeDays}
                  onChange={(e) =>
                    onUpdateSettings({
                      retention: {
                        ...settings.retention,
                        maxAgeDays: Number(e.target.value) || 30,
                      },
                    })
                  }
                  className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 font-mono text-slate-200"
                />
              </div>
              <div>
                <label className="block text-slate-400 mb-1">Max Traces Cap</label>
                <input
                  type="number"
                  min={50}
                  max={100000}
                  value={settings.retention.maxTraces}
                  onChange={(e) =>
                    onUpdateSettings({
                      retention: {
                        ...settings.retention,
                        maxTraces: Number(e.target.value) || 5000,
                      },
                    })
                  }
                  className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 font-mono text-slate-200"
                />
              </div>
              <div className="flex flex-col justify-center gap-1.5 pt-3">
                <label className="flex items-center gap-2 text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={settings.retention.enabled}
                    onChange={(e) =>
                      onUpdateSettings({
                        retention: { ...settings.retention, enabled: e.target.checked },
                      })
                    }
                    className="accent-cyan-400"
                  />
                  Auto-prune
                </label>
                <label className="flex items-center gap-2 text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={settings.retention.keepStarred}
                    onChange={(e) =>
                      onUpdateSettings({
                        retention: { ...settings.retention, keepStarred: e.target.checked },
                      })
                    }
                    className="accent-cyan-400"
                  />
                  Keep starred traces
                </label>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 pt-1">
              <button
                onClick={handlePruneNow}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-500/30 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Prune Now
              </button>
              <button
                onClick={handleVacuum}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-200 border border-cyan-500/30 cursor-pointer"
              >
                <HardDrive className="w-3.5 h-3.5" />
                Run SQLite VACUUM
              </button>
              {maintenanceMsg && (
                <span className="text-xs text-emerald-300 font-mono">{maintenanceMsg}</span>
              )}
            </div>
          </div>

          {/* Security Hardening */}
          <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-950/60 p-4 text-xs">
            <div className="text-xs font-semibold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
              <KeyRound className="w-3.5 h-3.5 text-emerald-400" />
              Security Hardening (SSRF Guard, Payload Limit & Auth Token)
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="flex items-center justify-between px-3 py-2 rounded-lg bg-slate-900 border border-slate-800 text-slate-300 cursor-pointer">
                <span>Allow Private/Local /proxy/* Targets</span>
                <input
                  type="checkbox"
                  checked={settings.security.allowPrivateUpstreams}
                  onChange={(e) =>
                    onUpdateSettings({
                      security: {
                        ...settings.security,
                        allowPrivateUpstreams: e.target.checked,
                      },
                    })
                  }
                  className="accent-cyan-400"
                />
              </label>
              <div className="flex items-center justify-between px-3 py-2 rounded-lg bg-slate-900 border border-slate-800">
                <span className="text-slate-300">Max Request Body (MB)</span>
                <input
                  type="number"
                  min={1}
                  max={100}
                  value={Math.round(settings.security.maxBodyBytes / (1024 * 1024))}
                  onChange={(e) =>
                    onUpdateSettings({
                      security: {
                        ...settings.security,
                        maxBodyBytes: Math.max(1, Number(e.target.value) || 10) * 1024 * 1024,
                      },
                    })
                  }
                  className="w-16 px-2 py-0.5 rounded bg-slate-950 border border-slate-700 font-mono text-right text-slate-200"
                />
              </div>
            </div>
            <div className="flex gap-2">
              <input
                type="password"
                value={tokenInput}
                onChange={(e) => setTokenInput(e.target.value)}
                placeholder="Optional Bearer token (if started with --auth-token)"
                className="flex-1 px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 font-mono text-slate-200"
              />
              <button
                onClick={handleSaveAuthToken}
                className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-cyan-200 font-medium cursor-pointer"
              >
                Save Token
              </button>
            </div>
          </div>

          {/* Export Section */}
          <div className="space-y-2">
            <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Export Telemetry
            </div>
            <div className="flex flex-wrap gap-2.5">
              {(
                [
                  ['jsonl', 'Download JSONL'],
                  ['otlp', 'Download OpenTelemetry OTLP'],
                  ['html', 'Download Standalone HTML Report'],
                ] as const
              ).map(([fmt, label]) => (
                <a
                  key={fmt}
                  href={buildAuthorizedUrl(`/api/export?format=${fmt}`)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-900 hover:bg-slate-800 text-cyan-200 border border-slate-700"
                >
                  <Download className="w-3.5 h-3.5" />
                  {label}
                </a>
              ))}
            </div>
          </div>

          {/* PII Redaction Rules */}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Local PII & Secret Redaction Engine
              </div>
              <label className="flex items-center gap-2 text-xs text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={settings.redaction.enabled}
                  onChange={(e) =>
                    onUpdateSettings({
                      redaction: { ...settings.redaction, enabled: e.target.checked },
                    })
                  }
                  className="accent-cyan-400"
                />
                Enable Redaction
              </label>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {(Object.keys(RULE_LABELS) as RedactionRuleId[]).map((ruleId) => (
                <label
                  key={ruleId}
                  className="flex items-center justify-between px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-300 cursor-pointer"
                >
                  <span>{RULE_LABELS[ruleId]}</span>
                  <input
                    type="checkbox"
                    checked={Boolean(settings.redaction.rules[ruleId])}
                    onChange={() => toggleRule(ruleId)}
                    className="accent-cyan-400"
                  />
                </label>
              ))}
            </div>

            {/* Live Redaction Tester */}
            <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-3 space-y-2">
              <div className="text-[11px] font-medium text-slate-400 flex items-center gap-1">
                <Sparkles className="w-3 h-3 text-cyan-400" />
                Live Redaction Sandbox
              </div>
              <div className="flex gap-2">
                <input
                  value={testInput}
                  onChange={(e) => setTestInput(e.target.value)}
                  className="flex-1 px-2.5 py-1.5 rounded bg-slate-900 border border-slate-800 text-xs font-mono text-slate-200"
                />
                <button
                  onClick={runRedactTest}
                  className="px-3 py-1.5 rounded text-xs font-medium bg-cyan-500/20 text-cyan-200 border border-cyan-500/30 hover:bg-cyan-500/30 cursor-pointer"
                >
                  Test
                </button>
              </div>
              {testOutput && (
                <div className="text-xs font-mono text-emerald-300 bg-black/30 rounded p-2 break-all">
                  {testOutput.redacted}{' '}
                  <span className="text-slate-500">
                    ({testOutput.redactionCount} masked)
                  </span>
                </div>
              )}
            </div>
          </div>

          {/* Upstream URLs */}
          <div className="space-y-3">
            <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Upstream Provider Endpoints
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              {(['openai', 'anthropic', 'gemini', 'ollama', 'mcp'] as const).map((key) => (
                <div key={key}>
                  <label className="block text-slate-400 uppercase mb-1">{key}</label>
                  <input
                    value={upstreams[key] ?? ''}
                    onChange={(e) =>
                      setUpstreams({ ...upstreams, [key]: e.target.value })
                    }
                    className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 font-mono text-slate-200"
                  />
                </div>
              ))}
            </div>
            <div className="flex items-center gap-3">
              <button
                onClick={saveUpstreams}
                className="px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-cyan-500 text-slate-950 hover:bg-cyan-400 cursor-pointer"
              >
                Save Upstreams
              </button>
              {savedNotice && <span className="text-xs text-emerald-300">{savedNotice}</span>}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
