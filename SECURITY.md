# Security Policy

## Supported Versions

| Version | Supported |
| --- | --- |
| `1.x` (`glassbox-dev`) | Yes |

## Local-First Threat Model

Glassbox is designed to run locally on your workstation, CI runner, or private VPC. By default it binds exclusively to `127.0.0.1` (including the default `docker-compose.yml` port mapping `127.0.0.1:4318:4318`) so telemetry and Studio controls are never exposed to the public network unless explicitly configured with `--host 0.0.0.0`.

## Built-In Safeguards

- **Header Secret Scrubbing & Payload Redaction (Separated Counters)**:
  - Sensitive headers (`Authorization`, `x-api-key`, Azure OpenAI `api-key`, `x-goog-api-key`, `x-glassbox-token`, `x-auth-token`, `proxy-authorization`, `x-amz-security-token`, `cookie`, `set-cookie`) are automatically masked (e.g., `[REDACTED:HEADER_SECRET]`) before persistence without inflating payload `redactionCount` or triggering false `PII_LEAK` alerts.
  - Payload redaction masks API keys (`sk-...`, `sk-ant-...`, `ghp_...`, `AKIA...`, Google `AIza...`), JWTs, emails, SSNs, and Luhn-valid credit cards across prompts, responses, `tools`, `outputToolCalls`, and OTLP spans before saving to SQLite.
- **Hardened SSRF & DNS Rebinding Protection (`HTTP 403`) + Configurable Webhook Policy**:
  - `validateProxyTargetUrl()` and `validateProxyTargetUrlWithDns()` block loopback, RFC1918 private CIDRs (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), CGNAT (`100.64.0.0/10`), `0.0.0.0/8`, cloud metadata IPs (`169.254.169.254`), link-local/ULA IPv6 (`fe80::/10`, `fc00::/7`), IPv4-mapped IPv6 hex/compat/NAT64 encodings (e.g., `::ffff:7f00:1`), trailing-dot internal FQDNs (`localhost.`, `metadata.google.internal.`), and hostnames resolving via DNS to private IPs.
  - Configured upstream trust matches exact `scheme://host:port` origins on native provider routes only—never on `/proxy/*` or `x-glassbox-upstream`.
  - Proxy fetches use `redirect: 'manual'` (blocking open-redirect SSRF pivots) and re-validate failover `candidateUrl`s.
  - Guardrail alert webhooks (`POST /api/guardrails/test-webhook` and live `dispatchAlertWebhook` calls) enforce SSRF blocking of private/loopback targets by default (`allowPrivateUpstreams: false`), and honor `settings.security.allowPrivateUpstreams` when an operator explicitly enables internal VPC/private-network webhook receivers (still using `redirect: 'manual'`).
- **Strict Localhost / Same-Origin CORS & CSRF Protection (`HTTP 403`)**:
  - API routes never emit wildcard `Access-Control-Allow-Origin: *` for mutating methods; cross-origin `POST`/`PATCH`/`DELETE` requests from non-local origins are rejected with HTTP `403`.
- **Constant-Time Auth Gate (`HTTP 401`)**:
  - Passing `--auth-token <secret>` (or `GLASSBOX_AUTH_TOKEN`) enforces `crypto.timingSafeEqual` Bearer (`Authorization: Bearer <token>` or `x-glassbox-token`) authentication across `/api/*` (except `/api/health`), `POST /v1/traces`, and `/proxy/*`.
  - Query-parameter `?token=` auth is restricted strictly to `/api/stream` (EventSource) and `/api/export`, while the Studio UI performs exports via authenticated `Blob` downloads so tokens never leak into browser links/history.
- **Resource Caps & Fail-Safe Controls**:
  - Request and decompressed `gzip`/`deflate` OTLP bodies and recorded SSE cassette buffers enforce `maxBodyBytes` (default 10 MB, rejecting oversized payloads with HTTP `413`).
  - `strictReplay` mode returns HTTP `404` on cassette misses instead of silently hitting paid live upstream APIs.
  - Bidirectional in-flight breakpoints (request and non-streaming response phases) share a bounded queue (`maxActive = 100`, HTTP `503` when full), clean up immediately on client disconnect (`abortIfPending`), and fail-safe abort with HTTP `408` on timeout rather than forwarding uninspected requests or responses unattended.
  - The SSE event bus caps concurrent clients (`100`) and evicts stalled consumers (`> 2 MB` buffered).
- **Static Server & Container Hardening**:
  - Static file serving normalizes paths and rejects directory traversal outside `dist/web`.
  - The official `Dockerfile` runs as non-root `USER node` on minimal `node:22-alpine` with a built-in `/api/health` `HEALTHCHECK` and zero runtime npm dependencies.

## Reporting a Vulnerability

Please do **not** open public GitHub issues for security vulnerabilities. Report vulnerabilities privately via GitHub Security Advisories at:

https://github.com/Pastalikek65/glassbox/security/advisories/new

Include reproduction steps, affected version, and impact details. We aim to acknowledge reports within 48 hours.
