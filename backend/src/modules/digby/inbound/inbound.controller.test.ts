/**
 * AGT-2 — the inbound HTTP surface over real HTTP (app.listen(0) + fetch):
 * raw bounded bodies, signature verification per provider with ONE uniform
 * 401, off-by-default (503) when a channel's secrets are unset, the
 * synchronous answers each provider expects (Slack challenge, Discord PONG /
 * deferred ACK, Meta's hub.challenge), and the user + agent routes.
 * The pipeline itself is mocked here (inbound-pipeline.test.ts covers it).
 */
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../config/database', () => ({ __esModule: true, default: require('./__fixtures__/fakes').createFakePrisma() }));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: require('./__fixtures__/fakes').createFakeRedis() }));
jest.mock('../../../middleware/auth', () => ({
  __esModule: true,
  authenticate: (req: any, res: any, next: any) => {
    const who = req.headers['x-test-user'];
    if (!who) return res.status(401).json({ error: 'No token provided' });
    req.user = { id: String(who), role: req.headers['x-test-admin'] ? 'ADMIN' : 'USER', isChild: req.headers['x-test-child'] === '1' };
    next();
  },
  rejectChild: (req: any, res: any, next: any) => (req.user?.isChild ? res.status(403).json({ code: 'CHILD_ACCOUNT_FORBIDDEN' }) : next()),
}));
const mockProcess: jest.Mock = jest.fn(async () => ({ outcome: { status: 'queued', inboundId: 'i1', chatId: 'c1', delivery: 'started' } }));
jest.mock('./inbound-pipeline', () => ({ __esModule: true, processInbound: (...a: any[]) => mockProcess(...a) }));
const mockSlackPost: jest.Mock = jest.fn(async () => true);
const mockSlackEnrich: jest.Mock = jest.fn(async (msg: any) => ({ ...msg, text: `${String(msg.text ?? '')} [enriched]` }));
jest.mock('./channels/slack', () => ({
  ...jest.requireActual('./channels/slack'),
  slackPostMessage: (...a: any[]) => mockSlackPost(...a),
  enrichSlackInboundMedia: (...a: any[]) => mockSlackEnrich(...a),
}));
const mockDiscordReply: jest.Mock = jest.fn(async () => true);
jest.mock('./channels/discord', () => ({ ...jest.requireActual('./channels/discord'), discordReply: (...a: any[]) => mockDiscordReply(...a) }));
const mockWhatsapp: jest.Mock = jest.fn(async () => true);
jest.mock('./channels/whatsapp', () => ({ ...jest.requireActual('./channels/whatsapp'), whatsappSend: (...a: any[]) => mockWhatsapp(...a) }));
const mockEmailReply: jest.Mock = jest.fn(async () => true);
jest.mock('./channels/email', () => ({ ...jest.requireActual('./channels/email'), emailReply: (...a: any[]) => mockEmailReply(...a) }));

import crypto from 'crypto';
import express from 'express';
import { readFileSync } from 'fs';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { join } from 'path';
import prismaDefault from '../../../config/database';
import inboundRouter from './inbound.routes';
import { imessageInbound, imessageInboundConfig } from './inbound.controller';
import { inboundRawBody } from './raw-body';
import { emailSignature, metaSignature, slackSignature } from './signatures';
import { notices } from './notices';

const prisma = prismaDefault as any;
const fixtureText = (n: string) => readFileSync(join(__dirname, '__fixtures__', n), 'utf8');

const ENV_KEYS = [
  'SLACK_BOT_TOKEN', 'SLACK_SIGNING_SECRET', 'DISCORD_PUBLIC_KEY', 'DISCORD_GATEWAY_BOT_TOKEN',
  'WHATSAPP_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_APP_SECRET', 'WHATSAPP_VERIFY_TOKEN',
  'INBOUND_EMAIL_SECRET', 'INBOUND_EMAIL_ALLOWED_SENDERS', 'DIGBY_SMTP_USER', 'DIGBY_SMTP_PASS',
  'SIGNAL_API_URL', 'SIGNAL_NUMBER', 'SIGNAL_WEBHOOK_SECRET',
  'MATRIX_HOMESERVER_URL', 'MATRIX_ACCESS_TOKEN', 'MATRIX_USER_ID', 'MATRIX_WEBHOOK_SECRET',
  'HOME_ASSISTANT_URL', 'HOME_ASSISTANT_TOKEN', 'HOME_ASSISTANT_WEBHOOK_TOKEN',
];
const discordKeys = crypto.generateKeyPairSync('ed25519');
const DISCORD_PUB = (discordKeys.publicKey.export({ format: 'der', type: 'spki' }) as Buffer).subarray(-32).toString('hex');

