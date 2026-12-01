# Contributing to SM Call & SMS Bridge

Thank you for your interest in improving **SM Call & SMS Bridge**! We welcome bug reports, SIP carrier guides, documentation improvements, and pull requests.

---

## Development Setup

### Prerequisites
- Node.js 22+
- Docker Engine 24+ and Docker Compose v2 (for integration/container testing)
- Bash (for `install.sh` and `scripts/init-env.sh`)

### Local Workflow

```bash
git clone https://github.com/canarybuilds/SM-Call-SMS-Bridge.git
cd SM-Call-SMS-Bridge/bridge
npm install
npm run typecheck
npm test
```

Check shell scripts after any script changes:

```bash
bash -n install.sh scripts/init-env.sh
```

---

## Design & Security Guardrails

Please preserve these core invariants in all contributions:

1. **Zero runtime npm dependencies** in `bridge/` — rely on built-in Node.js 22+ modules (`node:http`, `node:crypto`, etc.) to keep the attack surface and container image tiny.
2. **Never return raw secrets from HTTP endpoints** — `GET /config` and `GET /health` must only return booleans or masked hints, never SIP passwords, LLM keys, or SMS API tokens.
3. **Preserve safety blocks** — emergency number blocking (`000`, `112`, `911`, `999`, `106`), mid-call DTMF digit-length limits, OTP redaction (`SMS_REDACT_OTP`), and `alwaysAsk: true` on `sms_send` must remain fail-closed.
4. **No personal data in commits** — never commit real phone numbers, SIP credentials, private LAN IPs, Tailscale hostnames, or `.env` files. Use RFC 2606 example domains (`.example`) and fictional E.164 numbers (`+14155550100`).

---

## Submitting a Pull Request

1. Fork the repository and create a topic branch (`git checkout -b feat/my-change`).
2. Keep pure logic separated in `*-core.ts` modules with unit tests under `bridge/test/`.
3. Verify `npm run typecheck`, `npm test`, and `bash -n install.sh scripts/init-env.sh` all pass.
4. Open a pull request describing **what** changed, **why**, and **how** you verified it.

---

## Carrier Templates

If you tested a new RFC 3261 SIP trunk or PBX, PRs adding sanitized examples to [docs/sip-carriers.md](docs/sip-carriers.md) are especially welcome!
