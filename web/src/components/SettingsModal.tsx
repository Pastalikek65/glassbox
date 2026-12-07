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
  downloadAuthorizedFile,
  getStoredAuthToken,
  setStoredAuthToken,
} from '../lib/api';
import type { DbHealthStats, GlassboxSettings, RedactionRuleId } from '../lib/types';

interface SettingsModalProps {
  settings: GlassboxSettings;
  onUpdateSettings: (patch: Partial<GlassboxSettings>) => Promise<void>;
  onClose: () => void;
  onAuthTokenChanged?: () => void;
  onDataChanged?: () => void;
  onNotify?: (tone: 'info' | 'success' | 'warn' | 'error', title: string, detail?: string) => void;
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
  onAuthTokenChanged,
  onDataChanged,
  onNotify,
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
  const [maxAgeDraft, setMaxAgeDraft] = useState(String(settings.retention.maxAgeDays));
  const [maxTracesDraft, setMaxTracesDraft] = useState(String(settings.retention.maxTraces));
  const [maxBodyMbDraft, setMaxBodyMbDraft] = useState(
    String(Math.round(settings.security.maxBodyBytes / (1024 * 1024))),
  );
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [dbHealth, setDbHealth] = useState<DbHealthStats | null>(null);
  const [maintenanceMsg, setMaintenanceMsg] = useState<string | null>(null);
  const [dbBusy, setDbBusy] = useState<'prune' | 'vacuum' | null>(null);
  const [exportingFmt, setExportingFmt] = useState<string | null>(null);
  const [tokenInput, setTokenInput] = useState(getStoredAuthToken());

  // Sync from SSE settings updates
  useEffect(() => {
    setUpstreams(settings.upstreams);
  }, [settings.upstreams]);

  useEffect(() => {
    setMaxAgeDraft(String(settings.retention.maxAgeDays));
    setMaxTracesDraft(String(settings.retention.maxTraces));
  }, [settings.retention.maxAgeDays, settings.retention.maxTraces]);

  useEffect(() => {
    setMaxBodyMbDraft(String(Math.round(settings.security.maxBodyBytes / (1024 * 1024))));
  }, [settings.security.maxBodyBytes]);

  useEffect(() => {
    api.getDbHealth().then(setDbHealth).catch(() => undefined);
  }, []);

  // Close modal on Escape
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const toggleRule = async (id: RedactionRuleId) => {
    try {
      await onUpdateSettings({
        redaction: {
          ...settings.redaction,
          rules: {
            ...settings.redaction.rules,
            [id]: !settings.redaction.rules[id],
          },
        },
      });
    } catch {
      // handled
    }
  };

  const runRedactTest = async () => {
    try {
      const res = await api.testRedaction(testInput);
      setTestOutput(res);
    } catch (err) {
      onNotify?.('error', 'Redaction test failed', (err as Error).message);
    }
  };

  const saveUpstreams = async () => {
    try {
      await onUpdateSettings({ upstreams });
      setSavedNotice('Upstreams saved!');
      setTimeout(() => setSavedNotice(null), 1800);
    } catch {
      // handled
    }
  };

  const commitRetention = async () => {
    const maxAgeDays = Math.max(1, Math.min(365, Math.round(Number(maxAgeDraft) || 30)));
    const maxTraces = Math.max(50, Math.min(100000, Math.round(Number(maxTracesDraft) || 5000)));
    setMaxAgeDraft(String(maxAgeDays));
    setMaxTracesDraft(String(maxTraces));
    if (
      maxAgeDays !== settings.retention.maxAgeDays ||
      maxTraces !== settings.retention.maxTraces
    ) {
      await onUpdateSettings({
        retention: { ...settings.retention, maxAgeDays, maxTraces },
      }).catch(() => undefined);
    }
  };

  const commitMaxBodyMb = async () => {
    const mb = Math.max(1, Math.min(100, Math.round(Number(maxBodyMbDraft) || 10)));
    setMaxBodyMbDraft(String(mb));
    const bytes = mb * 1024 * 1024;
    if (bytes !== settings.security.maxBodyBytes) {
      await onUpdateSettings({
        security: { ...settings.security, maxBodyBytes: bytes },
      }).catch(() => undefined);
    }
  };

  const handlePruneNow = async () => {
    if (dbBusy) return;
    setDbBusy('prune');
    try {
      const res = await api.pruneDb(settings.retention);
      setDbHealth(res.health);
      setMaintenanceMsg(`Pruned ${res.deletedCount} old trace(s); ${res.remainingCount} kept.`);
      onDataChanged?.();
    } catch (err) {
      onNotify?.('error', 'Database prune failed', (err as Error).message);
    } finally {
      setDbBusy(null);
    }
  };

  const handleVacuum = async () => {
    if (dbBusy) return;
    setDbBusy('vacuum');
    try {
      const res = await api.vacuumDb();
      setDbHealth(res.health);
      setMaintenanceMsg(
        `VACUUM complete (${formatBytes(res.beforeBytes)} → ${formatBytes(res.afterBytes)}).`,
      );
    } catch (err) {
      onNotify?.('error', 'SQLite VACUUM failed', (err as Error).message);
    } finally {
      setDbBusy(null);
    }
  };

  const handleSaveAuthToken = () => {
    setStoredAuthToken(tokenInput);
    onAuthTokenChanged?.();
    setSavedNotice('Studio API token updated & SSE reconnected.');
    onNotify?.('success', 'Studio auth token updated');
    setTimeout(() => setSavedNotice(null), 2200);
  };

