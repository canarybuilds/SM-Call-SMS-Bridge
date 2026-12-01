# Security Policy

## Supported Versions

Security fixes are applied to the latest release on the `main` branch.

---

## Reporting a Vulnerability

**Please do not report security vulnerabilities in public GitHub issues.**

Instead, please use GitHub's private **Security Advisories** feature (**Security → Advisories → Report a vulnerability**) on this repository, and include:

- A clear description of the vulnerability and its potential impact
- Steps to reproduce or a minimal proof of concept
- Any suggested remediation or mitigation

We aim to acknowledge reports within 48 hours and provide a remediation timeline once verified.

---

## Security Architecture Highlights

- **Credential boundary:** SIP passwords, LLM keys, and SMS carrier tokens stay strictly on the bridge host (`chmod 600 .env` / `data/runtime-config.json`) and are never exposed by `GET /config`.
- **Authenticated webhooks:** Outbound and inbound call webhooks use timestamped HMAC-SHA256 signatures verified against `BRIDGE_SHARED_SECRET` (minimum 32 characters).
- **Anti-abuse guardrails:** Emergency numbers are blocked unconditionally, DTMF blocks >12 consecutive digits, `sms_send` requires explicit human approval (`alwaysAsk: true`), and 4–8 digit OTP codes are redacted from inbound SMS by default.

---

## Public Issue Hygiene

When opening public bug reports or discussions, always redact:
- `BRIDGE_SHARED_SECRET`, `BRIDGE_INTERNAL_SECRET`, and `LIVEKIT_API_SECRET`
- SIP usernames, passwords, carrier IPs, and real phone numbers
- Private LAN or Tailscale hostnames
