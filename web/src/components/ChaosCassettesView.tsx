import React, { useEffect, useState } from 'react';
import {
  Database,
  DatabaseZap,
  Flame,
  Radio,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { api, formatRelativeTime, formatTokens } from '../lib/api';
import type { CassetteRecord, ChaosConfig, GlassboxSettings, ProxyMode } from '../lib/types';
import { ProviderBadge } from './Badges';

interface ChaosCassettesViewProps {
  settings: GlassboxSettings;
  onUpdateSettings: (patch: Partial<GlassboxSettings>) => Promise<void>;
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
}: ChaosCassettesViewProps) {
  const [cassettes, setCassettes] = useState<CassetteRecord[]>([]);
  const [chaos, setChaos] = useState<ChaosConfig>(settings.chaos);

  useEffect(() => {
    setChaos(settings.chaos);
  }, [settings.chaos]);

  const loadCassettes = async () => {
    const res = await api.getCassettes();
    setCassettes(res.cassettes);
  };

  useEffect(() => {
    loadCassettes();
  }, []);

  const saveChaos = async (next: ChaosConfig) => {
    setChaos(next);
    await onUpdateSettings({ chaos: next });
  };

  const toggleStatusCode = (code: number) => {
    const exists = chaos.statusCodes.includes(code);
    const nextCodes = exists
      ? chaos.statusCodes.filter((c) => c !== code)
      : [...chaos.statusCodes, code].sort();
    saveChaos({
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
                onClick={() => onUpdateSettings({ proxyMode: m.id })}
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
        <div className="flex items-center justify-between">
          <div>
            <div className="text-sm font-semibold text-white flex items-center gap-2">
              <Flame className="w-4 h-4 text-orange-400" />
              Chaos Fault Injection Rules
            </div>
            <div className="text-xs text-slate-400 mt-0.5">
              Active whenever mode is set to <strong>Chaos</strong> or Fault Injection toggle is enabled.
            </div>
          </div>
          <label className="flex items-center gap-2 text-xs text-slate-200 cursor-pointer">
            <input
              type="checkbox"
              checked={chaos.enabled || settings.proxyMode === 'chaos'}
              onChange={(e) => saveChaos({ ...chaos, enabled: e.target.checked })}
              className="accent-orange-400"
            />
            Force Enable Chaos
          </label>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-5 pt-1">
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
              onChange={(e) => saveChaos({ ...chaos, failureRate: Number(e.target.value) })}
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
              onChange={(e) => saveChaos({ ...chaos, latencyMs: Number(e.target.value) })}
              className="w-full accent-cyan-400"
            />
          </div>

          <div>
            <div className="text-xs text-slate-400 mb-2">Injected HTTP Status Codes</div>
            <div className="flex items-center gap-2">
              {[429, 500, 502, 503].map((code) => {
                const selected = chaos.statusCodes.includes(code);
                return (
                  <button
                    key={code}
                    onClick={() => toggleStatusCode(code)}
                    className={`px-2.5 py-1 rounded-md text-xs font-mono border cursor-pointer ${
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
        </div>
      </div>

      {/* Recorded Cassettes */}
      <div className="rounded-xl border border-slate-800 bg-[#0c1018] overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between">
          <div className="text-sm font-semibold text-white flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-cyan-400" />
            Recorded Cassette Cache ({cassettes.length})
          </div>
          {cassettes.length > 0 && (
            <button
              onClick={async () => {
                await api.clearCassettes();
                loadCassettes();
              }}
              className="flex items-center gap-1.5 px-2.5 py-1 rounded text-xs text-rose-300 hover:bg-rose-500/10 border border-slate-800 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Clear Cache
            </button>
          )}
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
                    <td className="py-2.5 px-3 font-mono text-cyan-300">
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
                        onClick={async () => {
                          await api.deleteCassette(c.id);
                          loadCassettes();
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
