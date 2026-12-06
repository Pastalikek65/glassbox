import type { TraceRecord } from './types.js';
import { GLASSBOX_VERSION } from './version.js';

export type ExportFormat = 'jsonl' | 'otlp' | 'html';

export function exportTracesToJsonl(traces: TraceRecord[]): string {
  return traces.map((t) => JSON.stringify(t)).join('\n') + (traces.length > 0 ? '\n' : '');
}

export function exportTracesToOtlp(traces: TraceRecord[]): string {
  const spans = traces.map((t) => {
    const startNs = BigInt(new Date(t.startedAt).getTime()) * 1_000_000n;
    const endNs = startNs + BigInt(Math.max(1, t.durationMs)) * 1_000_000n;

    return {
      traceId: toHexId(t.sessionId, 32),
      spanId: toHexId(t.id, 16),
      parentSpanId: t.parentTraceId ? toHexId(t.parentTraceId, 16) : undefined,
      name: `gen_ai.${t.provider}.${t.model}`,
      kind: 3, // CLIENT
      startTimeUnixNano: startNs.toString(),
      endTimeUnixNano: endNs.toString(),
      attributes: [
        { key: 'gen_ai.system', value: { stringValue: t.provider } },
        { key: 'gen_ai.request.model', value: { stringValue: t.model } },
        { key: 'gen_ai.usage.input_tokens', value: { intValue: String(t.inputTokens) } },
        { key: 'gen_ai.usage.output_tokens', value: { intValue: String(t.outputTokens) } },
        { key: 'glassbox.cost_usd', value: { doubleValue: t.costUsd } },
        { key: 'glassbox.session_id', value: { stringValue: t.sessionId } },
        { key: 'glassbox.agent_name', value: { stringValue: t.agentName } },
        { key: 'http.status_code', value: { intValue: String(t.httpStatus) } },
      ],
      status: {
        code: t.status === 'error' || t.status === 'chaos_injected' ? 2 : 1,
        message: t.errorMessage ?? undefined,
      },
    };
  });

  const payload = {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: 'glassbox-proxy' } },
            { key: 'telemetry.sdk.name', value: { stringValue: 'glassbox' } },
          ],
        },
        scopeSpans: [
          {
            scope: { name: 'glassbox.traces', version: GLASSBOX_VERSION },
            spans,
          },
        ],
      },
    ],
  };

  return JSON.stringify(payload, null, 2);
}

export function exportTracesToHtml(traces: TraceRecord[]): string {
  const totalCost = traces.reduce((acc, t) => acc + t.costUsd, 0);
  const totalTokens = traces.reduce((acc, t) => acc + t.totalTokens, 0);
  const errorCount = traces.filter(
    (t) => t.status === 'error' || t.status === 'chaos_injected',
  ).length;

  const rows = traces
    .map((t) => {
      const firstUser =
        t.messages.findLast((m) => m.role === 'user')?.content ?? t.systemPrompt ?? '';
      return `
      <tr>
        <td><code>${escapeHtml(t.id)}</code></td>
        <td>${escapeHtml(t.agentName)}</td>
        <td><span class="badge">${escapeHtml(t.provider)}</span></td>
        <td><code>${escapeHtml(t.model)}</code></td>
        <td><span class="status status-${escapeHtml(t.status)}">${escapeHtml(t.status)}</span></td>
        <td class="num">${t.durationMs}ms</td>
        <td class="num">${t.totalTokens.toLocaleString()}</td>
        <td class="num">$${t.costUsd.toFixed(5)}</td>
        <td class="preview">${escapeHtml(firstUser.slice(0, 90))}</td>
        <td class="preview">${escapeHtml((t.outputText || t.errorMessage || '').slice(0, 90))}</td>
      </tr>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Glassbox AI Trace Report</title>
<style>
  body { background:#090b10; color:#e6edf3; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; margin:0; padding:32px; }
  h1 { margin:0 0 8px; font-size:24px; }
  .sub { color:#8b949e; margin-bottom:24px; font-size:14px; }
  .stats { display:grid; grid-template-columns:repeat(4, minmax(140px,1fr)); gap:12px; margin-bottom:24px; }
  .card { background:#111622; border:1px solid #222938; border-radius:10px; padding:14px 16px; }
  .card .label { color:#8b949e; font-size:12px; text-transform:uppercase; letter-spacing:.04em; }
  .card .value { font-size:22px; font-weight:700; margin-top:4px; }
  table { width:100%; border-collapse:collapse; background:#111622; border:1px solid #222938; border-radius:10px; overflow:hidden; font-size:13px; }
  th, td { padding:10px 12px; border-bottom:1px solid #1c2331; text-align:left; vertical-align:top; }
  th { background:#151b29; color:#9da7b3; font-weight:600; font-size:12px; }
  .num { text-align:right; font-variant-numeric: tabular-nums; }
  code { font-family: ui-monospace, SFMono-Regular, monospace; font-size:12px; color:#79c0ff; }
  .badge { background:#1f293d; color:#a5d6ff; padding:2px 7px; border-radius:999px; font-size:11px; }
  .status { padding:2px 7px; border-radius:999px; font-size:11px; font-weight:600; }
  .status-ok { background:#0f2e1f; color:#3fb950; }
  .status-cached { background:#0f2838; color:#58a6ff; }
  .status-error, .status-chaos_injected { background:#38161a; color:#f85149; }
  .preview { max-width:240px; color:#b1bac4; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
</style>
</head>
<body>
  <h1>Glassbox Trace Export</h1>
  <div class="sub">Generated ${escapeHtml(new Date().toISOString())} &middot; ${traces.length} traces</div>
  <div class="stats">
    <div class="card"><div class="label">Traces</div><div class="value">${traces.length}</div></div>
    <div class="card"><div class="label">Total Tokens</div><div class="value">${totalTokens.toLocaleString()}</div></div>
    <div class="card"><div class="label">Total Cost</div><div class="value">$${totalCost.toFixed(4)}</div></div>
    <div class="card"><div class="label">Errors</div><div class="value">${errorCount}</div></div>
  </div>
  <table>
    <thead>
      <tr>
        <th>Trace ID</th><th>Agent</th><th>Provider</th><th>Model</th><th>Status</th>
        <th class="num">Latency</th><th class="num">Tokens</th><th class="num">Cost</th>
        <th>Input</th><th>Output</th>
      </tr>
    </thead>
    <tbody>${rows}</tbody>
  </table>
</body>
</html>`;
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function toHexId(input: string, length: number): string {
  let hex = '';
  for (let i = 0; i < input.length; i++) {
    hex += input.charCodeAt(i).toString(16).padStart(2, '0');
  }
  return hex.slice(0, length).padEnd(length, '0');
}
