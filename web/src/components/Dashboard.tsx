import { useState } from 'react';
import {
  Activity, ArrowRight, ChevronRight, CircleDollarSign, Clock3, Layers3,
  RefreshCw, ShieldCheck, Workflow,
} from 'lucide-react';
import type { AnalyticsSummary, SessionSummary, TraceSummary } from '../lib/types';
import { formatDuration, formatTokens, formatUsd } from '../lib/api';
import type { NavTab } from './Layout';
import { modelDistribution, traceSeries, type Metric } from '../lib/dashboard';
import '../styles/dashboard.css';

interface Props {
  analytics: AnalyticsSummary | null;
  traces: TraceSummary[];
  sessions: SessionSummary[];
  loading: boolean;
  error: string | null;
  onNavigate: (tab: NavTab) => void;
  onTrace: (id: string) => void;
  onSession: (id: string) => void;
  onRefresh: () => void;
}

const metrics = {
  durationMs: { label: 'Latency', format: formatDuration },
  totalTokens: { label: 'Tokens', format: formatTokens },
  costUsd: { label: 'Cost', format: formatUsd },
};


function ActivityChart({ traces, onTrace }: Pick<Props, 'traces' | 'onTrace'>) {
  const [metric, setMetric] = useState<Metric>('durationMs');
  const [hovered, setHovered] = useState<string>();
  const { rows, peak, points } = traceSeries(traces, metric);
  const { format } = metrics[metric];
  const active = rows.find(t => t.id === hovered) ?? rows.at(-1);
  const line = points.map(p => p.x + ',' + p.y).join(' ');
  return (
    <section className="db-panel db-activity">
      <div className="db-between">
        <h2>Trace activity</h2>
        <div className="db-toggle" role="group" aria-label="Chart metric">
          {(Object.keys(metrics) as Metric[]).map(key => (
            <button key={key} aria-pressed={metric === key} onClick={() => setMetric(key)}>
              {metrics[key].label}
            </button>
          ))}
        </div>
      </div>
      {active ? <>
        <div className="db-caption">Latest {rows.length} · ordered by start time</div>
        <div className="db-plot">
          {[1, 0.75, 0.5, 0.25, 0].map(n => (
            <div key={n} className="db-gridline" style={{ top: (100 - n * 96) + '%' }}>
              <span>{peak || n === 0 ? format(peak * n) : ''}</span>
            </div>
          ))}
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
            <defs>
              <linearGradient id="latency-fill" x2="0" y2="1">
                <stop stopColor="#22d3ee" stopOpacity=".32"/>
                <stop offset="1" stopColor="#22d3ee" stopOpacity=".015"/>
              </linearGradient>
            </defs>
            <polygon points={points[0]!.x + ',100 ' + line + ' ' + points.at(-1)!.x + ',100'} fill="url(#latency-fill)"/>
            <polyline points={line} fill="none" stroke="#36dbec" strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke"/>
          </svg>
          {points.map(({ trace, y }, i) => (
            <button key={trace.id} className="db-point" data-current={trace.id === active.id}
              style={{ left: (100 * i / rows.length) + '%', width: (100 / rows.length) + '%' }}
              onFocus={() => setHovered(trace.id)} onMouseEnter={() => setHovered(trace.id)}
              onClick={() => onTrace(trace.id)}
              aria-label={'Inspect ' + trace.model + ' · ' + format(trace[metric]) + ' · ' + trace.id}>
              <i style={{ top: y + '%' }} />
            </button>
          ))}
        </div>
        <button className="db-inspect" onClick={() => onTrace(active.id)}>
          <time>{new Date(active.startedAt).toLocaleTimeString([], { hour12: false })}</time>
          <span className="truncate">{active.model}</span>
          <strong>{format(active[metric])}</strong><ChevronRight size={15}/>
        </button>
      </> : <p>No recent traces available.</p>}
    </section>
  );
}

const colors = ['#35d7e7', '#a78bfa', '#fbbf70', '#52d5a6', '#718096'];

