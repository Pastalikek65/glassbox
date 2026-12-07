import type { RedactionConfig, RedactionRuleId } from './types.js';

export const DEFAULT_REDACTION_CONFIG: RedactionConfig = {
  enabled: true,
  rules: {
    openai_key: true,
    anthropic_key: true,
    github_token: true,
    aws_key: true,
    jwt: true,
    bearer_token: true,
    email: true,
    credit_card: true,
    ssn: true,
  },
};

export interface RedactionResult<T = string> {
  redacted: T;
  redactionCount: number;
  categories: RedactionRuleId[];
}

function passesLuhn(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = Number(digits[i]);
    if (Number.isNaN(digit)) return false;
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

interface RuleDef {
  id: RedactionRuleId;
  pattern: RegExp;
  replace: (match: string) => string | null;
}

const REDACTION_RULES: RuleDef[] = [
  {
    id: 'anthropic_key',
    pattern: /\bsk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{20,}\b/g,
    replace: () => '[REDACTED:ANTHROPIC_KEY]',
  },
  {
    id: 'openai_key',
    pattern: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}\b/g,
    replace: (m) => (m.startsWith('sk-ant-') ? null : '[REDACTED:OPENAI_KEY]'),
  },
  {
    id: 'github_token',
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
    replace: () => '[REDACTED:GITHUB_TOKEN]',
  },
  {
    id: 'aws_key',
    pattern: /\b(?:AKIA|ASIA|AROA|AIDA)[0-9A-Z]{16}\b/g,
    replace: () => '[REDACTED:AWS_ACCESS_KEY]',
  },
  {
    id: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replace: () => '[REDACTED:JWT]',
  },
  {
    id: 'bearer_token',
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    replace: () => '[REDACTED:GOOGLE_API_KEY]',
  },
  {
    id: 'bearer_token',
    pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi,
    replace: () => 'Bearer [REDACTED:TOKEN]',
  },
  {
    id: 'credit_card',
    pattern: /\b(?:\d[ -]*?){13,19}\b/g,
    replace: (match) => {
      const digits = match.replace(/[\s-]/g, '');
      if (!passesLuhn(digits)) return null;
      const last4 = digits.slice(-4);
      return `[REDACTED:CARD_****${last4}]`;
    },
  },
  {
    id: 'ssn',
    pattern: /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g,
    replace: () => '[REDACTED:SSN]',
  },
  {
    id: 'email',
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    replace: () => '[REDACTED:EMAIL]',
  },
];

export function redactText(
  text: string,
  config: RedactionConfig = DEFAULT_REDACTION_CONFIG,
): RedactionResult<string> {
  if (!config.enabled || !text) {
    return { redacted: text, redactionCount: 0, categories: [] };
  }

  let output = text;
  let redactionCount = 0;
  const categories = new Set<RedactionRuleId>();

  for (const rule of REDACTION_RULES) {
    if (!config.rules[rule.id]) continue;
    output = output.replace(rule.pattern, (match) => {
      const replacement = rule.replace(match);
      if (replacement === null) return match;
      redactionCount += 1;
      categories.add(rule.id);
      return replacement;
    });
  }

  return {
    redacted: output,
    redactionCount,
    categories: Array.from(categories),
  };
}

export function redactJson<T>(
  value: T,
  config: RedactionConfig = DEFAULT_REDACTION_CONFIG,
): RedactionResult<T> {
  if (!config.enabled || value === null || value === undefined) {
    return { redacted: value, redactionCount: 0, categories: [] };
  }

  let totalCount = 0;
  const categories = new Set<RedactionRuleId>();
  const seen = new WeakSet<object>();

  function walk(node: unknown, keyName?: string): unknown {
    if (typeof node === 'string') {
      // Mask sensitive HTTP authorization / API key / cookie header strings explicitly
      if (
        keyName &&
        /^(authorization|proxy-authorization|x-api-key|x-goog-api-key|api-key|x-glassbox-token|x-auth-token|cookie|set-cookie|x-amz-security-token)$/i.test(
          keyName,
        ) &&
        node.trim().length > 8 &&
        !node.includes('[REDACTED:')
      ) {
        totalCount += 1;
        categories.add('bearer_token');
        return '[REDACTED:HEADER_SECRET]';
      }
      const res = redactText(node, config);
      totalCount += res.redactionCount;
      for (const cat of res.categories) categories.add(cat);
      return res.redacted;
    }

    if (Array.isArray(node)) {
      return node.map((item) => walk(item));
    }

    if (node !== null && typeof node === 'object') {
      if (seen.has(node)) return '[Circular]';
      seen.add(node);
      try {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
          out[k] = walk(v, k);
        }
        return out;
      } finally {
        seen.delete(node);
      }
    }

    return node;
  }

  const redacted = walk(value) as T;
  return {
    redacted,
    redactionCount: totalCount,
    categories: Array.from(categories),
  };
}
