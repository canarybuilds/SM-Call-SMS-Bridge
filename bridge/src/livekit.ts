/**
 * Zero-dependency LiveKit Server & LiveKit SIP Twirp HTTP RPC client.
 * Speaks official LiveKit JSON Twirp endpoints authenticated with HS256 JWTs.
 */
import { buildSipTransferUri, mintLiveKitJwt, type SipTransport } from './core.js';

export interface LiveKitClientConfig {
  httpUrl: string;
  apiKey: string;
  apiSecret: string;
  sipAddress: string;
  sipAuthUser?: string;
  sipTrunkId?: string;
}

export interface SyncSipTrunksInput {
  address: string;
  authUser: string;
  authPassword: string;
  fromNumber: string;
  transport: SipTransport;
  steelmothUrl?: string;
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
  listParticipants?(roomName: string): Promise<Array<{ identity?: string; state?: string; attributes?: Record<string, string> }>>;
  syncSipTrunks?(opts: SyncSipTrunksInput): Promise<{ outboundTrunkId: string; inboundTrunkId?: string }>;
}

const TRANSPORT_ENUM: Record<SipTransport, string> = {
  auto: 'SIP_TRANSPORT_AUTO',
  udp: 'SIP_TRANSPORT_UDP',
  tcp: 'SIP_TRANSPORT_TCP',
  tls: 'SIP_TRANSPORT_TLS',
};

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
      throw new Error('No LiveKit SIP outbound trunk configured. Save your SIP credentials in Steelmoth Settings > Calls > Self-hosted SIP Voice Bridge.');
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
        ...(this.cfg.sipAuthUser?.trim() ? { sip_number: this.cfg.sipAuthUser.trim() } : {}),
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

  async listParticipants(
    roomName: string,
  ): Promise<Array<{ identity?: string; state?: string; attributes?: Record<string, string> }>> {
    const res = await this.rpc<{ participants?: Array<{ identity?: string; state?: string; attributes?: Record<string, string> }> }>(
      'livekit.RoomService',
      'ListParticipants',
      { room: roomName },
      { video: { roomAdmin: true, room: roomName } },
    );
    return res.participants || [];
  }

  /**
   * Create or replace the `steelmoth-outbound` (and optional `steelmoth-inbound`) SIP trunks
   * directly in LiveKit SIP whenever the user saves SIP settings from Steelmoth's UI.
   */
  async syncSipTrunks(opts: SyncSipTrunksInput): Promise<{ outboundTrunkId: string; inboundTrunkId?: string }> {
    const address = opts.address.trim();
    const fromNumber = opts.fromNumber.trim();
    const authUser = opts.authUser.trim();
    const authPass = opts.authPassword.trim();
    const transport = TRANSPORT_ENUM[opts.transport] || 'SIP_TRANSPORT_UDP';

    this.cfg.sipAddress = address;
    this.cfg.sipAuthUser = authUser;

    // 1. Replace any existing `steelmoth-outbound` trunk so credential updates apply cleanly.
    const existingOut = await this.rpc<{ items?: Array<{ name?: string; sip_trunk_id?: string; sipTrunkId?: string }> }>(
      'livekit.SIP',
      'ListSIPOutboundTrunk',
      {},
      { sip: { admin: true } },
    );
    for (const item of existingOut.items || []) {
      const id = item.sip_trunk_id || item.sipTrunkId;
      if (item.name === 'steelmoth-outbound' && id) {
        await this.rpc('livekit.SIP', 'DeleteSIPTrunk', { sip_trunk_id: id }, { sip: { admin: true } }).catch(() => {});
      }
    }

    const sipHost = address.replace(/^sips?:/i, '').split('/')[0].split(':')[0].trim();
    const isDomainHost = Boolean(
      sipHost && !/^\d{1,3}(\.\d{1,3}){3}$/.test(sipHost) && !sipHost.startsWith('[') && !sipHost.includes(':'),
    );
    // LiveKit picks a random entry from `numbers` if multiple are listed! When SIP username auth
    // is configured, set `numbers: [authUser]` so `From: <sip:<authUser>@<from_host>>` is always
    // deterministic and matches SIP Digest authentication.
    const outboundNumbers = authUser ? [authUser] : [fromNumber];

    const trunkPayload: Record<string, unknown> = {
      name: 'steelmoth-outbound',
      address,
      transport,
      numbers: outboundNumbers,
      ...(authUser ? { auth_username: authUser } : {}),
      ...(authPass ? { auth_password: authPass } : {}),
      ...(isDomainHost ? { from_host: sipHost } : {}),
    };

    let createdOut: { sip_trunk_id?: string; sipTrunkId?: string };
    try {
      createdOut = await this.rpc<{ sip_trunk_id?: string; sipTrunkId?: string }>(
        'livekit.SIP',
        'CreateSIPOutboundTrunk',
        { trunk: trunkPayload },
        { sip: { admin: true } },
      );
    } catch (err) {
      // Fallback for older LiveKit server builds that do not yet recognize `from_host`
      if (isDomainHost && err instanceof Error && /HTTP 400|unknown field/i.test(err.message)) {
        const { from_host: _drop, ...fallbackTrunk } = trunkPayload;
        createdOut = await this.rpc<{ sip_trunk_id?: string; sipTrunkId?: string }>(
          'livekit.SIP',
          'CreateSIPOutboundTrunk',
          { trunk: fallbackTrunk },
          { sip: { admin: true } },
        );
      } else {
        throw err;
      }
    }
    const outboundTrunkId = createdOut.sip_trunk_id || createdOut.sipTrunkId || '';
    if (!outboundTrunkId) {
      throw new Error('LiveKit CreateSIPOutboundTrunk did not return a sip_trunk_id.');
    }
    this.cachedTrunkId = outboundTrunkId;

    // 2. Optional inbound trunk + dispatch rule when Steelmoth URL is configured.
    let inboundTrunkId: string | undefined;
    if (opts.steelmothUrl?.trim()) {
      const existingIn = await this.rpc<{ items?: Array<{ name?: string; sip_trunk_id?: string; sipTrunkId?: string }> }>(
        'livekit.SIP',
        'ListSIPInboundTrunk',
        {},
        { sip: { admin: true } },
      ).catch(() => ({ items: [] }));
      for (const item of existingIn.items || []) {
        const id = item.sip_trunk_id || item.sipTrunkId;
        if (item.name === 'steelmoth-inbound' && id) {
          await this.rpc('livekit.SIP', 'DeleteSIPTrunk', { sip_trunk_id: id }, { sip: { admin: true } }).catch(() => {});
        }
      }
      const createdIn = await this.rpc<{ sip_trunk_id?: string; sipTrunkId?: string }>(
        'livekit.SIP',
        'CreateSIPInboundTrunk',
        {
          trunk: {
            name: 'steelmoth-inbound',
            numbers: [fromNumber],
            ...(authUser ? { auth_username: authUser } : {}),
            ...(authPass ? { auth_password: authPass } : {}),
          },
        },
        { sip: { admin: true } },
      );
      inboundTrunkId = createdIn.sip_trunk_id || createdIn.sipTrunkId || undefined;

      if (inboundTrunkId) {
        const rules = await this.rpc<{ items?: Array<{ name?: string; sip_dispatch_rule_id?: string; sipDispatchRuleId?: string }> }>(
          'livekit.SIP',
          'ListSIPDispatchRule',
          {},
          { sip: { admin: true } },
        ).catch(() => ({ items: [] }));
        for (const r of rules.items || []) {
          const rid = r.sip_dispatch_rule_id || r.sipDispatchRuleId;
          if (r.name === 'steelmoth-inbound-dispatch' && rid) {
            await this.rpc('livekit.SIP', 'DeleteSIPDispatchRule', { sip_dispatch_rule_id: rid }, { sip: { admin: true } }).catch(() => {});
          }
        }
        await this.rpc(
          'livekit.SIP',
          'CreateSIPDispatchRule',
          {
            name: 'steelmoth-inbound-dispatch',
            trunk_ids: [inboundTrunkId],
            rule: { dispatch_rule_individual: { room_prefix: 'inbound-' } },
          },
          { sip: { admin: true } },
        );
      }
    }

    return { outboundTrunkId, ...(inboundTrunkId ? { inboundTrunkId } : {}) };
  }
}
