#!/usr/bin/env node
/**
 * Generic worldwide RFC 3261 SIP trunk provisioner for LiveKit SIP (zero external deps, Node 22+).
 * Reads SIP_ADDRESS, SIP_AUTH_USER, SIP_AUTH_PASSWORD, SIP_FROM_NUMBER, SIP_TRANSPORT from .env
 * and ensures an outbound SIP trunk (and optional inbound trunk + dispatch rule) exists in LiveKit.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV_PATH = path.join(ROOT, '.env');

function loadEnvFile(p) {
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    let v = trimmed.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(k in process.env)) process.env[k] = v;
  }
}

function mintJwt(apiKey, apiSecret) {
  const now = Math.floor(Date.now() / 1000);
  const b64u = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url');
  const h = b64u({ alg: 'HS256', typ: 'JWT' });
  const p = b64u({ iss: apiKey, nbf: now - 5, exp: now + 300, sip: { admin: true } });
  const s = crypto.createHmac('sha256', apiSecret).update(`${h}.${p}`, 'utf8').digest('base64url');
  return `${h}.${p}.${s}`;
}

async function sipRpc(httpUrl, token, method, body) {
  const res = await fetch(`${httpUrl.replace(/\/+$/, '')}/twirp/livekit.SIP/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} HTTP ${res.status}: ${text}`);
  return text ? JSON.parse(text) : {};
}

const TRANSPORT_ENUM = {
  auto: 'SIP_TRANSPORT_AUTO',
  udp: 'SIP_TRANSPORT_UDP',
  tcp: 'SIP_TRANSPORT_TCP',
  tls: 'SIP_TRANSPORT_TLS',
};

async function main() {
  loadEnvFile(ENV_PATH);
  const httpUrl = process.env.LIVEKIT_HTTP_URL || 'http://127.0.0.1:7880';
  const apiKey = process.env.LIVEKIT_API_KEY || '';
  const apiSecret = process.env.LIVEKIT_API_SECRET || '';
  const address = (process.env.SIP_ADDRESS || '').trim();
  const authUser = (process.env.SIP_AUTH_USER || '').trim();
  const authPass = (process.env.SIP_AUTH_PASSWORD || '').trim();
  const fromNumber = (process.env.SIP_FROM_NUMBER || '').trim();
  const transport = TRANSPORT_ENUM[(process.env.SIP_TRANSPORT || 'udp').trim().toLowerCase()] || 'SIP_TRANSPORT_UDP';

  if (!apiKey || !apiSecret) throw new Error('LIVEKIT_API_KEY and LIVEKIT_API_SECRET must be set in .env.');
  if (!address || !fromNumber) throw new Error('SIP_ADDRESS and SIP_FROM_NUMBER must be set in .env.');

  const token = mintJwt(apiKey, apiSecret);
  const existing = await sipRpc(httpUrl, token, 'ListSIPOutboundTrunk', {});
  const match = (existing.items || []).find((t) => t.name === 'steelmoth-outbound');
  let trunkId = match?.sip_trunk_id || match?.sipTrunkId;

  if (!trunkId) {
    const sipHost = address.replace(/^sips?:/i, '').split('/')[0].split(':')[0].trim();
    const isDomainHost = Boolean(
      sipHost && !/^\d{1,3}(\.\d{1,3}){3}$/.test(sipHost) && !sipHost.startsWith('[') && !sipHost.includes(':'),
    );
    const outboundNumbers = authUser && authUser !== fromNumber ? [authUser, fromNumber] : [fromNumber];
    const created = await sipRpc(httpUrl, token, 'CreateSIPOutboundTrunk', {
      trunk: {
        name: 'steelmoth-outbound',
        address,
        transport,
        numbers: outboundNumbers,
        ...(authUser ? { auth_username: authUser } : {}),
        ...(authPass ? { auth_password: authPass } : {}),
        ...(isDomainHost ? { from_host: sipHost } : {}),
      },
    });
    trunkId = created.sip_trunk_id || created.sipTrunkId;
    console.log(`[sip-setup] created LiveKit SIP outbound trunk: ${trunkId} (${address}, ${fromNumber})`);
  } else {
    console.log(`[sip-setup] existing LiveKit SIP outbound trunk ready: ${trunkId}`);
  }

  // Optional inbound trunk + dispatch rule when STEELMOTH_URL is configured
  if (process.env.STEELMOTH_URL) {
    const inList = await sipRpc(httpUrl, token, 'ListSIPInboundTrunk', {});
    const inMatch = (inList.items || []).find((t) => t.name === 'steelmoth-inbound');
    let inId = inMatch?.sip_trunk_id || inMatch?.sipTrunkId;
    if (!inId) {
      const createdIn = await sipRpc(httpUrl, token, 'CreateSIPInboundTrunk', {
        trunk: {
          name: 'steelmoth-inbound',
          numbers: [fromNumber],
          ...(authUser ? { auth_username: authUser } : {}),
          ...(authPass ? { auth_password: authPass } : {}),
        },
      });
      inId = createdIn.sip_trunk_id || createdIn.sipTrunkId;
      console.log(`[sip-setup] created LiveKit SIP inbound trunk: ${inId}`);
      await sipRpc(httpUrl, token, 'CreateSIPDispatchRule', {
        name: 'steelmoth-inbound-dispatch',
        trunk_ids: [inId],
        rule: { dispatch_rule_individual: { room_prefix: 'inbound-' } },
      });
      console.log('[sip-setup] created inbound SIP dispatch rule (room prefix: inbound-)');
    }
  }

  console.log(`[sip-setup] done. Optionally set LIVEKIT_SIP_TRUNK_ID=${trunkId} in .env.`);
}

main().catch((err) => {
  console.error('[sip-setup]', err instanceof Error ? err.message : err);
  process.exit(1);
});
