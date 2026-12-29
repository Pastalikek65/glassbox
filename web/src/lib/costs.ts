import type { AnalyticsSummary } from './types.js';

export function costBreakdown(models: AnalyticsSummary['byModel'], byProvider: boolean) {
  const groups = new Map<string, { name: string; cost: number; calls: number; tokens: number }>();
  for (const m of models) {
    const name = byProvider ? m.provider : m.provider + ' / ' + m.model;
    const row = groups.get(name) ?? { name, cost: 0, calls: 0, tokens: 0 };
    row.cost += m.costUsd;
    row.calls += m.traces;
    row.tokens += m.inputTokens + m.outputTokens;
    groups.set(name, row);
  }
  const total = models.reduce((n, m) => n + m.costUsd, 0);
  return Array.from(groups.values(), row => ({
    ...row,
    share: total ? 100 * row.cost / total : 0,
    perCall: row.calls ? row.cost / row.calls : null,
    perMillion: row.tokens ? row.cost * 1_000_000 / row.tokens : null,
  })).sort((a, b) => b.cost - a.cost || b.calls - a.calls);
}
