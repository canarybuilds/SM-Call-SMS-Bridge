# SM Call & SMS Bridge

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933.svg)](https://nodejs.org/)
[![Docker](https://img.shields.io/badge/Docker-Compose%20v2-2496ED.svg)](https://docs.docker.com/compose/)
[![MCP](https://img.shields.io/badge/MCP-2025--06--18-6E56CF.svg)](https://modelcontextprotocol.io/)

Standalone companion plugin for **Steelmoth** that adds **Bring-Your-Own RFC 3261 SIP voice calling** (any carrier, any country) and **BYO-carrier SMS** (Twilio, Telnyx, or Generic Webhook) using a **CPU-only (0 MB VRAM)** voice stack by default, a Streamable HTTP MCP server (`/mcp`), and a Steelmoth Runtime Plugin manifest (`/plugin.json`).

> **Zero core coupling:** Steelmoth works out of the box with cloud telephony providers and never depends on this repository. Install **SM Call & SMS Bridge** when you want self-hosted SIP trunking, local CPU speech-to-text / text-to-speech, or agent SMS send/receive with approval gates.

---

## Table of Contents

- [Features](#features)
- [Architecture & Default Stack](#architecture--default-stack)
- [Prerequisites](#prerequisites)
- [Quick Start](#quick-start)
- [Connecting to Steelmoth](#connecting-to-steelmoth)
- [Configuration Reference](#configuration-reference)
- [HTTP Endpoints & MCP Tools](#http-endpoints--mcp-tools)
- [Security Model](#security-model)
- [Guides](#guides)
- [Troubleshooting & Operations](#troubleshooting--operations)
- [Development & Testing](#development--testing)
- [Contributing & License](#contributing--license)

---

## Features

- **Carrier-agnostic SIP voice calling:** Connect any standard RFC 3261 SIP trunk or self-hosted PBX (FreePBX, Asterisk, FusionPBX, VoIP.ms, Telnyx, Twilio Elastic SIP, Australian/UK/EU SIP providers).
- **CPU-only by default (0 MB VRAM):** Runs LiveKit, LiveKit SIP, Faster-Whisper `base` (`int8`), Kokoro ONNX TTS, and Silero VAD entirely on CPU. Optional NVIDIA CUDA acceleration (`--gpu`) and native Fish Audio / OpenAI voice engines are supported.
- **BYO-carrier SMS over MCP:** Exposes `sms_status`, `sms_list_messages`, `sms_read_thread`, and `sms_send` (`alwaysAsk: true`) via Streamable HTTP MCP (`2025-06-18`) with OTP code redaction, optional E.164 recipient allowlists, and a rolling 24-hour send cap.
- **Live UI configuration:** Configure SIP credentials, voice models, and SMS providers directly from Steelmoth Settings without editing files by hand.
- **Defense-in-depth telephony guardrails:** Timestamped HMAC-SHA256 webhooks, emergency-number blocking (`000`, `112`, `911`, `999`, `106`), mid-call DTMF anti-exfiltration limits, and live human call transfer (`POST /transfer`).

---

## Architecture & Default Stack

```text
Steelmoth Server (Vault holds only BRIDGE_SHARED_SECRET)
        │
        │  HTTPS / LAN / Tailscale (Bearer auth + HMAC-SHA256 webhooks)
        ▼
┌──────────────────────────────────────────────────────────────────────┐
│ SM Call & SMS Bridge Host (default port 8090)                        │
│                                                                      │
│  bridge-api (:8090)  ──► /plugin.json, /health, /config              │
│                      ──► /dial, /hangup, /transfer, /dtmf, /calls    │
│                      ──► /mcp (SMS tools), /sms/webhook/:provider    │
│          │                                                           │
│          ▼                                                           │
│  livekit (:7880/7881) + redis (:6379) + livekit-sip (:5060, RTP)     │
│          │                                                           │
│          ▼                                                           │
│  voice-worker ──► whisper-stt (:8000) + kokoro-tts (:8880) + LLM     │
└──────────────────────────────────────────────────────────────────────┘
        │
        ▼
Your SIP Trunk / PBX & Optional SMS Carrier (Twilio / Telnyx / Webhook)
```

| Service | Role | Default Port | VRAM |
| --- | --- | --- | --- |
| `livekit` + `redis` | Real-time media router (`network_mode: host`) | `7880`, `7881`, `6379` | 0 MB |
| `livekit-sip` | RFC 3261 SIP trunking (UDP/TCP `5060`, RTP `10000–20000`) | `5060` | 0 MB |
| `whisper-stt` | Local CPU Faster-Whisper `base` `int8` (or optional Fish Audio STT) | `8000` | 0 MB |
| `kokoro-tts` | Local CPU Kokoro ONNX (or optional Fish Audio / OpenAI TTS) | `8880` | 0 MB |
| `bridge-api` | `open_bridge` v1/v2 API, `/mcp` SMS server, `/plugin.json`, HMAC signer | `8090` | 0 MB |
| `voice-worker` | LiveKit Agents worker (Silero CPU VAD → STT → swappable LLM → TTS) | internal | 0 MB |

---

## Prerequisites

- **OS:** Linux host (Ubuntu/Debian recommended) with **Docker Engine 24+** and **Docker Compose v2**
- **Hardware:** 4+ CPU cores and 4–8 GB free RAM for the CPU-only voice stack (optional NVIDIA GPU + `nvidia-container-toolkit` if passing `--gpu`)
- **Network:** Reachable from your Steelmoth server over localhost, LAN, or Tailscale; outbound UDP/TCP `5060` and UDP `10000–20000` to your SIP carrier

---

## Quick Start

### One-Liner Install (Recommended)

```bash
curl -fsSL https://raw.githubusercontent.com/canarybuilds/SM-Call-SMS-Bridge/main/install.sh | bash
```

Optional installer flags:

| Flag / Env | Description |
| --- | --- |
| `--yes` / `NONINTERACTIVE=1` | Accept defaults without prompting |
| `--gpu` / `USE_GPU=1` | Enable the NVIDIA CUDA GPU Compose overlay (`docker-compose.gpu.yml`) |
| `--dir <path>` | Custom install directory (default: `$HOME/sm-call-sms-bridge`) |
| `--port <port>` | Bridge HTTP port (default: `8090`) |
| `BRIDGE_SHARED_SECRET=<hex>` | Provide your own 32+ character shared secret (auto-generated if omitted) |

The installer generates strong secrets (`chmod 600 .env`), renders LiveKit configs, launches the Docker stack, waits for `/health`, and prints your **Bridge URL** and **Shared Secret**.

### Manual Setup (From Source)

```bash
git clone https://github.com/canarybuilds/SM-Call-SMS-Bridge.git
cd SM-Call-SMS-Bridge
./scripts/init-env.sh
docker compose up -d --build
curl -fsS http://127.0.0.1:8090/health
```

For optional CUDA GPU acceleration:

```bash
docker compose -f docker-compose.yml -f docker-compose.gpu.yml up -d --build
```

---

## Connecting to Steelmoth

1. Open **Steelmoth → Settings → Connections → Plugins**.
2. Select **SM Call & SMS Bridge**.
3. Paste your **Bridge URL** (e.g. `http://127.0.0.1:8090` or your LAN/Tailscale URL) and **Shared Secret**.
4. Click **Detect** to verify `/plugin.json` and `/health`, then click **Install Plugin**.
5. Configure your SIP trunk credentials, voice engine, and optional SMS carrier directly in **Steelmoth → Settings → Connections → Calls**.

---

## Configuration Reference

All settings live in `chmod 600 .env` (bootstrapped via `./scripts/init-env.sh`) or are saved dynamically from Steelmoth UI into `data/runtime-config.json` (`chmod 600`). See [.env.example](.env.example) for the full template.

| Variable | Default | Purpose |
| --- | --- | --- |
| `BRIDGE_PORT` / `BRIDGE_BIND` | `8090` / `0.0.0.0` | HTTP control plane port and bind interface |
| `BRIDGE_SHARED_SECRET` | *(generated)* | Bearer auth secret (minimum 32 chars) and HMAC webhook signing key |
| `STEELMOTH_URL` | *(empty)* | Optional Steelmoth base URL for inbound SIP calls (`/api/calls/inbound/open_bridge`) |
| `SIP_ADDRESS`, `SIP_AUTH_USER`, `SIP_AUTH_PASSWORD` | *(empty)* | RFC 3261 SIP trunk host and credentials |
| `SIP_FROM_NUMBER`, `SIP_TRANSPORT`, `SIP_DEFAULT_COUNTRY_CODE` | `udp`, `+1` | Caller ID (E.164), transport (`udp`/`tcp`/`tls`/`auto`), and local dialing prefix |
| `STT_PROVIDER`, `STT_URL`, `STT_MODEL` | `whisper` | Speech-to-text backend (`whisper` local CPU or `fish`) |
| `TTS_PROVIDER`, `TTS_URL`, `TTS_VOICE` | `kokoro`, `af_heart` | Text-to-speech backend (`kokoro` local CPU, `fish`, or `openai`) |
| `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL` | `https://api.openai.com/v1`, `gpt-4o-mini` | OpenAI-compatible voice agent LLM endpoint (OpenAI, xAI, Mercury, Ollama, etc.) |
| `SMS_PROVIDER` | *(disabled)* | `twilio`, `telnyx`, or `webhook` (leave blank to disable SMS) |
| `SMS_FROM_NUMBER`, `SMS_ACCOUNT_ID`, `SMS_API_KEY`, `SMS_WEBHOOK_URL` | *(empty)* | Carrier SMS credentials and generic webhook destination |
| `SMS_ALLOWLIST`, `SMS_DAILY_CAP`, `SMS_REDACT_OTP` | *(open)*, `30`, `1` | E.164 recipient allowlist, rolling 24h cap, and 4–8 digit OTP masking |

---

## HTTP Endpoints & MCP Tools

### HTTP Control Plane (`open_bridge` v1 + v2)

| Method & Path | Auth | Description |
| --- | --- | --- |
| `GET /plugin.json` | Public | Read-only Steelmoth Runtime Plugin manifest |
| `GET /health` | Optional Bearer | Read-only health probe (never dials) |
| `GET /config` | Bearer | Sanitized runtime SIP, voice, and SMS settings (never returns secrets) |
| `PUT /config` | Bearer | Atomically persists settings (`0600`) and provisions LiveKit SIP trunks |
| `POST /dial` | Bearer | Starts an outbound SIP call via LiveKit SIP |
| `POST /hangup` | Bearer | Ends an active call and emits the final signed webhook |
| `POST /transfer` | Bearer | Transfers a live call to the human owner (`TransferSIPParticipant`) |
| `POST /dtmf` | Bearer | Sends mid-call DTMF tones (`0-9`, `*`, `#`, `w`; rejects >12 consecutive digits) |
| `GET /calls/:providerCallId` | Bearer | Read-only call status/transcript lookup for stale-call reconciliation |
| `POST /mcp` / `DELETE /mcp` | Bearer | Streamable HTTP MCP (`2025-06-18`) endpoint for SMS tools |
| `GET /sms/messages` / `POST /sms/send` | Bearer | Direct SMS inbox read and guarded send endpoints |
| `POST /sms/webhook/:provider` | Carrier / HMAC | Inbound SMS webhook receiver (`twilio`, `telnyx`, or `webhook`) |

### MCP Tools (`/mcp`)

| Tool | Approval Tier | Description |
| --- | --- | --- |
| `sms_status` | Read-only | Reports SMS line status, active phone number, carrier, and remaining daily quota |
| `sms_list_messages` | Read-only | Lists recent inbound and outbound SMS messages (with OTP redaction if enabled) |
| `sms_read_thread` | Read-only | Reads message history for a specific phone number |
| `sms_send` | **Always Ask** (`alwaysAsk: true`) | Sends an outbound SMS via the configured carrier after explicit human approval |

---

## Security Model

- **Secret isolation:** SIP trunk passwords, LLM API keys, and SMS carrier keys stay strictly on the bridge host (`chmod 600`) and are never returned by `GET /config` or stored in Steelmoth's database. Only `BRIDGE_SHARED_SECRET` is stored in Steelmoth's Vault.
- **Signed webhooks:** Outbound call and inbound handoff webhooks carry timestamped HMAC-SHA256 signatures (`X-Steelmoth-Timestamp` and `X-Steelmoth-Signature: sha256=<hex>` over `${ts}.${rawBody}`).
- **Hard telephony guardrails:** Emergency numbers (`000`, `112`, `911`, `999`, `106`) are unconditionally rejected for both calls and SMS. Mid-call DTMF blocks sequences longer than 12 consecutive digits to prevent card/account number exfiltration.
- **SMS safety controls:** `sms_send` is marked `alwaysAsk: true`, enforces a rolling 24-hour cap (`SMS_DAILY_CAP`), supports strict E.164 recipient allowlists (`SMS_ALLOWLIST`), and redacts 4–8 digit verification codes by default (`SMS_REDACT_OTP=1`).

See [SECURITY.md](SECURITY.md) for responsible disclosure and full threat-model notes.

---

## Guides

- **[SIP Carrier Templates & NAT Guide](docs/sip-carriers.md)** — Configuration examples for Australia, US/Canada, UK/EU, and FreePBX/Asterisk, plus firewall/NAT notes.
- **[SMS Setup Guide](docs/sms-setup.md)** — Setting up Twilio, Telnyx, or Generic Webhook SMS, inbound webhooks, OTP redaction, and allowlists.
- **[Architecture & Wire Contract](docs/architecture.md)** — Deep dive on `open_bridge` v1/v2, LiveKit SIP call flow, HMAC signing, and inbound 2FA PIN handoff.

---

## Troubleshooting & Operations

- **Check service health:** `curl -fsS http://127.0.0.1:8090/health`
- **Inspect container logs:** `docker compose logs -f bridge-api voice-worker livekit-sip`
- **Update to the latest release:** `git pull && docker compose up -d --build`
- **Re-sync SIP trunks manually (headless/IaC):** `node scripts/setup-sip-trunks.mjs`
- **Stop and remove containers:** `docker compose down` (keeps `.env` and `data/` intact)

---

## Development & Testing

The HTTP bridge (`bridge/`) uses zero runtime npm dependencies and runs on Node.js 22+:

```bash
cd bridge
npm install
npm run typecheck
npm test
```

---

## Contributing & License

Contributions, carrier templates, and bug reports are welcome — please read [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) before opening a pull request.

Licensed under the [MIT License](LICENSE).
