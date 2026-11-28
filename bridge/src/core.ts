/**
 * Pure core protocol, cryptography, phone normalization, DTMF guard, and LiveKit HS256 JWT minting.
 * Zero external dependencies, zero I/O — 100% unit-testable.
 */
import crypto from 'node:crypto';
import net from 'node:net';

export const BRIDGE_VERSION = '0.1.0';
export const EMERGENCY_NUMBERS = new Set(['000', '112', '911', '999', '106', '111', '110', '119']);
const DTMF_RE = /^[0-9*#wW]{1,24}$/;
const LONG_DIGIT_RUN_RE = /\d{13,}/;

export type CallStatus = 'queued' | 'ringing' | 'in_progress' | 'completed' | 'busy' | 'no_answer' | 'cancelled' | 'failed';

export interface TranscriptLine {
  role: 'agent' | 'callee' | 'system';
  text: string;
  at: number;
}

export interface DialPayload {
  callId: string;
  to: string;
  from: string;
  toName: string | null;
  instructions: string;
  maxMinutes: number;
  webhookUrl: string | null;
  voiceModel: string | null;
  dtmfSequence: string | null;
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

/** Verify Authorization: Bearer <secret> header using constant-time comparison. */
export function verifyBearerToken(authHeader: string | undefined, expectedSecret: string): boolean {
  if (!expectedSecret) return true;
  if (!authHeader) return false;
  const m = authHeader.trim().match(/^Bearer\s+(.+)$/i);
  if (!m) return false;
  return timingSafeEqualStr(m[1].trim(), expectedSecret);
}

/**
 * Timestamped HMAC-SHA256 webhook signature matching Steelmoth's `verifyBridgeWebhookTimestamped`:
 *   X-Steelmoth-Timestamp: <unixSec>
 *   X-Steelmoth-Signature: sha256=<HMAC_SHA256(secret, `${unixSec}.${rawBody}`)>
 */
export function signSteelmothWebhook(
  secret: string,
  rawBody: string,
  timestampSec = Math.floor(Date.now() / 1000),
): { signatureHeader: string; timestampHeader: string } {
  const ts = String(timestampSec);
  const hex = crypto.createHmac('sha256', secret).update(`${ts}.${rawBody}`, 'utf8').digest('hex');
  return {
    timestampHeader: ts,
    signatureHeader: `sha256=${hex}`,
  };
}

/** Normalize a phone number to E.164 using optional SIP_DEFAULT_COUNTRY_CODE (e.g. "+61" or "+1"). */
export function normalizeE164(raw: unknown, defaultCountryCode = '+1'): { ok: true; e164: string } | { ok: false; error: string } {
  const s = String(raw ?? '').trim().replace(/[\s().-]+/g, '');
  if (!s) return { ok: false, error: 'Phone number is required.' };
  const digitsOnly = s.replace(/^\+/, '');
  if (EMERGENCY_NUMBERS.has(digitsOnly)) {
    return { ok: false, error: `Refused: emergency number (${digitsOnly}) cannot be dialed by the bridge.` };
  }
  let e164 = s;
  if (!e164.startsWith('+')) {
    const cc = String(defaultCountryCode || '+1').trim();
    const ccClean = cc.startsWith('+') ? cc : `+${cc}`;
    if (e164.startsWith('00') && e164.length > 6) {
      e164 = `+${e164.slice(2)}`;
    } else if (e164.startsWith('0') && e164.length >= 8) {
      e164 = `${ccClean}${e164.slice(1)}`;
    } else {
      e164 = `${ccClean}${e164}`;
    }
  }
  if (!/^\+[1-9]\d{6,14}$/.test(e164)) {
    return { ok: false, error: `Invalid E.164 phone number "${String(raw ?? '')}".` };
  }
  return { ok: true, e164 };
}

/** Validate DTMF digits (1-24 chars of 0-9, *, #, w; blocks >=13 consecutive digits). */
export function validateDtmf(raw: unknown): { ok: true; digits: string } | { ok: false; error: string } {
  const digits = String(raw ?? '').trim();
  if (!digits || !DTMF_RE.test(digits)) {
    return { ok: false, error: 'DTMF digits must be 1-24 characters using only 0-9, *, #, or w.' };
  }
  if (LONG_DIGIT_RUN_RE.test(digits)) {
    return { ok: false, error: 'Refused: more than 12 consecutive digits is blocked.' };
  }
  return { ok: true, digits };
}

/** Check whether an IPv4/IPv6 hostname is loopback, RFC1918 private LAN, or Tailscale CGNAT (100.64.0.0/10). */
export function isPrivateOrTailscaleHost(rawHost: string): boolean {
  const h = rawHost.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1' || h.endsWith('.local') || h.endsWith('.ts.net') || h.endsWith('.internal')) return true;
  if (net.isIPv4(h)) {
    const [a, b] = h.split('.').map(Number);
    if (a === 127 || a === 10) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale CGNAT 100.64.0.0/10
  }
  return false;
}

/** Validate Steelmoth webhook URL: allows https:// anywhere, or http:// on private LAN / Tailscale / loopback. */
export function validateWebhookUrl(raw: unknown): { ok: true; url: string | null } | { ok: false; error: string } {
  const s = String(raw ?? '').trim();
  if (!s) return { ok: true, url: null };
  let u: URL;
  try { u = new URL(s); } catch { return { ok: false, error: 'Invalid webhookUrl.' }; }
  if (u.protocol === 'https:') return { ok: true, url: u.toString() };
  if (u.protocol === 'http:' && isPrivateOrTailscaleHost(u.hostname)) return { ok: true, url: u.toString() };
  return { ok: false, error: 'webhookUrl must use https:// (or http:// over loopback/LAN/Tailscale).' };
}

export function validateDialRequest(
  raw: Record<string, unknown>,
  defaults: { fromNumber: string; defaultCountryCode: string },
): { ok: true; value: DialPayload } | { ok: false; error: string } {
  const callId = String(raw.callId ?? '').trim().slice(0, 120);
  if (!callId) return { ok: false, error: 'callId is required.' };
  const toNorm = normalizeE164(raw.to, defaults.defaultCountryCode);
  if (!toNorm.ok) return toNorm;
  const fromNorm = normalizeE164(raw.from || defaults.fromNumber, defaults.defaultCountryCode);
  if (!fromNorm.ok) return { ok: false, error: `Invalid caller ID: ${fromNorm.error}` };
  const instructions = String(raw.instructions ?? '').trim().slice(0, 8000);
  if (!instructions) return { ok: false, error: 'instructions are required.' };
  const wh = validateWebhookUrl(raw.webhookUrl);
  if (!wh.ok) return wh;
  let dtmfSequence: string | null = null;
  if (raw.dtmfSequence != null && String(raw.dtmfSequence).trim() !== '') {
    const dv = validateDtmf(raw.dtmfSequence);
    if (!dv.ok) return dv;
    dtmfSequence = dv.digits;
  }
  const maxMinRaw = Number(raw.maxMinutes ?? 5);
  const maxMinutes = Number.isFinite(maxMinRaw) ? Math.max(1, Math.min(30, Math.round(maxMinRaw))) : 5;
  const toName = typeof raw.toName === 'string' && raw.toName.trim() ? raw.toName.trim().slice(0, 120) : null;
  const voiceModel = typeof raw.voiceModel === 'string' && raw.voiceModel.trim() ? raw.voiceModel.trim().slice(0, 100) : null;
  return {
    ok: true,
    value: {
      callId,
      to: toNorm.e164,
      from: fromNorm.e164,
      toName,
      instructions,
      maxMinutes,
      webhookUrl: wh.url,
      voiceModel,
      dtmfSequence,
    },
  };
}

/** Mint a standard LiveKit HS256 Access Token JWT for Twirp RoomService / SIP RPC calls (zero external deps). */
export function mintLiveKitJwt(
  apiKey: string,
  apiSecret: string,
  grants: { video?: Record<string, unknown>; sip?: Record<string, unknown> },
  ttlSeconds = 300,
  nowSec = Math.floor(Date.now() / 1000),
): string {
  const b64u = (obj: unknown) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  const header = b64u({ alg: 'HS256', typ: 'JWT' });
  const payload = b64u({
    iss: apiKey,
    nbf: nowSec - 5,
    exp: nowSec + ttlSeconds,
    ...grants,
  });
  const sig = crypto.createHmac('sha256', apiSecret).update(`${header}.${payload}`, 'utf8').digest('base64url');
  return `${header}.${payload}.${sig}`;
}

export function buildSipTransferUri(toE164: string, sipAddress: string): string {
  const host = String(sipAddress || '').trim().replace(/^sips?:/i, '').split('/')[0];
  return host ? `sip:${toE164}@${host}` : `tel:${toE164}`;
}
