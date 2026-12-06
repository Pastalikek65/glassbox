import React, { useState } from 'react';
import {
  ArrowRight,
  Coins,
  Plus,
  Route,
  Save,
  Trash2,
  Zap,
} from 'lucide-react';
import type { CustomModelPricing, GlassboxSettings, Provider } from '../lib/types';

interface GatewayRoutingViewProps {
  settings: GlassboxSettings;
  onUpdateSettings: (patch: Partial<GlassboxSettings>) => Promise<void>;
  onNotify: (tone: 'info' | 'success' | 'warn' | 'error', title: string, detail?: string) => void;
}

export function GatewayRoutingView({
  settings,
  onUpdateSettings,
  onNotify,
}: GatewayRoutingViewProps) {
  const routing = settings.routing;
  const [aliasFrom, setAliasFrom] = useState('');
  const [aliasTo, setAliasTo] = useState('');
  const [chainSource, setChainSource] = useState('');
  const [chainTargets, setChainTargets] = useState('');

  // Custom Pricing Override Form
  const [priceModel, setPriceModel] = useState('');
  const [priceProvider, setPriceProvider] = useState<Provider>('custom');
  const [priceIn, setPriceIn] = useState('1.0');
  const [priceOut, setPriceOut] = useState('4.0');
  const [priceCached, setPriceCached] = useState('0.25');
  const [priceCtx, setPriceCtx] = useState('128000');

  const updateRouting = async (patch: Partial<GlassboxSettings['routing']>) => {
    await onUpdateSettings({ routing: { ...routing, ...patch } });
  };

  const handleAddAlias = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!aliasFrom.trim() || !aliasTo.trim()) return;
    await updateRouting({
      aliases: { ...routing.aliases, [aliasFrom.trim()]: aliasTo.trim() },
    });
    setAliasFrom('');
    setAliasTo('');
    onNotify('success', 'Model alias saved');
  };

  const handleRemoveAlias = async (key: string) => {
    const next = { ...routing.aliases };
    delete next[key];
    await updateRouting({ aliases: next });
  };

  const handleAddFallbackChain = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!chainSource.trim() || !chainTargets.trim()) return;
    const targets = chainTargets
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (targets.length === 0) return;
    await updateRouting({
      fallbackChains: { ...routing.fallbackChains, [chainSource.trim()]: targets },
    });
    setChainSource('');
    setChainTargets('');
    onNotify('success', 'Fallback chain saved');
  };

  const handleRemoveChain = async (key: string) => {
    const next = { ...routing.fallbackChains };
    delete next[key];
    await updateRouting({ fallbackChains: next });
  };

  const handleAddCustomPricing = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!priceModel.trim()) return;
    const entry: CustomModelPricing = {
      provider: priceProvider,
      inputPer1M: Number(priceIn) || 0,
      outputPer1M: Number(priceOut) || 0,
      cachedInputPer1M: Number(priceCached) || 0,
      contextLimit: Number(priceCtx) || 128_000,
    };
    await onUpdateSettings({
      customPricing: {
        ...settings.customPricing,
        [priceModel.trim()]: entry,
      },
    });
    setPriceModel('');
    onNotify('success', 'Custom model pricing saved', priceModel.trim());
  };

  const handleDeleteCustomPricing = async (modelKey: string) => {
    const next = { ...settings.customPricing };
    delete next[modelKey];
    await onUpdateSettings({ customPricing: next });
  };

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-4 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-white flex items-center gap-2">
            <Route className="w-4.5 h-4.5 text-cyan-400" />
            Smart Gateway Routing, Failover & Custom Pricing
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            Define virtual model aliases, exponential-backoff retries, cross-model failover on 429/503, cost auto-downgrade, and custom per-1M token pricing.
          </p>
        </div>

        <button
          onClick={() => updateRouting({ enabled: !routing.enabled })}
          className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold border cursor-pointer ${
            routing.enabled
              ? 'bg-emerald-500/20 border-emerald-500/40 text-emerald-200'
              : 'bg-slate-900 border-slate-700 text-slate-400'
          }`}
        >
          {routing.enabled ? 'Gateway Routing ACTIVE' : 'Gateway Routing Disabled'}
        </button>
      </div>

      {/* Retry & Smart Cost Policy */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-4 space-y-3 text-xs">
          <div className="font-semibold text-slate-200 flex items-center gap-1.5">
            <Zap className="w-3.5 h-3.5 text-amber-400" />
            Retry & Resilience Policy
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-slate-400 mb-1">Max Retries (on 429/5xx)</label>
              <input
                type="number"
                min={0}
                max={4}
                value={routing.maxRetries}
                onChange={(e) => updateRouting({ maxRetries: Number(e.target.value) || 0 })}
                className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 font-mono text-slate-200"
              />
            </div>
            <div>
              <label className="block text-slate-400 mb-1">Base Backoff Delay (ms)</label>
              <input
                type="number"
                min={50}
                max={5000}
                step={50}
                value={routing.retryDelayMs}
                onChange={(e) => updateRouting({ retryDelayMs: Number(e.target.value) || 300 })}
                className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 font-mono text-slate-200"
              />
            </div>
          </div>
          <div className="text-[11px] text-slate-500">
            Retries automatically trigger on HTTP 408, 429, 500, 502, 503, 504 or upstream network errors before stepping to the fallback model chain.
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-4 space-y-3 text-xs">
          <div className="flex items-center justify-between">
            <span className="font-semibold text-slate-200 flex items-center gap-1.5">
              <Coins className="w-3.5 h-3.5 text-emerald-400" />
              Smart Cost Auto-Downgrade
            </span>
            <label className="flex items-center gap-1.5 text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={routing.smartCostRouting}
                onChange={(e) => updateRouting({ smartCostRouting: e.target.checked })}
                className="accent-cyan-400"
              />
              Enable
            </label>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-slate-400 mb-1">Max Input Tokens</label>
              <input
                type="number"
                min={50}
                max={4000}
                value={routing.smartCostThresholdTokens}
                onChange={(e) =>
                  updateRouting({ smartCostThresholdTokens: Number(e.target.value) || 300 })
                }
                className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 font-mono text-slate-200"
              />
            </div>
            <div>
              <label className="block text-slate-400 mb-1">Downgrade Target Model</label>
              <input
                value={routing.smartCostTargetModel}
                onChange={(e) => updateRouting({ smartCostTargetModel: e.target.value })}
                className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 font-mono text-slate-200"
              />
            </div>
          </div>
          <div className="text-[11px] text-slate-500">
            Automatically routes short, non-tool frontier prompts under the token threshold to a fast low-cost model.
          </div>
        </div>
      </div>

      {/* Aliases & Fallback Chains */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {/* Aliases */}
        <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-4 space-y-3">
          <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Virtual Model Aliases
          </div>
          <div className="space-y-1.5">
            {Object.entries(routing.aliases).map(([alias, target]) => (
              <div
                key={alias}
                className="flex items-center justify-between px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono"
              >
                <div className="flex items-center gap-2">
                  <span className="text-cyan-300">{alias}</span>
                  <ArrowRight className="w-3 h-3 text-slate-600" />
                  <span className="text-emerald-300">{target}</span>
                </div>
                <button
                  onClick={() => handleRemoveAlias(alias)}
                  className="text-slate-500 hover:text-rose-300 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
          <form onSubmit={handleAddAlias} className="flex gap-2 pt-1">
            <input
              value={aliasFrom}
              onChange={(e) => setAliasFrom(e.target.value)}
              placeholder="Alias (e.g. fast)"
              className="w-40 px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono text-slate-200"
            />
            <input
              value={aliasTo}
              onChange={(e) => setAliasTo(e.target.value)}
              placeholder="Target model (e.g. gpt-4.1-mini)"
              className="flex-1 px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono text-slate-200"
            />
            <button
              type="submit"
              className="px-3 py-1.5 rounded-lg bg-cyan-500/20 text-cyan-200 border border-cyan-500/35 text-xs font-medium hover:bg-cyan-500/30 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </form>
        </div>

        {/* Fallback Chains */}
        <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-4 space-y-3">
          <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Automatic Failover Chains
          </div>
          <div className="space-y-1.5">
            {Object.entries(routing.fallbackChains).map(([src, chain]) => (
              <div
                key={src}
                className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-amber-300">{src}</span>
                  {chain.map((m, i) => (
                    <React.Fragment key={i}>
                      <ArrowRight className="w-3 h-3 text-slate-600" />
                      <span className="text-slate-200">{m}</span>
                    </React.Fragment>
                  ))}
                </div>
                <button
                  onClick={() => handleRemoveChain(src)}
                  className="text-slate-500 hover:text-rose-300 cursor-pointer shrink-0"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
          <form onSubmit={handleAddFallbackChain} className="flex gap-2 pt-1">
            <input
              value={chainSource}
              onChange={(e) => setChainSource(e.target.value)}
              placeholder="Primary model"
              className="w-36 px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono text-slate-200"
            />
            <input
              value={chainTargets}
              onChange={(e) => setChainTargets(e.target.value)}
              placeholder="Fallbacks comma-separated (gpt-4o, gpt-4.1-mini)"
              className="flex-1 px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono text-slate-200"
            />
            <button
              type="submit"
              className="px-3 py-1.5 rounded-lg bg-cyan-500/20 text-cyan-200 border border-cyan-500/35 text-xs font-medium hover:bg-cyan-500/30 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </form>
        </div>
      </div>

      {/* Custom Model Pricing Overrides */}
      <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-4 space-y-3">
        <div>
          <div className="text-xs font-semibold uppercase tracking-wider text-slate-300">
            Custom Model Pricing Overrides (USD per 1M Tokens)
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5">
            Add fine-tuned, enterprise-discounted, OpenRouter, vLLM, or newly released models to override Glassbox cost estimation.
          </div>
        </div>

        {Object.keys(settings.customPricing || {}).length > 0 && (
          <div className="overflow-x-auto rounded-lg border border-slate-800">
            <table className="w-full text-xs font-mono">
              <thead className="bg-slate-950 text-slate-400 text-[10px] uppercase">
                <tr>
                  <th className="text-left px-3 py-2">Model Prefix</th>
                  <th className="text-left px-3 py-2">Provider</th>
                  <th className="text-right px-3 py-2">Input / 1M</th>
                  <th className="text-right px-3 py-2">Output / 1M</th>
                  <th className="text-right px-3 py-2">Cached / 1M</th>
                  <th className="text-right px-3 py-2">Context</th>
                  <th className="px-2 py-2" />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {Object.entries(settings.customPricing).map(([key, val]) => (
                  <tr key={key} className="hover:bg-slate-900/40">
                    <td className="px-3 py-2 text-cyan-300">{key}</td>
                    <td className="px-3 py-2 text-slate-400">{val.provider ?? 'custom'}</td>
                    <td className="px-3 py-2 text-right text-emerald-300">${val.inputPer1M}</td>
                    <td className="px-3 py-2 text-right text-emerald-300">${val.outputPer1M}</td>
                    <td className="px-3 py-2 text-right text-slate-300">
                      ${val.cachedInputPer1M ?? (val.inputPer1M * 0.25).toFixed(3)}
                    </td>
                    <td className="px-3 py-2 text-right text-slate-400">
                      {(val.contextLimit ?? 128000).toLocaleString()}
                    </td>
                    <td className="px-2 py-2 text-right">
                      <button
                        onClick={() => handleDeleteCustomPricing(key)}
                        className="text-slate-500 hover:text-rose-300 cursor-pointer"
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

        <form onSubmit={handleAddCustomPricing} className="grid grid-cols-2 sm:grid-cols-7 gap-2 items-end text-xs">
          <div className="col-span-2">
            <label className="block text-[10px] uppercase tracking-wider text-slate-500 mb-1">
              Model ID / Prefix
            </label>
            <input
              required
              value={priceModel}
              onChange={(e) => setPriceModel(e.target.value)}
              placeholder="Model ID (e.g. ft:gpt-4.1)"
              className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 font-mono text-slate-200"
            />
          </div>
          <div>
            <label className="block text-[10px] uppercase tracking-wider text-slate-500 mb-1">
              Provider
            </label>
            <select
              value={priceProvider}
              onChange={(e) => setPriceProvider(e.target.value as Provider)}
              className="w-full px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-slate-200"
            >
              <option value="custom">custom</option>
              <option value="openai">openai</option>
              <option value="anthropic">anthropic</option>
              <option value="gemini">gemini</option>
              <option value="ollama">ollama</option>
            </select>
          </div>
          <div>
            <label className="block text-[10px] uppercase tracking-wider text-slate-500 mb-1">
              Input $/1M
            </label>
            <input
              type="number"
              step="0.01"
              value={priceIn}
              onChange={(e) => setPriceIn(e.target.value)}
              placeholder="1.00"
              title="Input USD per 1M tokens"
              className="w-full px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-800 font-mono text-slate-200"
            />
          </div>
          <div>
            <label className="block text-[10px] uppercase tracking-wider text-slate-500 mb-1">
              Output $/1M
            </label>
            <input
              type="number"
              step="0.01"
              value={priceOut}
              onChange={(e) => setPriceOut(e.target.value)}
              placeholder="4.00"
              title="Output USD per 1M tokens"
              className="w-full px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-800 font-mono text-slate-200"
            />
          </div>
          <div>
            <label className="block text-[10px] uppercase tracking-wider text-slate-500 mb-1">
              Cached $/1M
            </label>
            <input
              type="number"
              step="0.01"
              value={priceCached}
              onChange={(e) => setPriceCached(e.target.value)}
              placeholder="0.25"
              title="Cached Input USD per 1M tokens"
              className="w-full px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-800 font-mono text-slate-200"
            />
          </div>
          <button
            type="submit"
            className="h-[34px] inline-flex items-center justify-center gap-1 px-3 py-1.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-semibold cursor-pointer"
          >
            <Save className="w-3.5 h-3.5" />
            Save
          </button>
        </form>
      </div>
    </div>
  );
}
