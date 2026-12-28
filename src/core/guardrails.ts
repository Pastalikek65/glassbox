import { randomUUID } from 'node:crypto';
import { validateProxyTargetUrl } from './security.js';
import type { GuardrailAlert, GuardrailConfig, TraceRecord } from './types.js';

export const DEFAULT_GUARDRAIL_CONFIG: GuardrailConfig = {
  enabled: true,
  maxSessionCostUsd: 1.0,
  maxDailyCostUsd: 10.0,
  maxRepeatedToolCalls: 2,
  alertOnPiiLeak: true,
  blockOnBudgetExceeded: false,
  webhookUrl: '',
};

export interface PreRequestGuardrailDecision {
  blocked: boolean;
  rule?: 'SESSION_BUDGET' | 'DAILY_BUDGET';
  reason?: string;
  metricValue?: number;
  threshold?: number;
}

const DEFAULT_ALERT_COOLDOWN_MS = 5 * 60_000;
const recentAlertEmissions = new Map<string, number>();

export function buildGuardrailAlertDedupKey(alert: Pick<GuardrailAlert, 'rule' | 'sessionId' | 'createdAt' | 'title'>): string {
  const day = (alert.createdAt || new Date().toISOString()).slice(0, 10);
  if (alert.rule === 'DAILY_BUDGET') {
    return `DAILY_BUDGET::${day}`;
  }
  if (alert.rule === 'SESSION_BUDGET') {
    return `SESSION_BUDGET::${alert.sessionId || 'global'}::${day}`;
  }
  if (alert.rule === 'TOOL_LOOP') {
    return `TOOL_LOOP::${alert.sessionId || 'global'}::${alert.title}`;
  }
  return `${alert.rule}::${alert.sessionId || 'global'}::${alert.title}`;
}

export function shouldSuppressDuplicateAlert(
  alert: Pick<GuardrailAlert, 'rule' | 'sessionId' | 'createdAt' | 'title'>,
  cooldownMs = DEFAULT_ALERT_COOLDOWN_MS,
  nowMs = Date.now(),
): boolean {
  if (cooldownMs <= 0) return false;
  const key = buildGuardrailAlertDedupKey(alert);
  const lastEmitted = recentAlertEmissions.get(key);
  if (lastEmitted !== undefined && nowMs - lastEmitted < cooldownMs) {
    return true;
  }
  recentAlertEmissions.set(key, nowMs);
  // Prevent unbounded growth on long-running servers
  if (recentAlertEmissions.size > 1000) {
    for (const [k, ts] of recentAlertEmissions.entries()) {
      if (nowMs - ts >= cooldownMs) {
        recentAlertEmissions.delete(k);
      }
    }
  }
  return false;
}

export function deduplicateGuardrailAlerts(
  alerts: GuardrailAlert[],
  cooldownMs = DEFAULT_ALERT_COOLDOWN_MS,
  nowMs = Date.now(),
): GuardrailAlert[] {
  return alerts.filter((alert) => {
    if (alert.rule === 'SESSION_BUDGET' || alert.rule === 'DAILY_BUDGET') {
      return !shouldSuppressDuplicateAlert(alert, cooldownMs, nowMs);
    }
    return true;
  });
}

export function resetGuardrailAlertCooldowns(): void {
  recentAlertEmissions.clear();
}

export function evaluatePreRequestGuardrail(
  config: GuardrailConfig,
  sessionCostUsd: number,
  dailyCostUsd: number,
): PreRequestGuardrailDecision {
  if (!config.enabled || !config.blockOnBudgetExceeded) {
    return { blocked: false };
  }

  if (config.maxSessionCostUsd > 0 && sessionCostUsd >= config.maxSessionCostUsd) {
    return {
      blocked: true,
      rule: 'SESSION_BUDGET',
      metricValue: sessionCostUsd,
      threshold: config.maxSessionCostUsd,
      reason: `Glassbox Circuit Breaker: Session spend ($${sessionCostUsd.toFixed(4)}) reached budget cap ($${config.maxSessionCostUsd.toFixed(2)}).`,
    };
  }

  if (config.maxDailyCostUsd > 0 && dailyCostUsd >= config.maxDailyCostUsd) {
    return {
      blocked: true,
      rule: 'DAILY_BUDGET',
      metricValue: dailyCostUsd,
      threshold: config.maxDailyCostUsd,
      reason: `Glassbox Circuit Breaker: Daily spend ($${dailyCostUsd.toFixed(4)}) reached budget cap ($${config.maxDailyCostUsd.toFixed(2)}).`,
    };
  }

  return { blocked: false };
}

