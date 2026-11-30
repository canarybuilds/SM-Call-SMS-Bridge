/**
 * Pure core protocol, cryptography, phone normalization, DTMF guard, and LiveKit HS256 JWT minting.
 * Zero external dependencies, zero I/O — 100% unit-testable.
 */
import crypto from 'node:crypto';
import net from 'node:net';

import {
  normalizeAllowlist,
  normalizeSmsProvider,
  type SmsProviderId,
  type SmsRuntimeSettings,
} from './sms-core.js';

export const BRIDGE_VERSION = '0.4.0';
export const TRUNK_SCHEMA_VERSION = 3;
export const EMERGENCY_NUMBERS = new Set(['000', '112', '911', '999', '106', '111', '110', '119']);
const DTMF_RE = /^[0-9*#wW]{1,24}$/;
const LONG_DIGIT_RUN_RE = /\d{13,}/;
const TRUNK_ZERO_COUNTRY_CODES = new Set([
  '+61', '+44', '+64', '+49', '+33', '+31', '+32', '+41', '+43', '+46', '+47', '+48', '+81', '+82', '+353', '+27', '+91',
]);
const E164_WHOLESALE_CARRIER_RE = /(?:^|\.)(?:telnyx|twilio|plivo|vonage|nexmo|bandwidth|signalwire)\.com$/i;

export type CallStatus = 'queued' | 'ringing' | 'in_progress' | 'completed' | 'busy' | 'no_answer' | 'cancelled' | 'failed';
export type SipTransport = 'udp' | 'tcp' | 'tls' | 'auto';
export type SipDialFormat = 'auto' | 'e164' | 'national' | 'digits';
export type SttProvider = 'whisper' | 'fish' | 'elevenlabs';
export type TtsProvider = 'kokoro' | 'fish' | 'openai' | 'elevenlabs';
export type FishTtsModel = 's2.1-pro' | 's2-pro' | 's1' | 'drama-3';

export interface RuntimeBridgeSettings extends SmsRuntimeSettings {
  sipAddress: string;
  sipAuthUser: string;
  sipAuthPassword: string;
  sipFromNumber: string;
  sipTransport: SipTransport;
  sipDialFormat?: SipDialFormat;
  defaultCountryCode: string;
  steelmothUrl: string;
  llmBaseUrl: string;
  llmApiKey: string;
  llmModel: string;
  sttProvider: SttProvider;
  ttsProvider: TtsProvider;
  ttsVoice: string;
  fishApiUrl: string;
  fishApiKey: string;
  fishModel: FishTtsModel;
  fishReferenceId: string;
  sipTrunkId: string;
  trunkSchemaVersion?: number;
  updatedAt?: number;
}

export interface SanitizedBridgeSettings {
  sipAddress: string;
  sipAuthUser: string;
  sipFromNumber: string;
  sipTransport: SipTransport;
  sipDialFormat?: SipDialFormat;
  defaultCountryCode: string;
  steelmothUrl: string;
  llmBaseUrl: string;
  llmModel: string;
  sttProvider: SttProvider;
  ttsProvider: TtsProvider;
  ttsVoice: string;
  fishApiUrl: string;
  fishModel: FishTtsModel;
  fishReferenceId: string;
  sipTrunkId: string;
  hasSipPassword: boolean;
  sipPasswordLast4: string | null;
  hasLlmApiKey: boolean;
  llmApiKeyLast4: string | null;
  hasFishApiKey: boolean;
  fishApiKeyLast4: string | null;
  smsProvider: SmsProviderId;
  smsFromNumber: string;
  smsAccountId: string;
  smsWebhookUrl: string;
  smsAllowlist: string[];
  smsDailyCap: number;
  smsRedactOtp: boolean;
  hasSmsApiKey: boolean;
  smsApiKeyLast4: string | null;
  updatedAt?: number;
}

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

export function normalizeSipDialFormat(raw: unknown, fallback: SipDialFormat = 'auto'): SipDialFormat {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'auto' || s === 'e164' || s === 'national' || s === 'digits') return s;
  return fallback;
}

/**
 * Format an E.164 destination number for SIP INVITE routing and compute a fallback format.
 * Domestic subscriber SIP lines in trunk-0 countries (e.g. Australia +61 -> 04xxxxxxxx)
 * often reject E.164 with 404 Not Found unless dialed in national format, while wholesale
 * E.164 trunks (Telnyx/Twilio) expect E.164.
 */
