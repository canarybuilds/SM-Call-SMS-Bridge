/**
 * Atomic chmod-600 runtime config persistence shared between `bridge-api` and `voice-worker`.
 * Allows Steelmoth's Settings UI to push SIP & Voice AI settings without editing `.env` manually.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  normalizeFishModel,
  normalizeSipDialFormat,
  normalizeSipTransport,
  normalizeSttProvider,
  normalizeTtsProvider,
  type RuntimeBridgeSettings,
} from './core.js';
import { normalizeAllowlist, normalizeSmsProvider } from './sms-core.js';

export interface RuntimeConfigStore {
  load(): RuntimeBridgeSettings;
  save(next: RuntimeBridgeSettings): void;
}

export function defaultSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): RuntimeBridgeSettings {
  return {
    sipAddress: (env.SIP_ADDRESS || '').trim(),
    sipAuthUser: (env.SIP_AUTH_USER || '').trim(),
    sipAuthPassword: (env.SIP_AUTH_PASSWORD || '').trim(),
    sipFromNumber: (env.SIP_FROM_NUMBER || '').trim(),
    sipTransport: normalizeSipTransport(env.SIP_TRANSPORT, 'udp'),
    sipDialFormat: normalizeSipDialFormat(env.SIP_DIAL_FORMAT, 'auto'),
    defaultCountryCode: (env.SIP_DEFAULT_COUNTRY_CODE || '+1').trim() || '+1',
    steelmothUrl: (env.STEELMOTH_URL || '').trim(),
    llmBaseUrl: (env.LLM_BASE_URL || 'https://api.openai.com/v1').trim(),
    llmApiKey: (env.LLM_API_KEY || '').trim(),
    llmModel: (env.LLM_MODEL || 'gpt-4o-mini').trim() || 'gpt-4o-mini',
    sttProvider: normalizeSttProvider(env.STT_PROVIDER, 'whisper'),
    ttsProvider: normalizeTtsProvider(env.TTS_PROVIDER, 'kokoro'),
    ttsVoice: (env.TTS_VOICE || 'af_heart').trim() || 'af_heart',
    fishApiUrl: (env.FISH_API_URL || 'https://api.fish.audio').trim(),
    fishApiKey: (env.FISH_API_KEY || '').trim(),
    fishModel: normalizeFishModel(env.FISH_MODEL, 's2.1-pro'),
    fishReferenceId: (env.FISH_REFERENCE_ID || '').trim(),
    sipTrunkId: (env.LIVEKIT_SIP_TRUNK_ID || '').trim(),
    smsProvider: normalizeSmsProvider(env.SMS_PROVIDER, ''),
    smsFromNumber: (env.SMS_FROM_NUMBER || '').trim(),
    smsAccountId: (env.SMS_ACCOUNT_ID || '').trim(),
    smsApiKey: (env.SMS_API_KEY || '').trim(),
    smsWebhookUrl: (env.SMS_WEBHOOK_URL || '').trim(),
    smsAllowlist: normalizeAllowlist(env.SMS_ALLOWLIST || '', (env.SIP_DEFAULT_COUNTRY_CODE || '+1').trim() || '+1'),
    smsDailyCap: Number.isFinite(Number(env.SMS_DAILY_CAP)) && env.SMS_DAILY_CAP ? Math.max(0, Math.round(Number(env.SMS_DAILY_CAP))) : 30,
    smsRedactOtp: env.SMS_REDACT_OTP !== '0' && env.SMS_REDACT_OTP !== 'false',
  };
}

export class FileRuntimeConfigStore implements RuntimeConfigStore {
  private readonly filePath: string;
  private readonly env: NodeJS.ProcessEnv;

  constructor(filePath: string, env: NodeJS.ProcessEnv = process.env) {
    this.filePath = filePath;
    this.env = env;
  }

  load(): RuntimeBridgeSettings {
    const base = defaultSettingsFromEnv(this.env);
    if (!this.filePath || !fs.existsSync(this.filePath)) return base;
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<RuntimeBridgeSettings>;
      if (!raw || typeof raw !== 'object') return base;
      const pick = (k: keyof RuntimeBridgeSettings, fallback: string) =>
        typeof raw[k] === 'string' ? (raw[k] as string) : fallback;
      return {
        sipAddress: pick('sipAddress', base.sipAddress),
        sipAuthUser: pick('sipAuthUser', base.sipAuthUser),
        sipAuthPassword: pick('sipAuthPassword', base.sipAuthPassword),
        sipFromNumber: pick('sipFromNumber', base.sipFromNumber),
        sipTransport: normalizeSipTransport(raw.sipTransport, base.sipTransport),
        sipDialFormat: normalizeSipDialFormat(raw.sipDialFormat, base.sipDialFormat || 'auto'),
        defaultCountryCode: pick('defaultCountryCode', base.defaultCountryCode) || '+1',
        steelmothUrl: pick('steelmothUrl', base.steelmothUrl),
        llmBaseUrl: pick('llmBaseUrl', base.llmBaseUrl),
        llmApiKey: pick('llmApiKey', base.llmApiKey),
        llmModel: pick('llmModel', base.llmModel) || 'gpt-4o-mini',
        sttProvider: normalizeSttProvider(raw.sttProvider, base.sttProvider),
        ttsProvider: normalizeTtsProvider(raw.ttsProvider, base.ttsProvider),
        ttsVoice: pick('ttsVoice', base.ttsVoice) || 'af_heart',
        fishApiUrl: pick('fishApiUrl', base.fishApiUrl),
        fishApiKey: pick('fishApiKey', base.fishApiKey),
        fishModel: normalizeFishModel(raw.fishModel, base.fishModel),
        fishReferenceId: pick('fishReferenceId', base.fishReferenceId),
        sipTrunkId: pick('sipTrunkId', base.sipTrunkId),
        smsProvider: normalizeSmsProvider(raw.smsProvider, base.smsProvider),
        smsFromNumber: pick('smsFromNumber', base.smsFromNumber),
        smsAccountId: pick('smsAccountId', base.smsAccountId),
        smsApiKey: pick('smsApiKey', base.smsApiKey),
        smsWebhookUrl: pick('smsWebhookUrl', base.smsWebhookUrl),
        smsAllowlist: Array.isArray(raw.smsAllowlist) ? normalizeAllowlist(raw.smsAllowlist, base.defaultCountryCode) : base.smsAllowlist,
        smsDailyCap: typeof raw.smsDailyCap === 'number' && Number.isFinite(raw.smsDailyCap) ? raw.smsDailyCap : base.smsDailyCap,
        smsRedactOtp: typeof raw.smsRedactOtp === 'boolean' ? raw.smsRedactOtp : base.smsRedactOtp,
        ...(typeof raw.trunkSchemaVersion === 'number' ? { trunkSchemaVersion: raw.trunkSchemaVersion } : {}),
        ...(typeof raw.updatedAt === 'number' ? { updatedAt: raw.updatedAt } : {}),
      };
    } catch {
      return base;
    }
  }

  save(next: RuntimeBridgeSettings): void {
    if (!this.filePath) return;
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch { /* best-effort */ }
    fs.renameSync(tmp, this.filePath);
    try { fs.chmodSync(this.filePath, 0o600); } catch { /* best-effort */ }
  }
}