  const handleExport = async (
    fmt: 'jsonl' | 'otlp' | 'html' | 'har' | 'markdown',
    filename: string,
  ) => {
    setExportingFmt(fmt);
    try {
      await downloadAuthorizedFile(`/api/export?format=${fmt}`, filename);
      onNotify?.('success', `Exported ${filename}`);
    } catch (err) {
      onNotify?.('error', 'Export failed', (err as Error).message);
    } finally {
      setExportingFmt(null);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Security, Database Retention, PII Redaction and Export Settings"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-xs p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl rounded-2xl border border-slate-800 bg-[#0b0f17] shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between">
          <div className="font-semibold text-sm text-white flex items-center gap-2">
            <Shield className="w-4 h-4 text-cyan-400" />
            Security, Database Retention, PII Redaction & Export
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings modal"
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
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px] font-mono">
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
                  value={maxAgeDraft}
                  onChange={(e) => setMaxAgeDraft(e.target.value)}
                  onBlur={() => void commitRetention()}
                  className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 font-mono text-slate-200"
                />
              </div>
              <div>
                <label className="block text-slate-400 mb-1">Max Traces Cap</label>
                <input
                  type="number"
                  min={50}
                  max={100000}
                  value={maxTracesDraft}
                  onChange={(e) => setMaxTracesDraft(e.target.value)}
                  onBlur={() => void commitRetention()}
                  className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 font-mono text-slate-200"
                />
              </div>
              <div className="flex flex-col justify-center gap-1.5 pt-3">
                <label className="flex items-center gap-2 text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={settings.retention.enabled}
                    onChange={(e) =>
                      void onUpdateSettings({
                        retention: { ...settings.retention, enabled: e.target.checked },
                      }).catch(() => undefined)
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
                      void onUpdateSettings({
                        retention: { ...settings.retention, keepStarred: e.target.checked },
                      }).catch(() => undefined)
                    }
                    className="accent-cyan-400"
                  />
                  Keep starred traces
                </label>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 pt-1">
              <button
                type="button"
                disabled={dbBusy !== null}
                onClick={handlePruneNow}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-500/30 disabled:opacity-50 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                {dbBusy === 'prune' ? 'Pruning...' : 'Prune Now'}
              </button>
              <button
                type="button"
                disabled={dbBusy !== null}
                onClick={handleVacuum}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-200 border border-cyan-500/30 disabled:opacity-50 cursor-pointer"
              >
                <HardDrive className="w-3.5 h-3.5" />
                {dbBusy === 'vacuum' ? 'Running VACUUM...' : 'Run SQLite VACUUM'}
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
                    void onUpdateSettings({
                      security: {
                        ...settings.security,
                        allowPrivateUpstreams: e.target.checked,
                      },
                    }).catch(() => undefined)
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
                  value={maxBodyMbDraft}
                  onChange={(e) => setMaxBodyMbDraft(e.target.value)}
                  onBlur={() => void commitMaxBodyMb()}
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
                type="button"
                onClick={handleSaveAuthToken}
                className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-cyan-200 font-medium cursor-pointer"
              >
                Save Token
              </button>
            </div>
          </div>

          {/* Export Section (uses authenticated Blob download — never leaks Bearer token in URL) */}
          <div className="space-y-2">
            <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Export Telemetry
            </div>
            <div className="flex flex-wrap gap-2.5">
              {(
                [
                  ['jsonl', 'Download JSONL', 'glassbox-traces.jsonl'],
                  ['otlp', 'Download OpenTelemetry OTLP', 'glassbox-traces-otlp.json'],
                  ['html', 'Download Standalone HTML Report', 'glassbox-report.html'],
                  ['har', 'Export HAR 1.2 (.har)', 'glassbox-traces.har'],
                  ['markdown', 'Export Markdown (.md)', 'glassbox-traces.md'],
                ] as const
              ).map(([fmt, label, filename]) => (
                <button
                  key={fmt}
                  type="button"
                  disabled={exportingFmt !== null}
                  onClick={() => void handleExport(fmt, filename)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-900 hover:bg-slate-800 text-cyan-200 border border-slate-700 disabled:opacity-50 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  {exportingFmt === fmt ? 'Exporting...' : label}
                </button>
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
                    void onUpdateSettings({
                      redaction: { ...settings.redaction, enabled: e.target.checked },
                    }).catch(() => undefined)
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
                    onChange={() => void toggleRule(ruleId)}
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
                  type="button"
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
              {(
                [
                  ['openai', 'OpenAI', 'https://api.openai.com'],
                  ['anthropic', 'Anthropic', 'https://api.anthropic.com'],
                  ['gemini', 'Gemini', 'https://generativelanguage.googleapis.com'],
                  ['azure', 'Azure OpenAI', 'https://<resource>.openai.azure.com'],
                  ['bedrock', 'AWS Bedrock', 'https://bedrock-runtime.us-east-1.amazonaws.com'],
                  ['ollama', 'Ollama', 'http://127.0.0.1:11434'],
                  ['mcp', 'MCP HTTP', 'http://127.0.0.1:8080/mcp'],
                ] as const
              ).map(([key, label, placeholder]) => (
                <div key={key}>
                  <label className="block text-slate-400 uppercase mb-1">{label}</label>
                  <input
                    value={upstreams[key] ?? ''}
                    placeholder={placeholder}
                    onChange={(e) =>
                      setUpstreams({ ...upstreams, [key]: e.target.value })
                    }
                    className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 font-mono text-slate-200 placeholder:text-slate-600"
                  />
                </div>
              ))}
            </div>
            <div className="flex items-center gap-3">
              <button
                type="button"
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
