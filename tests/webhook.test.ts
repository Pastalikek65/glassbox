import { describe, expect, test } from 'bun:test';
import { alertPayload, dispatchAlertWebhook } from '../src/core/guardrails.js';
import type { GuardrailAlert } from '../src/core/types.js';

const alert: GuardrailAlert = {
  id: 'alt_1', rule: 'TOOL_LOOP', severity: 'critical', title: 'Repeated tool calls',
  message: 'Internal detail', sessionId: '<!channel>', traceId: 'id/42?x&y',
  metricValue: 4, threshold: 3, acknowledged: false, createdAt: '2026-01-01T00:00:00Z',
};

describe('guardrail webhook formats', () => {
  test('Slack uses plain text fields and links to the local trace on the configured port', () => {
    const payload = alertPayload(new URL('https://hooks.slack.com/services/example'), alert, 7123);
    expect(payload).toMatchObject({
      text: '🔴 CRITICAL · TOOL_LOOP',
      blocks: [
        { type: 'header' },
        { type: 'section', fields: [
          { type: 'plain_text', text: 'Session\n<!channel>' },
          { text: 'Metric\n4' }, { text: 'Threshold\n3' },
        ] },
        { text: { text: '<http://127.0.0.1:7123/#trace=id%2F42%3Fx%26y|Open trace in local Studio>' } },
      ],
    });
    expect(JSON.stringify(payload)).not.toContain(alert.message);
  });

  for (const host of ['discord.com', 'discordapp.com']) {
    test(`Discord fields, timestamp and severity on ${host}`, () => {
      const url = new URL(`https://${host}/api/webhooks/123/test`);
      expect(alertPayload(url, alert)).toMatchObject({
        allowed_mentions: { parse: [] },
        embeds: [{ color: 0xdc2626, timestamp: alert.createdAt, fields: [
          { name: 'Session', value: alert.sessionId },
          { name: 'Metric', value: '4' }, { name: 'Threshold', value: '3' },
        ] }],
      });
      expect(alertPayload(url, { ...alert, severity: 'warn' })).toMatchObject({
        embeds: [{ color: 0xf59e0b }],
      });
    });
  }

  test('test alerts have no trace link', () => {
    for (const target of ['https://hooks.slack.com/services/x', 'https://discord.com/api/webhooks/x']) {
      const payload = alertPayload(new URL(target), { ...alert, severity: 'info', traceId: null });
      expect(JSON.stringify(payload)).not.toContain('127.0.0.1');
    }
  });

  test('custom receivers, similar hostnames and unrelated paths keep the original JSON', () => {
    for (const target of ['https://example.org', 'https://hooks.slack.com.example.org', 'https://discord.com/api/webhooks-extra']) {
      expect(alertPayload(new URL(target), alert)).toEqual({ event: 'glassbox.guardrail.alert', alert });
    }
  });

  test('private hosts remain blocked by default', async () => {
    expect((await dispatchAlertWebhook('http://127.0.0.1:9/api/webhooks/test', alert)).ok).toBe(false);
  });
});
