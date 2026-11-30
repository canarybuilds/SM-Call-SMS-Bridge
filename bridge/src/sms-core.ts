/**
 * Pure SMS core & file-backed message store for SM Call & SMS Bridge.
 * Zero external dependencies — supports Twilio, Telnyx, and Generic Webhook gateways.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeE164, timingSafeEqualStr } from './core.js';

export type SmsProviderId = '' | 'twilio' | 'telnyx' | 'webhook';

export interface SmsRuntimeSettings {
  smsProvider: SmsProviderId;
  smsFromNumber: string;
  smsAccountId: string;   // Twilio Account SID or Telnyx Messaging Profile ID (optional)
  smsApiKey: string;      // Twilio Auth Token, Telnyx API v2 key, or Generic Webhook Bearer token
  smsWebhookUrl: string;  // Only used when smsProvider === 'webhook'
  smsAllowlist: string[]; // Optional list of E.164 recipient numbers; empty = any valid non-emergency E.164
  smsDailyCap: number;    // Max outbound SMS per rolling 24h (0 = unlimited, default 30)
  smsRedactOtp: boolean;  // When true, masks 4-8 digit OTP codes in inbound messages read by agents
}

export interface SmsMessageRecord {
  id: string;
  direction: 'inbound' | 'outbound';
  provider: SmsProviderId;
  from: string;
  to: string;
  body: string;
  status: 'queued' | 'sent' | 'received' | 'failed';
  providerMessageId?: string;
  error?: string;
  createdAt: number;
}

export function normalizeSmsProvider(raw: unknown, fallback: SmsProviderId = ''): SmsProviderId {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === '' || s === 'none' || s === 'off') return '';
  if (s === 'twilio' || s === 'telnyx' || s === 'webhook') return s;
  return fallback;
}

export function normalizeAllowlist(raw: unknown, defaultCountryCode = '+1'): string[] {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[,\n]+/)
      : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const s = String(item ?? '').trim();
    if (!s) continue;
    const norm = normalizeE164(s, defaultCountryCode);
    if (norm.ok && !seen.has(norm.e164)) {
      seen.add(norm.e164);
      out.push(norm.e164);
    }
  }
  return out;
}

export function isSmsConfigured(s: SmsRuntimeSettings): boolean {
  if (!s.smsProvider) return false;
  if (s.smsProvider === 'twilio') {
    return Boolean(s.smsAccountId.trim() && s.smsApiKey.trim() && s.smsFromNumber.trim());
  }
  if (s.smsProvider === 'telnyx') {
    return Boolean(s.smsApiKey.trim() && s.smsFromNumber.trim());
  }
  if (s.smsProvider === 'webhook') {
    return Boolean(s.smsWebhookUrl.trim());
  }
  return false;
}

/** Redact likely OTP / verification codes (4-8 digits near OTP/code/verify keywords) when enabled. */
export function redactOtpText(text: string): string {
  if (!/(code|otp|pin|verif|passcode|token|2fa|login|sign[- ]?in|security)/i.test(text)) {
    return text;
  }
  return text.replace(/\b\d{4,8}\b/g, '[REDACTED_CODE]');
}

export function validateSmsSendInput(
  raw: Record<string, unknown>,
  settings: SmsRuntimeSettings,
  defaultCountryCode: string,
  outboundLast24h: number,
): { ok: true; to: string; from: string; body: string } | { ok: false; error: string } {
  if (!isSmsConfigured(settings)) {
    return { ok: false, error: 'SMS is not configured on SM Call & SMS Bridge yet. Configure Twilio, Telnyx, or a webhook carrier first.' };
  }
  const toNorm = normalizeE164(raw.to, defaultCountryCode);
  if (!toNorm.ok) return toNorm;

  if (settings.smsAllowlist.length > 0 && !settings.smsAllowlist.includes(toNorm.e164)) {
    return { ok: false, error: `Refused: ${toNorm.e164} is not in the configured SMS recipient allowlist.` };
  }

  if (settings.smsDailyCap > 0 && outboundLast24h >= settings.smsDailyCap) {
    return { ok: false, error: `Daily outbound SMS limit reached (${settings.smsDailyCap} messages / 24h).` };
  }

  const body = String(raw.body ?? raw.text ?? raw.message ?? '').trim();
  if (!body) return { ok: false, error: 'Message body is required.' };
  if (body.length > 1600) return { ok: false, error: 'SMS message body cannot exceed 1600 characters.' };

  const fromRaw = String(raw.from ?? settings.smsFromNumber ?? '').trim();
  let from = settings.smsFromNumber;
  if (fromRaw) {
    const fNorm = normalizeE164(fromRaw, defaultCountryCode);
    if (fNorm.ok) from = fNorm.e164;
  }

  return { ok: true, to: toNorm.e164, from, body };
}

export interface BuiltSmsRequest {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: string;
}