function configureAll() {
  Object.assign(process.env, {
    SLACK_BOT_TOKEN: 'xoxb-test-bot-token', SLACK_SIGNING_SECRET: 'test-signing-secret',
    DISCORD_PUBLIC_KEY: DISCORD_PUB,
    WHATSAPP_TOKEN: 'test-whatsapp-token', WHATSAPP_PHONE_NUMBER_ID: '200000000000001', WHATSAPP_APP_SECRET: 'test-app-secret', WHATSAPP_VERIFY_TOKEN: 'test-verify-token',
    INBOUND_EMAIL_SECRET: 'test-inbound-secret', DIGBY_SMTP_USER: 'digby@digby.example.test', DIGBY_SMTP_PASS: 'test-smtp-pass',
  });
}

let server: Server;
let base: string;
beforeAll(async () => {
  const app = express();
  app.use('/api/digby/inbound', inboundRawBody); // app.ts: mountApi(app, '/inbound', inboundRawBody) BEFORE express.json
  app.use(express.json());
  app.use('/api/digby/inbound', inboundRouter);
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.on('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/digby/inbound`;
});
afterAll(async () => { await new Promise((r) => server.close(r)); });
beforeEach(() => {
  jest.clearAllMocks();
  for (const k of ENV_KEYS) delete process.env[k];
  for (const t of ['inboundChannelLink', 'inboundChannelSetting', 'iMessageAgent']) prisma[t].rows.length = 0;
});
afterAll(() => { for (const k of ENV_KEYS) delete process.env[k]; });

const flush = () => new Promise((r) => setTimeout(r, 20));
const now = () => String(Math.floor(Date.now() / 1000));
const slackHeaders = (body: string, ts = now()) => ({ 'content-type': 'application/json', 'x-slack-request-timestamp': ts, 'x-slack-signature': slackSignature('test-signing-secret', ts, body) });
const discordHeaders = (body: string, ts = now()) => ({ 'content-type': 'application/json', 'x-signature-timestamp': ts, 'x-signature-ed25519': crypto.sign(null, Buffer.from(ts + body), discordKeys.privateKey).toString('hex') });

describe('off by default: a channel with unset secrets answers 503 and processes nothing', () => {
  it.each([
    ['POST', '/slack/events'],
    ['POST', '/discord/interactions'],
    ['GET', '/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=x&hub.challenge=1'],
    ['POST', '/whatsapp/webhook'],
    ['POST', '/email'],
    ['POST', '/signal/webhook'],
    ['POST', '/matrix/events'],
    ['POST', '/homeassistant/webhook'],
  ])('%s %s', async (method, path) => {
    const res = await fetch(`${base}${path}`, { method, ...(method === 'POST' ? { body: '{}', headers: { 'content-type': 'application/json' } } : {}) });
    expect(res.status).toBe(503);
    expect(mockProcess).not.toHaveBeenCalled();
  });
});

describe('signature failures: ONE uniform 401, nothing processed', () => {
  beforeEach(configureAll);
  const UNIFORM = { error: 'invalid request signature' };

  it('Slack: missing headers, a bad MAC and a stale (replayed) timestamp all read the same', async () => {
    const body = fixtureText('slack-message-im.json');
    const stale = String(Math.floor(Date.now() / 1000) - 600);
    for (const headers of [
      { 'content-type': 'application/json' },
      { ...slackHeaders(body), 'x-slack-signature': `v0=${'0'.repeat(64)}` },
      slackHeaders(body, stale),
    ]) {
      const res = await fetch(`${base}/slack/events`, { method: 'POST', headers, body });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual(UNIFORM);
    }
    expect(mockProcess).not.toHaveBeenCalled();
  });

  it('Discord: a signature from another key, and none at all (Discord probes exactly this)', async () => {
    const body = JSON.stringify({ type: 1 });
    const other = crypto.generateKeyPairSync('ed25519');
    const ts = now();
    const forged = crypto.sign(null, Buffer.from(ts + body), other.privateKey).toString('hex');
    const variants: Array<Record<string, string>> = [{ 'content-type': 'application/json', 'x-signature-timestamp': ts, 'x-signature-ed25519': forged }, { 'content-type': 'application/json' }];
    for (const headers of variants) {
      const res = await fetch(`${base}/discord/interactions`, { method: 'POST', headers, body });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual(UNIFORM);
    }
  });

  it('WhatsApp and email', async () => {
    const wa = await fetch(`${base}/whatsapp/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=00' }, body: '{}' });
    expect(wa.status).toBe(401);
    expect(await wa.json()).toEqual(UNIFORM);
    const em = await fetch(`${base}/email`, { method: 'POST', headers: { 'content-type': 'message/rfc822', 'x-digby-timestamp': now(), 'x-digby-signature': 'v1=00' }, body: 'From: a@example.com\n\nhi' });
    expect(em.status).toBe(401);
    expect(await em.json()).toEqual(UNIFORM);
  });

  it('bounded bodies: an oversized webhook is refused (413) before any signature work', async () => {
    const big = JSON.stringify({ pad: 'x'.repeat(1024 * 1024 + 10) });
    const res = await fetch(`${base}/slack/events`, { method: 'POST', headers: slackHeaders(big), body: big });
    expect(res.status).toBe(413);
    expect(mockProcess).not.toHaveBeenCalled();
  });
});

describe('Slack', () => {
  beforeEach(configureAll);

  it('url_verification echoes the challenge once the request is signed', async () => {
    const body = JSON.stringify({ type: 'url_verification', challenge: 'c-123', token: 't' });
    const res = await fetch(`${base}/slack/events`, { method: 'POST', headers: slackHeaders(body), body });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ challenge: 'c-123' });
  });

  it('an event is ACKed at once, processed, and a notice goes back in place', async () => {
    mockProcess.mockResolvedValueOnce({ outcome: { status: 'unknown_sender', hinted: true }, notice: 'pair first' });
    const body = fixtureText('slack-message-im.json');
    const res = await fetch(`${base}/slack/events`, { method: 'POST', headers: slackHeaders(body), body });
    expect(res.status).toBe(200);
    await flush();
    expect(mockProcess).toHaveBeenCalledWith(expect.objectContaining({ channel: 'slack', externalUserId: 'T0TEAM001:U0USER001' }));
    expect(mockSlackPost).toHaveBeenCalledWith({ channelId: 'D0DMCHAN01', threadTs: undefined }, 'pair first');
  });

  it('a bot message is ACKed and dropped', async () => {
    const body = fixtureText('slack-bot-message.json');
    expect((await fetch(`${base}/slack/events`, { method: 'POST', headers: slackHeaders(body), body })).status).toBe(200);
    await flush();
    expect(mockProcess).not.toHaveBeenCalled();
  });

  const audioEventBody = () => {
    const baseEvt = JSON.parse(fixtureText('slack-message-im.json'));
    return JSON.stringify({
      ...baseEvt,
      event: {
        ...baseEvt.event,
        text: 'listen to this',
        ts: '1763572905.000400',
        event_ts: '1763572905.000400',
        files: [{
          name: 'memo.m4a',
          mimetype: 'audio/mp4',
          size: 2048,
          url_private_download: 'https://files.slack.com/files-pri/T0TEAM001-F0FILE001/download/memo.m4a',
        }],
      },
    });
  };

  it('does NOT enrich/download media for an UNPAIRED sender, but still passes the message to the pipeline', async () => {
    const body = audioEventBody();
    const res = await fetch(`${base}/slack/events`, { method: 'POST', headers: slackHeaders(body), body });
    expect(res.status).toBe(200);
    await flush();
    expect(mockSlackEnrich).not.toHaveBeenCalled();
    expect(mockProcess).toHaveBeenCalledWith(expect.objectContaining({
      channel: 'slack',
      externalUserId: 'T0TEAM001:U0USER001',
      attachments: [expect.objectContaining({ downloadUrl: 'https://files.slack.com/files-pri/T0TEAM001-F0FILE001/download/memo.m4a' })],
    }));
  });

  it('enriches media for a PAIRED sender (identity lookup mirrors the pipeline)', async () => {
    await prisma.inboundChannelLink.create({ data: { channel: 'slack', externalUserId: 'T0TEAM001:U0USER001', userId: 'u-ana' } });
    const body = audioEventBody();
    const res = await fetch(`${base}/slack/events`, { method: 'POST', headers: slackHeaders(body), body });
    expect(res.status).toBe(200);
    await flush();
    expect(mockSlackEnrich).toHaveBeenCalledTimes(1);
    expect(mockSlackEnrich.mock.calls[0][0]).toMatchObject({ channel: 'slack', externalUserId: 'T0TEAM001:U0USER001' });
    expect(mockProcess).toHaveBeenCalledWith(expect.objectContaining({ channel: 'slack', text: 'listen to this [enriched]' }));
  });
});

describe('Discord', () => {
  beforeEach(configureAll);

  it('PING → PONG', async () => {
    const body = JSON.stringify({ type: 1, id: '1', application_id: '2', token: 't', version: 1 });
    const res = await fetch(`${base}/discord/interactions`, { method: 'POST', headers: discordHeaders(body), body });
    expect(await res.json()).toEqual({ type: 1 });
  });

  it('an unpaired sender gets the pairing instruction privately, at once, and nothing is queued', async () => {
    const body = fixtureText('discord-slash-command.json');
    const res = await fetch(`${base}/discord/interactions`, { method: 'POST', headers: discordHeaders(body), body });
    expect(await res.json()).toEqual({ type: 4, data: { content: notices.pairingInstruction('discord'), flags: 64, allowed_mentions: { parse: [] } } });
    expect(mockProcess).not.toHaveBeenCalled();
  });

  it('a paired sender gets a DEFERRED ACK inside the 3 seconds; the answer arrives later through the follow-up', async () => {
    await prisma.inboundChannelLink.create({ data: { channel: 'discord', externalUserId: '1300000000000000500', userId: 'u-ana' } });
    const body = fixtureText('discord-slash-command.json');
    const res = await fetch(`${base}/discord/interactions`, { method: 'POST', headers: discordHeaders(body), body });
    expect(await res.json()).toEqual({ type: 5, data: { flags: 0 } });
    await flush();
    expect(mockProcess).toHaveBeenCalledWith(expect.objectContaining({ channel: 'discord', text: 'Summarise the last release notes' }));
    expect(mockDiscordReply).not.toHaveBeenCalled(); // queued → the run's finalize edits the deferred message
  });

  it('pairing defers PRIVATELY and the deferred message is always edited (never left "thinking")', async () => {
    mockProcess.mockResolvedValueOnce({ outcome: { status: 'pairing_failed' }, notice: 'bad code' });
    const cmd = JSON.parse(fixtureText('discord-slash-command.json'));
    const body = JSON.stringify({ ...cmd, data: { ...cmd.data, options: [{ name: 'pair', type: 3, value: 'ABCD2345' }] } });
    const res = await fetch(`${base}/discord/interactions`, { method: 'POST', headers: discordHeaders(body), body });
    expect(await res.json()).toEqual({ type: 5, data: { flags: 64 } });
    await flush();
    expect(mockDiscordReply).toHaveBeenCalledWith(expect.objectContaining({ interactionToken: 'test-interaction-token-guild' }), 'bad code');
  });
});

describe('WhatsApp', () => {
  beforeEach(configureAll);

  it('the subscription handshake echoes hub.challenge only for the right verify token', async () => {
    const ok = await fetch(`${base}/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=test-verify-token&hub.challenge=1158201444`);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe('1158201444');
    const bad = await fetch(`${base}/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1`);
    expect(bad.status).toBe(403);
  });

  it('a signed change notification is ACKed and each message processed', async () => {
    const body = fixtureText('whatsapp-text.json');
    const res = await fetch(`${base}/whatsapp/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': metaSignature('test-app-secret', body) }, body });
    expect(res.status).toBe(200);
    await flush();
    expect(mockProcess).toHaveBeenCalledWith(expect.objectContaining({ channel: 'whatsapp', providerMessageId: 'wamid.TEST0001' }));
  });
});

describe('inbound email', () => {
  beforeEach(configureAll);
  const post = (raw: string) => {
    const ts = now();
    return fetch(`${base}/email`, { method: 'POST', headers: { 'content-type': 'message/rfc822', 'x-digby-timestamp': ts, 'x-digby-signature': emailSignature('test-inbound-secret', ts, raw) }, body: raw });
  };

  it('a signed RFC 822 message is parsed and processed', async () => {
    const res = await post(fixtureText('gmail-alternative.eml'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, status: 'queued' });
    expect(mockProcess).toHaveBeenCalledWith(expect.objectContaining({ channel: 'email', externalUserId: 'ana@example.com', externalThreadId: '<CAF0001-root@mail.example.com>' }));
  });

  it('auto-replies are accepted (202) and dropped', async () => {
    const res = await post('From: ana@example.com\nAuto-Submitted: auto-replied\nSubject: Out of office\n\nAway');
    expect(res.status).toBe(202);
    expect(mockProcess).not.toHaveBeenCalled();
  });

  it('only a successful PAIRING is answered by email (other fixed lines would be backscatter)', async () => {
    mockProcess.mockResolvedValueOnce({ outcome: { status: 'pairing_failed' }, notice: 'bad code' });
    await post('From: ana@example.com\nSubject: pair ABCD2345\n\nx');
    expect(mockEmailReply).not.toHaveBeenCalled();
    mockProcess.mockResolvedValueOnce({ outcome: { status: 'paired', userId: 'u' }, notice: 'paired!' });
    await post('From: ana@example.com\nSubject: pair ABCD2345\nMessage-ID: <p2@example.com>\n\nx');
    expect(mockEmailReply).toHaveBeenCalledWith(expect.objectContaining({ to: 'ana@example.com' }), 'paired!');
  });

  it('a processing error is a 500 so the relay retries (the ledger dedupes the retry)', async () => {
    mockProcess.mockRejectedValueOnce(new Error('db down'));
    expect((await post('From: ana@example.com\nSubject: hi\n\nhello')).status).toBe(500);
  });
});

describe('user routes', () => {
  beforeEach(configureAll);

  it('GET /channels: every channel, configured state, env names + webhook URLs only for admins', async () => {
    await prisma.inboundChannelLink.create({ data: { channel: 'slack', externalUserId: 'T1:U1', userId: 'u-ana', displayName: '<@U1>' } });
    delete process.env.WHATSAPP_TOKEN;
    const res = await fetch(`${base}/channels`, { headers: { 'x-test-user': 'u-ana' } });
    const { data } = (await res.json()) as any;
    expect(data.map((c: any) => c.channel)).toEqual([
      'slack', 'discord', 'whatsapp', 'email', 'imessage', 'signal', 'matrix', 'homeassistant',
    ]);
    expect(data[0]).toMatchObject({ channel: 'slack', configured: true, enabled: true, linked: { displayName: '<@U1>' } });
    expect(data[0].missing).toBeUndefined();
    expect(data[2]).toMatchObject({ channel: 'whatsapp', configured: false, linked: null });
    expect(data[4]).toMatchObject({ channel: 'imessage', agentPaired: false, allowlist: [], allowGroups: false });
    const admin = (await (await fetch(`${base}/channels`, { headers: { 'x-test-user': 'u-ana', 'x-test-admin': '1' } })).json()) as any;
    expect(admin.data[2].missing).toEqual(['WHATSAPP_TOKEN']);
    expect(admin.data[0].webhookUrl).toMatch(/\/api\/digby\/inbound\/slack\/events$/);
  });

  it('pairing codes: minted for a configured channel, refused for iMessage and unconfigured channels; kids are rejected', async () => {
    const ok = await fetch(`${base}/slack/pairing-code`, { method: 'POST', headers: { 'x-test-user': 'u-ana' } });
    const body = (await ok.json()) as any;
    expect(body.data.code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
    expect(body.data.send).toBe(`pair ${body.data.code}`);
    expect((await fetch(`${base}/imessage/pairing-code`, { method: 'POST', headers: { 'x-test-user': 'u-ana' } })).status).toBe(400);
    delete process.env.DISCORD_PUBLIC_KEY;
    expect((await fetch(`${base}/discord/pairing-code`, { method: 'POST', headers: { 'x-test-user': 'u-ana' } })).status).toBe(400);
    expect((await fetch(`${base}/nope/pairing-code`, { method: 'POST', headers: { 'x-test-user': 'u-ana' } })).status).toBe(404);
    expect((await fetch(`${base}/slack/pairing-code`, { method: 'POST', headers: { 'x-test-user': 'u-kid', 'x-test-child': '1' } })).status).toBe(403);
    expect((await fetch(`${base}/slack/pairing-code`, { method: 'POST' })).status).toBe(401);
  });

  it('PATCH: enable/disable any channel; the allowlist is iMessage-only and normalised', async () => {
    const off = await fetch(`${base}/slack`, { method: 'PATCH', headers: { 'x-test-user': 'u-ana', 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }) });
    expect(((await off.json()) as any).data).toEqual({ channel: 'slack', enabled: false });
    expect((await fetch(`${base}/slack`, { method: 'PATCH', headers: { 'x-test-user': 'u-ana', 'content-type': 'application/json' }, body: JSON.stringify({ allowlist: ['+15551234567'] }) })).status).toBe(400);
    const im = await fetch(`${base}/imessage`, { method: 'PATCH', headers: { 'x-test-user': 'u-ana', 'content-type': 'application/json' }, body: JSON.stringify({ allowlist: [{ handle: '+1 (555) 123-4567', label: 'Mom' }, 'Friend@Example.com', 'junk'], allowGroups: false }) });
    expect(((await im.json()) as any).data).toEqual({ channel: 'imessage', enabled: true, allowlist: [{ handle: '+15551234567', label: 'Mom' }, { handle: 'friend@example.com' }], allowGroups: false });
  });

  it('DELETE /:channel/link unpairs only the caller', async () => {
    await prisma.inboundChannelLink.create({ data: { channel: 'slack', externalUserId: 'T1:U1', userId: 'u-ana' } });
    await prisma.inboundChannelLink.create({ data: { channel: 'slack', externalUserId: 'T1:U2', userId: 'u-bob' } });
    const res = await fetch(`${base}/slack/link`, { method: 'DELETE', headers: { 'x-test-user': 'u-ana' } });
    expect(((await res.json()) as any).data).toEqual({ removed: 1 });
    expect(prisma.inboundChannelLink.rows.map((r: any) => r.userId)).toEqual(['u-bob']);
  });
});

describe('iMessage agent routes (agent-token auth is applied by the imessage router)', () => {
  const resStub = () => {
    const r: any = { statusCode: 200, body: undefined };
    r.status = (c: number) => { r.statusCode = c; return r; };
    r.json = (b: any) => { r.body = b; return r; };
    return r;
  };

  it('inbound-config returns only the owner allowlist, and "enabled" only when it is non-empty', async () => {
    let res = resStub();
    await imessageInboundConfig({ agent: { id: 'a1', userId: 'u-owner' } } as any, res);
    expect(res.body).toEqual({ enabled: false, allowlist: [], allowGroups: false, pollSeconds: 10 });
    await prisma.inboundChannelSetting.create({ data: { userId: 'u-owner', channel: 'imessage', allowlist: [{ handle: '+15551234567' }] } });
    res = resStub();
    await imessageInboundConfig({ agent: { id: 'a1', userId: 'u-owner' } } as any, res);
    expect(res.body).toEqual({ enabled: true, allowlist: ['+15551234567'], allowGroups: false, pollSeconds: 10 });
  });

  it('inbound posts each message to the pipeline with the agent owner stamped', async () => {
    const res = resStub();
    await imessageInbound({ agent: { id: 'a1', userId: 'u-owner' }, body: { messages: [{ guid: 'g1', handle: '+15551234567', text: 'hi' }] } } as any, res);
    expect(res.body).toEqual({ ok: true, accepted: 1, outcomes: ['queued'] });
    expect(mockProcess).toHaveBeenCalledWith(expect.objectContaining({ channel: 'imessage', ownerUserId: 'u-owner', providerMessageId: 'u-owner:g1' }));
    const anon = resStub();
    await imessageInbound({ body: {} } as any, anon);
    expect(anon.statusCode).toBe(401);
  });
});