export function evaluatePostTraceGuardrails(
  config: GuardrailConfig,
  trace: TraceRecord,
  sessionCostUsd: number,
  dailyCostUsd: number,
): GuardrailAlert[] {
  if (!config.enabled) return [];

  const alerts: GuardrailAlert[] = [];
  const now = new Date().toISOString();

  if (config.maxSessionCostUsd > 0 && sessionCostUsd >= config.maxSessionCostUsd) {
    alerts.push({
      id: `alt_${randomUUID().slice(0, 12)}`,
      severity: 'critical',
      rule: 'SESSION_BUDGET',
      title: `Session budget exceeded ($${sessionCostUsd.toFixed(4)})`,
      message: `Session "${trace.sessionId}" reached $${sessionCostUsd.toFixed(4)} against cap $${config.maxSessionCostUsd.toFixed(2)}.`,
      sessionId: trace.sessionId,
      traceId: trace.id,
      metricValue: sessionCostUsd,
      threshold: config.maxSessionCostUsd,
      acknowledged: false,
      createdAt: now,
    });
  }

  if (config.maxDailyCostUsd > 0 && dailyCostUsd >= config.maxDailyCostUsd) {
    alerts.push({
      id: `alt_${randomUUID().slice(0, 12)}`,
      severity: 'critical',
      rule: 'DAILY_BUDGET',
      title: `Daily budget exceeded ($${dailyCostUsd.toFixed(4)})`,
      message: `Total daily spend hit $${dailyCostUsd.toFixed(4)} (cap $${config.maxDailyCostUsd.toFixed(2)}).`,
      sessionId: trace.sessionId,
      traceId: trace.id,
      metricValue: dailyCostUsd,
      threshold: config.maxDailyCostUsd,
      acknowledged: false,
      createdAt: now,
    });
  }

  const loopWarn = trace.warnings.find((w) => w.code === 'REPEATED_TOOL_LOOP');
  if (
    loopWarn &&
    config.maxRepeatedToolCalls > 0 &&
    (loopWarn.metricValue ?? 2) >= config.maxRepeatedToolCalls
  ) {
    alerts.push({
      id: `alt_${randomUUID().slice(0, 12)}`,
      severity: 'warn',
      rule: 'TOOL_LOOP',
      title: loopWarn.title,
      message: `${trace.agentName} triggered ${loopWarn.title} in ${trace.sessionId}.`,
      sessionId: trace.sessionId,
      traceId: trace.id,
      metricValue: loopWarn.metricValue ?? 2,
      threshold: config.maxRepeatedToolCalls,
      acknowledged: false,
      createdAt: now,
    });
  }

  if (config.alertOnPiiLeak && trace.redactionCount > 0) {
    alerts.push({
      id: `alt_${randomUUID().slice(0, 12)}`,
      severity: 'warn',
      rule: 'PII_LEAK',
      title: `Sensitive credentials/PII detected (${trace.redactionCount})`,
      message: `Redacted ${trace.redactedCategories.join(', ')} in ${trace.agentName} (${trace.id}).`,
      sessionId: trace.sessionId,
      traceId: trace.id,
      metricValue: trace.redactionCount,
      threshold: 0,
      acknowledged: false,
      createdAt: now,
    });
  }

  return alerts;
}

const badges = {
  critical: { icon: '🔴', color: 0xdc2626 },
  warn: { icon: '🟠', color: 0xf59e0b },
  info: { icon: '🔵', color: 0x2563eb },
};

export function alertPayload(target: URL, alert: GuardrailAlert, studioPort = 4318) {
  const slack = target.hostname === 'hooks.slack.com';
  const discord = ['discord.com', 'discordapp.com'].includes(target.hostname)
    && target.pathname.startsWith('/api/webhooks/');
  if (!slack && !discord) return { event: 'glassbox.guardrail.alert', alert };

  const { icon, color } = badges[alert.severity];
  const heading = `${icon} ${alert.severity.toUpperCase()} · ${alert.rule}`;
  const session = Array.from(alert.sessionId || '—').slice(0, 400).join('');
  const fields = [
    { name: 'Session', value: session },
    { name: 'Metric', value: String(alert.metricValue) },
    { name: 'Threshold', value: String(alert.threshold) },
  ];
  // Use the listening socket, never a client-supplied Host header or auth token.
  const link = alert.traceId
    ? `http://127.0.0.1:${studioPort}/#trace=${encodeURIComponent(alert.traceId)}`
    : undefined;
  if (slack) {
    const plain = (text: string) => ({ type: 'plain_text', text });
    return {
      text: heading,
      blocks: [
        { type: 'header', text: plain(heading) },
        { type: 'section', text: plain(alert.title.slice(0, 1000)),
          fields: fields.map(({ name, value }) => plain(`${name}\n${value}`)) },
        ...(link ? [{ type: 'section', text: { type: 'mrkdwn', text: `<${link}|Open trace in local Studio>` } }] : []),
      ],
    };
  }
  return {
    allowed_mentions: { parse: [] },
    embeds: [{
      title: heading,
      description: alert.title.slice(0, 1000),
      color,
      fields: fields.map(field => ({ ...field, inline: field.name !== 'Session' })),
      timestamp: alert.createdAt,
      ...(link ? { url: link } : {}),
    }],
  };
}

export async function dispatchAlertWebhook(
  webhookUrl: string,
  alert: GuardrailAlert,
  allowPrivate = false,
  studioPort?: number,
): Promise<{ ok: boolean; status?: number; error?: string }> {
  const trimmed = (webhookUrl || '').trim();
  if (!trimmed) return { ok: false, error: 'Webhook URL is empty' };

  const ssrf = validateProxyTargetUrl(trimmed, allowPrivate);
  if (!ssrf.allowed) {
    return { ok: false, error: ssrf.reason || 'Webhook URL blocked by SSRF guard' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3500);
  try {
    const res = await fetch(trimmed, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'glassbox-guardrails/2.0' },
      body: JSON.stringify(alertPayload(new URL(trimmed), alert, studioPort)),
      signal: controller.signal,
      redirect: 'manual',
    });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  } finally {
    clearTimeout(timer);
  }
}