export function buildSmsProviderSendRequest(
  settings: SmsRuntimeSettings,
  input: { to: string; from: string; body: string },
): BuiltSmsRequest {
  if (settings.smsProvider === 'twilio') {
    const sid = settings.smsAccountId.trim();
    const auth = Buffer.from(`${sid}:${settings.smsApiKey.trim()}`, 'utf8').toString('base64');
    const form = new URLSearchParams({
      To: input.to,
      From: input.from || settings.smsFromNumber.trim(),
      Body: input.body,
    });
    return {
      url: `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`,
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: form.toString(),
    };
  }
  if (settings.smsProvider === 'telnyx') {
    const payload: Record<string, unknown> = {
      from: input.from || settings.smsFromNumber.trim(),
      to: input.to,
      text: input.body,
      ...(settings.smsAccountId.trim() ? { messaging_profile_id: settings.smsAccountId.trim() } : {}),
    };
    return {
      url: 'https://api.telnyx.com/v2/messages',
      method: 'POST',
      headers: {
        Authorization: `Bearer ${settings.smsApiKey.trim()}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
    };
  }
  return {
    url: settings.smsWebhookUrl.trim(),
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(settings.smsApiKey.trim() ? { Authorization: `Bearer ${settings.smsApiKey.trim()}` } : {}),
    },
    body: JSON.stringify({
      to: input.to,
      from: input.from || settings.smsFromNumber.trim(),
      body: input.body,
    }),
  };
}

/** Verify Twilio's X-Twilio-Signature header (HMAC-SHA1 base64 over full URL + sorted form params). */
export function verifyTwilioSignature(
  authToken: string,
  fullUrl: string,
  params: Record<string, string>,
  signatureHeader: string | undefined,
): boolean {
  if (!authToken || !signatureHeader) return false;
  const keys = Object.keys(params).sort();
  let data = fullUrl;
  for (const k of keys) data += k + params[k];
  const expected = crypto.createHmac('sha1', authToken).update(data, 'utf8').digest('base64');
  return timingSafeEqualStr(expected, signatureHeader.trim());
}

/** Parse an inbound SMS webhook from Twilio (form-urlencoded), Telnyx (JSON), or Generic Webhook (JSON). */
export function parseInboundSmsWebhook(
  provider: string,
  rawBody: string,
  contentType = '',
): { from: string; to: string; body: string; providerMessageId?: string } | null {
  const p = provider.toLowerCase();
  if (p === 'twilio' || contentType.toLowerCase().includes('application/x-www-form-urlencoded')) {
    const params = new URLSearchParams(rawBody);
    const from = (params.get('From') || '').trim();
    const to = (params.get('To') || '').trim();
    const body = (params.get('Body') || '').trim();
    const sid = (params.get('MessageSid') || params.get('SmsSid') || '').trim() || undefined;
    if (!from || !body) return null;
    return { from, to, body, ...(sid ? { providerMessageId: sid } : {}) };
  }
  let j: any;
  try {
    j = JSON.parse(rawBody);
  } catch {
    return null;
  }
  if (!j || typeof j !== 'object') return null;
  if (p === 'telnyx') {
    const payload = j.data?.payload ?? j.payload ?? j;
    const from = String(payload?.from?.phone_number ?? payload?.from ?? '').trim();
    const toList = Array.isArray(payload?.to) ? payload.to : [];
    const to = String(toList[0]?.phone_number ?? payload?.to ?? '').trim();
    const body = String(payload?.text ?? payload?.body ?? '').trim();
    const id = String(payload?.id ?? j.data?.id ?? '').trim() || undefined;
    if (!from || !body) return null;
    return { from, to, body, ...(id ? { providerMessageId: id } : {}) };
  }
  const from = String(j.from ?? j.sender ?? '').trim();
  const to = String(j.to ?? j.recipient ?? '').trim();
  const body = String(j.body ?? j.text ?? j.message ?? '').trim();
  const id = String(j.id ?? j.messageId ?? '').trim() || undefined;
  if (!from || !body) return null;
  return { from, to, body, ...(id ? { providerMessageId: id } : {}) };
}

export interface SmsStore {
  append(msg: SmsMessageRecord): void;
  list(opts?: { limit?: number; direction?: 'inbound' | 'outbound'; peer?: string }): SmsMessageRecord[];
  countOutboundSince(sinceMs: number): number;
}

const MAX_STORED_SMS = 1000;

export class MemorySmsStore implements SmsStore {
  protected messages: SmsMessageRecord[] = [];

  append(msg: SmsMessageRecord): void {
    this.messages.push(msg);
    if (this.messages.length > MAX_STORED_SMS) {
      this.messages = this.messages.slice(-MAX_STORED_SMS);
    }
  }

  list(opts: { limit?: number; direction?: 'inbound' | 'outbound'; peer?: string } = {}): SmsMessageRecord[] {
    const limit = Math.max(1, Math.min(200, Number(opts.limit) || 25));
    let items = this.messages;
    if (opts.direction) items = items.filter((m) => m.direction === opts.direction);
    if (opts.peer) {
      const peer = opts.peer.trim();
      items = items.filter((m) => m.from === peer || m.to === peer);
    }
    return items.slice(-limit).reverse();
  }

  countOutboundSince(sinceMs: number): number {
    return this.messages.filter((m) => m.direction === 'outbound' && m.status !== 'failed' && m.createdAt >= sinceMs).length;
  }
}

export class FileSmsStore extends MemorySmsStore {
  private readonly filePath: string;

  constructor(filePath: string) {
    super();
    this.filePath = filePath;
    this.load();
  }

  private load(): void {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (Array.isArray(raw)) {
        this.messages = raw.slice(-MAX_STORED_SMS);
      }
    } catch {
      this.messages = [];
    }
  }

  override append(msg: SmsMessageRecord): void {
    super.append(msg);
    if (!this.filePath) return;
    try {
      const dir = path.dirname(this.filePath);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify(this.messages, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, this.filePath);
      try { fs.chmodSync(this.filePath, 0o600); } catch { /* best-effort */ }
    } catch { /* non-fatal */ }
  }
}
