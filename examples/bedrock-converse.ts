/**
 * Example: AWS Bedrock Converse API call routed through Glassbox.
 *
 * Run:
 *   1. AWS_BEDROCK_ENDPOINT=https://bedrock-runtime.us-east-1.amazonaws.com glassbox start
 *   2. AWS_BEARER_TOKEN_BEDROCK=<bedrock-api-key> bun examples/bedrock-converse.ts
 *      (or: AWS_BEARER_TOKEN_BEDROCK=<bedrock-api-key> node examples/bedrock-converse.ts)
 *
 * Tip: When using `@aws-sdk/client-bedrock-runtime` with IAM SigV4 credentials,
 * pass `endpoint: process.env.GLASSBOX_URL || 'http://127.0.0.1:4318'` to `BedrockRuntimeClient`
 * and configure `AWS_BEDROCK_ENDPOINT` (or Settings -> Upstreams -> Bedrock) in Glassbox.
 */
const GLASSBOX_URL = (process.env.GLASSBOX_URL || 'http://127.0.0.1:4318').replace(/\/+$/, '');
const MODEL_ID =
  process.env.BEDROCK_MODEL_ID || 'us.anthropic.claude-sonnet-4-5-20250929-v1:0';
const BEDROCK_UPSTREAM =
  process.env.AWS_BEDROCK_ENDPOINT || 'https://bedrock-runtime.us-east-1.amazonaws.com';

const encodedModelId = encodeURIComponent(MODEL_ID);
const url = `${GLASSBOX_URL}/model/${encodedModelId}/converse`;

const headers: Record<string, string> = {
  'content-type': 'application/json',
  'x-glassbox-upstream': BEDROCK_UPSTREAM,
  'x-glassbox-session': `sess_bedrock_${Date.now()}`,
  'x-glassbox-agent': 'bedrock-ops-assistant',
  'x-glassbox-tags': 'example,bedrock,converse',
};

if (process.env.AWS_BEARER_TOKEN_BEDROCK) {
  headers.authorization = `Bearer ${process.env.AWS_BEARER_TOKEN_BEDROCK}`;
}

const res = await fetch(url, {
  method: 'POST',
  headers,
  body: JSON.stringify({
    system: [
      {
        text: 'You are a concise cloud reliability engineer. Prefer structured, actionable diagnostics.',
      },
    ],
    messages: [
      {
        role: 'user',
        content: [
          {
            text: 'Check the current health of service "checkout-api" in us-east-1 and summarize next steps.',
          },
        ],
      },
    ],
    toolConfig: {
      tools: [
        {
          toolSpec: {
            name: 'get_service_health',
            description: 'Fetch recent latency and error rate metrics for an AWS service.',
            inputSchema: {
              json: {
                type: 'object',
                properties: {
                  service: { type: 'string' },
                  region: { type: 'string' },
                },
                required: ['service', 'region'],
              },
            },
          },
        },
      ],
    },
    inferenceConfig: {
      temperature: 0.2,
      maxTokens: 512,
    },
  }),
});

console.log('HTTP Status:', res.status);
console.log('Trace ID:', res.headers.get('x-glassbox-trace-id'));
console.log(JSON.stringify(await res.json(), null, 2));
