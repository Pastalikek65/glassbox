import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { SecurityConfig } from './types.js';

export const DEFAULT_SECURITY_CONFIG: SecurityConfig = {
  allowPrivateUpstreams: false,
  maxBodyBytes: 10 * 1024 * 1024, // 10 MB
  requireAuthToken: false,
};

function isPrivateOrLoopbackIp(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');

  if (
    host === 'localhost' ||
    host === 'metadata.google.internal' ||
    host === 'metadata' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }

  // IPv6 checks
  if (host.includes(':')) {
    if (
      host === '::1' ||
      host === '::' ||
      host.startsWith('fe80:') ||
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      host.startsWith('::ffff:127.') ||
      host.startsWith('::ffff:10.') ||
      host.startsWith('::ffff:169.254.') ||
      host.startsWith('::ffff:192.168.')
    ) {
      return true;
    }
    return false;
  }

  // IPv4 literal check
  const parts = host.split('.');
  if (parts.length === 4 && parts.every((p) => /^\d+$/.test(p))) {
    const nums = parts.map((p) => Number(p));
    if (nums.some((n) => n < 0 || n > 255)) return true;
    const [a, b] = nums as [number, number, number, number];
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 127) return true; // 127.0.0.0/8
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  }

  return false;
}

export function validateProxyTargetUrl(
  urlStr: string,
  allowPrivate: boolean,
  trustedHosts?: Set<string>,
): { allowed: boolean; reason?: string } {
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    return { allowed: false, reason: 'Invalid upstream target URL.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      allowed: false,
      reason: `Blocked unsupported upstream protocol "${parsed.protocol}". Only http/https are permitted.`,
    };
  }

  if (allowPrivate) {
    return { allowed: true };
  }

  const hostWithPort = parsed.host.toLowerCase();
  const hostname = parsed.hostname.toLowerCase();
  if (trustedHosts && (trustedHosts.has(hostWithPort) || trustedHosts.has(hostname))) {
    return { allowed: true };
  }

  if (isPrivateOrLoopbackIp(hostname)) {
    return {
      allowed: false,
      reason: `SSRF guard blocked private/link-local/loopback target "${parsed.hostname}". Enable "Allow Private Upstreams" in Settings if intentional.`,
    };
  }

  return { allowed: true };
}

export function collectConfiguredUpstreamHosts(upstreams: Record<string, string | undefined>): Set<string> {
  const hosts = new Set<string>();
  for (const val of Object.values(upstreams)) {
    if (!val) continue;
    try {
      const u = new URL(val);
      hosts.add(u.host.toLowerCase());
      hosts.add(u.hostname.toLowerCase());
    } catch {
      // ignore invalid URL
    }
  }
  return hosts;
}

export function extractRequestAuthToken(req: IncomingMessage, urlObj: URL): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  const customHeader = req.headers['x-glassbox-token'];
  if (typeof customHeader === 'string' && customHeader.trim()) {
    return customHeader.trim();
  }
  const queryToken = urlObj.searchParams.get('token');
  if (queryToken && queryToken.trim()) {
    return queryToken.trim();
  }
  return null;
}

export function verifyAuthToken(
  req: IncomingMessage,
  urlObj: URL,
  expectedToken: string | null | undefined,
): boolean {
  if (!expectedToken) return true;
  const candidate = extractRequestAuthToken(req, urlObj);
  if (!candidate) return false;

  const expectedBuf = Buffer.from(expectedToken, 'utf8');
  const candidateBuf = Buffer.from(candidate, 'utf8');
  if (expectedBuf.length !== candidateBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, candidateBuf);
}