function ModelMix({ models, onOpen }: { models: AnalyticsSummary['byModel']; onOpen: () => void }) {
  const parts = modelDistribution(models);
  return (
    <section className="db-panel db-mix">
      <div className="db-between">
        <h2>Spend by model</h2>
        <button className="db-link" onClick={onOpen}>Analytics <ArrowRight size={14}/></button>
      </div>
      {parts.length > 0 ? <div className="db-distribution">
        <div className="db-ring">
          <svg viewBox="0 0 120 120" aria-hidden="true">
            {parts.map((part, i) => {
              return <circle key={i} r="50" cx="60" cy="60" fill="none" stroke={colors[i]}
                pathLength="100" strokeWidth="12" strokeDasharray={part.percent + ' 100'} strokeDashoffset={-part.offset}/>;
            })}
          </svg>
          <div><b>{Math.round(parts[0]!.percent)}%</b><small>Top model</small></div>
        </div>
        <ul>{parts.map((part, i) => (
          <li key={i}><i style={{ background: colors[i] }}/><span title={part.name}>{part.name}</span>
            <strong>{formatUsd(part.value)}</strong></li>
        ))}</ul>
      </div> : <p>No model costs recorded yet.</p>}
    </section>
  );
}

export function Dashboard(props: Props) {
  const { analytics, sessions, error, loading, onRefresh, onNavigate, onSession } = props;
  const totals = analytics?.totals;
  const recent = [...sessions].sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt)).slice(0, 6);
  return <div className="dashboard">
    <header className="db-between">
      <div><h1>Dashboard</h1><div className="db-caption">Overview of the latest {totals?.totalTraces.toLocaleString() ?? '—'} traces</div></div>
      <div className="db-actions">
        <button aria-label="Refresh dashboard" onClick={onRefresh} disabled={loading}>
          <RefreshCw size={15} className={loading ? 'animate-spin' : ''}/>
        </button>
        <button onClick={() => onNavigate('traces')}>Live traces <ArrowRight size={15}/></button>
      </div>
    </header>
    {error && <p role="alert">{error} <button className="db-link" onClick={onRefresh}>Retry</button></p>}
    {!totals || !analytics ? loading && <p role="status">Loading telemetry…</p> :
      !totals.totalTraces ? <section className="db-panel db-empty">
        <Activity size={32}/><h2>Waiting for your first trace</h2>
        <p>Send a request through the proxy above or use Seed Demo to explore sample data.</p>
      </section> : <>
        <div className="db-stats">
          {[
            { name: 'Total spend', icon: CircleDollarSign, value: formatUsd(totals.totalCostUsd), sub: formatUsd(totals.savedCostUsd) + ' saved' },
            { name: 'Tokens', icon: Layers3, value: formatTokens(totals.totalInputTokens + totals.totalOutputTokens), sub: formatTokens(totals.totalCachedTokens) + ' cached' },
            { name: 'Avg. latency', icon: Clock3, value: formatDuration(totals.avgDurationMs), sub: 'P95 · ' + formatDuration(totals.p95DurationMs) },
            { name: 'Error rate', icon: ShieldCheck, value: totals.errorRatePct + '%', sub: totals.totalRedactions + ' redactions' },
          ].map(({ name, icon: Icon, value, sub }, i) => (
            <section className="db-panel" key={name}>
              <div className="db-between">{name}<Icon size={17} color={colors[i]}/></div>
              <b>{value}</b><div className="db-caption">{sub}</div>
            </section>
          ))}
        </div>
        <div className="db-charts">
          <ActivityChart traces={props.traces} onTrace={props.onTrace}/>
          <ModelMix models={analytics.byModel} onOpen={() => onNavigate('analytics')}/>
        </div>
        <section className="db-panel db-sessions">
          <div className="db-between">
            <h2>Recent sessions</h2>
            <button className="db-link" onClick={() => onNavigate('sessions')}>All sessions <ArrowRight size={14}/></button>
          </div>
          <div className="db-row db-labels"><span>Session</span><span>Traces</span><span>Tokens</span><span>Cost</span><span>Errors</span></div>
          {recent.map(s => (
            <button className="db-row" key={s.sessionId} onClick={() => onSession(s.sessionId)}>
              <span><Workflow size={16}/><span className="truncate">{s.sessionId}</span></span>
              <span>{s.traceCount}</span><span>{formatTokens(s.totalTokens)}</span><span>{formatUsd(s.totalCostUsd)}</span>
              <span className={s.errorCount ? 'text-rose-300' : 'text-emerald-300'}>{s.errorCount}</span>
              <ChevronRight size={14}/>
            </button>
          ))}
        </section>
      </>}
  </div>;
}
