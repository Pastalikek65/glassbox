import type { AnalyticsSummary, TraceSummary } from './types.js';

export type Metric = 'durationMs' | 'totalTokens' | 'costUsd';

// The API returns newest first. Use equal spacing per request, not elapsed time.
export function traceSeries<T extends Pick<TraceSummary, Metric>>(traces: T[], metric: Metric) {
  const rows = traces.slice(0, 24).reverse();
  const peak = Math.max(0, ...rows.map(t => t[metric]));
  const points = rows.map((trace, i) => ({
    trace,
    x: ((i + 0.5) / rows.length) * 100,
    y: 100 - (peak ? trace[metric] / peak : 0) * 96,
  }));
  return { rows, peak, points };
}

type Model = Pick<AnalyticsSummary['byModel'][number], 'model' | 'costUsd'>;

export function modelDistribution(models: Model[]) {
  const totals = new Map<string, number>();
  for (const { model, costUsd } of models) {
    if (costUsd > 0) totals.set(model, (totals.get(model) ?? 0) + costUsd);
  }
  const ranked = Array.from(totals, ([name, value]) => ({ name, value }))
    .sort((a, b) => b.value - a.value);
  const sum = ranked.reduce((n, item) => n + item.value, 0);
  if (ranked.length > 5) {
    const rest = ranked.splice(4);
    ranked.push({ name: 'Other models', value: rest.reduce((n, item) => n + item.value, 0) });
  }
  let offset = 0;
  return ranked.map(item => {
    const percent = item.value / sum * 100;
    const part = { ...item, percent, offset };
    offset += percent;
    return part;
  });
}
