import { FileRuntimeConfigStore } from './config-store.js';
import { LiveKitTwirpClient } from './livekit.js';
import { createBridgeServer } from './server.js';

const port = Number(process.env.BRIDGE_PORT || 8090);
const host = process.env.BRIDGE_BIND || '0.0.0.0';
const sharedSecret = (process.env.BRIDGE_SHARED_SECRET || '').trim();
const internalSecret = (process.env.BRIDGE_INTERNAL_SECRET || sharedSecret).trim();
const livekitHttpUrl = (process.env.LIVEKIT_HTTP_URL || 'http://127.0.0.1:7880').trim();
const livekitApiKey = (process.env.LIVEKIT_API_KEY || 'steelmothlk').trim();
const livekitApiSecret = (process.env.LIVEKIT_API_SECRET || '').trim();
const runtimeConfigPath = (process.env.BRIDGE_RUNTIME_CONFIG_PATH || '/data/runtime-config.json').trim();

const configStore = new FileRuntimeConfigStore(runtimeConfigPath);
const runtimeSettings = configStore.load();

const telephony = new LiveKitTwirpClient({
  httpUrl: livekitHttpUrl,
  apiKey: livekitApiKey,
  apiSecret: livekitApiSecret,
  sipAddress: runtimeSettings.sipAddress,
  sipTrunkId: runtimeSettings.sipTrunkId,
});

const { server, closeAllTimers } = createBridgeServer({
  config: {
    sharedSecret,
    internalSecret,
    sipAddress: runtimeSettings.sipAddress,
    sipFromNumber: runtimeSettings.sipFromNumber,
    defaultCountryCode: runtimeSettings.defaultCountryCode,
    steelmothUrl: runtimeSettings.steelmothUrl,
    sttUrl: (process.env.STT_URL || 'http://127.0.0.1:8000/v1/audio/transcriptions').trim(),
    ttsProvider: runtimeSettings.ttsProvider,
    llmModel: runtimeSettings.llmModel,
    livekitConfigured: Boolean(livekitApiKey && livekitApiSecret),
  },
  runtimeSettings,
  configStore,
  telephony,
});

server.listen(port, host, () => {
  console.log(
    `[steelmoth-voice-bridge] listening on http://${host}:${port} ` +
      `(SIP=${runtimeSettings.sipAddress || 'awaiting-ui-config'}, TTS=${runtimeSettings.ttsProvider})`,
  );
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    closeAllTimers();
    server.close(() => process.exit(0));
  });
}
