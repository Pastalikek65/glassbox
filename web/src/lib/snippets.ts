import type { NormalizedMessage, ToolDefinition, TraceRecord } from './types';

export type SnippetLang = 'curl' | 'openai_ts' | 'python' | 'anthropic_ts';

function escapeSingleQuotedShell(value: string): string {
  return value.replace(/'/g, `'\\''`);
}

function escapeDoubleQuotedShell(value: string): string {
  return value.replace(/([\\"$`])/g, '\\$1');
}

function buildOpenAiMessages(trace: TraceRecord): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  if (trace.systemPrompt) {
    out.push({ role: 'system', content: trace.systemPrompt });
  }
  for (const m of trace.messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      out.push({
        role: 'tool',
        ...(m.toolCallId ? { tool_call_id: m.toolCallId } : {}),
        content: m.content,
      });
    } else if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      out.push({
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: tc.arguments },
        })),
      });
    } else {
      out.push({ role: m.role, content: m.content });
    }
  }
  if (out.filter((m) => m.role !== 'system').length === 0) {
    out.push({ role: 'user', content: 'Hello from Glassbox!' });
  }
  return out;
}

function buildOpenAiTools(tools: ToolDefinition[]): Array<Record<string, unknown>> {
  return tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      ...(t.description ? { description: t.description } : {}),
      ...(t.parameters !== undefined ? { parameters: t.parameters } : { parameters: { type: 'object', properties: {} } }),
    },
  }));
}

function buildAnthropicMessages(messages: NormalizedMessage[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      out.push({
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: m.toolCallId || 'tool_call_1',
            content: m.content,
          },
        ],
      });
    } else if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      const blocks: Array<Record<string, unknown>> = [];
      if (m.content) blocks.push({ type: 'text', text: m.content });
      for (const tc of m.toolCalls) {
        let parsedInput: unknown = {};
        try {
          parsedInput = tc.parsedArguments ?? JSON.parse(tc.arguments || '{}');
        } catch {
          parsedInput = { raw: tc.arguments };
        }
        blocks.push({
          type: 'tool_use',
          id: tc.id,
          name: tc.name,
          input: parsedInput,
        });
      }
      out.push({ role: 'assistant', content: blocks });
    } else {
      out.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content });
    }
  }
  if (out.length === 0) {
    out.push({ role: 'user', content: 'Hello from Glassbox!' });
  }
  return out;
}

function buildAnthropicTools(tools: ToolDefinition[]): Array<Record<string, unknown>> {
  return tools.map((t) => ({
    name: t.name,
    ...(t.description ? { description: t.description } : {}),
    input_schema: t.parameters ?? { type: 'object', properties: {} },
  }));
}

function buildGeminiBody(trace: TraceRecord): Record<string, unknown> {
  const contents = trace.messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content || '' }],
    }));
  if (contents.length === 0) {
    contents.push({ role: 'user', parts: [{ text: 'Hello from Glassbox!' }] });
  }
  return {
    ...(trace.systemPrompt
      ? { systemInstruction: { parts: [{ text: trace.systemPrompt }] } }
      : {}),
    contents,
    ...(trace.temperature !== null
      ? { generationConfig: { temperature: trace.temperature } }
      : {}),
    ...(trace.tools.length > 0
      ? {
          tools: [
            {
              functionDeclarations: trace.tools.map((t) => ({
                name: t.name,
                ...(t.description ? { description: t.description } : {}),
                ...(t.parameters !== undefined ? { parameters: t.parameters } : {}),
              })),
            },
          ],
        }
      : {}),
  };
}

