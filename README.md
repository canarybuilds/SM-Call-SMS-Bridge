# Steelmoth Voice Bridge (Optional Self-Hosted SIP Sidecar)

Optional, **100% standalone companion repository** for [Steelmoth](https://github.com/canarybuilds/steelmoth) that connects any standard **RFC 3261 SIP trunk** (any carrier, any country) to Steelmoth’s `open_bridge` v1 & v2 calling contract — using a **CPU-only (0 MB VRAM)** voice stack by default.

> **Zero dependency boundary:** Steelmoth itself works out of the box with cloud voice/telephony (Vapi, Telnyx, Twilio, xAI, OpenAI) and never depends on this repo. Install this sidecar only if you want **Bring-Your-Own SIP trunking** or self-hosted CPU STT/TTS.

---

## Default Stack (0 MB VRAM / CPU-Only)

| Service | Role | Default Port | VRAM |
| --- | --- | --- | --- |
| `livekit` + `redis` | Real-time media router (`network_mode: host`) | `7880`, `7881` | 0 MB |
| `livekit-sip` | Worldwide RFC 3261 SIP trunking (UDP/TCP 5060, RTP 10000–20000) | `5060` | 0 MB |
| `whisper-stt` | Local CPU Faster-Whisper `base` `int8` (`/v1/audio/transcriptions`) or optional Fish Audio streaming STT | `8000` | 0 MB |
| `kokoro-tts` | Local CPU Kokoro ONNX (`/v1/audio/speech`) or optional native Fish Audio WebSocket TTS (`s2.1-pro`, `s2-pro`, `s1`, `drama-3`) | `8880` | 0 MB |
| `bridge-api` | Steelmoth `open_bridge` v1 + v2 HTTP API, live UI config & HMAC signer | `8090` | 0 MB |
| `voice-worker` | LiveKit Agents worker (Silero CPU VAD → STT → swappable LLM → Kokoro / Fish / OpenAI TTS) | internal | 0 MB |

*(Optional CUDA GPU acceleration is available via `--gpu` in the installer or `docker compose -f docker-compose.yml -f docker-compose.gpu.yml up -d`.)*

---

## Quick Start (One-Liner Install → Configure in Steelmoth UI)

### 1. Install and start the bridge with one command
On any Linux host with Docker installed:

```bash
curl -fsSL https://raw.githubusercontent.com/canarybuilds/Steelmoth-Voice-Bridge/main/install.sh | bash
```

*(If this repository is private on GitHub, run with `gh` CLI instead:)*
```bash
gh api repos/canarybuilds/Steelmoth-Voice-Bridge/contents/install.sh -H "Accept: application/vnd.github.raw" | bash
```

The installer handles all host setup automatically (generates secrets, renders LiveKit configs, starts Docker, waits for `/health`) and prints your **Bridge URL** and **Shared Secret** at the end. **You do not need to edit `.env` or run trunk scripts manually.**

### 2. Detect and enter your SIP credentials inside Steelmoth
1. Open **Steelmoth → Settings → Your agents → Calls**.
2. Expand **Self-hosted SIP Voice Bridge (optional)** (collapsed by default).
3. Click **Detect Voice Bridge** — Steelmoth detects the running bridge and automatically enables all SIP and voice fields.
4. Paste the **Shared Secret** printed by the installer, enter your **SIP server, SIP username, SIP password, Caller ID, country code, and Voice AI settings**, and click **Save & activate SIP bridge**.
5. Steelmoth pushes your credentials securely over Bearer auth to the bridge, which persists them (`chmod 600`) and automatically provisions your LiveKit SIP trunk.

*(Optional: you can still pass `--yes`, `--gpu`, `--port <port>`, or configure `.env` + `node scripts/setup-sip-trunks.mjs` directly for headless/IaC deployments.)*

---

## Implemented Steelmoth `open_bridge` Wire Contract

### v1 (Pinned — Required)
- `GET /health` — Read-only probe for Steelmoth **Detect Voice Bridge** & **Test connection** (optional Bearer auth; never dials).
- `POST /dial` — Bearer-authenticated; accepts `{ callId, to, from, toName, instructions, maxMinutes, webhookUrl, voiceModel?, dtmfSequence? }`, returns `{ providerCallId, status: "queued" }`.
- `POST /hangup` — Bearer-authenticated; accepts `{ providerCallId }`, tears down the LiveKit room/SIP participant.
- **Outbound Webhooks → Steelmoth `webhookUrl`:** Supports `https://` and private LAN/Tailscale `http://`, signed with timestamped HMAC-SHA256 (`X-Steelmoth-Timestamp` + `X-Steelmoth-Signature: sha256=<hex>` over `${ts}.${rawBody}`).

### v2 (Additive Extensions & Live UI Config)
- `GET /config` — Bearer-authenticated; returns sanitized runtime SIP & voice settings (never returns raw passwords or API keys).
- `PUT /config` — Bearer-authenticated; saves SIP & voice settings atomically (`chmod 600 /data/runtime-config.json`) and automatically creates/updates the LiveKit SIP outbound (and optional inbound) trunks.
- `POST /transfer` — Live owner call takeover via LiveKit SIP `TransferSIPParticipant`.
- `POST /dtmf` — Mid-call DTMF tones (`0-9`, `*`, `#`, `w`; refuses >12 consecutive digits to block card/account exfiltration).
- `GET /calls/:providerCallId` — Read-only status/transcript poll for Steelmoth’s stale-call reconciliation sweeper.
- **Inbound SIP Webhook → `<STEELMOTH_URL>/api/calls/inbound/open_bridge`:** HMAC-signed inbound call handoff supporting Steelmoth’s 6–8 digit 2FA owner DTMF PIN.

---

## Carrier Examples

See [docs/sip-carriers.md](docs/sip-carriers.md) for generic RFC 3261 configuration templates (Australia, US/Canada, UK/EU, and FreePBX/Asterisk).

## Security

- SIP trunk passwords and LLM API keys stay strictly on the bridge host (`chmod 600` inside `data/runtime-config.json` or `.env`) and are never returned by `GET /config` or stored in Steelmoth’s plain database.
- Only `BRIDGE_SHARED_SECRET` (minimum 32 characters) is stored blindly in Steelmoth’s Vault.
- Emergency numbers (`000`, `112`, `911`, `999`, `106`) are refused inside the bridge in addition to Steelmoth’s own guardrails.
