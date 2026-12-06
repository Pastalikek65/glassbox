# Security Policy

## Supported Versions

| Version | Supported |
| --- | --- |
| `1.x` (`glassbox-dev`) | Yes |

## Local-First Threat Model

Glassbox is designed to run locally on your workstation, CI runner, or private VPC. By default it binds exclusively to `127.0.0.1` so telemetry and Studio controls are never exposed to the public network unless explicitly configured with `--host 0.0.0.0`.

## Built-In Safeguards

- **Header Secret Scrubbing**: `Authorization`, `x-api-key`, `x-goog-api-key`, and `x-glassbox-token` headers are automatically redacted before persistence.
- **Payload Redaction**: API keys (`sk-...`, `sk-ant-...`, `ghp_...`, `AKIA...`), JWTs, emails, SSNs, and Luhn-valid credit cards are masked before saving traces to SQLite.
- **SSRF Protection**: Requests routed via `/proxy/*` or `x-glassbox-upstream` are validated against loopback, RFC1918 private CIDRs, and cloud metadata endpoints (`169.254.169.254`), returning HTTP `403` unless explicitly allowed.
- **Request Body Limits**: Incoming proxy and OTLP payloads enforce `maxBodyBytes` (default 10 MB), rejecting oversized payloads with HTTP `413`.
- **Optional Bearer Auth Gate**: Passing `--auth-token <secret>` (or `GLASSBOX_AUTH_TOKEN`) protects `/api/*` endpoints using constant-time token comparison (`crypto.timingSafeEqual`).
- **Static Server Hardening**: Static file serving normalizes paths and rejects directory traversal outside `dist/web`.

## Reporting a Vulnerability

Please do **not** open public GitHub issues for security vulnerabilities. Report vulnerabilities privately via GitHub Security Advisories at:

https://github.com/Pastalikek65/glassbox/security/advisories/new

Include reproduction steps, affected version, and impact details. We aim to acknowledge reports within 48 hours.