function buildBedrockBody(trace: TraceRecord): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = [];
  for (const m of trace.messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      messages.push({
        role: 'user',
        content: [
          {
            toolResult: {
              toolUseId: m.toolCallId || 'tool_call_1',
              content: [{ text: m.content }],
            },
          },
        ],
      });
    } else if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      const blocks: Array<Record<string, unknown>> = [];
      if (m.content) blocks.push({ text: m.content });
      for (const tc of m.toolCalls) {
        let parsedInput: unknown = {};
        try {
          parsedInput = tc.parsedArguments ?? JSON.parse(tc.arguments || '{}');
        } catch {
          parsedInput = { raw: tc.arguments };
        }
        blocks.push({
          toolUse: {
            toolUseId: tc.id,
            name: tc.name,
            input: parsedInput,
          },
        });
      }
      messages.push({ role: 'assistant', content: blocks });
    } else {
      messages.push({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: [{ text: m.content || '' }],
      });
    }
  }
  if (messages.length === 0) {
    messages.push({ role: 'user', content: [{ text: 'Hello from Glassbox!' }] });
  }
  return {
    ...(trace.systemPrompt ? { system: [{ text: trace.systemPrompt }] } : {}),
    messages,
    ...(trace.temperature !== null
      ? { inferenceConfig: { temperature: trace.temperature } }
      : {}),
    ...(trace.tools.length > 0
      ? {
          toolConfig: {
            tools: trace.tools.map((t) => ({
              toolSpec: {
                name: t.name,
                ...(t.description ? { description: t.description } : {}),
                inputSchema: {
                  json: t.parameters ?? { type: 'object', properties: {} },
                },
              },
            })),
          },
        }
      : {}),
  };
}

