/**
 * Example: Multi-turn OpenAI agent instrumented via Glassbox proxy headers.
 * Run:
 *   1. glassbox start
 *   2. OPENAI_API_KEY=sk-... bun examples/openai-agent.ts
 */
const GLASSBOX_URL = process.env.GLASSBOX_URL || 'http://127.0.0.1:4318';

async function runAgentTurn(sessionId: string, prompt: string, parentId?: string) {
  const res = await fetch(`${GLASSBOX_URL}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${process.env.OPENAI_API_KEY || 'missing-key'}`,
      'x-glassbox-session': sessionId,
      'x-glassbox-agent': 'example-ts-coder',
      'x-glassbox-tags': 'example,openai',
      ...(parentId ? { 'x-glassbox-parent-id': parentId } : {}),
    },
    body: JSON.stringify({
      model: 'gpt-4.1-mini',
      temperature: 0.2,
      messages: [
        { role: 'system', content: 'You are a concise TypeScript engineering assistant.' },
        { role: 'user', content: prompt },
      ],
    }),
  });

  const traceId = res.headers.get('x-glassbox-trace-id') || undefined;
  const data = await res.json();
  return { traceId, data };
}

const session = `sess_example_${Date.now()}`;
const turn1 = await runAgentTurn(session, 'Explain why connection pooling prevents socket exhaustion.');
console.log('Turn 1 Trace:', turn1.traceId);
const turn2 = await runAgentTurn(session, 'Provide a 5-line TypeScript example.', turn1.traceId);
console.log('Turn 2 Trace:', turn2.traceId);
