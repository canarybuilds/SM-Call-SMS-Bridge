/**
 * Steelmoth Voice Bridge HTTP Control Plane (open_bridge v1 + v2).
 *
 * Endpoints:
 *   GET  /health                     Read-only probe (never dials)
 *   GET  /config                     Read sanitized runtime SIP & voice settings (Bearer auth)
 *   PUT  /config                     Update SIP & voice settings + auto-provision LiveKit SIP trunks (Bearer auth)
 *   POST /dial                       Initiate SIP call via LiveKit SIP + room metadata
 *   POST /hangup                     Terminate active call & post final HMAC-signed webhook
 *   POST /transfer                   Live owner takeover via LiveKit TransferSIPParticipant
 *   POST /dtmf                       Mid-call keypad tones (anti-exfiltration validated)
 *   GET  /calls/:providerCallId      Read-only status/transcript poll for Steelmoth reconciliation
 *   POST /internal/events            Local voice-worker status & transcript callback
 *   POST /internal/inbound           Local voice-worker inbound SIP call handoff to Steelmoth
 */
import crypto from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import {
  BRIDGE_VERSION,
  formatSipDialNumber,
  isLlmReady,
  normalizeE164,
  normalizeTtsProvider,
  sanitizeRuntimeConfig,
  signSteelmothWebhook,
  TRUNK_SCHEMA_VERSION,
  validateDialRequest,
  validateDtmf,
  validateRuntimeConfigPatch,
  verifyBearerToken,
  type CallStatus,
  type RuntimeBridgeSettings,
  type TranscriptLine,
} from './core.js';
import type { RuntimeConfigStore } from './config-store.js';
import type { LiveKitTelephony } from './livekit.js';
import { buildPluginManifest, executeSmsSend, handleMcpJsonRpc } from './mcp.js';
import {
  isSmsConfigured,
  MemorySmsStore,
  parseInboundSmsWebhook,
  verifyTwilioSignature,
  type SmsMessageRecord,
  type SmsStore,
} from './sms-core.js';

export interface BridgeConfig {
  sharedSecret: string;
  internalSecret: string;
  sipAddress: string;
  sipFromNumber: string;
  defaultCountryCode: string;
  steelmothUrl: string;
  sttUrl: string;
  ttsProvider: string;
  llmModel: string;
  livekitConfigured: boolean;
}

interface CallRecord {
  providerCallId: string;
  callId: string;
  roomName: string;
  participantIdentity: string;
  to: string;
  from: string;
  toName: string | null;
  status: CallStatus;
  webhookUrl: string | null;
  startedAt: number;
  endedAt: number | null;
  transcript: TranscriptLine[];
  error: string | null;
  watchdog?: NodeJS.Timeout;
}

const FINAL_STATUSES = new Set<CallStatus>(['completed', 'busy', 'no_answer', 'cancelled', 'failed']);

