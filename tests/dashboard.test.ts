import { expect, test } from 'bun:test';
import { modelDistribution, traceSeries } from '../web/src/lib/dashboard.js';

test('chart keeps the latest 24 requests in chronological order without mutating the source', () => {
  const traces = Array.from({ length: 30 }, (_, i) => ({ durationMs: 30 - i, costUsd: 0, totalTokens: i }));
  const series = traceSeries(traces, 'durationMs');
  expect(series.rows).toHaveLength(24);
  expect(series.rows[0]?.durationMs).toBe(7);
  expect(series.rows.at(-1)).toBe(traces[0]);
  expect(series.peak).toBe(30);
  expect(traceSeries(traces, 'totalTokens').peak).toBe(23);
  expect(traceSeries(traces, 'costUsd').points.every(p => p.y === 100)).toBe(true);
});

test('empty and single trace states have valid coordinates', () => {
  expect(traceSeries([], 'durationMs').points).toEqual([]);
  const trace = { durationMs: 10, costUsd: 0, totalTokens: 1 };
  expect(traceSeries([trace], 'durationMs').points).toEqual([{ trace, x: 50, y: 4 }]);
});

test('model spend groups repeated names and preserves the full cost in five segments', () => {
  const models = ['a','b','c','d','e','f','a'].map(model => ({ model, costUsd: 1 }));
  const parts = modelDistribution(models);
  expect(parts).toHaveLength(5);
  expect(parts[0]).toMatchObject({ name: 'a', value: 2, offset: 0 });
  expect(parts[4]).toMatchObject({ name: 'Other models', value: 2 });
  expect(parts.reduce((n, p) => n + p.percent, 0)).toBeCloseTo(100);
  expect(modelDistribution([{ model: 'local', costUsd: 0 }])).toEqual([]);
});
