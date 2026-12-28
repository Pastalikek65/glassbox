import { PeriodPicker, type PeriodProps } from './PeriodPicker';
import { api } from '../lib/api';
import { bounds } from '../lib/period';
import { costBreakdown } from '../lib/costs';
import React from 'react';
import {
  Activity,
  AlertTriangle,
  Clock,
  Coins,
  Cpu,
  GitBranch,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { formatDuration, formatTokens, formatUsd } from '../lib/api';
import type { AnalyticsSummary, Provider } from '../lib/types';

const PROVIDER_COLORS: Record<Provider, string> = {
  openai: '#10b981',
  anthropic: '#f59e0b',
  gemini: '#38bdf8',
  ollama: '#8b5cf6',
  mcp: '#e879f9',
  azure: '#3b82f6',
  bedrock: '#f97316',
  custom: '#94a3b8',
};

const PROVIDER_LABELS: Record<Provider, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  gemini: 'Gemini',
  ollama: 'Ollama',
  mcp: 'MCP',
  azure: 'Azure',
  bedrock: 'Bedrock',
  custom: 'Custom',
};

export function AnalyticsView({ period, onPeriod, ...props }: PeriodProps & React.ComponentProps<typeof Report>) {
  const [result, setResult] = React.useState<{ key: string; data?: AnalyticsSummary; error?: string }>();
  const [retry, setRetry] = React.useState(0);
  const key = period.start + '/' + period.end;
  React.useEffect(() => {
    if (!period.start) return;
    const controller = new AbortController();
    api.getAnalytics(bounds(period), controller.signal).then(data => {
      if (!controller.signal.aborted) setResult({ key, data });
    }).catch(err => {
      if (!controller.signal.aborted) setResult({ key, error: String(err) });
    });
    return () => controller.abort();
  }, [key, period, props.analytics, retry]);
  const current = result?.key === key ? result : undefined;
  return <div className="space-y-4 cost-view">
    <header className="studio-heading">
      <div><h1>Cost &amp; Analytics</h1><p>All providers and statuses · Latest 5,000 traces in the period</p></div>
      <PeriodPicker period={period} onPeriod={onPeriod}/>
    </header>
    {period.start ? <Report analytics={current?.data ?? null} error={current?.error}
      loading={!current} onRetry={() => { setResult(undefined); setRetry(n => n + 1); }}
      onSelectSession={props.onSelectSession}/> : <Report {...props}/>}
  </div>;
}

function CostTable({ analytics }: { analytics: AnalyticsSummary }) {
  const [providers, setProviders] = React.useState(false);
  const rows = costBreakdown(analytics.byModel, providers);
  return <section className="cost-table">
    <header>
      <div><h2>Cost breakdown</h2><p>Effective rates use recorded spend and combined input and output tokens.</p></div>
      <div className="period-options" aria-label="Group costs" role="group">
        <button aria-pressed={!providers} onClick={() => setProviders(false)}>Model</button>
        <button aria-pressed={providers} onClick={() => setProviders(true)}>Provider</button>
      </div>
    </header>
    {rows.length ? <div className="overflow-x-auto"><table>
      <thead><tr>{[providers ? 'Provider' : 'Provider / model', 'Spend share', 'Calls', 'Tokens', 'Cost / call', 'Cost / 1M tokens', 'Spend'].map(label => <th key={label}>{label}</th>)}</tr></thead>
      <tbody>{rows.map(row => <tr key={row.name}>
        <th scope="row">{row.name}</th>
        <td><div className="cost-share"><span><i style={{ width: row.share + '%' }}/></span>{row.share.toFixed(1)}%</div></td>
        <td>{row.calls.toLocaleString()}</td><td>{formatTokens(row.tokens)}</td>
        <td>{row.perCall === null ? '—' : formatUsd(row.perCall)}</td>
        <td>{row.perMillion === null ? '—' : formatUsd(row.perMillion)}</td>
        <td>{formatUsd(row.cost)}</td>
      </tr>)}</tbody>
    </table></div> : <p className="p-4">No costs recorded for this period.</p>}
  </section>;
}

