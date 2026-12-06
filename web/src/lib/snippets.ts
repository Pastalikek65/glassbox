import type { TraceRecord } from './types';

export type SnippetLang = 'curl' | 'openai_ts' | 'python' | 'anthropic_ts';

export function generateTraceSnippet(
  trace: TraceRecord,
  lang: SnippetLang,
  proxyOrigin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:4318',
): string {
  const userMsgs = trace.messages.filter((m) => m.role === 'user' || m.role === 'assistant');
  const firstUser =
    userMsgs.findLast((m) => m.role === 'user')?.content || 'Hello from Glassbox!';

  if (lang === 'curl') {
    const endpoint = trace.endpoint.startsWith('/v1')
      ? trace.endpoint
      : '/v1/chat/completions';
    const body =
      trace.provider === 'anthropic'
        ? {
            model: trace.model,
            max_tokens: 1024,
            ...(trace.systemPrompt ? { system: trace.systemPrompt } : {}),
            messages: [{ role: 'user', content: firstUser }],
          }
        : trace.provider === 'mcp'
          ? trace.requestBody
          : {
              model: trace.model,
              ...(trace.temperature !== null ? { temperature: trace.temperature } : {}),
              messages: [
                ...(trace.systemPrompt
                  ? [{ role: 'system', content: trace.systemPrompt }]
                  : []),
                { role: 'user', content: firstUser },
              ],
            };

    return `curl -X POST "${proxyOrigin}${endpoint}" \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer $LLM_API_KEY" \\
  -H "x-glassbox-session: ${trace.sessionId}" \\
  -H "x-glassbox-agent: ${trace.agentName}" \\
  -d '${JSON.stringify(body, null, 2)}'`;
  }

  if (lang === 'openai_ts') {
    return `import OpenAI from 'openai';

const client = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
  baseURL: '${proxyOrigin}/v1',
  defaultHeaders: {
    'x-glassbox-session': '${trace.sessionId}',
    'x-glassbox-agent': '${trace.agentName}',
  },
});

const response = await client.chat.completions.create({
  model: '${trace.model}',${trace.temperature !== null ? `\n  temperature: ${trace.temperature},` : ''}
  messages: [${
    trace.systemPrompt
      ? `\n    { role: 'system', content: ${JSON.stringify(trace.systemPrompt)} },`
      : ''
  }
    { role: 'user', content: ${JSON.stringify(firstUser)} },
  ],
});

console.log(response.choices[0]?.message?.content);`;
  }

  if (lang === 'python') {
    return `import os
from openai import OpenAI

client = OpenAI(
    api_key=os.environ["OPENAI_API_KEY"],
    base_url="${proxyOrigin}/v1",
    default_headers={
        "x-glassbox-session": "${trace.sessionId}",
        "x-glassbox-agent": "${trace.agentName}",
    },
)

res = client.chat.completions.create(
    model="${trace.model}",${trace.temperature !== null ? `\n    temperature=${trace.temperature},` : ''}
    messages=[${
      trace.systemPrompt
        ? `\n        {"role": "system", "content": ${JSON.stringify(trace.systemPrompt)}},`
        : ''
    }
        {"role": "user", "content": ${JSON.stringify(firstUser)}},
    ],
)

print(res.choices[0].message.content)`;
  }

  return `import Anthropic from '@anthropic-ai/sdk';

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
  baseURL: '${proxyOrigin}',
  defaultHeaders: {
    'x-glassbox-session': '${trace.sessionId}',
    'x-glassbox-agent': '${trace.agentName}',
  },
});

const msg = await anthropic.messages.create({
  model: '${trace.model.startsWith('claude') ? trace.model : 'claude-3-7-sonnet'}',
  max_tokens: 1024,${trace.systemPrompt ? `\n  system: ${JSON.stringify(trace.systemPrompt)},` : ''}
  messages: [{ role: 'user', content: ${JSON.stringify(firstUser)} }],
});

console.log(msg.content);`;
}
