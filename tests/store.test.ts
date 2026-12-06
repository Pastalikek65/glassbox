import { describe, expect, test } from 'bun:test';
import { createDemoSeedData } from '../src/core/seed.js';
import { GlassboxStore } from '../src/db/store.js';

describe('GlassboxStore SQLite Persistence', () => {
  test('persists demo seed data and supports filtering, waterfall, and analytics', () => {
    const store = new GlassboxStore(':memory:');
    const demo = createDemoSeedData();
    store.seedDemoData(demo);

    const all = store.listTraces({ limit: 100 });
    expect(all.total).toBe(demo.traces.length);

    const anthropicOnly = store.listTraces({ provider: 'anthropic' });
    expect(anthropicOnly.total).toBeGreaterThanOrEqual(4);

    const withWarnings = store.listTraces({ hasWarnings: true });
    expect(withWarnings.total).toBeGreaterThan(0);

    const sessions = store.listSessions();
    expect(sessions.length).toBe(5);

    const wf = store.getSessionWaterfall('sess_research_loop');
    expect(wf).not.toBeNull();
    expect(wf!.spans.length).toBe(4);
    expect(wf!.spans[0]!.offsetMs).toBe(0);
    expect(wf!.spans[3]!.cumulativeCostUsd).toBeGreaterThan(0);

    const analytics = store.getAnalytics();
    expect(analytics.totals.totalTraces).toBe(demo.traces.length);
    expect(analytics.totals.totalRedactions).toBeGreaterThan(0);
    expect(analytics.totals.p95DurationMs).toBeGreaterThanOrEqual(
      analytics.totals.p50DurationMs,
    );
    expect(analytics.byModel.length).toBeGreaterThanOrEqual(4);

    const cassettes = store.listCassettes();
    expect(cassettes.length).toBe(3);

    const suites = store.listEvalSuites();
    expect(suites.length).toBe(2);

    store.close();
  });

  test('updates and merges persistent settings cleanly', () => {
    const store = new GlassboxStore(':memory:');
    const updated = store.updateSettings({
      proxyMode: 'chaos',
      chaos: {
        enabled: true,
        failureRate: 0.5,
        statusCodes: [429],
        latencyMs: 120,
        latencyJitterMs: 0,
        corruptStream: false,
      },
    });
    expect(updated.proxyMode).toBe('chaos');
    expect(updated.chaos.failureRate).toBe(0.5);
    expect(store.getSettings().chaos.latencyMs).toBe(120);
    store.close();
  });
});
