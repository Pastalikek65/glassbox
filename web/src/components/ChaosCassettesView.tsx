import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Database,
  DatabaseZap,
  Download,
  Eye,
  Flame,
  Lock,
  Radio,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  api,
  downloadAuthorizedFile,
  formatRelativeTime,
  formatTokens,
} from '../lib/api';
import type { CassetteRecord, ChaosConfig, GlassboxSettings, ProxyMode } from '../lib/types';
import { ProviderBadge } from './Badges';
import { JsonTreeViewer } from './traces/JsonTreeViewer';

interface ChaosCassettesViewProps {
  settings: GlassboxSettings;
  onUpdateSettings: (patch: Partial<GlassboxSettings>) => Promise<void>;
  onNotify?: (tone: 'info' | 'success' | 'warn' | 'error', title: string, detail?: string) => void;
}

const MODES: Array<{
  id: ProxyMode;
  title: string;
  desc: string;
  icon: React.ComponentType<{ className?: string }>;
  accent: string;
}> = [
  {
    id: 'passthrough',
    title: 'Passthrough',
    desc: 'Forward live requests directly to upstream providers while capturing full traces.',
    icon: Radio,
    accent: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300',
  },
  {
    id: 'record',
    title: 'Record Cassettes',
    desc: 'Capture deterministic SHA-256 prompt-to-response cassettes for offline replay.',
    icon: Database,
    accent: 'border-cyan-500/40 bg-cyan-500/10 text-cyan-300',
  },
  {
    id: 'replay',
    title: 'Deterministic Replay',
    desc: 'Serve matching requests instantly from local SQLite cassettes at $0 cost.',
    icon: DatabaseZap,
    accent: 'border-sky-500/40 bg-sky-500/10 text-sky-300',
  },
  {
    id: 'chaos',
    title: 'Chaos Fault Injection',
    desc: 'Inject 429/500/503 HTTP errors and artificial latency to stress-test agent retries.',
    icon: Flame,
    accent: 'border-orange-500/40 bg-orange-500/10 text-orange-300',
  },
];