export function generateTraceSnippet(
  trace: TraceRecord,
  lang: SnippetLang,
  proxyOrigin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:4318',
): string {
  const openaiMessages = buildOpenAiMessages(trace);
  const openaiTools = buildOpenAiTools(trace.tools);
  const anthropicMessages = buildAnthropicMessages(trace.messages);
  const anthropicTools = buildAnthropicTools(trace.tools);

  if (lang === 'curl') {
    let endpoint = trace.endpoint || '/v1/chat/completions';
    let authHeader = 'Authorization: Bearer $OPENAI_API_KEY';
    const extraHeaders: string[] = [];
    let body: unknown;

    if (trace.provider === 'anthropic') {
      endpoint = trace.endpoint.startsWith('/v1/messages') ? trace.endpoint : '/v1/messages';
      authHeader = 'x-api-key: $ANTHROPIC_API_KEY';
      extraHeaders.push('anthropic-version: 2023-06-01');
      body = {
        model: trace.model,
        max_tokens: 1024,
        ...(trace.temperature !== null ? { temperature: trace.temperature } : {}),
        ...(trace.systemPrompt ? { system: trace.systemPrompt } : {}),
        messages: anthropicMessages,
        ...(anthropicTools.length > 0 ? { tools: anthropicTools } : {}),
      };
    } else if (trace.provider === 'gemini') {
      endpoint = trace.endpoint.startsWith('/v1beta/')
        ? trace.endpoint
        : `/v1beta/models/${encodeURIComponent(trace.model)}:generateContent`;
      authHeader = 'x-goog-api-key: $GEMINI_API_KEY';
      body = buildGeminiBody(trace);
    } else if (trace.provider === 'azure') {
      endpoint = trace.endpoint.startsWith('/openai/deployments/')
        ? trace.endpoint
        : `/openai/deployments/${encodeURIComponent(trace.model)}/chat/completions?api-version=2024-10-21`;
      authHeader = 'api-key: $AZURE_OPENAI_API_KEY';
      body = {
        ...(trace.temperature !== null ? { temperature: trace.temperature } : {}),
        messages: openaiMessages,
        ...(openaiTools.length > 0 ? { tools: openaiTools } : {}),
      };
    } else if (trace.provider === 'bedrock') {
      endpoint = trace.endpoint.startsWith('/model/')
        ? trace.endpoint
        : `/model/${encodeURIComponent(trace.model)}/converse`;
      authHeader = 'Authorization: Bearer $AWS_BEARER_TOKEN_BEDROCK';
      body = buildBedrockBody(trace);
    } else if (trace.provider === 'mcp') {
      endpoint = trace.endpoint.startsWith('/mcp') && trace.endpoint !== '/mcp/stdio'
        ? trace.endpoint
        : '/mcp';
      authHeader = '';
      body = trace.requestBody ?? { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
    } else if (trace.provider === 'ollama') {
      endpoint = trace.endpoint.startsWith('/api/') || trace.endpoint.startsWith('/v1/')
        ? trace.endpoint
        : '/v1/chat/completions';
      authHeader = '';
      body = {
        model: trace.model,
        ...(trace.temperature !== null ? { temperature: trace.temperature } : {}),
        messages: openaiMessages,
        ...(openaiTools.length > 0 ? { tools: openaiTools } : {}),
      };
    } else {
      endpoint = trace.endpoint.startsWith('/v1/') ? trace.endpoint : '/v1/chat/completions';
      body = {
        model: trace.model,
        ...(trace.temperature !== null ? { temperature: trace.temperature } : {}),
        messages: openaiMessages,
        ...(openaiTools.length > 0 ? { tools: openaiTools } : {}),
      };
    }

    const headerLines = [
      '  -H "Content-Type: application/json"',
      ...(authHeader ? [`  -H "${authHeader}"`] : []),
      ...extraHeaders.map((h) => `  -H "${h}"`),
      `  -H "x-glassbox-session: ${escapeDoubleQuotedShell(trace.sessionId)}"`,
      `  -H "x-glassbox-agent: ${escapeDoubleQuotedShell(trace.agentName)}"`,
    ];

    const payloadJson = escapeSingleQuotedShell(JSON.stringify(body, null, 2));
    return `curl -X POST "${escapeDoubleQuotedShell(proxyOrigin + endpoint)}" \\\n${headerLines.join(' \\\n')} \\\n  -d '${payloadJson}'`;
  }

  if (lang === 'openai_ts') {
    const toolsBlock =
      openaiTools.length > 0 ? `,\n  tools: ${JSON.stringify(openaiTools, null, 2).replace(/\n/g, '\n  ')}` : '';
    return `import OpenAI from 'openai';

const client = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
  baseURL: ${JSON.stringify(`${proxyOrigin}/v1`)},
  defaultHeaders: {
    'x-glassbox-session': ${JSON.stringify(trace.sessionId)},
    'x-glassbox-agent': ${JSON.stringify(trace.agentName)},
  },
});

const response = await client.chat.completions.create({
  model: ${JSON.stringify(trace.model)},${trace.temperature !== null ? `\n  temperature: ${trace.temperature},` : ''}
  messages: ${JSON.stringify(openaiMessages, null, 2).replace(/\n/g, '\n  ')}${toolsBlock}
});

console.log(response.choices[0]?.message?.content);`;
  }

  if (lang === 'python') {
    const pyJson = (val: unknown) =>
      JSON.stringify(val, null, 4)
        .replace(/\btrue\b/g, 'True')
        .replace(/\bfalse\b/g, 'False')
        .replace(/\bnull\b/g, 'None');
    const toolsBlock =
      openaiTools.length > 0 ? `,\n    tools=${pyJson(openaiTools).replace(/\n/g, '\n    ')}` : '';
    return `import os
from openai import OpenAI

client = OpenAI(
    api_key=os.environ["OPENAI_API_KEY"],
    base_url=${JSON.stringify(`${proxyOrigin}/v1`)},
    default_headers={
        "x-glassbox-session": ${JSON.stringify(trace.sessionId)},
        "x-glassbox-agent": ${JSON.stringify(trace.agentName)},
    },
)

res = client.chat.completions.create(
    model=${JSON.stringify(trace.model)},${trace.temperature !== null ? `\n    temperature=${trace.temperature},` : ''}
    messages=${pyJson(openaiMessages).replace(/\n/g, '\n    ')}${toolsBlock}
)

print(res.choices[0].message.content)`;
  }

  const anthropicModel = trace.model.startsWith('claude') ? trace.model : 'claude-sonnet-4-5';
  const toolsBlock =
    anthropicTools.length > 0
      ? `,\n  tools: ${JSON.stringify(anthropicTools, null, 2).replace(/\n/g, '\n  ')}`
      : '';
  return `import Anthropic from '@anthropic-ai/sdk';

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
  baseURL: ${JSON.stringify(proxyOrigin)},
  defaultHeaders: {
    'x-glassbox-session': ${JSON.stringify(trace.sessionId)},
    'x-glassbox-agent': ${JSON.stringify(trace.agentName)},
  },
});

const msg = await anthropic.messages.create({
  model: ${JSON.stringify(anthropicModel)},
  max_tokens: 1024,${trace.temperature !== null ? `\n  temperature: ${trace.temperature},` : ''}${trace.systemPrompt ? `\n  system: ${JSON.stringify(trace.systemPrompt)},` : ''}
  messages: ${JSON.stringify(anthropicMessages, null, 2).replace(/\n/g, '\n  ')}${toolsBlock}
});

console.log(msg.content);`;
}