function Report({
  analytics,
  loading = false,
  error = null,
  onRetry,
  onSelectSession,
}: {
  analytics: AnalyticsSummary | null;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  onSelectSession?: (sessionId: string) => void;
}) {
  if (!analytics) {
    if (error && !loading) {
      return (
        <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-10 text-center space-y-3">
          <div className="text-sm font-medium text-amber-300">
            Unable to load telemetry analytics
          </div>
          <div className="text-xs font-mono text-slate-400">{error}</div>
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-200 border border-cyan-500/30 cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Retry
            </button>
          )}
        </div>
      );
    }
    return <div className="text-sm text-slate-400">Loading telemetry analytics...</div>;
  }

  const t = analytics.totals;

  const maxHourTraces = Math.max(1, ...analytics.byHour.map((h) => h.traces));

  // Aggregate provider distribution
  const providerCounts = new Map<Provider, number>();
  for (const m of analytics.byModel) {
    providerCounts.set(m.provider, (providerCounts.get(m.provider) ?? 0) + m.traces);
  }
  const totalProviderCalls = Math.max(1, Array.from(providerCounts.values()).reduce((a, b) => a + b, 0));

  const radius = 44;
  const circumference = 2 * Math.PI * radius;
  let offsetAccum = 0;
  const donutSegments = Array.from(providerCounts.entries()).map(([provider, count]) => {
    const frac = count / totalProviderCalls;
    const len = frac * circumference;
    const seg = {
      provider,
      count,
      pct: Math.round(frac * 100),
      dashArray: `${len} ${circumference - len}`,
      dashOffset: -offsetAccum,
      color: PROVIDER_COLORS[provider] ?? '#94a3b8',
    };
    offsetAccum += len;
    return seg;
  });

  const cachedTokensClamped = Math.min(t.totalCachedTokens, t.totalInputTokens);
  const uncachedIn = Math.max(0, t.totalInputTokens - cachedTokensClamped);
  const totalTokenSum = Math.max(1, uncachedIn + cachedTokensClamped + t.totalOutputTokens);
  const cachedPct = (cachedTokensClamped / totalTokenSum) * 100;
  const uncachedInPct = (uncachedIn / totalTokenSum) * 100;
  const outputPct = (t.totalOutputTokens / totalTokenSum) * 100;

  return (
    <div className="space-y-5">
      {/* KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3.5">
        <KpiCard
          label="Total Spend"
          value={formatUsd(t.totalCostUsd)}
          sub={`Est. cache savings ${formatUsd(t.savedCostUsd)}`}
          icon={Coins}
          tone="text-emerald-300"
        />
        <KpiCard
          label="Captured Traces"
          value={String(t.totalTraces)}
          sub={`${t.totalSessions} multi-turn sessions`}
          icon={Activity}
          tone="text-cyan-300"
        />
        <KpiCard
          label="Total Tokens"
          value={formatTokens(t.totalInputTokens + t.totalOutputTokens)}
          sub={`${formatTokens(t.totalInputTokens)} in / ${formatTokens(t.totalOutputTokens)} out`}
          icon={Cpu}
          tone="text-indigo-300"
        />
        <KpiCard
          label="P95 Latency"
          value={formatDuration(t.p95DurationMs)}
          sub={`p50 ${formatDuration(t.p50DurationMs)} · TTFT ${t.avgTtftMs}ms`}
          icon={Clock}
          tone="text-amber-300"
        />
        <KpiCard
          label="PII Redactions"
          value={String(t.totalRedactions)}
          sub={`Error rate ${t.errorRatePct}% · Cache ${t.cacheHitRatePct}%`}
          icon={ShieldCheck}
          tone="text-sky-300"
        />
      </div>

      {/* Middle Row: Donut + Latency Percentiles + Token Ratios */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className="lg:col-span-4 rounded-xl border border-slate-800 bg-[#0c1018] p-4 flex items-center gap-5">
          <svg viewBox="0 0 120 120" className="w-28 h-28 shrink-0 -rotate-90">
            <circle cx="60" cy="60" r={radius} fill="none" stroke="#1e293b" strokeWidth="16" />
            {donutSegments.map((seg) => (
              <circle
                key={seg.provider}
                cx="60"
                cy="60"
                r={radius}
                fill="none"
                stroke={seg.color}
                strokeWidth="16"
                strokeDasharray={seg.dashArray}
                strokeDashoffset={seg.dashOffset}
              />
            ))}
          </svg>
          <div className="space-y-1.5 flex-1 min-w-0">
            <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Provider Mix
            </div>
            {donutSegments.length === 0 ? (
              <div className="text-xs text-slate-500">No provider traffic yet.</div>
            ) : (
              donutSegments.map((s) => (
                <div key={s.provider} className="flex items-center justify-between text-xs">
                  <span className="flex items-center gap-1.5 text-slate-300">
                    <span
                      className="w-2 h-2 rounded-full"
                      style={{ backgroundColor: s.color }}
                    />
                    {PROVIDER_LABELS[s.provider] ?? s.provider}
                  </span>
                  <span className="font-mono text-slate-400">
                    {s.count} ({s.pct}%)
                  </span>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="lg:col-span-4 rounded-xl border border-slate-800 bg-[#0c1018] p-4 space-y-3">
          <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Latency Percentile Spectrum
          </div>
          <div className="grid grid-cols-4 gap-2 text-center font-mono">
            {[
              ['TTFT', t.avgTtftMs, 'text-cyan-300'],
              ['P50', t.p50DurationMs, 'text-emerald-300'],
              ['P95', t.p95DurationMs, 'text-amber-300'],
              ['P99', t.p99DurationMs, 'text-rose-300'],
            ].map(([label, val, tone]) => (
              <div key={String(label)} className="rounded-lg bg-slate-950 border border-slate-800 p-2">
                <div className="text-[10px] text-slate-500">{label}</div>
                <div className={`text-xs font-bold mt-1 ${tone}`}>
                  {formatDuration(Number(val))}
                </div>
              </div>
            ))}
          </div>
          <div className="text-[11px] text-slate-500">
            Average end-to-end duration: <span className="font-mono text-slate-300">{formatDuration(t.avgDurationMs)}</span>
          </div>
        </div>

        <div className="lg:col-span-4 rounded-xl border border-slate-800 bg-[#0c1018] p-4 space-y-3">
          <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Token Efficiency Ratio
          </div>
          <div className="h-4 rounded-full bg-slate-950 border border-slate-800 overflow-hidden flex">
            <div style={{ width: `${uncachedInPct}%` }} className="bg-indigo-500" title="Uncached Input" />
            <div style={{ width: `${cachedPct}%` }} className="bg-cyan-400" title="Cached Prompt Input" />
            <div style={{ width: `${outputPct}%` }} className="bg-emerald-400" title="Generated Output" />
          </div>
          <div className="grid grid-cols-3 gap-2 text-[11px] font-mono">
            <div>
              <span className="text-indigo-300">Input:</span> {formatTokens(uncachedIn)}
            </div>
            <div>
              <span className="text-cyan-300">Cached:</span> {formatTokens(t.totalCachedTokens)}
            </div>
            <div className="text-right">
              <span className="text-emerald-300">Out:</span> {formatTokens(t.totalOutputTokens)}
            </div>
          </div>
        </div>
      </div>

      <CostTable analytics={analytics} />
      <div>
        <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-4 space-y-3">
          <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Traffic & Error Volume by Hour
          </div>
          {analytics.byHour.length === 0 ? (
            <div className="text-xs text-slate-500 py-8 text-center">No hourly buckets yet.</div>
          ) : (
            <div className="space-y-2">
              <svg viewBox="0 0 420 156" className="w-full h-40">
                {[0.25, 0.5, 0.75, 1].map((frac) => {
                  const y = 126 - frac * 98;
                  return (
                    <line
                      key={frac}
                      x1={16}
                      x2={404}
                      y1={y}
                      y2={y}
                      stroke="#1e293b"
                      strokeWidth="1"
                      strokeDasharray="3 4"
                    />
                  );
                })}
                <line x1={16} x2={404} y1={126} y2={126} stroke="#334155" strokeWidth="1" />
                {analytics.byHour.map((h, i) => {
                  const count = Math.max(1, analytics.byHour.length);
                  const slotW = Math.min(76, Math.floor(380 / count));
                  const totalW = slotW * count;
                  const startX = Math.max(20, Math.floor((420 - totalW) / 2));
                  const barW = Math.min(44, Math.max(8, slotW - (count > 14 ? 6 : 16)));
                  const x = startX + i * slotW + Math.floor((slotW - barW) / 2);
                  const barH = Math.max(8, (h.traces / maxHourTraces) * 96);
                  const errH = h.errors > 0 ? Math.max(4, (h.errors / maxHourTraces) * 96) : 0;
                  const labelStep = count > 10 ? Math.ceil(count / 8) : 1;
                  const showLabel = i % labelStep === 0 || i === count - 1;
                  return (
                    <g key={h.bucket}>
                      <title>{`${h.bucket}: ${h.traces} request(s), ${h.errors} error(s), ${formatUsd(h.costUsd)}`}</title>
                      {(count <= 14 || showLabel) && (
                        <text
                          x={x + barW / 2}
                          y={120 - barH}
                          textAnchor="middle"
                          fill="#94a3b8"
                          fontSize="9.5"
                          fontFamily="monospace"
                        >
                          {h.traces}
                        </text>
                      )}
                      <rect
                        x={x}
                        y={126 - barH}
                        width={barW}
                        height={barH}
                        rx={4}
                        fill="#22d3ee"
                        fillOpacity={0.78}
                      />
                      {errH > 0 && (
                        <rect
                          x={x}
                          y={126 - errH}
                          width={barW}
                          height={errH}
                          rx={3}
                          fill="#f43f5e"
                          fillOpacity={0.92}
                        />
                      )}
                      {showLabel && (
                        <text
                          x={x + barW / 2}
                          y={144}
                          textAnchor="middle"
                          fill="#64748b"
                          fontSize="9.5"
                          fontFamily="monospace"
                        >
                          {h.bucket.slice(11, 16)}
                        </text>
                      )}
                    </g>
                  );
                })}
              </svg>
              <div className="flex items-center gap-4 text-[11px] text-slate-400">
                <span className="flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-sm bg-cyan-400/80" /> Requests
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-sm bg-rose-500/90" /> Errors / Chaos
                </span>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Top Sessions Leaderboard + Diagnostics */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className="lg:col-span-6 rounded-xl border border-slate-800 bg-[#0c1018] p-4 space-y-3">
          <div className="text-xs font-semibold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
            <GitBranch className="w-3.5 h-3.5 text-cyan-400" />
            Top Agent Sessions
          </div>
          {analytics.topSessions.length === 0 ? (
            <div className="text-xs text-slate-500 py-4 text-center">No agent sessions captured yet.</div>
          ) : (
            <div className="divide-y divide-slate-800/70 text-xs">
              {analytics.topSessions.map((s) => (
                <button
                  key={s.sessionId}
                  type="button"
                  onClick={() => onSelectSession?.(s.sessionId)}
                  className="w-full py-2 px-2 rounded flex items-center justify-between hover:bg-slate-900/60 text-left cursor-pointer"
                >
                  <div>
                    <div className="font-mono text-cyan-300">{s.sessionId}</div>
                    <div className="text-[11px] text-slate-500">
                      {s.agentNames.join(', ')} · {s.traceCount} spans · peak {s.peakContextPct}% ctx
                    </div>
                  </div>
                  <div className="text-right font-mono">
                    <div className="text-emerald-300">{formatUsd(s.totalCostUsd)}</div>
                    <div className="text-[11px] text-slate-500">{formatTokens(s.totalTokens)} tok</div>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="lg:col-span-6 rounded-xl border border-slate-800 bg-[#0c1018] p-4 space-y-3">
          <div className="text-xs font-semibold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />
            Automated Diagnostic Findings
          </div>
          {analytics.warningsByCode.length === 0 ? (
            <div className="text-xs text-slate-400">No diagnostic warnings triggered yet.</div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {analytics.warningsByCode.map((w) => (
                <div
                  key={w.code}
                  className="rounded-lg border border-amber-500/25 bg-amber-500/5 p-3 flex items-center justify-between"
                >
                  <span className="font-mono text-xs text-amber-200">{w.code}</span>
                  <span className="font-mono text-sm font-bold text-amber-300">{w.count}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function KpiCard({
  label,
  value,
  sub,
  icon: Icon,
  tone,
}: {
  label: string;
  value: string;
  sub: string;
  icon: React.ComponentType<{ className?: string }>;
  tone: string;
}) {
  return (
    <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-4 space-y-1.5">
      <div className="flex items-center justify-between text-xs text-slate-400">
        <span>{label}</span>
        <Icon className={`w-4 h-4 ${tone}`} />
      </div>
      <div className={`text-2xl font-bold tracking-tight font-mono ${tone}`}>{value}</div>
      <div className="text-[11px] text-slate-500 truncate">{sub}</div>
    </div>
  );
}
