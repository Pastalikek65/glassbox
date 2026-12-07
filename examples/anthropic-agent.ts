/**
 * Example: Anthropic Messages API call routed through Glassbox.
 * Run:
 *   1. glassbox start
 *   2. ANTHROPIC_API_KEY=sk-ant-... bun examples/anthropic-agent.ts
 *      (or: ANTHROPIC_API_KEY=sk-ant-... node examples/anthropic-agent.ts)
 */
const GLASSBOX_URL = process.env.GLASSBOX_URL || 'http://127.0.0.1:4318';

const res = await fetch(`${GLASSBOX_URL}/v1/messages`, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-api-key': process.env.ANTHROPIC_API_KEY || 'missing-key',
    'anthropic-version': '2023-06-01',
    'x-glassbox-session': `sess_anthropic_${Date.now()}`,
    'x-glassbox-agent': 'claude-architect',
  },
  body: JSON.stringify({
    model: 'claude-sonnet-4-5',
    max_tokens: 512,
    system: 'Respond clearly and concisely.',
    messages: [{ role: 'user', content: 'List 3 common causes of retry storms in AI agents.' }],
  }),
});

console.log('Trace ID:', res.headers.get('x-glassbox-trace-id'));
console.log(await res.json());
