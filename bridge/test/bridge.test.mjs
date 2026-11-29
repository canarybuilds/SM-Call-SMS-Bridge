import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildSipTransferUri,
  formatSipDialNumber,
  mintLiveKitJwt,
  normalizeE164,
  signSteelmothWebhook,
  validateDtmf,
  validateRuntimeConfigPatch,
  validateWebhookUrl,
  verifyBearerToken,
} from '../dist/core.js';
import { FileRuntimeConfigStore } from '../dist/config-store.js';
import { LiveKitTwirpClient } from '../dist/livekit.js';
import { createBridgeServer } from '../dist/server.js';

const TEST_SECRET = 'a'.repeat(48);

describe('steelmoth-voice-bridge core protocol & safety', () => {
  it('normalizes worldwide phone numbers to E.164 and refuses emergency numbers', () => {
    assert.deepEqual(normalizeE164('0412 345 678', '+61'), { ok: true, e164: '+61412345678' });
    assert.deepEqual(normalizeE164('(415) 555-0199', '+1'), { ok: true, e164: '+14155550199' });
    assert.deepEqual(normalizeE164('00442079460958', '+61'), { ok: true, e164: '+442079460958' });
    assert.deepEqual(normalizeE164('+81-3-5555-0100', '+1'), { ok: true, e164: '+81355550100' });

    for (const emergency of ['000', '112', '911', '999', '106', '+911']) {
      const res = normalizeE164(emergency, '+61');
      assert.equal(res.ok, false, `expected ${emergency} to be refused`);
      assert.match(res.error, /emergency/i);
    }

    // National dial formatting for subscriber trunk-0 carriers vs wholesale E.164 trunks
    assert.deepEqual(formatSipDialNumber('+61412345678', '+61', 'auto', 'sip.au-carrier.example', 'acct123'), {
      primary: '0412345678',
      fallback: '+61412345678',
    });
    assert.deepEqual(formatSipDialNumber('+61412345678', '+61', 'auto', 'sip.telnyx.com', 'acct123'), {
      primary: '+61412345678',
      fallback: '0412345678',
    });
    assert.deepEqual(formatSipDialNumber('+442079460958', '+61', 'auto', 'sip.au-carrier.example', 'acct123'), {
      primary: '+442079460958',
      fallback: null,
    });
  });

  it('validates DTMF tones and blocks >=13 consecutive digits (card/account anti-exfiltration)', () => {
    assert.deepEqual(validateDtmf('1w2w3#'), { ok: true, digits: '1w2w3#' });
    assert.deepEqual(validateDtmf('*09#'), { ok: true, digits: '*09#' });
    assert.equal(validateDtmf('4111111111111111').ok, false);
    assert.equal(validateDtmf('1234567890123').ok, false);
    assert.equal(validateDtmf('12abc').ok, false);
    assert.equal(validateDtmf('').ok, false);
  });

  it('allows https:// webhooks anywhere and http:// only on loopback/LAN/Tailscale', () => {
    assert.equal(validateWebhookUrl('https://steelmoth.example.com/api/calls/webhook/open_bridge').ok, true);
    assert.equal(validateWebhookUrl('http://127.0.0.1:4173/api/calls/webhook/open_bridge').ok, true);
    assert.equal(validateWebhookUrl('http://192.168.1.50:4173/api/calls/webhook/open_bridge').ok, true);
    assert.equal(validateWebhookUrl('http://100.64.0.10:4173/api/calls/webhook/open_bridge').ok, true);
    assert.equal(validateWebhookUrl('http://mybox.tailnet.ts.net:4173/api/calls/webhook/open_bridge').ok, true);
    assert.equal(validateWebhookUrl('http://public.example.com/api/calls/webhook/open_bridge').ok, false);
  });

  it('produces timestamped HMAC-SHA256 signatures matching Steelmoth verifyBridgeWebhookTimestamped', () => {
    const rawBody = JSON.stringify({ providerCallId: 'sip_123', status: 'completed' });
    const ts = 1760000000;
    const { timestampHeader, signatureHeader } = signSteelmothWebhook(TEST_SECRET, rawBody, ts);
    assert.equal(timestampHeader, String(ts));
    const expectedHex = crypto.createHmac('sha256', TEST_SECRET).update(`${ts}.${rawBody}`, 'utf8').digest('hex');
    assert.equal(signatureHeader, `sha256=${expectedHex}`);
  });

  it('mints verifiable LiveKit HS256 JWTs and builds SIP transfer URIs', () => {
    const jwt = mintLiveKitJwt('lk_key', 'lk_secret_1234567890', { sip: { call: true } }, 60, 1760000000);
    const parts = jwt.split('.');
    assert.equal(parts.length, 3);
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    assert.equal(payload.iss, 'lk_key');
    assert.equal(payload.exp, 1760000060);
    assert.deepEqual(payload.sip, { call: true });
    const expectedSig = crypto
      .createHmac('sha256', 'lk_secret_1234567890')
      .update(`${parts[0]}.${parts[1]}`, 'utf8')
      .digest('base64url');
    assert.equal(parts[2], expectedSig);

    assert.equal(buildSipTransferUri('+61412345678', 'sip.telnyx.com'), 'sip:+61412345678@sip.telnyx.com');
    assert.equal(buildSipTransferUri('+14155550199', ''), 'tel:+14155550199');
  });

  it('verifies Bearer tokens in constant time', () => {
    assert.equal(verifyBearerToken(`Bearer ${TEST_SECRET}`, TEST_SECRET), true);
    assert.equal(verifyBearerToken(`bearer ${TEST_SECRET}`, TEST_SECRET), true);
    assert.equal(verifyBearerToken('Bearer wrong', TEST_SECRET), false);
    assert.equal(verifyBearerToken(undefined, TEST_SECRET), false);
  });
});

