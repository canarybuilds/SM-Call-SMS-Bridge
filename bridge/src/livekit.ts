/**
 * Zero-dependency LiveKit Server & LiveKit SIP Twirp HTTP RPC client.
 * Speaks official LiveKit JSON Twirp endpoints authenticated with HS256 JWTs.
 */
import { buildSipTransferUri, mintLiveKitJwt } from './core.js';

export interface LiveKitClientConfig {
  httpUrl: string;
  apiKey: string;
  apiSecret: string;
  sipAddress: string;
  sipTrunkId?: string;
}

export interface LiveKitTelephony {
  createRoom(roomName: string, metadata: string, emptyTimeoutSec?: number): Promise<void>;
  deleteRoom(roomName: string): Promise<void>;
  dialSipParticipant(opts: {
    roomName: string;
    participantIdentity: string;
    participantName: string;
    callTo: string;
    dtmf?: string | null;
  }): Promise<{ sipCallId: string }>;
  transferSipParticipant(roomName: string, participantIdentity: string, toE164: string): Promise<void>;
  sendRoomData(roomName: string, topic: string, payload: Record<string, unknown>): Promise<void>;
}

export class LiveKitTwirpClient implements LiveKitTelephony {
  private cfg: LiveKitClientConfig;
  private cachedTrunkId: string | null;
  private fetchImpl: typeof fetch;

  constructor(cfg: LiveKitClientConfig, fetchImpl: typeof fetch = fetch) {
    this.cfg = {
      ...cfg,
      httpUrl: cfg.httpUrl.replace(/\/+$/, ''),
    };
    this.cachedTrunkId = cfg.sipTrunkId?.trim() || null;
    this.fetchImpl = fetchImpl;
  }

  private async rpc<T = any>(
    service: 'livekit.RoomService' | 'livekit.SIP',
    method: string,
    body: Record<string, unknown>,
    grants: { video?: Record<string, unknown>; sip?: Record<string, unknown> },
  ): Promise<T> {
    const token = mintLiveKitJwt(this.cfg.apiKey, this.cfg.apiSecret, grants);
    const url = `${this.cfg.httpUrl}/twirp/${service}/${method}`;
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`LiveKit ${method} HTTP ${res.status}: ${text.slice(0, 240)}`);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  async resolveOutboundTrunkId(): Promise<string> {
    if (this.cachedTrunkId) return this.cachedTrunkId;
    const res = await this.rpc<{ items?: Array<{ sip_trunk_id?: string; sipTrunkId?: string }> }>(
      'livekit.SIP',
      'ListSIPOutboundTrunk',
      {},
      { sip: { admin: true } },
    );
    const first = res.items?.[0];
    const id = first?.sip_trunk_id || first?.sipTrunkId;
    if (!id) {
      throw new Error('No LiveKit SIP outbound trunk configured. Run `node scripts/setup-sip-trunks.mjs` first.');
    }
    this.cachedTrunkId = id;
    return id;
  }

  async createRoom(roomName: string, metadata: string, emptyTimeoutSec = 120): Promise<void> {
    await this.rpc(
      'livekit.RoomService',
      'CreateRoom',
      { name: roomName, metadata, empty_timeout: emptyTimeoutSec, max_participants: 4 },
      { video: { roomCreate: true, roomAdmin: true, room: roomName } },
    );
  }

  async deleteRoom(roomName: string): Promise<void> {
    await this.rpc(
      'livekit.RoomService',
      'DeleteRoom',
      { room: roomName },
      { video: { roomCreate: true, roomAdmin: true, room: roomName } },
    ).catch(() => {});
  }

  async dialSipParticipant(opts: {
    roomName: string;
    participantIdentity: string;
    participantName: string;
    callTo: string;
    dtmf?: string | null;
  }): Promise<{ sipCallId: string }> {
    const trunkId = await this.resolveOutboundTrunkId();
    const res = await this.rpc<{ sip_call_id?: string; sipCallId?: string }>(
      'livekit.SIP',
      'CreateSIPParticipant',
      {
        sip_trunk_id: trunkId,
        sip_call_to: opts.callTo,
        room_name: opts.roomName,
        participant_identity: opts.participantIdentity,
        participant_name: opts.participantName,
        play_dialtone: false,
        krisp_enabled: false,
        ...(opts.dtmf ? { dtmf: opts.dtmf } : {}),
      },
      { sip: { call: true }, video: { roomAdmin: true, room: opts.roomName } },
    );
    return { sipCallId: res.sip_call_id || res.sipCallId || opts.participantIdentity };
  }

  async transferSipParticipant(roomName: string, participantIdentity: string, toE164: string): Promise<void> {
    const transferTo = buildSipTransferUri(toE164, this.cfg.sipAddress);
    await this.rpc(
      'livekit.SIP',
      'TransferSIPParticipant',
      {
        room_name: roomName,
        participant_identity: participantIdentity,
        transfer_to: transferTo,
        play_dialtone: true,
      },
      { sip: { call: true }, video: { roomAdmin: true, room: roomName } },
    );
  }

  async sendRoomData(roomName: string, topic: string, payload: Record<string, unknown>): Promise<void> {
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
    await this.rpc(
      'livekit.RoomService',
      'SendData',
      {
        room: roomName,
        data: encoded,
        kind: 'RELIABLE',
        topic,
      },
      { video: { roomAdmin: true, room: roomName } },
    );
  }
}
