import React, { useEffect, useRef, useState } from 'react';
import {
  Database,
  DatabaseZap,
  Flame,
  Radio,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { api, formatRelativeTime, formatTokens } from '../lib/api';
import type { CassetteRecord, ChaosConfig, GlassboxSettings, ProxyMode } from '../lib/types';
import { ProviderBadge } from './Badges';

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
  const draggingRef = useRef(false);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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
        <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between">
          <div className="text-sm font-semibold text-white flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-cyan-400" />
            Recorded Cassette Cache ({cassettes.length})
          </div>
          <div className="flex items-center gap-2">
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
                      <button
                        type="button"
                        aria-label={`Delete cassette ${c.id}`}
                        onClick={async () => {
                          try {
                            await api.deleteCassette(c.id);
                            await loadCassettes();
                          } catch (err) {
                            onNotify?.('error', 'Failed to delete cassette', (err as Error).message);
                          }
                        }}
                        className="p-1 rounded text-slate-500 hover:text-rose-300 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