describe('LiveKitTwirpClient RPC wiring', () => {
  it('calls LiveKit Twirp endpoints with HS256 Bearer auth', async () => {
    const calls = [];
    const client = new LiveKitTwirpClient(
      {
        httpUrl: 'http://127.0.0.1:7880',
        apiKey: 'lk_key',
        apiSecret: 'lk_secret_01234567890123456789',
        sipAddress: 'sip.telnyx.com',
      },
      async (url, init) => {
        calls.push({ url: String(url), headers: init?.headers, body: JSON.parse(String(init?.body || '{}')) });
        if (String(url).endsWith('ListSIPOutboundTrunk')) {
          return new Response(JSON.stringify({ items: [{ sip_trunk_id: 'ST_mock_123' }] }), { status: 200 });
        }
        return new Response(JSON.stringify({ sip_call_id: 'SCL_mock_1' }), { status: 200 });
      },
    );

    await client.createRoom('call-sip_1', '{"callId":"c1"}');
    const res = await client.dialSipParticipant({
      roomName: 'call-sip_1',
      participantIdentity: 'callee-sip_1',
      participantName: 'Dentist',
      callTo: '+61291234567',
      dtmf: '1w2',
    });
    assert.equal(res.sipCallId, 'SCL_mock_1');
    await client.transferSipParticipant('call-sip_1', 'callee-sip_1', '+61412345678');
    await client.sendRoomData('call-sip_1', 'steelmoth.dtmf', { digits: '1#' });

    assert.equal(calls.length, 5);
    assert.match(calls[0].url, /\/twirp\/livekit\.RoomService\/CreateRoom$/);
    assert.match(calls[1].url, /\/twirp\/livekit\.SIP\/ListSIPOutboundTrunk$/);
    assert.match(calls[2].url, /\/twirp\/livekit\.SIP\/CreateSIPParticipant$/);
    assert.equal(calls[2].body.sip_trunk_id, 'ST_mock_123');
    assert.equal(calls[2].body.dtmf, '1w2');
    assert.match(calls[3].url, /\/twirp\/livekit\.SIP\/TransferSIPParticipant$/);
    assert.equal(calls[3].body.transfer_to, 'sip:+61412345678@sip.telnyx.com');
    assert.match(calls[4].url, /\/twirp\/livekit\.RoomService\/SendData$/);
    assert.equal(calls[4].body.topic, 'steelmoth.dtmf');
  });
});

