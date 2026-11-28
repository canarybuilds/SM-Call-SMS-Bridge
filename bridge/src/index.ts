import { LiveKitTwirpClient } from './livekit.js';
import { createBridgeServer } from './server.js';

const port = Number(process.env.BRIDGE_PORT || 8090);
const host = process.env.BRIDGE_BIND || '0.0.0.0';
const sharedSecret = (process.env.BRIDGE_SHARED_SECRET || '').trim();
const internalSecret = (process.env.BRIDGE_INTERNAL_SECRET || sharedSecret).trim();
const livekitHttpUrl = (process.env.LIVEKIT_HTTP_URL || 'http://127.0.0.1:7880').trim();
const livekitApiKey = (process.env.LIVEKIT_API_KEY || 'steelmothlk').trim();
const livekitApiSecret = (process.env.LIVEKIT_API_SECRET || '').trim();
const sipAddress = (process.env.SIP_ADDRESS || '').trim();
const sipFromNumber = (process.env.SIP_FROM_NUMBER || '').trim();

const telephony = new LiveKitTwirpClient({
  httpUrl: livekitHttpUrl,
  apiKey: livekitApiKey,
  apiSecret: livekitApiSecret,
  sipAddress,
  sipTrunkId: process.env.LIVEKIT_SIP_TRUNK_ID,
});

const { server, closeAllTimers } = createBridgeServer({
  config: {
    sharedSecret,
    internalSecret,
    sipAddress,
    sipFromNumber,
    defaultCountryCode: (process.env.SIP_DEFAULT_COUNTRY_CODE || '+1').trim(),
    steelmothUrl: (process.env.STEELMOTH_URL || '').trim(),
    sttUrl: (process.env.STT_URL || 'http://127.0.0.1:8000/v1/audio/transcriptions').trim(),
    ttsProvider: (process.env.TTS_PROVIDER || 'kokoro').trim(),
    llmModel: (process.env.LLM_MODEL || 'gpt-4o-mini').trim(),
    livekitConfigured: Boolean(livekitApiKey && livekitApiSecret),
  },
  telephony,
});

server.listen(port, host, () => {
  console.log(`[steelmoth-voice-bridge] listening on http://${host}:${port} (SIP=${sipAddress || 'unconfigured'}, TTS=${process.env.TTS_PROVIDER || 'kokoro'})`);
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    closeAllTimers();
    server.close(() => process.exit(0));
  });
}
