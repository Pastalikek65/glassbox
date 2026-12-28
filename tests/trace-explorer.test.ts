import { test, expect } from 'bun:test';
import { createDemoSeedData } from '../src/core/seed.js';
import { GlassboxStore } from '../src/db/store.js';
import { costBreakdown } from '../web/src/lib/costs.js';
import { allTime, bounds, lastDays } from '../web/src/lib/period.js';

test('date filters include the complete final local day', () => {
  expect(bounds(allTime)).toEqual({});
  const week = lastDays(7, new Date(2025, 2, 10, 14));
  expect(bounds(week)).toEqual({
    from: new Date(2025, 2, 4).toISOString(),
    until: new Date(2025, 2, 11).toISOString(),
  });
});

test('provider costs use combined token and call counts', () => {
  const base = { provider: 'openai' as const, model: 'a', traces: 1, costUsd: 2,
    inputTokens: 500, outputTokens: 500, avgDurationMs: 50 };
  const models = [base, { ...base, model: 'b', traces: 3, inputTokens: 2500 }];
  expect(costBreakdown(models, false)).toHaveLength(2);
  expect(costBreakdown(models, true)[0]).toMatchObject({ share: 100, perMillion: 1000, perCall: 1 });
  expect(costBreakdown([{ ...base, costUsd: 0, inputTokens: 0, outputTokens: 0 }], true)[0])
    .toMatchObject({ share: 0, perMillion: null });
});

test('half-open periods scope analytics and filtered totals before pagination', () => {
  const store = new GlassboxStore(':memory:');
  store.seedDemoData(createDemoSeedData());
  const all = store.listTraces({ limit: 100 }).items;
  const from = all.at(-1)!.startedAt;
  const until = all[0]!.startedAt;
  const expected = all.filter(t => t.startedAt < until);
  expect(store.getAnalytics({ from, until }).totals.totalTraces).toBe(expected.length);
  const rows = expected.filter(t => t.provider === 'anthropic');
  const page = store.listTraces({ from, until, provider: 'anthropic', summary: true, limit: 1 });
  expect(page.items).toHaveLength(1);
  expect(page.total).toBeGreaterThan(1);
  expect(page.total).toBe(rows.length);
  expect(page.summary?.spend).toBeCloseTo(rows.reduce((s, t) => s + t.costUsd, 0), 7);
  expect(page.summary?.tokens).toBe(rows.reduce((s, t) => s + t.totalTokens, 0));
  expect(store.listSessions({ until: from })).toHaveLength(0);
  expect(store.listTraces({ until: from, summary: true }).summary?.spend).toBe(0);
  store.close();
});
