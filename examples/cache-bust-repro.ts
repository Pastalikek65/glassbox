/**
 * Example: Reproduce silent Prompt Cache-Busting (`CACHE_PREFIX_BROKEN`) in Glassbox.
 *
 * Sends two consecutive multi-turn requests in the same session where a dynamic
 * ISO timestamp on line 2 of the system prompt invalidates KV prefix caching,
 * then queries Glassbox's Session Waterfall API to print the detected break.
 *
 * Run:
 *   1. glassbox start
 *   2. OPENAI_API_KEY=sk-... bun examples/cache-bust-repro.ts
 *      (or with Node 22+: OPENAI_API_KEY=sk-... node examples/cache-bust-repro.ts)
 */
const GLASSBOX_URL = (process.env.GLASSBOX_URL || 'http://127.0.0.1:4318').replace(/\/+$/, '');
const SESSION_ID = `sess_cache_bust_${Date.now()}`;

const STATIC_INSTRUCTIONS = [
  'You are a Principal Reliability Engineer reviewing production Kubernetes incidents.',
  'Always inspect SLO burn rates, database connection pool saturation, and retry amplification.',
  'Provide concrete diagnostic commands, rollback criteria, and concise root-cause summaries.',
  'Never invent metrics that were not provided in the incident transcript.',
].join('\n');

function buildLeakySystemPrompt(timestampIso: string): string {
  // Anti-pattern: putting a dynamic timestamp near the top busts KV caching on every turn!
  return [
    'Role: SRE Incident Responder',
    `Current timestamp: ${timestampIso}`,
    '',
    STATIC_INSTRUCTIONS,
  ].join('\n');
}

async function sendTurn(turnNumber: number, prompt: string): Promise<string | null> {
  const res = await fetch(`${GLASSBOX_URL}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${process.env.OPENAI_API_KEY || 'missing-key'}`,
      'x-glassbox-session': SESSION_ID,
      'x-glassbox-agent': 'sre-cache-repro',
      'x-glassbox-tags': 'example,cache-bust',
    },
    body: JSON.stringify({
      model: 'gpt-4.1-mini',
      temperature: 0,
      messages: [
        { role: 'system', content: buildLeakySystemPrompt(new Date().toISOString()) },
        { role: 'user', content: prompt },
      ],
    }),
  });

  const traceId = res.headers.get('x-glassbox-trace-id');
  console.log(`Turn ${turnNumber}: HTTP ${res.status} (trace=${traceId ?? 'n/a'})`);
  await res.text();
  return traceId;
}

await sendTurn(1, 'Summarize p99 latency spikes during rolling deploys.');
await new Promise((r) => setTimeout(r, 1100));
await sendTurn(2, 'What retry jitter formula avoids thundering herds?');

const wfRes = await fetch(`${GLASSBOX_URL}/api/sessions/${encodeURIComponent(SESSION_ID)}`);
if (!wfRes.ok) {
  console.error(`Failed to fetch session waterfall: HTTP ${wfRes.status}`);
  process.exit(1);
}

const waterfall = (await wfRes.json()) as {
  cacheHealth?: {
    totalChecked: number;
    brokenCount: number;
    totalWastedTokens: number;
    totalWastedUsd: number;
    breaks: Array<{
      traceId: string;
      analysis: {
        divergeLine: number;
        suspectedPattern: string;
        reason: string;
        wastedTokens: number;
        estimatedWastedUsd: number;
      };
    }>;
  };
};

console.log('\n=== Glassbox Prompt Cache-Busting X-Ray ===');
console.log(`Session: ${SESSION_ID}`);
if (waterfall.cacheHealth && waterfall.cacheHealth.brokenCount > 0) {
  console.log(
    `Broken turns: ${waterfall.cacheHealth.brokenCount}/${waterfall.cacheHealth.totalChecked} · ` +
      `Est. wasted tokens: ${waterfall.cacheHealth.totalWastedTokens} · ` +
      `Est. wasted cost: $${waterfall.cacheHealth.totalWastedUsd.toFixed(5)}`,
  );
  for (const item of waterfall.cacheHealth.breaks) {
    console.log(
      `  - ${item.traceId}: [${item.analysis.suspectedPattern} @ line ${item.analysis.divergeLine}] ${item.analysis.reason}`,
    );
  }
} else {
  console.log('No cache prefix breaks detected.');
}
console.log(`Inspect visually in Studio: ${GLASSBOX_URL}`);