async function readRawBody(req: IncomingMessage, maxBytes = 256 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += b.length;
    if (total > maxBytes) throw new Error('Request body too large');
    chunks.push(b);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJsonBody(req: IncomingMessage, maxBytes = 256 * 1024): Promise<Record<string, unknown>> {
  const raw = (await readRawBody(req, maxBytes)).trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  const raw = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(raw);
}

export function createBridgeServer(opts: {
  config: BridgeConfig;
  telephony: LiveKitTelephony;
  runtimeSettings?: RuntimeBridgeSettings;
  configStore?: RuntimeConfigStore;
  smsStore?: SmsStore;
  fetchImpl?: typeof fetch;
}): {
  server: http.Server;
  calls: Map<string, CallRecord>;
  smsStore: SmsStore;
  getRuntimeSettings: () => RuntimeBridgeSettings;
  markTrunkSynced: (trunkId: string, schemaVersion: number) => void;
  closeAllTimers: () => void;
} {
  const { config, telephony, configStore } = opts;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const smsStore: SmsStore = opts.smsStore ?? new MemorySmsStore();
  const calls = new Map<string, CallRecord>();
  let runtime: RuntimeBridgeSettings = opts.runtimeSettings
    ? { ...opts.runtimeSettings }
    : {
        sipAddress: config.sipAddress,
        sipAuthUser: '',
        sipAuthPassword: '',
        sipFromNumber: config.sipFromNumber,
        sipTransport: 'udp',
        defaultCountryCode: config.defaultCountryCode || '+1',
        steelmothUrl: config.steelmothUrl,
        llmBaseUrl: 'https://api.openai.com/v1',
        llmApiKey: '',
        llmModel: config.llmModel || 'gpt-4o-mini',
        sttProvider: 'whisper',
        ttsProvider: normalizeTtsProvider(config.ttsProvider, 'kokoro'),
        ttsVoice: 'af_heart',
        fishApiUrl: 'https://api.fish.audio',
        fishApiKey: '',
        fishModel: 's2.1-pro',
        fishReferenceId: '',
        sipTrunkId: '',
        smsProvider: '',
        smsFromNumber: '',
        smsAccountId: '',
        smsApiKey: '',
        smsWebhookUrl: '',
        smsAllowlist: [],
        smsDailyCap: 30,
        smsRedactOtp: true,
      };

  function syncRuntimeToConfig(): void {
    config.sipAddress = runtime.sipAddress;
    config.sipFromNumber = runtime.sipFromNumber;
    config.defaultCountryCode = runtime.defaultCountryCode;
    config.steelmothUrl = runtime.steelmothUrl;
    config.ttsProvider = runtime.ttsProvider;
    config.llmModel = runtime.llmModel;
  }
  syncRuntimeToConfig();

  async function postSignedWebhook(url: string, payload: Record<string, unknown>): Promise<boolean> {
    const rawBody = JSON.stringify(payload);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (config.sharedSecret) {
      const signed = signSteelmothWebhook(config.sharedSecret, rawBody);
      headers['X-Steelmoth-Timestamp'] = signed.timestampHeader;
      headers['X-Steelmoth-Signature'] = signed.signatureHeader;
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetchImpl(url, {
          method: 'POST',
          headers,
          body: rawBody,
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok) return true;
        if (res.status >= 400 && res.status < 500) return false; // non-retryable client error
      } catch { /* retry below */ }
      await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
    }
    return false;
  }

  function clearWatchdog(rec: CallRecord): void {
    if (rec.watchdog) {
      clearTimeout(rec.watchdog);
      rec.watchdog = undefined;
    }
  }

  function durationOf(rec: CallRecord): number {
    const end = rec.endedAt ?? Date.now();
    return Math.max(0, Math.round((end - rec.startedAt) / 1000));
  }

  async function finishCall(rec: CallRecord, status: CallStatus, error?: string | null): Promise<void> {
    if (FINAL_STATUSES.has(rec.status)) return;
    clearWatchdog(rec);
    rec.status = status;
    rec.endedAt = Date.now();
    if (error) rec.error = error;
    await telephony.deleteRoom(rec.roomName).catch(() => {});
    if (rec.webhookUrl) {
      await postSignedWebhook(rec.webhookUrl, {
        providerCallId: rec.providerCallId,
        status: rec.status,
        durationSeconds: durationOf(rec),
        transcript: rec.transcript,
        ...(rec.error ? { error: rec.error } : {}),
      });
    }
  }

  const server = http.createServer(async (req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    const url = new URL(req.url || '/', 'http://bridge.local');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;

    try {
      // 0. Public read-only Steelmoth Plugin Manifest
      if (method === 'GET' && path === '/plugin.json') {
        sendJson(res, 200, buildPluginManifest());
        return;
      }

      // 1. Read-only health check (never dials)
      if (method === 'GET' && path === '/health') {
        if (config.sharedSecret && authHeader && !verifyBearerToken(authHeader, config.sharedSecret)) {
          sendJson(res, 401, { ok: false, error: 'Unauthorized' });
          return;
        }
        const authenticated = !config.sharedSecret || Boolean(authHeader && verifyBearerToken(authHeader, config.sharedSecret));
        const activeCount = [...calls.values()].filter((c) => !FINAL_STATUSES.has(c.status)).length;
        sendJson(res, 200, {
          ok: true,
          service: 'sm-call-sms-bridge',
          legacyService: 'steelmoth-voice-bridge',
          version: BRIDGE_VERSION,
          protocol: 'open_bridge_v2',
          supportsRemoteConfig: true,
          authRequired: Boolean(config.sharedSecret),
          authenticated,
          sipConfigured: Boolean(runtime.sipAddress && runtime.sipFromNumber),
          sipTrunkReady: Boolean(runtime.sipTrunkId),
          smsConfigured: isSmsConfigured(runtime),
          smsProvider: runtime.smsProvider || null,
          mcpReady: true,
          livekitConfigured: config.livekitConfigured,
          llmConfigured: isLlmReady(runtime),
          sttUrl: config.sttUrl,
          ttsProvider: config.ttsProvider,
          llmModel: config.llmModel,
          activeCalls: activeCount,
        });
        return;
      }

      // 1b. Inbound carrier SMS webhooks (Twilio / Telnyx / Generic Webhook)
      if (method === 'POST' && path.startsWith('/sms/webhook/')) {
        const provider = decodeURIComponent(path.slice('/sms/webhook/'.length)).toLowerCase();
        const rawBody = await readRawBody(req);
        const ct = String(req.headers['content-type'] ?? '');
        if (provider === 'twilio' && runtime.smsProvider === 'twilio' && runtime.smsApiKey) {
          const sig = typeof req.headers['x-twilio-signature'] === 'string' ? req.headers['x-twilio-signature'] : undefined;
          const proto = typeof req.headers['x-forwarded-proto'] === 'string' ? req.headers['x-forwarded-proto'] : 'https';
          const hostHdr = String(req.headers.host ?? '');
          const fullUrl = `${proto}://${hostHdr}${req.url || ''}`;
          const params: Record<string, string> = {};
          for (const [k, v] of new URLSearchParams(rawBody)) params[k] = v;
          if (sig && !verifyTwilioSignature(runtime.smsApiKey, fullUrl, params, sig)) {
            sendJson(res, 401, { ok: false, error: 'Invalid Twilio webhook signature' });
            return;
          }
        } else if (provider === 'webhook' && runtime.smsApiKey && !verifyBearerToken(authHeader, runtime.smsApiKey)) {
          sendJson(res, 401, { ok: false, error: 'Unauthorized' });
          return;
        }
        const parsed = parseInboundSmsWebhook(provider, rawBody, ct);
        if (!parsed) {
          sendJson(res, 400, { ok: false, error: 'Could not parse inbound SMS payload' });
          return;
        }
        const rec: SmsMessageRecord = {
          id: `sms_${crypto.randomBytes(6).toString('hex')}`,
          direction: 'inbound',
          provider: (provider === 'twilio' || provider === 'telnyx' || provider === 'webhook') ? provider : (runtime.smsProvider || 'webhook'),
          from: parsed.from,
          to: parsed.to || runtime.smsFromNumber,
          body: parsed.body.slice(0, 1600),
          status: 'received',
          ...(parsed.providerMessageId ? { providerMessageId: parsed.providerMessageId } : {}),
          createdAt: Date.now(),
        };
        smsStore.append(rec);
        sendJson(res, 200, { ok: true, id: rec.id });
        return;
      }

      // 2. Internal worker callbacks (local worker -> bridge-api)
      if (method === 'POST' && path === '/internal/events') {
        if (!verifyBearerToken(authHeader, config.internalSecret || config.sharedSecret)) {
          sendJson(res, 401, { ok: false, error: 'Unauthorized' });
          return;
        }
        const body = await readJsonBody(req);
        const providerCallId = String(body.providerCallId ?? '').trim();
        const rec = calls.get(providerCallId);
        if (!rec) {
          sendJson(res, 404, { ok: false, error: 'Call not found' });
          return;
        }
        const newLines: TranscriptLine[] = [];
        if (Array.isArray(body.transcript)) {
          for (const l of body.transcript as any[]) {
            if (l && typeof l.text === 'string' && l.text.trim()) {
              const line: TranscriptLine = {
                role: l.role === 'agent' || l.role === 'callee' ? l.role : 'system',
                text: l.text.trim().slice(0, 2000),
                at: Number(l.at) || Date.now(),
              };
              rec.transcript.push(line);
              newLines.push(line);
            }
          }
        }
        const nextStatus = typeof body.status === 'string' ? (body.status as CallStatus) : undefined;
        const errText = typeof body.error === 'string' ? body.error.slice(0, 300) : null;
        if (nextStatus && FINAL_STATUSES.has(nextStatus)) {
          await finishCall(rec, nextStatus, errText);
        } else {
          if (nextStatus) rec.status = nextStatus;
          if (rec.webhookUrl && (nextStatus || newLines.length)) {
            await postSignedWebhook(rec.webhookUrl, {
              providerCallId: rec.providerCallId,
              ...(nextStatus ? { status: nextStatus } : {}),
              ...(newLines.length ? { transcript: newLines } : {}),
              durationSeconds: durationOf(rec),
            });
          }
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'POST' && path === '/internal/inbound') {
        if (!verifyBearerToken(authHeader, config.internalSecret || config.sharedSecret)) {
          sendJson(res, 401, { ok: false, error: 'Unauthorized' });
          return;
        }
        if (!config.steelmothUrl) {
          sendJson(res, 503, { ok: false, error: 'STEELMOTH_URL is not configured for inbound SIP handoff.' });
          return;
        }
        const body = await readJsonBody(req);
        const targetUrl = `${config.steelmothUrl.replace(/\/+$/, '')}/api/calls/inbound/open_bridge`;
        const delivered = await postSignedWebhook(targetUrl, {
          providerCallId: String(body.providerCallId ?? `in_${crypto.randomBytes(6).toString('hex')}`),
          from: String(body.from ?? ''),
          to: String(body.to ?? config.sipFromNumber),
          ...(typeof body.dtmfPin === 'string' && body.dtmfPin ? { dtmfPin: body.dtmfPin } : {}),
          ...(typeof body.message === 'string' && body.message ? { message: body.message } : {}),
        });
        sendJson(res, delivered ? 200 : 502, { ok: delivered });
        return;
      }

      // 3. All Steelmoth open_bridge mutating, config & status endpoints require Bearer auth
      if (!verifyBearerToken(authHeader, config.sharedSecret)) {
        sendJson(res, 401, { ok: false, error: 'Unauthorized' });
        return;
      }

      // 3a. Read sanitized runtime SIP & voice settings (never returns raw passwords/keys)
      if (method === 'GET' && path === '/config') {
        sendJson(res, 200, {
          ok: true,
          config: sanitizeRuntimeConfig(runtime),
          sipConfigured: Boolean(runtime.sipAddress && runtime.sipFromNumber),
          sipTrunkReady: Boolean(runtime.sipTrunkId),
          llmConfigured: isLlmReady(runtime),
          livekitConfigured: config.livekitConfigured,
        });
        return;
      }

      // 3b. Update SIP & voice settings from Steelmoth Settings UI and auto-provision LiveKit SIP trunks
      if ((method === 'PUT' || method === 'POST') && path === '/config') {
        const body = await readJsonBody(req);
        const v = validateRuntimeConfigPatch(body, runtime);
        if (!v.ok) {
          sendJson(res, 400, { ok: false, error: v.error });
          return;
        }
        runtime = v.value;
        syncRuntimeToConfig();
        configStore?.save(runtime);

        let sipTrunkProvisioned = false;
        let inboundTrunkId: string | undefined;
        const shouldSyncTrunk =
          Boolean(runtime.sipAddress && runtime.sipFromNumber && config.livekitConfigured && telephony.syncSipTrunks) &&
          (v.sipChanged || (runtime.trunkSchemaVersion ?? 0) < TRUNK_SCHEMA_VERSION || body.forceSyncTrunk === true);

        if (shouldSyncTrunk && telephony.syncSipTrunks) {
          try {
            const synced = await telephony.syncSipTrunks({
              address: runtime.sipAddress,
              authUser: runtime.sipAuthUser,
              authPassword: runtime.sipAuthPassword,
              fromNumber: runtime.sipFromNumber,
              transport: runtime.sipTransport,
              steelmothUrl: runtime.steelmothUrl || undefined,
            });
            runtime.sipTrunkId = synced.outboundTrunkId;
            runtime.trunkSchemaVersion = TRUNK_SCHEMA_VERSION;
            inboundTrunkId = synced.inboundTrunkId;
            sipTrunkProvisioned = true;
            configStore?.save(runtime);
            console.log(`[steelmoth-voice-bridge] synced SIP outbound trunk ${synced.outboundTrunkId} (${runtime.sipAddress})`);
          } catch (err) {
            sendJson(res, 502, {
              ok: false,
              error: `Saved settings on bridge, but LiveKit SIP trunk sync failed: ${err instanceof Error ? err.message : String(err)}`,
              config: sanitizeRuntimeConfig(runtime),
            });
            return;
          }
        }

        sendJson(res, 200, {
          ok: true,
          config: sanitizeRuntimeConfig(runtime),
          sipConfigured: Boolean(runtime.sipAddress && runtime.sipFromNumber),
          sipTrunkId: runtime.sipTrunkId || null,
          ...(inboundTrunkId ? { inboundTrunkId } : {}),
          sipTrunkProvisioned,
          llmConfigured: isLlmReady(runtime),
        });
        return;
      }

      // 3c. Streamable HTTP MCP endpoint (/mcp) for Steelmoth Plugin & Custom Connector integration
      if (path === '/mcp') {
        if (method === 'DELETE') {
          res.writeHead(204);
          res.end();
          return;
        }
        if (method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'Method not allowed' });
          return;
        }
        const body = await readJsonBody(req);
        const existingSid = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : '';
        const out = await handleMcpJsonRpc(body, {
          getRuntime: () => runtime,
          smsStore,
          fetchImpl,
          sessionId: existingSid,
        });
        const hdrs: Record<string, string> = {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        };
        if (out.sessionId) hdrs['Mcp-Session-Id'] = out.sessionId;
        if (out.status === 202 || !out.payload) {
          res.writeHead(202, hdrs);
          res.end();
          return;
        }
        res.writeHead(out.status, hdrs);
        res.end(JSON.stringify(out.payload));
        return;
      }

      // 3d. Direct REST SMS endpoints (Bearer auth)
      if (method === 'GET' && path === '/sms/messages') {
        const limit = Number(url.searchParams.get('limit') || 30);
        const peer = url.searchParams.get('peer') || undefined;
        const dirParam = url.searchParams.get('direction');
        const direction = dirParam === 'inbound' || dirParam === 'outbound' ? dirParam : undefined;
        sendJson(res, 200, {
          ok: true,
          configured: isSmsConfigured(runtime),
          provider: runtime.smsProvider || null,
          fromNumber: runtime.smsFromNumber || null,
          messages: smsStore.list({ limit, peer, direction }),
        });
        return;
      }

      if (method === 'POST' && path === '/sms/send') {
        const body = await readJsonBody(req);
        const sent = await executeSmsSend(body, runtime, smsStore, fetchImpl);
        if (!sent.ok) {
          sendJson(res, 400, { ok: false, error: sent.error });
          return;
        }
        sendJson(res, 200, { ok: true, message: sent.message });
        return;
      }

      if (method === 'POST' && path === '/dial') {
        const body = await readJsonBody(req);
        const v = validateDialRequest(body, {
          fromNumber: config.sipFromNumber,
          defaultCountryCode: config.defaultCountryCode,
        });
        if (!v.ok) {
          sendJson(res, 400, { ok: false, error: v.error });
          return;
        }
        const p = v.value;
        const providerCallId = `sip_${crypto.randomBytes(8).toString('hex')}`;
        const roomName = `call-${providerCallId}`;
        const participantIdentity = `callee-${providerCallId}`;
        const metadata = JSON.stringify({
          direction: 'outbound',
          providerCallId,
          callId: p.callId,
          to: p.to,
          from: p.from,
          toName: p.toName,
          instructions: p.instructions,
          maxMinutes: p.maxMinutes,
          voiceModel: p.voiceModel,
          dtmfSequence: p.dtmfSequence,
        });

        const dialTarget = formatSipDialNumber(
          p.to,
          config.defaultCountryCode,
          runtime.sipDialFormat || 'auto',
          runtime.sipAddress,
          runtime.sipAuthUser,
        );

        await telephony.createRoom(roomName, metadata, 120);
        try {
          await telephony.dialSipParticipant({
            roomName,
            participantIdentity,
            participantName: p.toName || p.to,
            callTo: dialTarget.primary,
            dtmf: p.dtmfSequence,
          });
        } catch (err) {
          await telephony.deleteRoom(roomName).catch(() => {});
          sendJson(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err) });
          return;
        }

        const rec: CallRecord = {
          providerCallId,
          callId: p.callId,
          roomName,
          participantIdentity,
          to: p.to,
          from: p.from,
          toName: p.toName,
          status: 'queued',
          webhookUrl: p.webhookUrl,
          startedAt: Date.now(),
          endedAt: null,
          transcript: [],
          error: null,
        };
        rec.watchdog = setTimeout(() => {
          void finishCall(rec, 'completed', 'Maximum call duration reached');
        }, p.maxMinutes * 60_000 + 15_000);
        calls.set(providerCallId, rec);

        // If the carrier immediately rejects the primary number format (e.g. 404 on E.164 vs national),
        // retry once with the alternate format inside the same room so both domestic & wholesale trunks work.
        if (dialTarget.fallback && dialTarget.fallback !== dialTarget.primary && telephony.listParticipants) {
          const fallbackNum = dialTarget.fallback;
          const retryTimer = setTimeout(async () => {
            if (FINAL_STATUSES.has(rec.status) || rec.status === 'ringing' || rec.status === 'in_progress') return;
            try {
              const parts = await telephony.listParticipants!(roomName);
              const sipStillPresent = parts.some((pt) => pt.identity === rec.participantIdentity);
              if (!sipStillPresent) {
                const altIdentity = `${participantIdentity}-alt`;
                console.log(`[steelmoth-voice-bridge] retrying ${providerCallId} with alternate dial format -> ${fallbackNum}`);
                await telephony.dialSipParticipant({
                  roomName,
                  participantIdentity: altIdentity,
                  participantName: p.toName || p.to,
                  callTo: fallbackNum,
                  dtmf: p.dtmfSequence,
                });
                rec.participantIdentity = altIdentity;
              }
            } catch { /* non-fatal */ }
          }, 1600);
          retryTimer.unref?.();
        }

        console.log(`[steelmoth-voice-bridge] dial ${providerCallId} -> ${dialTarget.primary} (e164=${p.to}, room=${roomName})`);
        sendJson(res, 200, { providerCallId, status: 'queued' });
        return;
      }

      if (method === 'POST' && path === '/hangup') {
        const body = await readJsonBody(req);
        const providerCallId = String(body.providerCallId ?? '').trim();
        const rec = calls.get(providerCallId);
        if (!rec) {
          sendJson(res, 404, { ok: false, error: 'Call not found' });
          return;
        }
        await finishCall(rec, 'cancelled');
        sendJson(res, 200, { ok: true, providerCallId, status: rec.status });
        return;
      }

      if (method === 'POST' && path === '/transfer') {
        const body = await readJsonBody(req);
        const providerCallId = String(body.providerCallId ?? '').trim();
        const rec = calls.get(providerCallId);
        if (!rec || FINAL_STATUSES.has(rec.status)) {
          sendJson(res, 404, { ok: false, error: 'Active call not found' });
          return;
        }
        const toNorm = normalizeE164(body.to, config.defaultCountryCode);
        if (!toNorm.ok) {
          sendJson(res, 400, { ok: false, error: toNorm.error });
          return;
        }
        await telephony.transferSipParticipant(rec.roomName, rec.participantIdentity, toNorm.e164);
        rec.transcript.push({ role: 'system', text: `Transferred call to ${toNorm.e164}.`, at: Date.now() });
        sendJson(res, 200, { ok: true, providerCallId, transferredTo: toNorm.e164 });
        return;
      }

      if (method === 'POST' && path === '/dtmf') {
        const body = await readJsonBody(req);
        const providerCallId = String(body.providerCallId ?? '').trim();
        const rec = calls.get(providerCallId);
        if (!rec || FINAL_STATUSES.has(rec.status)) {
          sendJson(res, 404, { ok: false, error: 'Active call not found' });
          return;
        }
        const dv = validateDtmf(body.digits);
        if (!dv.ok) {
          sendJson(res, 400, { ok: false, error: dv.error });
          return;
        }
        await telephony.sendRoomData(rec.roomName, 'steelmoth.dtmf', {
          providerCallId,
          participantIdentity: rec.participantIdentity,
          digits: dv.digits,
        });
        sendJson(res, 200, { ok: true, providerCallId, digits: dv.digits });
        return;
      }

      if (method === 'GET' && path.startsWith('/calls/')) {
        const id = decodeURIComponent(path.slice('/calls/'.length));
        const rec = calls.get(id);
        if (!rec) {
          sendJson(res, 404, { ok: false, error: 'Call not found' });
          return;
        }
        sendJson(res, 200, {
          providerCallId: rec.providerCallId,
          callId: rec.callId,
          status: rec.status,
          durationSeconds: durationOf(rec),
          transcript: rec.transcript,
          ...(rec.error ? { error: rec.error } : {}),
        });
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  return {
    server,
    calls,
    smsStore,
    getRuntimeSettings: () => ({ ...runtime }),
    markTrunkSynced: (trunkId: string, schemaVersion: number) => {
      runtime.sipTrunkId = trunkId;
      runtime.trunkSchemaVersion = schemaVersion;
      configStore?.save(runtime);
    },
    closeAllTimers: () => {
      for (const rec of calls.values()) clearWatchdog(rec);
    },
  };
}
