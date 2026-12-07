import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import type { IncomingMessage } from 'node:http';
import type { SecurityConfig } from './types.js';

export const DEFAULT_SECURITY_CONFIG: SecurityConfig = {
  allowPrivateUpstreams: false,
  maxBodyBytes: 10 * 1024 * 1024, // 10 MB
  requireAuthToken: false,
  strictReplay: false,
  upstreamTimeoutMs: 600_000,
};

export interface SsrfValidationResult {
  allowed: boolean;
  reason?: string;
}

export interface AuthTokenOptions {
  /** Allow `?token=` query string auth (should only be enabled for SSE / download endpoints). */
  allowQueryToken?: boolean;
}

function isPrivateIpv4Octets(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8 ("this network")
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud IMDS)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a >= 224) return true; // multicast (224/4) & reserved (240/4, 255.255.255.255)
  return false;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p))) {
    return null;
  }
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => n < 0 || n > 255)) return null;
  return nums as [number, number, number, number];
}

function expandIpv6Groups(rawIpv6: string): number[] | null {
  const noZone = rawIpv6.split('%')[0]!.toLowerCase();

  // Convert trailing embedded IPv4 dotted-quad (e.g. ::ffff:169.254.169.254) into 2 hex groups
  let normalized = noZone;
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Octets(normalized.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) return null;

  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      out.push(parseInt(tok, 16));
    }
    return out;
  };

  const left = parsePart(halves[0]!);
  if (!left) return null;

  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }

  const right = parsePart(halves[1]!);
  if (!right) return null;

  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;

  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPrivateOrLoopbackIpv6(host: string): boolean {
  const noZone = host.split('%')[0]!.toLowerCase();

  // Direct fast-path for WHATWG URL hex-normalized IPv4-mapped IPv6 (`::ffff:a9fe:a9fe`)
  const mappedHex = noZone.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1]!, 16);
    const lo = parseInt(mappedHex[2]!, 16);
    return isPrivateIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
  }

  const groups = expandIpv6Groups(noZone);
  if (!groups) {
    // Malformed IPv6-like literal: fail closed
    return true;
  }

  const allZero = groups.every((g) => g === 0);
  if (allZero) return true; // :: (unspecified)

  const isLoopback =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    groups[6] === 0 &&
    groups[7] === 1;
  if (isLoopback) return true; // ::1

  // IPv4-mapped IPv6 (::ffff:0:0/96)
  const isV4Mapped =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff;
  if (isV4Mapped) {
    const hi = groups[6]!;
    const lo = groups[7]!;
    return isPrivateIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
  }

  // IPv4-translated / NAT64 well-known prefix (64:ff9b::/96)
  const isNat64 =
    groups[0] === 0x0064 &&
    groups[1] === 0xff9b &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0;
  if (isNat64) {
    const hi = groups[6]!;
    const lo = groups[7]!;
    return isPrivateIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
  }

  // Deprecated IPv4-compatible IPv6 (::/96)
  const isV4Compat =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0;
  if (isV4Compat) {
    const hi = groups[6]!;
    const lo = groups[7]!;
    return isPrivateIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
  }

  const first = groups[0]!;
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 (Unique Local Address)
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 (Link-Local, fe80..febf)
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 (Multicast)

  return false;
}

export function isPrivateOrLoopbackIp(hostname: string): boolean {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');

  if (!host) return true;

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'metadata.google.internal' ||
    host === 'metadata' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa')
  ) {
    return true;
  }

  // IPv6 literal check
  if (host.includes(':')) {
    return isPrivateOrLoopbackIpv6(host);
  }

  // IPv4 literal check (WHATWG URL already normalizes octal/hex/decimal/short IPv4 into dotted-quad)
  const octets = parseIpv4Octets(host);
  if (octets) {
    return isPrivateIpv4Octets(octets[0], octets[1], octets[2], octets[3]);
  }

  return false;
}

function isTrustedOrigin(parsed: URL, trustedOrigins?: Set<string>): boolean {
  if (!trustedOrigins || trustedOrigins.size === 0) return false;
  const origin = parsed.origin.toLowerCase();
  const hostWithPort = parsed.host.toLowerCase();
  return trustedOrigins.has(origin) || trustedOrigins.has(hostWithPort);
}

