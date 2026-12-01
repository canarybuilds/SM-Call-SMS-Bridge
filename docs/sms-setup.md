# BYO-Carrier SMS Setup Guide

**SM Call & SMS Bridge** exposes SMS sending and reading to Steelmoth agents over **Streamable HTTP MCP (`POST /mcp`)** while keeping all carrier API keys isolated on the bridge host.

## Supported SMS Providers

Leave `SMS_PROVIDER` empty to keep SMS disabled. Set `SMS_PROVIDER` to one of:

| Provider | Required Variables | Inbound Webhook Path |
| --- | --- | --- |
| `twilio` | `SMS_FROM_NUMBER`, `SMS_ACCOUNT_ID` (Account SID), `SMS_API_KEY` (Auth Token) | `POST /sms/webhook/twilio` |
| `telnyx` | `SMS_FROM_NUMBER`, `SMS_API_KEY` (API v2 Key), optional `SMS_ACCOUNT_ID` (Messaging Profile ID) | `POST /sms/webhook/telnyx` |
| `webhook` | `SMS_FROM_NUMBER`, `SMS_WEBHOOK_URL`, optional `SMS_API_KEY` (sent as Bearer header) | `POST /sms/webhook/webhook` |

You can configure these directly from **Steelmoth → Settings → Connections → Calls** (saved to `data/runtime-config.json` with `chmod 600`) or in `.env`.

---

## 1. Twilio Setup

```bash
SMS_PROVIDER=twilio
SMS_FROM_NUMBER=+14155550100
SMS_ACCOUNT_ID=ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
SMS_API_KEY=your-twilio-auth-token
```

To receive inbound SMS:
1. Expose `POST /sms/webhook/twilio` over HTTPS (for example via Tailscale Funnel or a reverse proxy).
2. In the Twilio Console, open your phone number's **Messaging Configuration** and set **"A message comes in"** to `https://<your-bridge-host>/sms/webhook/twilio` (`HTTP POST`).

---

## 2. Telnyx Setup

```bash
SMS_PROVIDER=telnyx
SMS_FROM_NUMBER=+14155550100
SMS_API_KEY=KEYxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
# Optional Messaging Profile ID:
SMS_ACCOUNT_ID=
```

To receive inbound SMS:
1. In the Telnyx Mission Control Portal, open your Messaging Profile.
2. Set the inbound webhook URL to `https://<your-bridge-host>/sms/webhook/telnyx`.

---

## 3. Generic Webhook Setup

Use `SMS_PROVIDER=webhook` to integrate any regional SMS gateway, GSM modem, or internal relay:

```bash
SMS_PROVIDER=webhook
SMS_FROM_NUMBER=+61400111222
SMS_WEBHOOK_URL=https://sms-relay.example/send
SMS_API_KEY=optional-bearer-token
```

Outbound `POST` requests to `SMS_WEBHOOK_URL` send JSON `{ "from": "+...", "to": "+...", "body": "..." }`.

---

## Guardrails & Safety Controls

| Setting | Default | Behavior |
| --- | --- | --- |
| `SMS_REDACT_OTP=1` | Enabled | Masks 4–8 digit OTP / verification codes in inbound messages before agents read them via `sms_list_messages` or `sms_read_thread`. |
| `SMS_DAILY_CAP=30` | `30` | Hard limit on outbound SMS messages per rolling 24-hour window (`0` disables the cap). |
| `SMS_ALLOWLIST=` | *(empty)* | Optional comma-separated E.164 numbers (e.g. `+14155550101,+14155550102`). When set, outbound SMS to any unlisted number is refused. |
| Emergency blocking | Always on | Emergency shortcodes (`000`, `112`, `911`, `999`, `106`) are always rejected. |
| Approval gate | Always on | `sms_send` carries `annotations.alwaysAsk: true` so Steelmoth always prompts the human owner before sending a text. |
