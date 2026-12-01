# Generic RFC 3261 SIP Carrier Examples

**SM Call & SMS Bridge** is carrier-agnostic. Any SIP trunk that supports standard RFC 3261 registration/auth or IP authentication works by configuring SIP settings in **Steelmoth → Settings → Connections → Calls** (recommended), or by setting six environment variables in `.env` and running `node scripts/setup-sip-trunks.mjs`.

> Keep all credentials in `chmod 600 .env` on the bridge host. Never commit personal numbers or SIP passwords.

## Australia (e.g. Leaptel, Crazytel, MaxoTel, Symbio)

```bash
SIP_ADDRESS=sip.au-carrier.example
SIP_AUTH_USER=your-trunk-username
SIP_AUTH_PASSWORD=your-trunk-password
SIP_FROM_NUMBER=+61890001234
SIP_TRANSPORT=udp
SIP_DEFAULT_COUNTRY_CODE=+61
```

## United States & Canada (e.g. VoIP.ms, Telnyx SIP, Flowroute, Twilio Elastic SIP)

```bash
SIP_ADDRESS=sip.us-carrier.example
SIP_AUTH_USER=your-trunk-username
SIP_AUTH_PASSWORD=your-trunk-password
SIP_FROM_NUMBER=+14155550100
SIP_TRANSPORT=udp
SIP_DEFAULT_COUNTRY_CODE=+1
```

## United Kingdom & Europe (e.g. Sipgate, Andrews & Arnold, VoIPstudio)

```bash
SIP_ADDRESS=sip.eu-carrier.example
SIP_AUTH_USER=your-sip-id
SIP_AUTH_PASSWORD=your-sip-password
SIP_FROM_NUMBER=+442079460000
SIP_TRANSPORT=tls
SIP_DEFAULT_COUNTRY_CODE=+44
```

## Self-Hosted PBX (FreePBX / Asterisk / FusionPBX)

Create a PJSIP extension or trunk on your PBX pointing to this bridge’s LAN/Tailscale IP on port `5060`:

```bash
SIP_ADDRESS=192.168.1.50:5060
SIP_AUTH_USER=steelmoth-trunk
SIP_AUTH_PASSWORD=strong-local-pbx-password
SIP_FROM_NUMBER=+14155550100
SIP_TRANSPORT=udp
SIP_DEFAULT_COUNTRY_CODE=+1
```

## Firewall / NAT Notes

- `livekit` and `livekit-sip` run with `network_mode: host` so SIP signaling (`5060/udp`, `5060/tcp`) and RTP media (`10000-20000/udp`) bind cleanly without Docker NAT port-mapping overhead.
- For outbound-only SIP trunks behind NAT, most carriers work with zero inbound port forwarding (SIP registration/outbound INVITE keeps NAT pinholes open).
- For inbound SIP trunks, allow UDP `5060` (from your carrier’s SIP proxy IPs only) and UDP `10000-20000` (RTP), or connect over a private WireGuard/Tailscale link to your PBX.