export function formatSipDialNumber(
  e164: string,
  defaultCountryCode = '+1',
  format: SipDialFormat = 'auto',
  sipAddress = '',
  authUser = '',
): { primary: string; fallback: string | null } {
  const ccRaw = String(defaultCountryCode || '+1').trim();
  const cc = ccRaw.startsWith('+') ? ccRaw : `+${ccRaw}`;
  let national: string | null = null;
  if (e164.startsWith(cc) && TRUNK_ZERO_COUNTRY_CODES.has(cc)) {
    national = `0${e164.slice(cc.length)}`;
  } else if (cc === '+1' && e164.startsWith('+1') && e164.length === 12) {
    national = e164.slice(1);
  }
  const digits = e164.replace(/^\+/, '');
  const hostOnly = String(sipAddress || '').trim().replace(/^sips?:/i, '').split('/')[0].split(':')[0];

  if (format === 'national' && national) return { primary: national, fallback: e164 };
  if (format === 'digits') return { primary: digits, fallback: e164 };
  if (format === 'e164') return { primary: e164, fallback: national };

  // auto: prefer national format for domestic calls on subscriber-auth trunk-0 carriers
  if (
    national &&
    TRUNK_ZERO_COUNTRY_CODES.has(cc) &&
    authUser.trim() &&
    !E164_WHOLESALE_CARRIER_RE.test(hostOnly)
  ) {
    return { primary: national, fallback: e164 };
  }
  return { primary: e164, fallback: national };
}

function last4(secret: string): string | null {
  const s = secret.trim();
  return s.length >= 4 ? s.slice(-4) : null;
}

export function normalizeSipTransport(raw: unknown, fallback: SipTransport = 'udp'): SipTransport {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'udp' || s === 'tcp' || s === 'tls' || s === 'auto') return s;
  return fallback;
}

export function normalizeSttProvider(raw: unknown, fallback: SttProvider = 'whisper'): SttProvider {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'whisper' || s === 'fish' || s === 'elevenlabs') return s;
  return fallback;
}

export function normalizeTtsProvider(raw: unknown, fallback: TtsProvider = 'kokoro'): TtsProvider {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'kokoro' || s === 'fish' || s === 'openai' || s === 'elevenlabs') return s;
  return fallback;
}

export function normalizeFishModel(raw: unknown, fallback: FishTtsModel = 's2.1-pro'): FishTtsModel {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 's2.1-pro' || s === 's2-pro' || s === 's1' || s === 'drama-3') return s;
  return fallback;
}

export function sanitizeRuntimeConfig(s: RuntimeBridgeSettings): SanitizedBridgeSettings {
  return {
    sipAddress: s.sipAddress,
    sipAuthUser: s.sipAuthUser,
    sipFromNumber: s.sipFromNumber,
    sipTransport: s.sipTransport,
    ...(s.sipDialFormat ? { sipDialFormat: s.sipDialFormat } : {}),
    defaultCountryCode: s.defaultCountryCode,
    steelmothUrl: s.steelmothUrl,
    llmBaseUrl: s.llmBaseUrl,
    llmModel: s.llmModel,
    sttProvider: s.sttProvider || 'whisper',
    ttsProvider: s.ttsProvider,
    ttsVoice: s.ttsVoice,
    fishApiUrl: s.fishApiUrl,
    fishModel: s.fishModel || 's2.1-pro',
    fishReferenceId: s.fishReferenceId,
    sipTrunkId: s.sipTrunkId,
    hasSipPassword: Boolean(s.sipAuthPassword.trim()),
    sipPasswordLast4: last4(s.sipAuthPassword),
    hasLlmApiKey: Boolean(s.llmApiKey.trim()),
    llmApiKeyLast4: last4(s.llmApiKey),
    hasFishApiKey: Boolean(s.fishApiKey.trim()),
    fishApiKeyLast4: last4(s.fishApiKey),
    smsProvider: s.smsProvider || '',
    smsFromNumber: s.smsFromNumber || '',
    smsAccountId: s.smsAccountId || '',
    smsWebhookUrl: s.smsWebhookUrl || '',
    smsAllowlist: Array.isArray(s.smsAllowlist) ? s.smsAllowlist : [],
    smsDailyCap: Number.isFinite(s.smsDailyCap) ? s.smsDailyCap : 30,
    smsRedactOtp: s.smsRedactOtp !== false,
    hasSmsApiKey: Boolean((s.smsApiKey || '').trim()),
    smsApiKeyLast4: last4(s.smsApiKey || ''),
    ...(s.updatedAt ? { updatedAt: s.updatedAt } : {}),
  };
}

function isLocalLlmUrl(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    return isPrivateOrTailscaleHost(u.hostname);
  } catch {
    return false;
  }
}