describe('open_bridge v1 + v2 HTTP server end-to-end', () => {
  it('handles health, dial, live events, dtmf, transfer, status poll, hangup, and inbound handoff', async () => {
    const lkEvents = [];
    const webhooks = [];
    const telephony = {
      async createRoom(roomName, metadata) {
        lkEvents.push({ op: 'createRoom', roomName, metadata: JSON.parse(metadata) });
      },
      async deleteRoom(roomName) {
        lkEvents.push({ op: 'deleteRoom', roomName });
      },
      async dialSipParticipant(opts) {
        lkEvents.push({ op: 'dial', ...opts });
        return { sipCallId: 'SCL_test' };
      },
      async transferSipParticipant(roomName, participantIdentity, toE164) {
        lkEvents.push({ op: 'transfer', roomName, participantIdentity, toE164 });
      },
      async sendRoomData(roomName, topic, payload) {
        lkEvents.push({ op: 'sendRoomData', roomName, topic, payload });
      },
    };

    const { server, closeAllTimers } = createBridgeServer({
      config: {
        sharedSecret: TEST_SECRET,
        internalSecret: TEST_SECRET,
        sipAddress: 'sip.telnyx.com',
        sipFromNumber: '+61280000001',
        defaultCountryCode: '+61',
        steelmothUrl: 'http://127.0.0.1:4173',
        sttUrl: 'http://127.0.0.1:8000/v1/audio/transcriptions',
        ttsProvider: 'kokoro',
        llmModel: 'gpt-4o-mini',
        livekitConfigured: true,
      },
      telephony,
      fetchImpl: async (url, init) => {
        webhooks.push({
          url: String(url),
          headers: init?.headers,
          rawBody: String(init?.body || ''),
          body: JSON.parse(String(init?.body || '{}')),
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const base = `http://127.0.0.1:${addr.port}`;
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TEST_SECRET}`,
    };

    try {
      // 1. GET /health
      const h1 = await fetch(`${base}/health`);
      assert.equal(h1.status, 200);
      const hJson = await h1.json();
      assert.equal(hJson.ok, true);
      assert.equal(hJson.protocol, 'open_bridge_v2');
      assert.equal(hJson.ttsProvider, 'kokoro');

      const hBad = await fetch(`${base}/health`, { headers: { Authorization: 'Bearer wrong' } });
      assert.equal(hBad.status, 401);

      // 2. Unauthenticated POST /dial rejected
      const dUnauth = await fetch(`${base}/dial`, { method: 'POST', body: '{}' });
      assert.equal(dUnauth.status, 401);

      // 3. Emergency number rejected
      const dEmerg = await fetch(`${base}/dial`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ callId: 'c_e', to: '000', instructions: 'Test' }),
      });
      assert.equal(dEmerg.status, 400);

      // 4. Valid POST /dial
      const dRes = await fetch(`${base}/dial`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          callId: 'call_42',
          to: '0412 345 678',
          toName: 'Clinic Reception',
          instructions: 'Confirm Tuesday 2pm appointment.',
          maxMinutes: 4,
          webhookUrl: 'http://127.0.0.1:4173/api/calls/webhook/open_bridge',
          dtmfSequence: '1w2',
        }),
      });
      assert.equal(dRes.status, 200);
      const dJson = await dRes.json();
      assert.match(dJson.providerCallId, /^sip_/);
      assert.equal(dJson.status, 'queued');
      const pid = dJson.providerCallId;
      assert.equal(lkEvents.some((e) => e.op === 'dial' && e.callTo === '+61412345678' && e.dtmf === '1w2'), true);

      // 5. Internal worker streams live status + transcript -> signed HMAC webhook
      const evRes = await fetch(`${base}/internal/events`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          providerCallId: pid,
          status: 'in_progress',
          transcript: [{ role: 'agent', text: 'Hello, this is an AI assistant calling for Alex.', at: 1760000001000 }],
        }),
      });
      assert.equal(evRes.status, 200);
      assert.equal(webhooks.length, 1);
      const wh1 = webhooks[0];
      assert.equal(wh1.url, 'http://127.0.0.1:4173/api/calls/webhook/open_bridge');
      const expectedSig = crypto
        .createHmac('sha256', TEST_SECRET)
        .update(`${wh1.headers['X-Steelmoth-Timestamp']}.${wh1.rawBody}`, 'utf8')
        .digest('hex');
      assert.equal(wh1.headers['X-Steelmoth-Signature'], `sha256=${expectedSig}`);

      // 6. Mid-call DTMF (valid + blocked 16-digit card number)
      const dtmfBad = await fetch(`${base}/dtmf`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ providerCallId: pid, digits: '4111111111111111' }),
      });
      assert.equal(dtmfBad.status, 400);

      const dtmfOk = await fetch(`${base}/dtmf`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ providerCallId: pid, digits: '2#' }),
      });
      assert.equal(dtmfOk.status, 200);
      assert.equal(
        lkEvents.some((e) => e.op === 'sendRoomData' && e.topic === 'steelmoth.dtmf' && e.payload.digits === '2#'),
        true,
      );

      // 7. Live transfer to owner's phone
      const xfer = await fetch(`${base}/transfer`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ providerCallId: pid, to: '0499 888 777' }),
      });
      assert.equal(xfer.status, 200);
      assert.equal(lkEvents.some((e) => e.op === 'transfer' && e.toE164 === '+61499888777'), true);

      // 8. Status & transcript poll
      const poll = await fetch(`${base}/calls/${encodeURIComponent(pid)}`, { headers: authHeaders });
      assert.equal(poll.status, 200);
      const pollJson = await poll.json();
      assert.equal(pollJson.status, 'in_progress');
      assert.equal(pollJson.transcript.length, 2); // agent line + transfer system line

      // 9. Hangup ends call and sends final signed webhook
      const hang = await fetch(`${base}/hangup`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ providerCallId: pid }),
      });
      assert.equal(hang.status, 200);
      assert.equal(lkEvents.some((e) => e.op === 'deleteRoom'), true);
      assert.equal(webhooks.length, 2);
      assert.equal(webhooks[1].body.status, 'cancelled');

      // 10. Inbound SIP call with owner 2FA PIN & message
      const inb = await fetch(`${base}/internal/inbound`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          providerCallId: 'in_999',
          from: '+61412345678',
          to: '+61280000001',
          dtmfPin: '246810',
          message: 'Check my calendar for tomorrow.',
        }),
      });
      assert.equal(inb.status, 200);
      assert.equal(webhooks.length, 3);
      assert.equal(webhooks[2].url, 'http://127.0.0.1:4173/api/calls/inbound/open_bridge');
      assert.equal(webhooks[2].body.dtmfPin, '246810');
      assert.equal(webhooks[2].body.message, 'Check my calendar for tomorrow.');
    } finally {
      closeAllTimers();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('supports GET/PUT /config remote UI setup, preserves write-only secrets, persists chmod 600, and auto-provisions LiveKit SIP trunks', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-bridge-cfg-'));
    const cfgPath = path.join(tmpDir, 'runtime-config.json');
    const store = new FileRuntimeConfigStore(cfgPath, {});
    const initial = store.load();
    const syncCalls = [];

    const lkCalls = [];
    const lkClient = new LiveKitTwirpClient(
      {
        httpUrl: 'http://127.0.0.1:7880',
        apiKey: 'lk_key',
        apiSecret: 'lk_secret_01234567890123456789',
        sipAddress: '',
      },
      async (url, init) => {
        const body = JSON.parse(String(init?.body || '{}'));
        lkCalls.push({ url: String(url), body });
        if (String(url).endsWith('ListSIPOutboundTrunk')) {
          return new Response(JSON.stringify({ items: [{ name: 'steelmoth-outbound', sip_trunk_id: 'ST_old_1' }] }), { status: 200 });
        }
        if (String(url).endsWith('CreateSIPOutboundTrunk')) {
          return new Response(JSON.stringify({ sip_trunk_id: 'ST_new_42' }), { status: 200 });
        }
        if (String(url).endsWith('ListSIPInboundTrunk')) {
          return new Response(JSON.stringify({ items: [] }), { status: 200 });
        }
        if (String(url).endsWith('CreateSIPInboundTrunk')) {
          return new Response(JSON.stringify({ sip_trunk_id: 'ST_in_7' }), { status: 200 });
        }
        if (String(url).endsWith('ListSIPDispatchRule')) {
          return new Response(JSON.stringify({ items: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    );

    const origSync = lkClient.syncSipTrunks.bind(lkClient);
    lkClient.syncSipTrunks = async (opts) => {
      syncCalls.push(opts);
      return origSync(opts);
    };

    const { server, closeAllTimers } = createBridgeServer({
      config: {
        sharedSecret: TEST_SECRET,
        internalSecret: TEST_SECRET,
        sipAddress: initial.sipAddress,
        sipFromNumber: initial.sipFromNumber,
        defaultCountryCode: initial.defaultCountryCode,
        steelmothUrl: initial.steelmothUrl,
        sttUrl: 'http://127.0.0.1:8000/v1/audio/transcriptions',
        ttsProvider: initial.ttsProvider,
        llmModel: initial.llmModel,
        livekitConfigured: true,
      },
      runtimeSettings: initial,
      configStore: store,
      telephony: lkClient,
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const base = `http://127.0.0.1:${addr.port}`;
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TEST_SECRET}`,
    };

    try {
      // Unauthenticated health probe succeeds for UI Detect and reports supportsRemoteConfig + unconfigured SIP
      const hUnauth = await fetch(`${base}/health`);
      assert.equal(hUnauth.status, 200);
      const hUnauthJson = await hUnauth.json();
      assert.equal(hUnauthJson.ok, true);
      assert.equal(hUnauthJson.supportsRemoteConfig, true);
      assert.equal(hUnauthJson.authenticated, false);
      assert.equal(hUnauthJson.sipConfigured, false);
      assert.equal(hUnauthJson.llmConfigured, false);

      // GET /config requires Bearer auth
      const cUnauth = await fetch(`${base}/config`);
      assert.equal(cUnauth.status, 401);

      // PUT /config saves SIP + LLM + TTS credentials, strips raw secrets from response, and provisions LiveKit trunks
      const put1 = await fetch(`${base}/config`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({
          sipAddress: 'sip.example-carrier.test',
          sipAuthUser: 'user123',
          sipAuthPassword: 'super-secret-sip-password-9876',
          sipFromNumber: '08 9000 1234',
          sipTransport: 'udp',
          defaultCountryCode: '+61',
          steelmothUrl: 'http://127.0.0.1:4173',
          llmBaseUrl: 'https://api.openai.com/v1',
          llmApiKey: 'sk-test-key-4321',
          llmModel: 'gpt-4o-mini',
          ttsProvider: 'kokoro',
          ttsVoice: 'af_heart',
        }),
      });
      assert.equal(put1.status, 200);
      const put1Json = await put1.json();
      assert.equal(put1Json.ok, true);
      assert.equal(put1Json.sipConfigured, true);
      assert.equal(put1Json.sipTrunkProvisioned, true);
      assert.equal(put1Json.sipTrunkId, 'ST_new_42');
      assert.equal(put1Json.inboundTrunkId, 'ST_in_7');
      assert.equal(put1Json.llmConfigured, true);
      assert.equal(put1Json.config.sipAddress, 'sip.example-carrier.test');
      assert.equal(put1Json.config.sipFromNumber, '+61890001234');
      assert.equal(put1Json.config.hasSipPassword, true);
      assert.equal(put1Json.config.sipPasswordLast4, '9876');
      assert.equal(put1Json.config.hasLlmApiKey, true);
      assert.equal(put1Json.config.llmApiKeyLast4, '4321');
      assert.equal('sipAuthPassword' in put1Json.config, false);
      assert.equal('llmApiKey' in put1Json.config, false);

      // Verify LiveKit deleted old outbound trunk and created new outbound (with from_host + authUser From identity) + inbound + dispatch rule
      assert.equal(syncCalls.length, 1);
      assert.equal(lkCalls.some((c) => c.url.endsWith('DeleteSIPTrunk') && c.body.sip_trunk_id === 'ST_old_1'), true);
      assert.equal(
        lkCalls.some(
          (c) =>
            c.url.endsWith('CreateSIPOutboundTrunk') &&
            c.body.trunk.auth_username === 'user123' &&
            c.body.trunk.from_host === 'sip.example-carrier.test' &&
            c.body.trunk.numbers.length === 1 &&
            c.body.trunk.numbers[0] === 'user123',
        ),
        true,
      );
      assert.equal(lkCalls.some((c) => c.url.endsWith('CreateSIPInboundTrunk')), true);
      assert.equal(lkCalls.some((c) => c.url.endsWith('CreateSIPDispatchRule')), true);

      // Verify file persisted with 0600 permissions
      const st = fs.statSync(cfgPath);
      assert.equal(st.mode & 0o777, 0o600);

      // Second PUT omitting passwords preserves existing secrets and skips redundant SIP trunk recreation
      const put2 = await fetch(`${base}/config`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({
          llmModel: 'mercury-2',
          sttProvider: 'fish',
          ttsProvider: 'fish',
          fishModel: 's2.1-pro',
          fishApiKey: 'fish-secret-7777',
          fishReferenceId: '933563129e564b19a115bedd57b7406a',
        }),
      });
      assert.equal(put2.status, 200);
      const put2Json = await put2.json();
      assert.equal(put2Json.config.llmModel, 'mercury-2');
      assert.equal(put2Json.config.sttProvider, 'fish');
      assert.equal(put2Json.config.ttsProvider, 'fish');
      assert.equal(put2Json.config.fishModel, 's2.1-pro');
      assert.equal(put2Json.config.hasFishApiKey, true);
      assert.equal(put2Json.config.fishApiKeyLast4, '7777');
      assert.equal('fishApiKey' in put2Json.config, false);
      assert.equal(put2Json.config.hasSipPassword, true);
      assert.equal(put2Json.config.sipPasswordLast4, '9876');
      assert.equal(put2Json.config.hasLlmApiKey, true);
      assert.equal(put2Json.sipTrunkProvisioned, false);
      assert.equal(syncCalls.length, 1);

      // Reload from disk preserves secrets cleanly
      const reloaded = store.load();
      assert.equal(reloaded.sipAuthPassword, 'super-secret-sip-password-9876');
      assert.equal(reloaded.llmApiKey, 'sk-test-key-4321');
      assert.equal(reloaded.sipTrunkId, 'ST_new_42');

      // Authenticated health now reports authenticated: true, sipConfigured: true, llmConfigured: true
      const hAuth = await fetch(`${base}/health`, { headers: { Authorization: `Bearer ${TEST_SECRET}` } });
      assert.equal(hAuth.status, 200);
      const hAuthJson = await hAuth.json();
      assert.equal(hAuthJson.authenticated, true);
      assert.equal(hAuthJson.sipConfigured, true);
      assert.equal(hAuthJson.sipTrunkReady, true);
      assert.equal(hAuthJson.llmConfigured, true);

      // Invalid config rejected cleanly
      const badPatch = validateRuntimeConfigPatch({ sipAddress: 'bad host with spaces' }, reloaded);
      assert.equal(badPatch.ok, false);
    } finally {
      closeAllTimers();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
