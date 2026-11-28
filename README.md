# Steelmoth Voice Bridge (Optional Self-Hosted SIP Sidecar)

Optional, **100% standalone companion repository** for [Steelmoth](https://github.com/canarybuilds/steelmoth) that connects any standard **RFC 3261 SIP trunk** (any carrier, any country) to Steelmoth’s `open_bridge` v1 & v2 calling contract — using a **CPU-only (0 MB VRAM)** voice stack by default.

> **Zero dependency boundary:** Steelmoth itself works out of the box with cloud voice/telephony (Vapi, Telnyx, Twilio, xAI, OpenAI) and never depends on this repo. Install this sidecar only if you want **Bring-Your-Own SIP trunking** or self-hosted CPU STT/TTS.

---

## Default Stack (0 MB VRAM / CPU-Only)

| Service | Role | Default Port | VRAM |
| --- | --- | --- | --- |
| `livekit` + `redis` | Real-time media router (`network_mode: host`) | `7880`, `7881` | 0 MB |
| `livekit-sip` | Worldwide RFC 3261 SIP trunking (UDP/TCP 5060, RTP 10000–20000) | `5060` | 0 MB |
| `whisper-stt` | Local CPU Faster-Whisper `int8` (`/v1/audio/transcriptions`) | `8000` | 0 MB |
| `kokoro-tts` | Local CPU Kokoro ONNX (`/v1/audio/speech`) | `8880` | 0 MB |
| `bridge-api` | Steelmoth `open_bridge` v1 + v2 HTTP API & HMAC webhook signer | `8090` | 0 MB |
| `voice-worker` | LiveKit Agents worker (Silero CPU VAD → STT → swappable LLM → Kokoro / Fish / OpenAI TTS) | internal | 0 MB |

*(Optional CUDA GPU acceleration is available via `docker compose -f docker-compose.yml -f docker-compose.gpu.yml up -d`.)*

---

## Quick Start

1. **Generate secrets and render LiveKit configs (`chmod 600 .env`):**
   ```bash
   ./scripts/init-env.sh
   ```
2. **Edit `.env`** with your SIP trunk credentials (`SIP_ADDRESS`, `SIP_AUTH_USER`, `SIP_AUTH_PASSWORD`, `SIP_FROM_NUMBER`) and your chosen OpenAI-compatible LLM (`LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL` — e.g. Mercury 2, OpenAI, Ollama, or llama.cpp).
3. **Start the CPU-only stack:**
   ```bash
   docker compose up -d --build
   ```
4. **Provision your LiveKit SIP outbound (and optional inbound) trunks from `.env`:**
   ```bash
   node scripts/setup-sip-trunks.mjs
   ```
5. **Connect Steelmoth:**
   - Open Steelmoth → **Settings → Your agents → Calls**.
   - Select **Open-Source Self-Hosted Bridge (BYO SIP)**.
   - Set **Bridge URL** to `http://<this-host-or-tailscale-ip>:8090`.
   - Set **Caller ID** to your `SIP_FROM_NUMBER` (E.164, e.g. `+61890001234` or `+14155550100`).
   - Paste `BRIDGE_SHARED_SECRET` from `.env` into **Shared secret** (stored blindly in Steelmoth’s Vault; your SIP password and LLM API key never leave this host).
   - Click **Test connection** (read-only `GET /health` check; never dials).

Optional: point Steelmoth’s own `.env` at this sidecar’s local CPU speech servers too:
```bash
STT_URL=http://<bridge-host>:8000/v1/audio/transcriptions
STT_MODEL=Systran/faster-whisper-small
TTS_URL=http://<bridge-host>:8880/v1/audio/speech
TTS_MODEL=kokoro
```

---

## Implemented Steelmoth `open_bridge` Wire Contract

### v1 (Pinned — Required)
- `GET /health` — Read-only probe for Steelmoth **Test connection** (optional Bearer auth; never dials).
- `POST /dial` — Bearer-authenticated; accepts `{ callId, to, from, toName, instructions, maxMinutes, webhookUrl, voiceModel?, dtmfSequence? }`, returns `{ providerCallId, status: "queued" }`.
- `POST /hangup` — Bearer-authenticated; accepts `{ providerCallId }`, tears down the LiveKit room/SIP participant.
- **Outbound Webhooks → Steelmoth `webhookUrl`:** Supports `https://` and private LAN/Tailscale `http://`, signed with timestamped HMAC-SHA256 (`X-Steelmoth-Timestamp` + `X-Steelmoth-Signature: sha256=<hex>` over `${ts}.${rawBody}`).

### v2 (Additive Extensions)
- `POST /transfer` — Live owner call takeover via LiveKit SIP `TransferSIPParticipant`.
- `POST /dtmf` — Mid-call DTMF tones (`0-9`, `*`, `#`, `w`; refuses >12 consecutive digits to block card/account exfiltration).
- `GET /calls/:providerCallId` — Read-only status/transcript poll for Steelmoth’s stale-call reconciliation sweeper.
- **Inbound SIP Webhook → `<STEELMOTH_URL>/api/calls/inbound/open_bridge`:** HMAC-signed inbound call handoff supporting Steelmoth’s 6–8 digit 2FA owner DTMF PIN.

---

## Carrier Examples

See [docs/sip-carriers.md](docs/sip-carriers.md) for generic RFC 3261 configuration templates (Australia, US/Canada, UK/EU, and FreePBX/Asterisk).

## Security

- SIP trunk credentials and LLM API keys stay strictly inside this host’s `chmod 600 .env` file.
- Only `BRIDGE_SHARED_SECRET` (minimum 32 characters) is shared with Steelmoth’s Vault.
- Emergency numbers (`000`, `112`, `911`, `999`, `106`) are refused inside the bridge in addition to Steelmoth’s own guardrails.
