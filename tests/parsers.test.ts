import { describe, expect, test } from 'bun:test';
import {
  detectProvider,
  parseProviderRequest,
  parseProviderResponse,
} from '../src/core/parsers/index.js';

describe('Provider Detection & Parsers', () => {
  test('parses OpenAI Chat Completions request and SSE stream with tool calls', () => {
    const provider = detectProvider('/v1/chat/completions', {}, 'gpt-4.1');
    expect(provider).toBe('openai');

    const req = parseProviderRequest(provider, {
      model: 'gpt-4.1',
      temperature: 0.1,
      stream: true,
      messages: [
        { role: 'system', content: 'Be terse.' },
        { role: 'user', content: 'Read main.ts' },
      ],
      tools: [
        {
          type: 'function',
          function: {
            name: 'read_file',
            description: 'Read a file',
            parameters: { type: 'object', properties: { path: { type: 'string' } } },
          },
        },
      ],
    });
    expect(req.systemPrompt).toBe('Be terse.');
    expect(req.messages.length).toBe(1);
    expect(req.tools[0]?.name).toBe('read_file');

    const sse = [
      'data: {"id":"1","model":"gpt-4.1","choices":[{"delta":{"content":"Checking "}}]}\n\n',
      'data: {"id":"1","model":"gpt-4.1","choices":[{"delta":{"content":"file.","tool_calls":[{"index":0,"id":"call_1","function":{"name":"read_file","arguments":"{\\"path\\":"}}]}}]}\n\n',
      'data: {"id":"1","model":"gpt-4.1","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"main.ts\\"}"}}]}}],"usage":{"prompt_tokens":42,"completion_tokens":18}}\n\n',
      'data: [DONE]\n\n',
    ].join('');

    const parsed = parseProviderResponse('openai', sse, true);
    expect(parsed.outputText).toBe('Checking file.');
    expect(parsed.outputToolCalls.length).toBe(1);
    expect(parsed.outputToolCalls[0]?.name).toBe('read_file');
    expect(parsed.outputToolCalls[0]?.parsedArguments).toEqual({ path: 'main.ts' });
    expect(parsed.inputTokens).toBe(42);
    expect(parsed.outputTokens).toBe(18);
  });

  test('parses Anthropic Messages request and SSE thinking + tool_use stream', () => {
    const provider = detectProvider('/v1/messages', { 'anthropic-version': '2023-06-01' });
    expect(provider).toBe('anthropic');

    const req = parseProviderRequest('anthropic', {
      model: 'claude-3-7-sonnet',
      system: [{ type: 'text', text: 'System guard' }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Analyze logs' }] }],
    });
    expect(req.systemPrompt).toBe('System guard');
    expect(req.messages[0]?.content).toBe('Analyze logs');

    const sse = [
      'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-3-7-sonnet","usage":{"input_tokens":120}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Step 1: check logs"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"All healthy."}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_1","name":"fetch_logs"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"limit\\":10}"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":34}}\n\n',
    ].join('');

    const parsed = parseProviderResponse('anthropic', sse, true);
    expect(parsed.outputThinking).toBe('Step 1: check logs');
    expect(parsed.outputText).toBe('All healthy.');
    expect(parsed.outputToolCalls[0]?.name).toBe('fetch_logs');
    expect(parsed.inputTokens).toBe(120);
    expect(parsed.outputTokens).toBe(34);
  });

  test('parses Gemini generateContent request and response', () => {
    const endpoint = '/v1beta/models/gemini-2.5-flash:generateContent';
    const provider = detectProvider(endpoint, {});
    expect(provider).toBe('gemini');

    const req = parseProviderRequest(
      'gemini',
      {
        systemInstruction: { parts: [{ text: 'Gemini sys' }] },
        contents: [{ role: 'user', parts: [{ text: 'Hello Gemini' }] }],
      },
      endpoint,
    );
    expect(req.model).toBe('gemini-2.5-flash');
    expect(req.systemPrompt).toBe('Gemini sys');

    const res = parseProviderResponse('gemini', {
      candidates: [
        {
          content: {
            parts: [
              { thought: true, text: 'Internal plan' },
              { text: 'Hello human!' },
            ],
          },
        },
      ],
      usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 12 },
    });
    expect(res.outputThinking).toBe('Internal plan');
    expect(res.outputText).toBe('Hello human!');
    expect(res.inputTokens).toBe(25);
    expect(res.outputTokens).toBe(12);
  });
});