export function validateProxyTargetUrl(
  urlStr: string,
  allowPrivate: boolean,
  trustedOrigins?: Set<string>,
): SsrfValidationResult {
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

  if (isTrustedOrigin(parsed, trustedOrigins)) {
    return { allowed: true };
  }

  if (isPrivateOrLoopbackIp(parsed.hostname)) {
    return {
      allowed: false,
      reason: `SSRF guard blocked private/link-local/loopback target "${parsed.hostname}". Enable "Allow Private Upstreams" in Settings if intentional.`,
    };
  }

  return { allowed: true };
}

/**
 * Full SSRF validation including DNS resolution check to defend against domains
 * whose A/AAAA records resolve to private, loopback, or cloud metadata IPs.
 */
export async function validateProxyTargetUrlWithDns(
  urlStr: string,
  allowPrivate: boolean,
  trustedOrigins?: Set<string>,
): Promise<SsrfValidationResult> {
  const syncResult = validateProxyTargetUrl(urlStr, allowPrivate, trustedOrigins);
  if (!syncResult.allowed) {
    return syncResult;
  }
  if (allowPrivate) {
    return { allowed: true };
  }

  const parsed = new URL(urlStr);
  if (isTrustedOrigin(parsed, trustedOrigins)) {
    return { allowed: true };
  }

  const cleanHost = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');

  // Already validated as a public IP literal in sync check
  if (net.isIP(cleanHost) !== 0) {
    return { allowed: true };
  }

  try {
    const records = await dns.lookup(cleanHost, { all: true, verbatim: true });
    for (const rec of records) {
      if (isPrivateOrLoopbackIp(rec.address)) {
        return {
          allowed: false,
          reason: `SSRF guard blocked "${parsed.hostname}" because DNS resolved to private/loopback IP "${rec.address}".`,
        };
      }
    }
  } catch {
    // Unresolvable hostnames fall through to normal upstream fetch 502 error handling
  }

  return { allowed: true };
}

/**
 * Collects exact configured upstream origins (`protocol://host[:port]`) so local defaults
 * like `http://127.0.0.1:11434` only trust that exact origin+port — never bare `127.0.0.1`.
 */
export function collectConfiguredUpstreamHosts(
  upstreams: Record<string, string | undefined>,
): Set<string> {
  const origins = new Set<string>();
  for (const val of Object.values(upstreams)) {
    if (!val) continue;
    try {
      const u = new URL(val);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        origins.add(u.origin.toLowerCase());
      }
    } catch {
      // ignore invalid URL
    }
  }
  return origins;
}

export function isAllowedLocalCorsOrigin(
  originHeader: string | undefined,
  requestHostHeader?: string,
): boolean {
  if (!originHeader) return true;
  let parsed: URL;
  try {
    parsed = new URL(originHeader);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  const hostLower = parsed.host.toLowerCase();
  if (requestHostHeader && hostLower === requestHostHeader.toLowerCase()) {
    return true;
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

export function extractRequestAuthToken(
  req: IncomingMessage,
  urlObj: URL,
  options: AuthTokenOptions = {},
): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  const customHeader = req.headers['x-glassbox-token'];
  if (typeof customHeader === 'string' && customHeader.trim()) {
    return customHeader.trim();
  }
  if (options.allowQueryToken) {
    const queryToken = urlObj.searchParams.get('token');
    if (queryToken && queryToken.trim()) {
      return queryToken.trim();
    }
  }
  return null;
}

export function verifyAuthToken(
  req: IncomingMessage,
  urlObj: URL,
  expectedToken: string | null | undefined,
  options: AuthTokenOptions = {},
): boolean {
  if (!expectedToken) return true;
  const candidate = extractRequestAuthToken(req, urlObj, options);
  if (!candidate) return false;

  const expectedBuf = Buffer.from(expectedToken, 'utf8');
  const candidateBuf = Buffer.from(candidate, 'utf8');
  if (expectedBuf.length !== candidateBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, candidateBuf);
}
