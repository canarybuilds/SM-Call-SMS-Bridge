import { FileRuntimeConfigStore } from './config-store.js';
import { TRUNK_SCHEMA_VERSION } from './core.js';
import { LiveKitTwirpClient } from './livekit.js';
import { createBridgeServer } from './server.js';
import { FileSmsStore } from './sms-core.js';

const port = Number(process.env.BRIDGE_PORT || 8090);
const host = process.env.BRIDGE_BIND || '0.0.0.0';
const sharedSecret = (process.env.BRIDGE_SHARED_SECRET || '').trim();
const internalSecret = (process.env.BRIDGE_INTERNAL_SECRET || sharedSecret).trim();
const livekitHttpUrl = (process.env.LIVEKIT_HTTP_URL || 'http://127.0.0.1:7880').trim();
const livekitApiKey = (process.env.LIVEKIT_API_KEY || 'steelmothlk').trim();
const livekitApiSecret = (process.env.LIVEKIT_API_SECRET || '').trim();
const runtimeConfigPath = (process.env.BRIDGE_RUNTIME_CONFIG_PATH || '/data/runtime-config.json').trim();
const smsStorePath = (process.env.BRIDGE_SMS_STORE_PATH || '/data/sms-messages.json').trim();

const configStore = new FileRuntimeConfigStore(runtimeConfigPath);
const smsStore = new FileSmsStore(smsStorePath);
const runtimeSettings = configStore.load();

const telephony = new LiveKitTwirpClient({
  httpUrl: livekitHttpUrl,
  apiKey: livekitApiKey,
  apiSecret: livekitApiSecret,
  sipAddress: runtimeSettings.sipAddress,
  sipAuthUser: runtimeSettings.sipAuthUser,
  sipTrunkId: runtimeSettings.sipTrunkId,
});

const { server, markTrunkSynced, closeAllTimers } = createBridgeServer({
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
  smsStore,
  telephony,
});

server.listen(port, host, () => {
  console.log(
    `[sm-call-sms-bridge] listening on http://${host}:${port} ` +
      `(SIP=${runtimeSettings.sipAddress || 'awaiting-ui-config'}, SMS=${runtimeSettings.smsProvider || 'off'}, TTS=${runtimeSettings.ttsProvider})`,
  );

  // Auto-upgrade existing LiveKit SIP trunks in the background when bridge trunk schema updates.
  if (
    runtimeSettings.sipAddress &&
    runtimeSettings.sipFromNumber &&
    livekitApiKey &&
    livekitApiSecret &&
    (runtimeSettings.trunkSchemaVersion ?? 0) < TRUNK_SCHEMA_VERSION
  ) {
    const syncOnce = async () => {
      for (let attempt = 1; attempt <= 6; attempt++) {
        try {
          const synced = await telephony.syncSipTrunks({
            address: runtimeSettings.sipAddress,
            authUser: runtimeSettings.sipAuthUser,
            authPassword: runtimeSettings.sipAuthPassword,
            fromNumber: runtimeSettings.sipFromNumber,
            transport: runtimeSettings.sipTransport,
            steelmothUrl: runtimeSettings.steelmothUrl || undefined,
          });
          markTrunkSynced(synced.outboundTrunkId, TRUNK_SCHEMA_VERSION);
          console.log(`[steelmoth-voice-bridge] auto-upgraded LiveKit SIP trunk to v${TRUNK_SCHEMA_VERSION}: ${synced.outboundTrunkId}`);
          return;
        } catch (err) {
          console.warn(`[steelmoth-voice-bridge] startup SIP trunk sync attempt ${attempt} failed: ${err instanceof Error ? err.message : String(err)}`);
          await new Promise((r) => setTimeout(r, 2500 * attempt));
        }
      }
    };
    void syncOnce();
  }
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    closeAllTimers();
    server.close(() => process.exit(0));
  });
}
