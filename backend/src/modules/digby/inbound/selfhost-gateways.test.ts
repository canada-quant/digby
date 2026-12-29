/**
 * Self-hosted messaging gateway adapters (Discord Gateway WS, Signal, Matrix,
 * Home Assistant): config validation, constant-time auth/signature checks,
 * mention/allowlist enforcement, outbound REST delivery, and worker cron/sync.
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));

import crypto from 'crypto';
import {
  DiscordGatewayClient,
  discordGatewayConfig,
  discordGatewayReply,
  parseDiscordGatewayMessage,
  stripDiscordBotMention,
} from './channels/discord-gateway';
import {
  parseSignalEnvelope,
  pollSignalMessages,
  signalInboundConfig,
  signalSendMessage,
  verifySignalWebhookAuth,
} from './channels/signal';
import {
  MatrixSyncClient,
  matrixInboundConfig,
  matrixSendMessage,
  parseMatrixRoomEvent,
  verifyMatrixWebhookAuth,
} from './channels/matrix';
import {
  homeassistantCallService,
  homeassistantGetStates,
  homeassistantInboundConfig,
  homeassistantReply,
  parseHomeAssistantWebhook,
  verifyHomeAssistantWebhookAuth,
} from './channels/homeassistant';
import { runInboundSignalPollCronOnce, startSelfhostInboundGateways } from './selfhost-gateways';
import { isPrivateInboundOwnerMessage } from './owner-steering';
import { isPublicReplyTarget, replyGate } from './inbound-reply';

const NOW = new Date('2026-12-27T18:00:00.000Z');

describe('Discord Gateway adapter', () => {
  it('reads config safely and rejects non-wss gateway overrides', () => {
    expect(discordGatewayConfig({}).missing).toEqual(['DISCORD_GATEWAY_BOT_TOKEN']);
    const cfg = discordGatewayConfig({
      DISCORD_GATEWAY_BOT_TOKEN: 'test-gw-tok',
      DISCORD_GATEWAY_URL: 'http://insecure.example.test',
      DISCORD_GATEWAY_GUILD_ALLOWLIST: '123456789012345678,bad-id,987654321098765432',
    });
    expect(cfg.missing).toEqual([]);
    expect(cfg.gatewayUrl).toBe('wss://gateway.discord.gg/?v=10&encoding=json');
    expect(cfg.guildAllowlist).toEqual(['123456789012345678', '987654321098765432']);
  });

  it('parses DMs freely, requires @bot mention in guilds, strips bot mention, and enforces guild allowlist', () => {
    expect(stripDiscordBotMention('<@!999> check status <@999>', '999')).toBe('check status');

    const dm = parseDiscordGatewayMessage(
      { id: 'm1', channel_id: 'c1', content: 'hello digby', author: { id: 'u1', username: 'alice' } },
      'bot-1',
      { now: NOW },
    );
    expect(dm.kind).toBe('message');
    if (dm.kind === 'message') {
      expect(dm.message.isPublic).toBe(false);
      expect(dm.message.replyTarget).toMatchObject({ channel: 'discord', channelId: 'c1', gatewayMode: true, messageId: 'm1', isGuild: false });
      expect(isPrivateInboundOwnerMessage(dm.message, true)).toBe(true);
    }

    const noMention = parseDiscordGatewayMessage(
      { id: 'm2', guild_id: '111111111111111111', channel_id: 'c2', content: 'chatter', author: { id: 'u1' } },
      'bot-1',
    );
    expect(noMention.kind).toBe('ignore');

    const blockedGuild = parseDiscordGatewayMessage(
      { id: 'm3', guild_id: '222222222222222222', channel_id: 'c2', content: '<@bot-1> hi', mentions: [{ id: 'bot-1' }], author: { id: 'u1' } },
      'bot-1',
      { guildAllowlist: ['111111111111111111'] },
    );
    expect(blockedGuild.kind).toBe('ignore');

    const guildMention = parseDiscordGatewayMessage(
      { id: 'm4', guild_id: '111111111111111111', channel_id: 'c2', content: '<@bot-1> summarize PR', mentions: [{ id: 'bot-1' }], author: { id: 'u1', global_name: 'Alice' } },
      'bot-1',
      { guildAllowlist: ['111111111111111111'], now: NOW },
    );
    expect(guildMention.kind).toBe('message');
    if (guildMention.kind === 'message') {
      expect(guildMention.message.text).toBe('summarize PR');
      expect(guildMention.message.isPublic).toBe(true);
      expect(isPrivateInboundOwnerMessage(guildMention.message, true)).toBe(false);
    }
  });

  it('sends replies via Discord REST API with allowed_mentions disabled and message_reference on first chunk', async () => {
    const fetchMock = jest.fn(async () => ({ ok: true, status: 200 }) as any);
    const ok = await discordGatewayReply(
      { channelId: 'c1', messageId: 'm1' },
      'hello back',
      { env: { DISCORD_GATEWAY_BOT_TOKEN: 'test-gw-tok' }, fetch: fetchMock },
    );
    expect(ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://discord.com/api/v10/channels/c1/messages',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ authorization: 'Bot test-gw-tok' }),
      }),
    );
    const sent = JSON.parse((fetchMock.mock.calls[0] as any[])[1].body);
    expect(sent).toEqual({
      content: 'hello back',
      allowed_mentions: { parse: [] },
      message_reference: { message_id: 'm1', fail_if_not_exists: false },
    });
  });

  it('handles HELLO -> IDENTIFY -> READY -> MESSAGE_CREATE frames on WebSocket', async () => {
    const listeners: Record<string, Array<(ev: any) => void>> = {};
    const sent: any[] = [];
    class FakeWs {
      addEventListener(type: string, fn: (ev: any) => void) {
        (listeners[type] ||= []).push(fn);
      }
      send(data: string) { sent.push(JSON.parse(data)); }
      close() {}
    }
    const onMessage = jest.fn(async () => ({}));
    const client = new DiscordGatewayClient({
      onMessage,
      env: { DISCORD_GATEWAY_BOT_TOKEN: 'test-gw-tok' },
      WebSocketCtor: FakeWs as any,
    });
    expect(client.start()).toBe(true);
    for (const fn of listeners.message ?? []) {
      fn({ data: JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }) });
      fn({ data: JSON.stringify({ op: 0, t: 'READY', s: 1, d: { user: { id: 'bot-99' } } }) });
      fn({ data: JSON.stringify({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: { id: 'msg-1', channel_id: 'dm-1', content: 'ping', author: { id: 'u-1', username: 'sam' } } }) });
    }
    await new Promise((r) => setTimeout(r, 10));
    client.stop();
    expect(sent.some((f) => f.op === 2 && f.d.token === 'test-gw-tok')).toBe(true);
    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ channel: 'discord', text: 'ping', externalUserId: 'u-1' }));
  });
});

describe('Signal adapter (signal-cli-rest-api)', () => {
  it('validates E.164 number and URL, and verifies Bearer or HMAC webhook auth in constant time', () => {
    expect(signalInboundConfig({}).missing).toEqual(['SIGNAL_API_URL', 'SIGNAL_NUMBER']);
    const cfg = signalInboundConfig({
      SIGNAL_API_URL: 'http://signal-api:8080/',
      SIGNAL_NUMBER: '+1 (555) 123-4567',
      SIGNAL_WEBHOOK_SECRET: 'test-sig-sec',
    });
    expect(cfg.missing).toEqual([]);
    expect(cfg.apiUrl).toBe('http://signal-api:8080');
    expect(cfg.number).toBe('+15551234567');

    const raw = Buffer.from('{"envelope":{}}');
    const mac = crypto.createHmac('sha256', 'test-sig-sec').update(raw).digest('hex');
    expect(verifySignalWebhookAuth({ secret: 'test-sig-sec', authorization: 'Bearer test-sig-sec', rawBody: raw })).toBe(true);
    expect(verifySignalWebhookAuth({ secret: 'test-sig-sec', signature: `sha256=${mac}`, rawBody: raw })).toBe(true);
    expect(verifySignalWebhookAuth({ secret: 'test-sig-sec', authorization: 'Bearer wrong', rawBody: raw })).toBe(false);
  });

  it('parses DMs, requires wake-word in Signal groups, enforces group allowlist, and routes public_post gate', () => {
    const dm = parseSignalEnvelope(
      { envelope: { sourceNumber: '+15559990001', sourceName: 'Sam', dataMessage: { message: 'status?', timestamp: 1735300000000 } } },
      '+15551234567',
      NOW,
    );
    expect(dm.kind).toBe('message');
    if (dm.kind === 'message') {
      expect(dm.message.isPublic).toBe(false);
      expect(isPrivateInboundOwnerMessage(dm.message, true)).toBe(true);
      expect(isPublicReplyTarget(dm.message.replyTarget)).toBe(false);
    }

    const grpNoWake = parseSignalEnvelope(
      { envelope: { sourceNumber: '+15559990001', dataMessage: { message: 'random chatter', groupInfo: { groupId: 'grpA' }, timestamp: 1735300001000 } } },
      '+15551234567',
      NOW,
    );
    expect(grpNoWake.kind).toBe('ignore');

    const grpWake = parseSignalEnvelope(
      { envelope: { sourceNumber: '+15559990001', dataMessage: { message: 'Digby, summarize today', groupInfo: { groupId: 'grpA' }, timestamp: 1735300002000 } } },
      '+15551234567',
      NOW,
      { groupAllowlist: ['grpA'] },
    );
    expect(grpWake.kind).toBe('message');
    if (grpWake.kind === 'message') {
      expect(grpWake.message.text).toBe('summarize today');
      expect(grpWake.message.isPublic).toBe(true);
      expect(isPrivateInboundOwnerMessage(grpWake.message, true)).toBe(false);
      expect(isPublicReplyTarget(grpWake.message.replyTarget)).toBe(true);
      expect(replyGate(grpWake.message.replyTarget, 'answer')?.tool).toBe('signal_post_group_message');
    }
  });

  it('sends replies via POST /v2/send and polls GET /v1/receive/{number}', async () => {
    const fetchMock = jest.fn(async (url: any) => {
      if (String(url).includes('/v1/receive/')) {
        return {
          ok: true,
          json: async () => [{ envelope: { sourceNumber: '+15559990001', dataMessage: { message: 'hi', timestamp: 1735300003000 } } }],
        } as any;
      }
      return { ok: true, status: 201 } as any;
    });
    const env = { SIGNAL_API_URL: 'http://signal:8080', SIGNAL_NUMBER: '+15551234567' };
    const polled = await pollSignalMessages({ env, fetch: fetchMock });
    expect(polled).toHaveLength(1);
    expect(polled[0].text).toBe('hi');

    expect(await signalSendMessage({ recipient: '', groupId: 'grpA' }, 'hello group', { env, fetch: fetchMock })).toBe(true);
    const sendCall = fetchMock.mock.calls.find((c) => String(c[0]).endsWith('/v2/send')) as any[];
    expect(JSON.parse(sendCall[1].body)).toEqual({ message: 'hello group', number: '+15551234567', recipients: ['group.grpA'] });

    expect(await runInboundSignalPollCronOnce({})).toBe('off');
    expect(await runInboundSignalPollCronOnce({ ...env, SIGNAL_WEBHOOK_SECRET: 'push-mode' })).toBe('off');
  });
});

describe('Matrix Client-Server v3 adapter', () => {
  it('validates config, verifies Bearer or ?access_token auth, and parses room/DM events', () => {
    expect(matrixInboundConfig({}).missing).toEqual(['MATRIX_HOMESERVER_URL', 'MATRIX_ACCESS_TOKEN', 'MATRIX_USER_ID']);
    expect(verifyMatrixWebhookAuth({ secret: 'test-mx-sec', authorization: 'Bearer test-mx-sec' })).toBe(true);
    expect(verifyMatrixWebhookAuth({ secret: 'test-mx-sec', queryToken: 'test-mx-sec' })).toBe(true);
    expect(verifyMatrixWebhookAuth({ secret: 'test-mx-sec', queryToken: 'bad' })).toBe(false);

    const dm = parseMatrixRoomEvent(
      '!dm1:example.test',
      { type: 'm.room.message', sender: '@alice:example.test', event_id: '$e1', content: { msgtype: 'm.text', body: 'hi digby' } },
      { botUserId: '@digby:example.test', isDirectRoom: true, now: NOW },
    );
    expect(dm.kind).toBe('message');
    if (dm.kind === 'message') {
      expect(dm.message.isPublic).toBe(false);
      expect(isPrivateInboundOwnerMessage(dm.message, true)).toBe(true);
    }

    const roomNoMention = parseMatrixRoomEvent(
      '!room1:example.test',
      { type: 'm.room.message', sender: '@alice:example.test', event_id: '$e2', content: { msgtype: 'm.text', body: 'side talk' } },
      { botUserId: '@digby:example.test', isDirectRoom: false },
    );
    expect(roomNoMention.kind).toBe('ignore');

    const roomMention = parseMatrixRoomEvent(
      '!room1:example.test',
      { type: 'm.room.message', sender: '@alice:example.test', event_id: '$e3', content: { msgtype: 'm.text', body: 'digby: deploy status?' } },
      { botUserId: '@digby:example.test', roomAllowlist: ['!room1:example.test'], isDirectRoom: false, now: NOW },
    );
    expect(roomMention.kind).toBe('message');
    if (roomMention.kind === 'message') {
      expect(roomMention.message.text).toBe('deploy status?');
      expect(roomMention.message.isPublic).toBe(true);
      expect(isPublicReplyTarget(roomMention.message.replyTarget)).toBe(true);
      expect(replyGate(roomMention.message.replyTarget, 'ok')?.tool).toBe('matrix_post_room_message');
    }
  });

  it('sends replies via PUT /_matrix/client/v3/rooms/{roomId}/send/m.room.message/{txnId}', async () => {
    const fetchMock = jest.fn(async () => ({ ok: true, status: 200 }) as any);
    const ok = await matrixSendMessage(
      { roomId: '!room1:example.test', replyToEventId: '$e3' },
      'all green',
      {
        env: {
          MATRIX_HOMESERVER_URL: 'https://matrix.example.test',
          MATRIX_ACCESS_TOKEN: 'test-mx-tok',
          MATRIX_USER_ID: '@digby:example.test',
        },
        fetch: fetchMock,
      },
    );
    expect(ok).toBe(true);
    expect(String((fetchMock.mock.calls[0] as any[])[0])).toContain('/_matrix/client/v3/rooms/!room1%3Aexample.test/send/m.room.message/digby-');
    const body = JSON.parse((fetchMock.mock.calls[0] as any[])[1].body);
    expect(body).toEqual({
      msgtype: 'm.text',
      body: 'all green',
      'm.relates_to': { 'm.in_reply_to': { event_id: '$e3' } },
    });
  });

  it('MatrixSyncClient preserves DM detection across incremental /sync batches when state.events is empty', async () => {
    let callNum = 0;
    let stopClient: (() => void) | null = null;
    const received: any[] = [];
    const fetchMock = jest.fn(async () => {
      callNum += 1;
      if (callNum === 1) {
        // Initial /sync carries m.direct account_data and lazy-loaded summary counts
        return {
          ok: true,
          status: 200,
          json: async () => ({
            next_batch: 'tok-1',
            account_data: {
              events: [{ type: 'm.direct', content: { '@alice:example.test': ['!dm-acct:example.test'] } }],
            },
            rooms: {
              join: {
                '!dm-summary:example.test': { summary: { 'm.joined_member_count': 2 }, state: { events: [] }, timeline: { events: [] } },
                '!grp5:example.test': { summary: { 'm.joined_member_count': 5 }, state: { events: [] }, timeline: { events: [] } },
              },
            },
          }),
        } as any;
      }
      if (callNum === 2) {
        // Incremental /sync: state.events is [] for all rooms (normal Matrix delta behavior)
        return {
          ok: true,
          status: 200,
          json: async () => ({
            next_batch: 'tok-2',
            rooms: {
              join: {
                '!dm-acct:example.test': {
                  state: { events: [] },
                  timeline: { events: [{ type: 'm.room.message', sender: '@alice:example.test', event_id: '$d1', content: { msgtype: 'm.text', body: 'hello from m.direct' } }] },
                },
                '!dm-summary:example.test': {
                  state: { events: [] },
                  timeline: { events: [{ type: 'm.room.message', sender: '@bob:example.test', event_id: '$d2', content: { msgtype: 'm.text', body: 'hello from 2-member summary' } }] },
                },
                '!grp5:example.test': {
                  state: { events: [] },
                  timeline: { events: [{ type: 'm.room.message', sender: '@carol:example.test', event_id: '$g1', content: { msgtype: 'm.text', body: 'unmentioned group chatter' } }] },
                },
              },
            },
          }),
        } as any;
      }
      stopClient?.();
      throw new Error('stopped');
    });

    const client = new MatrixSyncClient({
      onMessage: async (msg) => {
        received.push(msg);
        return {};
      },
      env: {
        MATRIX_HOMESERVER_URL: 'https://matrix.example.test',
        MATRIX_ACCESS_TOKEN: 'test-mx-tok',
        MATRIX_USER_ID: '@digby:example.test',
      },
      fetch: fetchMock,
    });
    stopClient = () => client.stop();
    expect(client.start()).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    client.stop();

    expect(received.map((m) => ({ room: m.externalThreadId, text: m.text, isPublic: m.isPublic }))).toEqual([
      { room: '!dm-acct:example.test', text: 'hello from m.direct', isPublic: false },
      { room: '!dm-summary:example.test', text: 'hello from 2-member summary', isPublic: false },
    ]);
  });
});

describe('Home Assistant adapter', () => {
  it('validates config, verifies auth headers, parses webhooks, and validates entity/service names', async () => {
    expect(homeassistantInboundConfig({}).missing).toEqual([
      'HOME_ASSISTANT_URL',
      'HOME_ASSISTANT_TOKEN',
      'HOME_ASSISTANT_WEBHOOK_TOKEN',
    ]);
    expect(verifyHomeAssistantWebhookAuth({ expectedToken: 'test-ha-wh', headerToken: 'test-ha-wh' })).toBe(true);
    expect(verifyHomeAssistantWebhookAuth({ expectedToken: 'test-ha-wh', authorization: 'Bearer test-ha-wh' })).toBe(true);
    expect(verifyHomeAssistantWebhookAuth({ expectedToken: 'test-ha-wh', authorization: 'Bearer nope' })).toBe(false);

    const parsed = parseHomeAssistantWebhook(
      { prompt: 'turn off office lights', user_id: 'ha-owner', conversation_id: 'conv-1', device_name: 'Kitchen Satellite' },
      NOW,
    );
    expect(parsed.kind).toBe('message');
    if (parsed.kind === 'message') {
      expect(parsed.message.channel).toBe('homeassistant');
      expect(parsed.message.threadLabel).toBe('HA · Kitchen Satellite');
      expect(isPrivateInboundOwnerMessage(parsed.message, true)).toBe(true);
    }

    const env = {
      HOME_ASSISTANT_URL: 'http://homeassistant.local:8123',
      HOME_ASSISTANT_TOKEN: 'test-ha-tok',
      HOME_ASSISTANT_WEBHOOK_TOKEN: 'test-ha-wh',
    };
    const fetchMock = jest.fn(async (url: any) => {
      if (String(url).includes('/api/states/')) return { ok: true, json: async () => ({ entity_id: 'light.office', state: 'on' }) } as any;
      return { ok: true, text: async () => '[]' } as any;
    });

    const badEntity = await homeassistantGetStates('../etc/passwd', { env, fetch: fetchMock });
    expect(badEntity.ok).toBe(false);
    const badService = await homeassistantCallService('light', '../hack', {}, { env, fetch: fetchMock });
    expect(badService.ok).toBe(false);

    const st = await homeassistantGetStates('light.office', { env, fetch: fetchMock });
    expect(st).toEqual({ ok: true, data: { entity_id: 'light.office', state: 'on' } });
    expect(await homeassistantReply({ conversationId: 'conv-1' }, 'Done!', { env, fetch: fetchMock })).toBe(true);
  });

  it('startSelfhostInboundGateways is strictly inert when env vars are unset', () => {
    const h = startSelfhostInboundGateways({ env: {} });
    expect(h.active).toEqual([]);
    h.stop();
  });
});
