/**
 * Streamable HTTP MCP 2025-06-18 server + Steelmoth Plugin Manifest for SM Call & SMS Bridge.
 * Zero external dependencies.
 */
import crypto from 'node:crypto';
import { BRIDGE_VERSION, normalizeE164, type RuntimeBridgeSettings } from './core.js';
import {
  buildSmsProviderSendRequest,
  isSmsConfigured,
  redactOtpText,
  validateSmsSendInput,
  type SmsMessageRecord,
  type SmsStore,
} from './sms-core.js';

export const MCP_PROTOCOL_VERSION = '2025-06-18';

export interface McpToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: {
    readOnlyHint: boolean;
    alwaysAsk?: boolean;
    destructiveHint?: boolean;
  };
}

export const SMS_MCP_TOOLS: readonly McpToolDef[] = [
  {
    name: 'sms_status',
    title: 'Check SMS line status',
    description: 'Check whether SMS is configured on SM Call & SMS Bridge, the active phone number, carrier, and remaining daily send quota.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'sms_list_messages',
    title: 'List recent SMS messages',
    description: 'List recent inbound and outbound SMS messages recorded by SM Call & SMS Bridge.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Maximum number of messages to return (1-100, default 20).' },
        direction: { type: 'string', enum: ['inbound', 'outbound'], description: 'Optional filter by message direction.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'sms_read_thread',
    title: 'Read SMS thread with a number',
    description: 'Read the SMS message history with a specific phone number.',
    inputSchema: {
      type: 'object',
      properties: {
        phone: { type: 'string', description: 'Phone number (E.164 or local format) to read the thread for.' },
        limit: { type: 'number', description: 'Maximum messages to return (1-100, default 30).' },
      },
      required: ['phone'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'sms_send',
    title: 'Send an SMS text message',
    description: 'Send an outbound SMS message via the configured carrier on SM Call & SMS Bridge. Always requires human approval.',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Destination phone number (E.164 format, e.g. +14155550199).' },
        body: { type: 'string', description: 'Text message body (1-1600 characters).' },
      },
      required: ['to', 'body'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, alwaysAsk: true, destructiveHint: false },
  },
];

export function buildPluginManifest() {
  return {
    schemaVersion: 1,
    id: 'sm-call-sms-bridge',
    name: 'SM Call & SMS Bridge',
    version: BRIDGE_VERSION,
    description: 'Self-hosted SIP voice calling (LiveKit SIP + Whisper + Kokoro/Fish/ElevenLabs) and BYO-carrier SMS (Twilio, Telnyx, Webhook) for Steelmoth.',
    category: 'telephony',
    license: 'MIT',
    repoUrl: 'https://github.com/canarybuilds/SM-Call-SMS-Bridge',
    capabilities: {
      openBridge: true,
      mcp: '/mcp',
      sms: true,
      calls: true,
    },
    requirements: ['docker'],
    tools: SMS_MCP_TOOLS.map((t) => ({
      name: t.name,
      title: t.title,
      tier: t.annotations.alwaysAsk ? 'always_ask' : t.annotations.readOnlyHint ? 'read' : 'write',
    })),
  };
}

export async function executeSmsSend(
  args: Record<string, unknown>,
  runtime: RuntimeBridgeSettings,
  smsStore: SmsStore,
  fetchImpl: typeof fetch,
): Promise<{ ok: true; message: SmsMessageRecord } | { ok: false; error: string }> {
  const since24h = Date.now() - 24 * 60 * 60 * 1000;
  const sentToday = smsStore.countOutboundSince(since24h);
  const v = validateSmsSendInput(args, runtime, runtime.defaultCountryCode || '+1', sentToday);
  if (!v.ok) return v;

  const req = buildSmsProviderSendRequest(runtime, v);
  let providerMessageId: string | undefined;
  try {
    const res = await fetchImpl(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.body,
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text().catch(() => '');
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* non-json */ }
    if (!res.ok) {
      const detail = json?.message || json?.errors?.[0]?.detail || json?.error || text.slice(0, 200) || `HTTP ${res.status}`;
      const failed: SmsMessageRecord = {
        id: `sms_${crypto.randomBytes(6).toString('hex')}`,
        direction: 'outbound',
        provider: runtime.smsProvider,
        from: v.from,
        to: v.to,
        body: v.body,
        status: 'failed',
        error: String(detail),
        createdAt: Date.now(),
      };
      smsStore.append(failed);
      return { ok: false, error: `Carrier rejected SMS: ${detail}` };
    }
    providerMessageId = String(json?.sid ?? json?.data?.id ?? json?.id ?? '').trim() || undefined;
  } catch (err) {
    return { ok: false, error: `Could not reach SMS carrier: ${err instanceof Error ? err.message : String(err)}` };
  }

  const record: SmsMessageRecord = {
    id: `sms_${crypto.randomBytes(6).toString('hex')}`,
    direction: 'outbound',
    provider: runtime.smsProvider,
    from: v.from,
    to: v.to,
    body: v.body,
    status: 'sent',
    ...(providerMessageId ? { providerMessageId } : {}),
    createdAt: Date.now(),
  };
  smsStore.append(record);
  return { ok: true, message: record };
}

function formatMessageForAgent(m: SmsMessageRecord, redactOtp: boolean) {
  return {
    id: m.id,
    direction: m.direction,
    from: m.from,
    to: m.to,
    body: m.direction === 'inbound' && redactOtp ? redactOtpText(m.body) : m.body,
    status: m.status,
    at: new Date(m.createdAt).toISOString(),
  };
}

export async function handleMcpJsonRpc(
  body: Record<string, unknown>,
  ctx: {
    getRuntime: () => RuntimeBridgeSettings;
    smsStore: SmsStore;
    fetchImpl: typeof fetch;
    sessionId: string;
  },
): Promise<{ status: number; sessionId: string; payload?: Record<string, unknown> }> {
  const id = body.id;
  const method = String(body.method ?? '');
  const params = (body.params && typeof body.params === 'object' ? body.params : {}) as Record<string, unknown>;

  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return { status: 202, sessionId: ctx.sessionId };
  }
  if (method === 'ping') {
    return { status: 200, sessionId: ctx.sessionId, payload: { jsonrpc: '2.0', id, result: {} } };
  }
  if (method === 'initialize') {
    const newSid = ctx.sessionId || `smcs_${crypto.randomBytes(12).toString('hex')}`;
    return {
      status: 200,
      sessionId: newSid,
      payload: {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'SM Call & SMS Bridge', version: BRIDGE_VERSION },
        },
      },
    };
  }
  if (method === 'tools/list') {
    return {
      status: 200,
      sessionId: ctx.sessionId,
      payload: {
        jsonrpc: '2.0',
        id,
        result: { tools: SMS_MCP_TOOLS },
      },
    };
  }
  if (method === 'tools/call') {
    const toolName = String(params.name ?? '');
    const args = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>;
    const runtime = ctx.getRuntime();
    const okText = (obj: unknown) => ({
      status: 200,
      sessionId: ctx.sessionId,
      payload: { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] } },
    });
    const errText = (msg: string) => ({
      status: 200,
      sessionId: ctx.sessionId,
      payload: { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: msg }] } },
    });

    if (toolName === 'sms_status') {
      const sent24h = ctx.smsStore.countOutboundSince(Date.now() - 24 * 60 * 60 * 1000);
      return okText({
        configured: isSmsConfigured(runtime),
        provider: runtime.smsProvider || null,
        fromNumber: runtime.smsFromNumber || null,
        outboundLast24h: sent24h,
        dailyCap: runtime.smsDailyCap,
        allowlistCount: runtime.smsAllowlist.length,
        redactOtp: runtime.smsRedactOtp,
      });
    }
    if (toolName === 'sms_list_messages') {
      const dir = args.direction === 'inbound' || args.direction === 'outbound' ? args.direction : undefined;
      const limit = Number(args.limit) || 20;
      const rows = ctx.smsStore.list({ limit, direction: dir }).map((m) => formatMessageForAgent(m, runtime.smsRedactOtp));
      return okText({ count: rows.length, messages: rows });
    }
    if (toolName === 'sms_read_thread') {
      const norm = normalizeE164(args.phone, runtime.defaultCountryCode || '+1');
      if (!norm.ok) return errText(norm.error);
      const limit = Number(args.limit) || 30;
      const rows = ctx.smsStore.list({ limit, peer: norm.e164 }).map((m) => formatMessageForAgent(m, runtime.smsRedactOtp));
      return okText({ phone: norm.e164, count: rows.length, messages: rows });
    }
    if (toolName === 'sms_send') {
      const sent = await executeSmsSend(args, runtime, ctx.smsStore, ctx.fetchImpl);
      if (!sent.ok) return errText(sent.error);
      return okText({
        ok: true,
        id: sent.message.id,
        to: sent.message.to,
        from: sent.message.from,
        status: sent.message.status,
        ...(sent.message.providerMessageId ? { providerMessageId: sent.message.providerMessageId } : {}),
      });
    }
    return {
      status: 200,
      sessionId: ctx.sessionId,
      payload: { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${toolName}` } },
    };
  }
  return {
    status: 200,
    sessionId: ctx.sessionId,
    payload: { jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported method: ${method}` } },
  };
}
