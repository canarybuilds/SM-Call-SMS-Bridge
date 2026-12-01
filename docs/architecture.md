# Architecture & Wire Contract

This document describes how **SM Call & SMS Bridge** coordinates LiveKit SIP, local CPU speech models, and Steelmoth's `open_bridge` v1/v2 protocol.

---

## Component Breakdown

1. **`bridge-api` (Node.js 22 / TypeScript, zero runtime dependencies):**
   - Exposes `open_bridge` v1 + v2 HTTP routes, `/plugin.json`, `/health`, and the Streamable HTTP MCP server (`/mcp`).
   - Persists UI-configured runtime settings atomically to `/data/runtime-config.json` (`0600`) and syncs LiveKit SIP outbound/inbound trunks automatically.
   - Signs all outbound webhooks to Steelmoth using timestamped HMAC-SHA256.
2. **`livekit` + `redis` + `livekit-sip`:**
   - Runs with `network_mode: host` so SIP signaling (`5060/udp`, `5060/tcp`) and RTP audio (`10000–20000/udp`) avoid Docker NAT overhead.
   - Handles RFC 3261 registration, outbound `INVITE`, national-to-E.164 dial fallback, DTMF, and live SIP `REFER` transfers.
3. **`voice-worker` (Python LiveKit Agents):**
   - Joins each LiveKit call room, runs Silero CPU VAD, streams audio to STT (`whisper-stt` or Fish Audio), prompts the configured OpenAI-compatible LLM, and streams speech back via TTS (`kokoro-tts`, Fish Audio, or OpenAI).
   - Emits transcript and call-lifecycle events to `bridge-api` over localhost (`/internal/events`, `/internal/inbound`) using `BRIDGE_INTERNAL_SECRET`.

---

## `open_bridge` Wire Contract

### v1 (Required Baseline)

- **`GET /health`** — Read-only probe returning service identity, version, and configuration readiness. Never places a call.
- **`POST /dial`** — Bearer-authenticated. Accepts `{ callId, to, from, toName, instructions, maxMinutes, webhookUrl, voiceModel?, dtmfSequence? }` and returns `{ providerCallId, status: "queued" }`.
- **`POST /hangup`** — Bearer-authenticated. Accepts `{ providerCallId }` and tears down the LiveKit room and SIP participant.
- **Outbound call webhooks → `webhookUrl`:** Supports `https://` everywhere and `http://` on private LAN/Tailscale/loopback hosts. Every request includes:
  - `X-Steelmoth-Timestamp: <unix-seconds>`
  - `X-Steelmoth-Signature: sha256=<hmac-sha256(BRIDGE_SHARED_SECRET, "${ts}.${rawBody}")>`

### v2 (Live Config, Transfer, DTMF, Inbound)

- **`GET /config` / `PUT /config`** — Bearer-authenticated live configuration from Steelmoth Settings. `GET /config` returns only boolean flags (`hasSipPassword`, `hasLlmApiKey`, etc.) and masked hints — never raw secrets.
- **`POST /transfer`** — Transfers an active SIP call directly to the owner's phone via LiveKit `TransferSIPParticipant`.
- **`POST /dtmf`** — Sends keypad tones (`0-9`, `*`, `#`, `w`) and rejects payloads containing more than 12 consecutive digits.
- **`GET /calls/:providerCallId`** — Allows Steelmoth's stale-call reconciler to verify call completion if a webhook was dropped.
- **Inbound SIP handoff → `<STEELMOTH_URL>/api/calls/inbound/open_bridge`** — HMAC-signed request supporting Steelmoth's 6–8 digit 2FA owner DTMF PIN flow.

---

## CPU-Only vs. GPU Mode

- **Default (`docker-compose.yml`):** Uses Faster-Whisper `base` (`int8`) and Kokoro ONNX on CPU (0 MB VRAM). Suitable for mini PCs, home servers, and cloud VMs without GPUs.
- **Optional GPU (`docker-compose.gpu.yml`):** Adds NVIDIA runtime device reservations for accelerated Whisper/Kokoro inference when an NVIDIA GPU with `nvidia-container-toolkit` is present.