export function ChaosCassettesView({
  settings,
  onUpdateSettings,
  onNotify,
}: ChaosCassettesViewProps) {
  const [cassettes, setCassettes] = useState<CassetteRecord[]>([]);
  const [chaos, setChaos] = useState<ChaosConfig>(settings.chaos);
  const [exportingCassettes, setExportingCassettes] = useState(false);
  const [importingCassettes, setImportingCassettes] = useState(false);
  const [inspectedCassette, setInspectedCassette] = useState<CassetteRecord | null>(null);
  const [copiedCacheKey, setCopiedCacheKey] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const draggingRef = useRef(false);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const strictReplay = Boolean(settings.security?.strictReplay);

  useEffect(() => {
    if (!inspectedCassette) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setInspectedCassette(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [inspectedCassette]);

  useEffect(() => {
    if (!draggingRef.current) {
      setChaos(settings.chaos);
    }
  }, [settings.chaos]);

  useEffect(() => {
    return () => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    };
  }, []);

  const loadCassettes = async () => {
    try {
      const res = await api.getCassettes();
      setCassettes(res.cassettes);
    } catch (err) {
      onNotify?.('error', 'Failed to load cassettes', (err as Error).message);
    }
  };

  useEffect(() => {
    void loadCassettes();
  }, []);

  const saveChaosNow = async (next: ChaosConfig) => {
    setChaos(next);
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    try {
      await onUpdateSettings({ chaos: next });
    } catch {
      setChaos(settings.chaos);
    }
  };

  // Smooth slider drag: update local UI immediately, debounce server PATCH
  const updateChaosSlider = (patch: Partial<ChaosConfig>) => {
    const next = { ...chaos, ...patch };
    setChaos(next);
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null;
      draggingRef.current = false;
      void onUpdateSettings({ chaos: next }).catch(() => undefined);
    }, 220);
  };

  const commitSlider = () => {
    draggingRef.current = false;
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
      void onUpdateSettings({ chaos }).catch(() => undefined);
    }
  };

  const toggleStatusCode = (code: number) => {
    const exists = chaos.statusCodes.includes(code);
    const nextCodes = exists
      ? chaos.statusCodes.filter((c) => c !== code)
      : [...chaos.statusCodes, code].sort();
    void saveChaosNow({
      ...chaos,
      statusCodes: nextCodes.length > 0 ? nextCodes : [429],
    });
  };

  const handleToggleStrictReplay = async () => {
    try {
      await onUpdateSettings({
        security: {
          ...settings.security,
          strictReplay: !strictReplay,
        },
      });
      onNotify?.(
        'info',
        !strictReplay ? 'Strict Replay Mode enabled' : 'Strict Replay Mode disabled',
        !strictReplay
          ? 'Cassette misses will return HTTP 404 (zero paid calls)'
          : 'Cassette misses will fall back to live upstream APIs',
      );
    } catch {
      // error toast handled by App
    }
  };

  const handleExportCassettes = async () => {
    setExportingCassettes(true);
    try {
      await downloadAuthorizedFile('/api/cassettes/export', 'glassbox-cassettes.json');
      onNotify?.('success', 'Exported glassbox-cassettes.json');
    } catch (err) {
      onNotify?.('error', 'Failed to export cassettes', (err as Error).message);
    } finally {
      setExportingCassettes(false);
    }
  };

  const handleImportFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setImportingCassettes(true);
    try {
      const rawText = await file.text();
      const parsed = JSON.parse(rawText) as unknown;
      let list: CassetteRecord[] | null = null;
      if (Array.isArray(parsed)) {
        list = parsed as CassetteRecord[];
      } else if (
        parsed &&
        typeof parsed === 'object' &&
        Array.isArray((parsed as { cassettes?: unknown }).cassettes)
      ) {
        list = (parsed as { cassettes: CassetteRecord[] }).cassettes;
      }

      if (!list) {
        throw new Error('Expected a JSON array or a { cassettes: [...] } bundle.');
      }

      const res = await api.importCassettes({ cassettes: list });
      await loadCassettes();
      onNotify?.(
        'success',
        `Imported ${res.importedCount} cassettes`,
        res.skippedCount > 0 ? `${res.skippedCount} skipped` : undefined,
      );
    } catch (err) {
      onNotify?.('error', 'Failed to import cassettes', (err as Error).message);
    } finally {
      setImportingCassettes(false);
    }
  };

  const handleCopyCacheKey = (cacheKey: string) => {
    navigator.clipboard?.writeText(cacheKey);
    setCopiedCacheKey(true);
    setTimeout(() => setCopiedCacheKey(false), 1500);
  };

  return (
    <div className="space-y-6">
      {/* Proxy Operating Modes */}
      <div className="space-y-2.5">
        <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
          Proxy Operating Mode
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          {MODES.map((m) => {
            const Icon = m.icon;
            const active = settings.proxyMode === m.id;
            return (
              <button
                key={m.id}
                type="button"
                onClick={() => void onUpdateSettings({ proxyMode: m.id }).catch(() => undefined)}
                className={`text-left rounded-xl border p-4 transition-all cursor-pointer ${
                  active
                    ? m.accent
                    : 'bg-[#0c1018] border-slate-800 hover:border-slate-700 text-slate-300'
                }`}
              >
                <div className="flex items-center justify-between">
                  <Icon className="w-5 h-5" />
                  {active && (
                    <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-black/30">
                      ACTIVE
                    </span>
                  )}
                </div>
                <div className="font-semibold text-sm mt-3 text-white">{m.title}</div>
                <div className="text-xs opacity-80 mt-1 leading-relaxed">{m.desc}</div>
              </button>
            );
          })}
        </div>

        {/* Strict Replay Mode Guard */}
        <div
          className={`rounded-xl border p-3.5 flex flex-wrap items-center justify-between gap-3 transition-colors ${
            strictReplay
              ? 'border-cyan-500/40 bg-cyan-500/8'
              : 'border-slate-800 bg-[#0c1018]'
          }`}
        >
          <div className="flex items-start gap-2.5 min-w-0">
            <div
              className={`mt-0.5 w-7 h-7 rounded-lg border flex items-center justify-center shrink-0 ${
                strictReplay
                  ? 'bg-cyan-500/15 border-cyan-500/35 text-cyan-300'
                  : 'bg-slate-900 border-slate-800 text-slate-400'
              }`}
            >
              <Lock className="w-3.5 h-3.5" />
            </div>
            <div>
              <div className="text-xs font-semibold text-white flex flex-wrap items-center gap-2">
                <span>Strict Replay Mode (HTTP 404 on miss — zero accidental paid calls)</span>
                <span
                  className={`font-mono text-[10px] px-1.5 py-0.5 rounded border ${
                    strictReplay
                      ? 'bg-cyan-500/15 border-cyan-500/35 text-cyan-200'
                      : 'bg-slate-900 border-slate-700 text-slate-400'
                  }`}
                >
                  {strictReplay ? 'STRICT 404' : 'LIVE FALLBACK'}
                </span>
              </div>
              <div className="text-[11px] text-slate-400 mt-0.5">
                Guarantees deterministic offline test runs in Replay mode by returning HTTP 404 whenever no matching cassette exists in SQLite.
              </div>
            </div>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={strictReplay}
            aria-label="Toggle Strict Replay Mode"
            onClick={() => void handleToggleStrictReplay()}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors cursor-pointer shrink-0 ${
              strictReplay
                ? 'bg-cyan-500 hover:bg-cyan-400 text-slate-950 border-cyan-400'
                : 'bg-slate-900 hover:bg-slate-800 text-slate-300 border-slate-700'
            }`}
          >
            {strictReplay ? 'Strict Replay: ON' : 'Strict Replay: OFF'}
          </button>
        </div>
      </div>

      {/* Chaos Configuration Panel */}
      <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="text-sm font-semibold text-white flex items-center gap-2">
              <Flame className="w-4 h-4 text-orange-400" />
              Chaos Fault Injection Rules
              {settings.proxyMode === 'chaos' && (
                <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-orange-500/20 text-orange-300 border border-orange-500/35">
                  ACTIVE VIA CHAOS MODE
                </span>
              )}
            </div>
            <div className="text-xs text-slate-400 mt-0.5">
              Active whenever mode is set to <strong>Chaos</strong>, or toggle Force Enable Chaos to inject faults alongside Passthrough/Record.
            </div>
          </div>
          <label className="flex items-center gap-2 text-xs text-slate-200 cursor-pointer">
            <input
              type="checkbox"
              checked={chaos.enabled}
              onChange={(e) => void saveChaosNow({ ...chaos, enabled: e.target.checked })}
              className="accent-orange-400"
            />
            Force Enable Chaos
          </label>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-5 pt-1">
          <div>
            <div className="flex justify-between text-xs mb-1.5">
              <span className="text-slate-400">Failure Injection Rate</span>
              <span className="font-mono text-orange-300">
                {Math.round(chaos.failureRate * 100)}%
              </span>
            </div>
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={chaos.failureRate}
              onPointerDown={() => {
                draggingRef.current = true;
              }}
              onChange={(e) => updateChaosSlider({ failureRate: Number(e.target.value) })}
              onPointerUp={commitSlider}
              onKeyUp={commitSlider}
              className="w-full accent-orange-400"
            />
          </div>

          <div>
            <div className="flex justify-between text-xs mb-1.5">
              <span className="text-slate-400">Artificial Latency</span>
              <span className="font-mono text-cyan-300">{chaos.latencyMs}ms</span>
            </div>
            <input
              type="range"
              min={0}
              max={5000}
              step={100}
              value={chaos.latencyMs}
              onPointerDown={() => {
                draggingRef.current = true;
              }}
              onChange={(e) => updateChaosSlider({ latencyMs: Number(e.target.value) })}
              onPointerUp={commitSlider}
              onKeyUp={commitSlider}
              className="w-full accent-cyan-400"
            />
          </div>

          <div>
            <div className="flex justify-between text-xs mb-1.5">
              <span className="text-slate-400">Latency Jitter</span>
              <span className="font-mono text-sky-300">±{chaos.latencyJitterMs}ms</span>
            </div>
            <input
              type="range"
              min={0}
              max={2000}
              step={50}
              value={chaos.latencyJitterMs}
              onPointerDown={() => {
                draggingRef.current = true;
              }}
              onChange={(e) => updateChaosSlider({ latencyJitterMs: Number(e.target.value) })}
              onPointerUp={commitSlider}
              onKeyUp={commitSlider}
              className="w-full accent-sky-400"
            />
          </div>

          <div className="space-y-2.5">
            <div>
              <div className="text-xs text-slate-400 mb-1.5">Injected HTTP Status Codes</div>
              <div className="flex items-center gap-1.5">
                {[429, 500, 502, 503].map((code) => {
                  const selected = chaos.statusCodes.includes(code);
                  return (
                    <button
                      key={code}
                      type="button"
                      onClick={() => toggleStatusCode(code)}
                      className={`px-2 py-1 rounded-md text-xs font-mono border cursor-pointer ${
                        selected
                          ? 'bg-orange-500/20 border-orange-500/40 text-orange-200'
                          : 'bg-slate-950 border-slate-800 text-slate-400'
                      }`}
                    >
                      {code}
                    </button>
                  );
                })}
              </div>
            </div>
            <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={chaos.corruptStream}
                onChange={(e) => void saveChaosNow({ ...chaos, corruptStream: e.target.checked })}
                className="accent-orange-400"
              />
              Corrupt / truncate SSE streams
            </label>
          </div>
        </div>
      </div>

      {/* Recorded Cassettes */}
      <div className="rounded-xl border border-slate-800 bg-[#0c1018] overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-800 flex flex-wrap items-center justify-between gap-2">
          <div className="text-sm font-semibold text-white flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-cyan-400" />
            Recorded Cassette Cache ({cassettes.length})
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept=".json"
              onChange={(e) => void handleImportFileChange(e)}
              className="hidden"
              aria-label="Import cassettes JSON file"
            />
            <button
              type="button"
              disabled={importingCassettes}
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-medium text-cyan-200 bg-cyan-500/12 hover:bg-cyan-500/20 border border-cyan-500/30 disabled:opacity-50 cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5" />
              {importingCassettes ? 'Importing...' : 'Import Cassettes (.json)'}
            </button>
            <button
              type="button"
              disabled={exportingCassettes}
              onClick={() => void handleExportCassettes()}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-medium text-slate-200 bg-slate-900 hover:bg-slate-800 border border-slate-700 disabled:opacity-50 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5 text-cyan-400" />
              {exportingCassettes ? 'Exporting...' : 'Export Cassettes (.json)'}
            </button>
            <button
              type="button"
              onClick={() => void loadCassettes()}
              aria-label="Refresh cassettes"
              title="Refresh cassettes"
              className="p-1.5 rounded text-slate-400 hover:text-white border border-slate-800 bg-slate-950 cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
            {cassettes.length > 0 && (
              <button
                type="button"
                onClick={async () => {
                  if (!window.confirm('Clear all recorded replay cassettes from SQLite?')) return;
                  try {
                    await api.clearCassettes();
                    await loadCassettes();
                    onNotify?.('info', 'Cassette cache cleared');
                  } catch (err) {
                    onNotify?.('error', 'Failed to clear cassettes', (err as Error).message);
                  }
                }}
                className="flex items-center gap-1.5 px-2.5 py-1 rounded text-xs text-rose-300 hover:bg-rose-500/10 border border-slate-800 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Clear Cache
              </button>
            )}
          </div>
        </div>

        {cassettes.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-400">
            No cassettes stored yet. Switch mode to <strong>Record Cassettes</strong> and run requests, or seed demo data.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-800 bg-slate-900/50 text-[11px] uppercase text-slate-400">
                  <th className="py-2.5 px-3">Cache Key</th>
                  <th className="py-2.5 px-3">Provider & Model</th>
                  <th className="py-2.5 px-3">Endpoint</th>
                  <th className="py-2.5 px-3 text-right">Tokens</th>
                  <th className="py-2.5 px-3 text-right">Hits</th>
                  <th className="py-2.5 px-3 text-right">Last Used</th>
                  <th className="py-2.5 px-3"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {cassettes.map((c) => (
                  <tr key={c.id} className="hover:bg-slate-800/30">
                    <td className="py-2.5 px-3 font-mono text-cyan-300" title={c.cacheKey}>
                      {c.cacheKey.slice(0, 16)}...
                    </td>
                    <td className="py-2.5 px-3">
                      <div className="flex items-center gap-2">
                        <ProviderBadge provider={c.provider} />
                        <span className="font-mono text-slate-200">{c.model}</span>
                      </div>
                    </td>
                    <td className="py-2.5 px-3 font-mono text-slate-400">{c.endpoint}</td>
                    <td className="py-2.5 px-3 text-right font-mono text-slate-300">
                      {formatTokens(c.inputTokens + c.outputTokens)}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono text-emerald-300">
                      {c.hitCount}
                    </td>
                    <td className="py-2.5 px-3 text-right text-slate-500">
                      {formatRelativeTime(c.lastUsedAt)}
                    </td>
                    <td className="py-2.5 px-3 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          aria-label={`Inspect cassette ${c.id}`}
                          onClick={() => {
                            setCopiedCacheKey(false);
                            setInspectedCassette(c);
                          }}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium bg-slate-900 hover:bg-slate-800 text-cyan-300 border border-slate-800 cursor-pointer"
                        >
                          <Eye className="w-3 h-3" />
                          Inspect
                        </button>
                        <button
                          type="button"
                          aria-label={`Delete cassette ${c.id}`}
                          onClick={async () => {
                            try {
                              await api.deleteCassette(c.id);
                              if (inspectedCassette?.id === c.id) {
                                setInspectedCassette(null);
                              }
                              await loadCassettes();
                            } catch (err) {
                              onNotify?.('error', 'Failed to delete cassette', (err as Error).message);
                            }
                          }}
                          className="p-1 rounded text-slate-500 hover:text-rose-300 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Cassette Inspector Modal */}
      {inspectedCassette && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Inspect cassette ${inspectedCassette.id}`}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-xs p-4"
          onClick={() => setInspectedCassette(null)}
        >
          <div
            className="w-full max-w-3xl rounded-2xl border border-slate-800 bg-[#0b0f17] shadow-2xl overflow-hidden flex flex-col max-h-[88vh]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <ProviderBadge provider={inspectedCassette.provider} />
                  <span className="font-mono text-sm font-semibold text-white">
                    {inspectedCassette.model}
                  </span>
                  <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 text-emerald-300">
                    HTTP {inspectedCassette.httpStatus}
                  </span>
                  <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700 text-slate-300">
                    {inspectedCassette.streamed ? 'SSE STREAM' : 'JSON'}
                  </span>
                </div>
                <div className="font-mono text-[11px] text-slate-400 truncate">
                  {inspectedCassette.endpoint} · {inspectedCassette.id}
                </div>
              </div>
              <button
                type="button"
                aria-label="Close cassette inspector"
                onClick={() => setInspectedCassette(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto space-y-4">
              {/* Full Cache Key */}
              <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                    SHA-256 Cache Key
                  </span>
                  <button
                    type="button"
                    onClick={() => handleCopyCacheKey(inspectedCassette.cacheKey)}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-900 hover:bg-slate-800 border border-slate-800 text-[10px] text-cyan-300 cursor-pointer"
                  >
                    {copiedCacheKey ? (
                      <Check className="w-3 h-3 text-emerald-400" />
                    ) : (
                      <Copy className="w-3 h-3" />
                    )}
                    {copiedCacheKey ? 'Copied' : 'Copy Key'}
                  </button>
                </div>
                <div className="font-mono text-xs text-cyan-200 break-all select-all">
                  {inspectedCassette.cacheKey}
                </div>
              </div>

              {/* Metadata Grid */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs font-mono">
                <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-2.5">
                  <div className="text-[10px] text-slate-500 uppercase">Tokens (In / Out)</div>
                  <div className="text-slate-100 mt-0.5">
                    {formatTokens(inspectedCassette.inputTokens)} /{' '}
                    {formatTokens(inspectedCassette.outputTokens)}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-2.5">
                  <div className="text-[10px] text-slate-500 uppercase">Replay Hits</div>
                  <div className="text-emerald-300 font-semibold mt-0.5">
                    {inspectedCassette.hitCount}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-2.5">
                  <div className="text-[10px] text-slate-500 uppercase">SSE Chunks</div>
                  <div className="text-cyan-300 font-semibold mt-0.5">
                    {inspectedCassette.sseChunks?.length ?? 0}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-2.5">
                  <div className="text-[10px] text-slate-500 uppercase">Last Used</div>
                  <div className="text-slate-200 mt-0.5">
                    {formatRelativeTime(inspectedCassette.lastUsedAt)}
                  </div>
                </div>
              </div>

              {/* Response Headers */}
              <div className="rounded-xl border border-slate-800 bg-[#070b12] overflow-hidden">
                <div className="px-3 py-2 border-b border-slate-800 bg-slate-900/60 flex items-center justify-between text-[11px]">
                  <span className="font-semibold uppercase tracking-wider text-slate-300">
                    Response Headers
                  </span>
                  <span className="font-mono text-slate-500">
                    {Object.keys(inspectedCassette.responseHeaders ?? {}).length} header(s)
                  </span>
                </div>
                {Object.keys(inspectedCassette.responseHeaders ?? {}).length === 0 ? (
                  <div className="px-3 py-3 text-xs text-slate-500">
                    No response headers recorded.
                  </div>
                ) : (
                  <div className="divide-y divide-slate-800/60 max-h-44 overflow-y-auto font-mono text-[11px]">
                    {Object.entries(inspectedCassette.responseHeaders ?? {}).map(([k, v]) => (
                      <div key={k} className="px-3 py-1.5 flex items-start gap-3">
                        <span className="text-sky-300 shrink-0">{k}:</span>
                        <span className="text-slate-300 break-all">{v}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Response Body Tree */}
              <JsonTreeViewer
                title="Response Body"
                data={inspectedCassette.responseBody ?? {}}
              />

              {/* SSE Chunks Preview (if streamed) */}
              {inspectedCassette.sseChunks && inspectedCassette.sseChunks.length > 0 && (
                <div className="rounded-xl border border-slate-800 bg-[#070b12] overflow-hidden">
                  <div className="px-3 py-2 border-b border-slate-800 bg-slate-900/60 flex items-center justify-between text-[11px]">
                    <span className="font-semibold uppercase tracking-wider text-slate-300">
                      Captured SSE Chunks
                    </span>
                    <span className="font-mono text-cyan-300">
                      {inspectedCassette.sseChunks.length} chunk(s)
                    </span>
                  </div>
                  <pre className="p-3 font-mono text-[11px] text-slate-300 max-h-48 overflow-auto whitespace-pre-wrap break-all">
                    {inspectedCassette.sseChunks.slice(0, 50).join('')}
                    {inspectedCassette.sseChunks.length > 50
                      ? `\n... (${inspectedCassette.sseChunks.length - 50} more chunks)`
                      : ''}
                  </pre>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