export function isLlmReady(s: Pick<RuntimeBridgeSettings, 'llmBaseUrl' | 'llmApiKey'>): boolean {
  if (!s.llmBaseUrl.trim()) return false;
  if (s.llmApiKey.trim()) return true;
  return isLocalLlmUrl(s.llmBaseUrl);
}

/**
 * Validate and merge a remote configuration update sent by Steelmoth Settings UI (`PUT /config`).
 * Blank write-only secrets (`sipAuthPassword`, `llmApiKey`, `fishApiKey`) preserve existing saved values.
 */
export function validateRuntimeConfigPatch(
  raw: Record<string, unknown>,
  current: RuntimeBridgeSettings,
): { ok: true; value: RuntimeBridgeSettings; sipChanged: boolean } | { ok: false; error: string } {
  const str = (key: string, fallback: string, maxLen = 256): string => {
    if (!(key in raw) || raw[key] === undefined) return fallback;
    return String(raw[key] ?? '').trim().slice(0, maxLen);
  };

  let defaultCountryCode = str('defaultCountryCode', current.defaultCountryCode || '+1', 8);
  if (defaultCountryCode) {
    if (!defaultCountryCode.startsWith('+')) defaultCountryCode = `+${defaultCountryCode}`;
    if (!/^\+[1-9]\d{0,3}$/.test(defaultCountryCode)) {
      return { ok: false, error: 'Default country code must look like +1, +44, or +61.' };
    }
  } else {
    defaultCountryCode = '+1';
  }

  const sipAddressRaw = str('sipAddress', current.sipAddress, 180).replace(/^sips?:/i, '').replace(/\/+$/, '');
  if (sipAddressRaw && !/^[a-zA-Z0-9._:\-[\]]+$/.test(sipAddressRaw)) {
    return { ok: false, error: 'SIP server address must be a valid hostname or host:port.' };
  }

  const sipAuthUser = str('sipAuthUser', current.sipAuthUser, 128);
  const incomingSipPass = typeof raw.sipAuthPassword === 'string' ? raw.sipAuthPassword.trim().slice(0, 256) : '';
  const sipAuthPassword = raw.clearSipPassword === true ? '' : (incomingSipPass || current.sipAuthPassword);

  const rawFrom = str('sipFromNumber', current.sipFromNumber, 32);
  let sipFromNumber = '';
  if (rawFrom) {
    const n = normalizeE164(rawFrom, defaultCountryCode);
    if (!n.ok) return { ok: false, error: `Invalid Caller ID: ${n.error}` };
    sipFromNumber = n.e164;
  }

  const sipTransport = 'sipTransport' in raw && raw.sipTransport !== undefined
    ? normalizeSipTransport(raw.sipTransport, current.sipTransport || 'udp')
    : (current.sipTransport || 'udp');

  const rawSteelmothUrl = str('steelmothUrl', current.steelmothUrl, 300).replace(/\/+$/, '');
  if (rawSteelmothUrl) {
    const wh = validateWebhookUrl(rawSteelmothUrl);
    if (!wh.ok) return { ok: false, error: `Invalid Steelmoth URL: ${wh.error}` };
  }

  const llmBaseUrl = str('llmBaseUrl', current.llmBaseUrl || 'https://api.openai.com/v1', 300).replace(/\/+$/, '');
  if (llmBaseUrl) {
    try {
      const u = new URL(llmBaseUrl);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        return { ok: false, error: 'Voice LLM Base URL must start with https:// or http://.' };
      }
    } catch {
      return { ok: false, error: 'Voice LLM Base URL must be a valid URL.' };
    }
  }

  const incomingLlmKey = typeof raw.llmApiKey === 'string' ? raw.llmApiKey.trim().slice(0, 256) : '';
  const llmApiKey = raw.clearLlmApiKey === true ? '' : (incomingLlmKey || current.llmApiKey);
  const llmModel = str('llmModel', current.llmModel || 'gpt-4o-mini', 100) || 'gpt-4o-mini';

  const sttProvider = 'sttProvider' in raw && raw.sttProvider !== undefined
    ? normalizeSttProvider(raw.sttProvider, current.sttProvider || 'whisper')
    : (current.sttProvider || 'whisper');

  const ttsProvider = 'ttsProvider' in raw && raw.ttsProvider !== undefined
    ? normalizeTtsProvider(raw.ttsProvider, current.ttsProvider || 'kokoro')
    : (current.ttsProvider || 'kokoro');
  const ttsVoice = str('ttsVoice', current.ttsVoice || 'af_heart', 80) || 'af_heart';

  const fishApiUrl = str('fishApiUrl', current.fishApiUrl || 'https://api.fish.audio', 300);
  if (fishApiUrl) {
    try {
      const u = new URL(fishApiUrl);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        return { ok: false, error: 'Fish Audio API URL must start with https:// or http://.' };
      }
    } catch {
      return { ok: false, error: 'Fish Audio API URL must be a valid URL.' };
    }
  }
  const incomingFishKey = typeof raw.fishApiKey === 'string' ? raw.fishApiKey.trim().slice(0, 256) : '';
  const fishApiKey = raw.clearFishApiKey === true ? '' : (incomingFishKey || current.fishApiKey);
  const fishModel = 'fishModel' in raw && raw.fishModel !== undefined
    ? normalizeFishModel(raw.fishModel, current.fishModel || 's2.1-pro')
    : (current.fishModel || 's2.1-pro');
  const fishReferenceId = str('fishReferenceId', current.fishReferenceId, 128);
  const sipDialFormat = 'sipDialFormat' in raw && raw.sipDialFormat !== undefined
    ? normalizeSipDialFormat(raw.sipDialFormat, current.sipDialFormat || 'auto')
    : (current.sipDialFormat || 'auto');

  const smsProvider = 'smsProvider' in raw && raw.smsProvider !== undefined
    ? normalizeSmsProvider(raw.smsProvider, current.smsProvider || '')
    : (current.smsProvider || '');
  const rawSmsFrom = str('smsFromNumber', current.smsFromNumber || '', 32);
  let smsFromNumber = '';
  if (rawSmsFrom) {
    const n = normalizeE164(rawSmsFrom, defaultCountryCode);
    if (!n.ok) return { ok: false, error: `Invalid SMS From Number: ${n.error}` };
    smsFromNumber = n.e164;
  }
  const smsAccountId = str('smsAccountId', current.smsAccountId || '', 128);
  const incomingSmsKey = typeof raw.smsApiKey === 'string' ? raw.smsApiKey.trim().slice(0, 256) : '';
  const smsApiKey = raw.clearSmsApiKey === true ? '' : (incomingSmsKey || current.smsApiKey || '');
  const smsWebhookUrl = str('smsWebhookUrl', current.smsWebhookUrl || '', 300);
  if (smsWebhookUrl) {
    const wh = validateWebhookUrl(smsWebhookUrl);
    if (!wh.ok) return { ok: false, error: `Invalid SMS Webhook URL: ${wh.error}` };
  }
  const smsAllowlist = 'smsAllowlist' in raw && raw.smsAllowlist !== undefined
    ? normalizeAllowlist(raw.smsAllowlist, defaultCountryCode)
    : (Array.isArray(current.smsAllowlist) ? current.smsAllowlist : []);
  const capRaw = 'smsDailyCap' in raw && raw.smsDailyCap !== undefined ? Number(raw.smsDailyCap) : (current.smsDailyCap ?? 30);
  const smsDailyCap = Number.isFinite(capRaw) ? Math.max(0, Math.min(500, Math.round(capRaw))) : 30;
  const smsRedactOtp = typeof raw.smsRedactOtp === 'boolean' ? raw.smsRedactOtp : (current.smsRedactOtp !== false);

  const sipChanged =
    sipAddressRaw !== current.sipAddress ||
    sipAuthUser !== current.sipAuthUser ||
    sipAuthPassword !== current.sipAuthPassword ||
    sipFromNumber !== current.sipFromNumber ||
    sipTransport !== current.sipTransport ||
    rawSteelmothUrl !== current.steelmothUrl ||
    !current.sipTrunkId;

  const value: RuntimeBridgeSettings = {
    sipAddress: sipAddressRaw,
    sipAuthUser,
    sipAuthPassword,
    sipFromNumber,
    sipTransport,
    sipDialFormat,
    defaultCountryCode,
    steelmothUrl: rawSteelmothUrl,
    llmBaseUrl,
    llmApiKey,
    llmModel,
    sttProvider,
    ttsProvider,
    ttsVoice,
    fishApiUrl,
    fishApiKey,
    fishModel,
    fishReferenceId,
    sipTrunkId: sipChanged ? '' : current.sipTrunkId,
    trunkSchemaVersion: sipChanged ? 0 : current.trunkSchemaVersion,
    smsProvider,
    smsFromNumber,
    smsAccountId,
    smsApiKey,
    smsWebhookUrl,
    smsAllowlist,
    smsDailyCap,
    smsRedactOtp,
    updatedAt: Date.now(),
  };

  return { ok: true, value, sipChanged };
}
