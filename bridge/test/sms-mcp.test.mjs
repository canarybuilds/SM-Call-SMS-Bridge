import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import { createBridgeServer } from '../dist/server.js';
import {
  buildSmsProviderSendRequest,
  parseInboundSmsWebhook,
  redactOtpText,
  verifyTwilioSignature,
} from '../dist/sms-core.js';

const SECRET = 'b'.repeat(48);

const mockTelephony = {
  createRoom: async () => {},
  deleteRoom: async () => {},
  dialSipParticipant: async () => {},
  transferSipParticipant: async () => {},
  sendRoomData: async () => {},
};

describe('SM Call & SMS Bridge — plugin manifest, SMS engine, and Streamable HTTP MCP', () => {
  it('redacts OTP verification codes while preserving normal messages', () => {
    assert.equal(redactOtpText('Your verification code is 482910. Do not share.'), 'Your verification code is [REDACTED_CODE]. Do not share.');
    assert.equal(redactOtpText('Meeting at 1400 Main Street tomorrow'), 'Meeting at 1400 Main Street tomorrow');
  });

  it('builds Twilio, Telnyx, and Generic Webhook SMS send requests cleanly', () => {
    const tw = buildSmsProviderSendRequest(
      { smsProvider: 'twilio', smsAccountId: 'AC123', smsApiKey: 'tok', smsFromNumber: '+14155550100', smsWebhookUrl: '', smsAllowlist: [], smsDailyCap: 30, smsRedactOtp: true },
      { to: '+14155550199', from: '+14155550100', body: 'Hello from Steelmoth' },
    );
    assert.match(tw.url, /api\.twilio\.com\/2010-04-01\/Accounts\/AC123\/Messages\.json/);
    assert.match(tw.headers.Authorization, /^Basic /);

    const tx = buildSmsProviderSendRequest(
      { smsProvider: 'telnyx', smsAccountId: 'prof_1', smsApiKey: 'KEY_tx', smsFromNumber: '+14155550100', smsWebhookUrl: '', smsAllowlist: [], smsDailyCap: 30, smsRedactOtp: true },
      { to: '+14155550199', from: '+14155550100', body: 'Hello Telnyx' },
    );
    assert.equal(tx.url, 'https://api.telnyx.com/v2/messages');
    assert.equal(tx.headers.Authorization, 'Bearer KEY_tx');
    assert.equal(JSON.parse(tx.body).messaging_profile_id, 'prof_1');
  });

  it('verifies Twilio webhook signatures and parses Twilio/Telnyx inbound SMS', () => {
    const url = 'https://bridge.example.com/sms/webhook/twilio';
    const params = { From: '+14155550199', To: '+14155550100', Body: 'Your login code is 991234', MessageSid: 'SM99' };
    const sorted = Object.keys(params).sort().map((k) => k + params[k]).join('');
    const sig = crypto.createHmac('sha1', 'auth_secret').update(url + sorted).digest('base64');
    assert.equal(verifyTwilioSignature('auth_secret', url, params, sig), true);
    assert.equal(verifyTwilioSignature('auth_secret', url, params, 'invalid'), false);

    const parsedTw = parseInboundSmsWebhook('twilio', new URLSearchParams(params).toString(), 'application/x-www-form-urlencoded');
    assert.equal(parsedTw?.from, '+14155550199');
    assert.equal(parsedTw?.providerMessageId, 'SM99');

    const parsedTx = parseInboundSmsWebhook('telnyx', JSON.stringify({
      data: { payload: { id: 'msg_7', from: { phone_number: '+61412345678' }, to: [{ phone_number: '+61400000001' }], text: 'Confirmed!' } },
    }));
    assert.equal(parsedTx?.from, '+61412345678');
    assert.equal(parsedTx?.body, 'Confirmed!');
  });

  it('serves /plugin.json, /health (sm-call-sms-bridge + legacyService), inbound SMS, and Streamable HTTP /mcp', async () => {
    const sentToCarrier = [];
    const { server } = createBridgeServer({
      config: {
        sharedSecret: SECRET,
        internalSecret: SECRET,
        sipAddress: '',
        sipFromNumber: '+14155550100',
        defaultCountryCode: '+1',
        steelmothUrl: '',
        sttUrl: 'http://127.0.0.1:8000',
        ttsProvider: 'kokoro',
        llmModel: 'gpt-4o-mini',
        livekitConfigured: false,
      },
      telephony: mockTelephony,
      fetchImpl: async (url, init) => {
        sentToCarrier.push({ url: String(url), body: String(init?.body || '') });
        return new Response(JSON.stringify({ data: { id: 'tx_msg_1' } }), { status: 200 });
      },
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const auth = { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' };

    try {
      // 1. Plugin manifest
      const manifest = await (await fetch(`${base}/plugin.json`)).json();
      assert.equal(manifest.id, 'sm-call-sms-bridge');
      assert.equal(manifest.capabilities.mcp, '/mcp');
      assert.equal(manifest.capabilities.sms, true);

      // 2. Health includes new + legacy service identity
      const health = await (await fetch(`${base}/health`, { headers: { Authorization: `Bearer ${SECRET}` } })).json();
      assert.equal(health.service, 'sm-call-sms-bridge');
      assert.equal(health.legacyService, 'steelmoth-voice-bridge');
      assert.equal(health.mcpReady, true);

      // 3. Configure Telnyx SMS via PUT /config
      const cfgRes = await (await fetch(`${base}/config`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({
          smsProvider: 'telnyx',
          smsFromNumber: '+14155550100',
          smsApiKey: 'KEY_telnyx_secret_9999',
          smsDailyCap: 2,
          smsRedactOtp: true,
        }),
      })).json();
      assert.equal(cfgRes.ok, true);
      assert.equal(cfgRes.config.smsProvider, 'telnyx');
      assert.equal(cfgRes.config.hasSmsApiKey, true);
      assert.equal(cfgRes.config.smsApiKeyLast4, '9999');

      // 4. Receive inbound SMS containing OTP
      const inRes = await (await fetch(`${base}/sms/webhook/telnyx`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: { payload: { id: 'in_1', from: { phone_number: '+14155550188' }, to: [{ phone_number: '+14155550100' }], text: 'Your login code is 774422' } } }),
      })).json();
      assert.equal(inRes.ok, true);

      // 5. MCP initialize + tools/list + tools/call (sms_list_messages redacts OTP; sms_send has alwaysAsk=true)
      const initRes = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
      });
      const sid = initRes.headers.get('mcp-session-id');
      assert.ok(sid);

      const listRes = await (await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { ...auth, 'Mcp-Session-Id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      })).json();
      const sendTool = listRes.result.tools.find((t) => t.name === 'sms_send');
      assert.equal(sendTool.annotations.alwaysAsk, true);

      const msgsRes = await (await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { ...auth, 'Mcp-Session-Id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'sms_list_messages', arguments: { limit: 10 } } }),
      })).json();
      const parsedMsgs = JSON.parse(msgsRes.result.content[0].text);
      assert.equal(parsedMsgs.messages[0].body, 'Your login code is [REDACTED_CODE]');

      const sendRes = await (await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { ...auth, 'Mcp-Session-Id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'sms_send', arguments: { to: '+14155550199', body: 'On my way!' } } }),
      })).json();
      const sendOut = JSON.parse(sendRes.result.content[0].text);
      assert.equal(sendOut.ok, true);
      assert.equal(sentToCarrier.length, 1);
    } finally {
      server.close();
    }
  });
});
