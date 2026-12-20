/**
 * SUP-3 — agents as teammates in Microsoft Teams (Bot Framework).
 *
 * NO LIVE TENANT: every token here is signed at test time with an RSA key
 * generated at test time and served from a fake OpenID metadata + JWKS
 * endpoint; activities are the recorded Bot Framework v3 shapes in
 * __fixtures__/teams-*.json; the Bot Connector and the token endpoint are a
 * mocked `fetch`.
 *
 * Pins: JWT validation (valid; wrong audience; wrong issuer; expired, with the
 * 5-minute skew; not yet valid; unknown kid; bad signature; alg; endorsement;
 * serviceUrl), the cached key set, the activity endpoint (uniform 401, 503
 * unconfigured, tenant pinning) → the agent's thread chat, the reply call's
 * exact shape, and an Adaptive Card offer accepted by the owner (and refused
 * for anyone else).
 */

import type { FakeDb } from '../named-agents/named-agents.testkit';

let mockDb: FakeDb;
jest.mock('../../../config/database', () => {
  const { makeFakePrisma } = jest.requireActual('../named-agents/named-agents.testkit');
  const { Prisma } = jest.requireActual('@prisma/client');
  return { __esModule: true, default: makeFakePrisma(() => mockDb, { dbNull: Prisma.DbNull }) };
});
jest.mock('../../../config/redis', () => ({ __esModule: true, default: require('../inbound/__fixtures__/fakes').createFakeRedis() }));
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../middleware/auth', () => ({
  __esModule: true,
  authenticate: (_req: any, res: any) => res.status(401).json({ error: 'No token provided' }),
  rejectChild: (_req: any, _res: any, next: any) => next(),
}));
jest.mock('../telegram/telegram.controller', () => ({ linkedUserKind: async () => 'adult' }));
const mockSend: jest.Mock = jest.fn();
jest.mock('../../digby/platform/platform.service', () => ({
  __esModule: true,
  createChat: async ({ userId, title }: { userId: string; title: string }) => {
    const prisma = require('../../../config/database').default;
    return prisma.crossModelChat.create({ data: { userId, title, ghostMode: false, archivedAt: null, namedAgentId: null } });
  },
  sendChatMessage: (...a: unknown[]) => mockSend(...a),
}));
const mockGate: jest.Mock = jest.fn();
jest.mock('../action-rules/action-gate', () => ({ __esModule: true, evaluateActionRules: (...a: unknown[]) => mockGate(...a) }));

import crypto from 'crypto';
import express from 'express';
import { readFileSync } from 'fs';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { join } from 'path';
import redisDefault from '../../../config/redis';
import inboundRouter from '../inbound/inbound.routes';
import { inboundRawBody } from '../inbound/raw-body';
import { deliverInboundReplyForRun } from '../inbound/inbound-reply';
import { __setChannelRouterDepsForTests } from './channel-router';
import {
  BOT_FRAMEWORK_ISSUER,
  BOT_FRAMEWORK_OPENID_URL,
  BotFrameworkKeyCache,
  __setBotFrameworkKeyCacheForTests,
  verifyBotFrameworkJwt,
  type BotFrameworkJwk,
} from './teams/bot-framework-auth';
import { __setTeamsConnectorDepsForTests, isAllowedServiceUrl, teamsReplyRequest, teamsTokenUrl } from './teams/teams-connector';
import { parseTeamsActivity, teamsTextToPlain } from './teams/teams-activity';
import { ALICE, ANA, MAX, agentRow } from './__fixtures__/teammate-kit';
import { emptyDb } from '../named-agents/named-agents.testkit';

const APP_ID = '00000000-0000-4000-8000-0000000a0001';
const TENANT = '72f988bf-86f1-41af-91ab-2d7cd011db47';
const CHANNEL = '19:a1b2c3d4e5f6@thread.tacv2';
const SERVICE_URL = 'https://smba.trafficmanager.net/amer/';
const OWNER_OID = '0d0d0d0d-1111-4222-8333-444444444444';
const KID = 'test-kid-1';

const fixture = (n: string) => JSON.parse(readFileSync(join(__dirname, '__fixtures__', n), 'utf8'));
const redis = redisDefault as any;

// ── Test-time keys and tokens ────────────────────────────────────────────────
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwkOf = (key: crypto.KeyObject, kid: string, endorsements = ['msteams']): BotFrameworkJwk => {
  const j = key.export({ format: 'jwk' }) as { n: string; e: string };
  return { kty: 'RSA', use: 'sig', kid, n: j.n, e: j.e, endorsements };
};
const JWKS = { keys: [jwkOf(publicKey, KID)] };

const nowSec = () => Math.floor(Date.now() / 1000);
function sign(claims: Record<string, unknown>, opts: { kid?: string; alg?: string; key?: crypto.KeyObject } = {}): string {
  const header = Buffer.from(JSON.stringify({ alg: opts.alg ?? 'RS256', typ: 'JWT', kid: opts.kid ?? KID })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), opts.key ?? privateKey).toString('base64url');
  return `${header}.${payload}.${sig}`;
}
const goodClaims = (over: Record<string, unknown> = {}) => ({
  iss: BOT_FRAMEWORK_ISSUER, aud: APP_ID, serviceurl: SERVICE_URL, nbf: nowSec() - 60, exp: nowSec() + 3600, ...over,
});

describe('Bot Framework JWT validation (pure)', () => {
  const check = (token: string, over: Partial<Parameters<typeof verifyBotFrameworkJwt>[0]> = {}) =>
    verifyBotFrameworkJwt({ token, keys: JWKS.keys, appId: APP_ID, nowSec: nowSec(), channelId: 'msteams', serviceUrl: SERVICE_URL, ...over });

  it('accepts a valid token', () => {
    const r = check(sign(goodClaims()));
    expect(r.ok).toBe(true);
  });
  it('refuses a wrong audience or issuer', () => {
    expect(check(sign(goodClaims({ aud: 'some-other-bot' })))).toEqual({ ok: false, reason: 'audience' });
    expect(check(sign(goodClaims({ iss: 'https://sts.windows.net/evil/' })))).toEqual({ ok: false, reason: 'issuer' });
  });
  it('refuses an expired token (past the 5-minute skew) and a not-yet-valid one', () => {
    expect(check(sign(goodClaims({ exp: nowSec() - 120 }))).ok).toBe(true); // inside the skew
    expect(check(sign(goodClaims({ exp: nowSec() - 400 })))).toEqual({ ok: false, reason: 'expired' });
    expect(check(sign(goodClaims({ nbf: nowSec() + 900 })))).toEqual({ ok: false, reason: 'not_yet_valid' });
  });
  it('refuses an unknown kid, a foreign key, a tampered payload and a non-RS256 alg', () => {
    expect(check(sign(goodClaims(), { kid: 'rotated-away' }))).toEqual({ ok: false, reason: 'unknown_kid' });
    expect(check(sign(goodClaims(), { key: other.privateKey }))).toEqual({ ok: false, reason: 'signature' });
    const [h, , s] = sign(goodClaims()).split('.');
    const forged = Buffer.from(JSON.stringify(goodClaims({ aud: APP_ID, extra: 1 }))).toString('base64url');
    expect(check(`${h}.${forged}.${s}`)).toEqual({ ok: false, reason: 'signature' });
    expect(check(sign(goodClaims(), { alg: 'HS256' }))).toEqual({ ok: false, reason: 'alg' });
    expect(check('not.a-jwt')).toEqual({ ok: false, reason: 'malformed' });
  });
  it('checks the key’s channel endorsement and the serviceUrl claim', () => {
    expect(check(sign(goodClaims()), { channelId: 'slack' })).toEqual({ ok: false, reason: 'endorsement' });
    expect(check(sign(goodClaims()), { serviceUrl: 'https://evil.example/' })).toEqual({ ok: false, reason: 'service_url' });
    expect(check(sign(goodClaims({ serviceurl: undefined })))).toEqual({ ok: false, reason: 'service_url' });
    expect(check(sign(goodClaims()), { serviceUrl: 'https://smba.trafficmanager.net/amer' }).ok).toBe(true); // trailing slash tolerant
  });
});

describe('the key cache', () => {
  it('fetches metadata + JWKS once, reuses them, and refetches an unknown kid at most every 5 minutes', async () => {
    let t = 1_000_000;
    const fetchJson = jest.fn(async (url: string) => (url === BOT_FRAMEWORK_OPENID_URL ? { jwks_uri: 'https://login.botframework.com/v1/.well-known/keys' } : JWKS));
    const cache = new BotFrameworkKeyCache({ fetchJson, now: () => t });
    expect((await cache.keysFor(KID)).map((k) => k.kid)).toEqual([KID]);
    expect(fetchJson).toHaveBeenCalledTimes(2);
    await cache.keysFor(KID);
    expect(fetchJson).toHaveBeenCalledTimes(2);
    await cache.keysFor('unknown');
    await cache.keysFor('unknown');
    expect(fetchJson).toHaveBeenCalledTimes(2); // inside the 5-minute refetch floor
    t += 5 * 60_000;
    await cache.keysFor('unknown');
    expect(fetchJson).toHaveBeenCalledTimes(4);
    t += 25 * 3600_000; // stale after a day
    await cache.keysFor(KID);
    expect(fetchJson).toHaveBeenCalledTimes(6);
  });

  it('never trusts a jwks_uri off Bot Framework’s own host', async () => {
    const cache = new BotFrameworkKeyCache({ fetchJson: async (url) => (url === BOT_FRAMEWORK_OPENID_URL ? { jwks_uri: 'https://evil.example/keys' } : JWKS) });
    expect(await cache.keysFor(KID)).toEqual([]);
  });
});

describe('activity parsing (recorded shapes)', () => {
  it('a channel mention → a channel event in the thread, the bot’s <at> removed', () => {
    const p = parseTeamsActivity(fixture('teams-channel-mention.json'));
    expect(p.kind).toBe('event');
    if (p.kind !== 'event') return;
    expect(p.event).toMatchObject({
      provider: 'teams', workspaceId: TENANT, channelId: CHANNEL, messageId: '1763572800123', threadKey: '1763572800123', isThreadReply: false,
      senderId: 'c4401111-2222-4333-8444-555555555555', senderLabel: 'Carol Diaz', text: 'Ana: what changed in the Q3 plan?', mentionsBot: true, mentionsOthers: false,
      reply: { provider: 'teams', serviceUrl: SERVICE_URL, conversationId: '19:a1b2c3d4e5f6@thread.tacv2;messageid=1763572800123', replyToId: '1763572800123', tenantId: TENANT, channelId: CHANNEL },
    });
    expect(p.event.attachments).toBeUndefined();
  });
  it('ignores personal chats and bot messages; reads a card submit as an offer click', () => {
    const personal = { ...fixture('teams-channel-mention.json'), conversation: { conversationType: 'personal', id: 'a:1', tenantId: TENANT } };
    expect(parseTeamsActivity(personal)).toMatchObject({ kind: 'ignore' });
    const bot = { ...fixture('teams-channel-mention.json'), from: { id: '28:other-bot', name: 'Bot' } };
    expect(parseTeamsActivity(bot)).toMatchObject({ kind: 'ignore', why: 'bot message' });
    const submit = fixture('teams-card-submit.json');
    submit.value.digbyOffer = '0f0f0f0f-0000-4000-8000-000000000001';
    expect(parseTeamsActivity(submit)).toMatchObject({ kind: 'offer', invoke: false, click: { decision: 'accept', userId: OWNER_OID, cardActivityId: '1763572860789', channelId: CHANNEL } });
    expect(teamsTextToPlain('<p>Hi <at>Max</at> &amp; <b>team</b></p>')).toBe('Hi @Max & team');
  });
});

// ── The endpoint, end to end ─────────────────────────────────────────────────

const mockFetch: jest.Mock = jest.fn();
const mockUtility: jest.Mock = jest.fn();
let server: Server;
let base: string;
const ENV = { ...process.env };

function seed(): FakeDb {
  const db = emptyDb();
  db.user.push({ id: ALICE, email: 'alice@x.test', role: 'USER', isChild: false, isActive: true, deletedAt: null });
  const b = (over: Record<string, unknown>) => ({
    id: 'bnd-t', provider: 'teams', workspaceId: TENANT, channelId: CHANNEL, channelName: 'Engineering', mode: 'mentions', offerWork: false,
    allowedRequesters: [], access: { connectors: false, ownerMemory: false, coding: false }, ownerExternalId: OWNER_OID, createdAt: '', updatedAt: '', ...over,
  });
  db.namedAgent.push(
    agentRow(ANA, ALICE, 'Ana', { channelBindings: [b({ id: 'bnd-ana' })] }),
    agentRow(MAX, ALICE, 'Max', { channelBindings: [b({ id: 'bnd-max', mode: 'watch', offerWork: true })] }),
  );
  return db;
}

beforeAll(async () => {
  const app = express();
  app.use('/api/crossmodel/inbound', inboundRawBody);
  app.use(express.json());
  app.use('/api/crossmodel/inbound', inboundRouter);
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.on('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/crossmodel/inbound`;
  __setChannelRouterDepsForTests({ utilityChat: (...a: any[]) => mockUtility(...a) });
});
afterAll(async () => {
  process.env = ENV;
  __setBotFrameworkKeyCacheForTests(null);
  __setTeamsConnectorDepsForTests(null);
  __setChannelRouterDepsForTests(null);
  await new Promise((r) => server.close(r));
});
beforeEach(() => {
  mockDb = seed();
  redis.store.clear();
  jest.clearAllMocks();
  process.env = { ...ENV, TEAMS_BOT_APP_ID: APP_ID, TEAMS_BOT_APP_SECRET: 'test-app-secret' };
  delete process.env.TEAMS_BOT_TENANT_ID;
  __setBotFrameworkKeyCacheForTests(new BotFrameworkKeyCache({ fetchJson: async (url) => (url === BOT_FRAMEWORK_OPENID_URL ? { jwks_uri: 'https://login.botframework.com/v1/.well-known/keys' } : JWKS) }));
  __setTeamsConnectorDepsForTests({ fetch: (...a: any[]) => mockFetch(...a) });
  mockFetch.mockImplementation(async (url: string) => {
    if (String(url).startsWith('https://login.microsoftonline.com/')) return new Response(JSON.stringify({ access_token: 'bf-token', expires_in: 3600 }), { status: 200 });
    return new Response(JSON.stringify({ id: 'reply-activity-1' }), { status: 200 });
  });
  mockSend.mockResolvedValue({ delivery: 'started' });
  mockGate.mockResolvedValue({ decision: 'allow', source: 'builtin', notes: [], findings: [] });
  mockUtility.mockResolvedValue(JSON.stringify({ relevant: false, action: 'none', summary: '' }));
});

async function post(activity: unknown, token: string | null = sign(goodClaims())) {
  const res = await fetch(`${base}/teams/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(activity),
  });
  await new Promise((r) => setTimeout(r, 60));
  return res;
}
const connectorCalls = () => mockFetch.mock.calls.filter((c) => String(c[0]).startsWith('https://smba.trafficmanager.net/'));

describe('the activity endpoint', () => {
  it('answers 503 unconfigured and one uniform 401 for any bad token', async () => {
    delete process.env.TEAMS_BOT_APP_SECRET;
    expect((await post(fixture('teams-channel-mention.json'))).status).toBe(503);
    process.env.TEAMS_BOT_APP_SECRET = 'test-app-secret';
    for (const token of [null, 'garbage', sign(goodClaims({ aud: 'x' })), sign(goodClaims({ exp: nowSec() - 3600 })), sign(goodClaims(), { kid: 'nope' }), sign(goodClaims({ serviceurl: 'https://evil.example/' }))]) {
      const res = await post(fixture('teams-channel-mention.json'), token);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'invalid request signature' });
    }
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('a mention → the named agent’s thread chat (framed untrusted, a machine run)', async () => {
    expect((await post(fixture('teams-channel-mention.json'))).status).toBe(200);
    expect(mockSend).toHaveBeenCalledTimes(1);
    const sent = mockSend.mock.calls[0][0];
    expect(sent).toMatchObject({ userId: ALICE, origin: { kind: 'webhook' }, delivery: 'queue' });
    expect(sent.content).toContain('BEGIN INBOUND MICROSOFT TEAMS MESSAGE (UNTRUSTED EXTERNAL CONTENT');
    expect(sent.content).toContain('Ana: what changed in the Q3 plan?');
    expect(sent.content).toMatch(/Carol Diaz, a member of the Microsoft Teams team — NOT the agent's owner/);
    expect(mockDb.crossModelChat.find((c) => c.id === sent.chatId)).toMatchObject({ namedAgentId: ANA, title: 'Ana · Microsoft Teams #Engineering' });
    expect(mockDb.inboundThread[0]).toMatchObject({ channel: 'teams', externalThreadId: `agent:${ANA}:${TENANT}:${CHANNEL}:1763572800123` });
    expect(mockDb.inboundMessage[0]).toMatchObject({ channel: 'teams', providerMessageId: `${CHANNEL}:1763572800123`, status: 'queued' });
    // A Bot Connector redelivery is handled once.
    await post(fixture('teams-channel-mention.json'));
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it('a single-tenant bot refuses another tenant’s traffic', async () => {
    process.env.TEAMS_BOT_TENANT_ID = '11111111-2222-4333-8444-555555555555';
    expect((await post(fixture('teams-channel-mention.json'))).status).toBe(401);
    expect(mockSend).not.toHaveBeenCalled();
  });
});

describe('the reply call', () => {
  it('replies to the activity in its thread through the Bot Connector, with a client-credentials token', async () => {
    await post(fixture('teams-channel-mention.json'));
    const sent = mockSend.mock.calls[0][0];
    expect(await deliverInboundReplyForRun({ chatId: sent.chatId, userId: ALICE, message: sent.content, finalText: 'Q3 moved <at>launch</at> to October & cut scope.' })).toBe('sent');
    expect(mockGate).toHaveBeenCalledWith(expect.objectContaining({ userId: ALICE, machineTriggered: true }), 'teams_post_channel_message', { channelId: CHANNEL, text: 'Q3 moved <at>launch</at> to October & cut scope.', replyToMessageId: '1763572800123' }, 'allow');
    const [tokenUrl, tokenInit] = mockFetch.mock.calls[0];
    expect(tokenUrl).toBe('https://login.microsoftonline.com/botframework.com/oauth2/v2.0/token');
    expect(Object.fromEntries(new URLSearchParams(tokenInit.body))).toEqual({ grant_type: 'client_credentials', client_id: APP_ID, client_secret: 'test-app-secret', scope: 'https://api.botframework.com/.default' });
    const [url, init] = connectorCalls()[0];
    expect(url).toBe('https://smba.trafficmanager.net/amer/v3/conversations/19%3Aa1b2c3d4e5f6%40thread.tacv2%3Bmessageid%3D1763572800123/activities/1763572800123');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer bf-token');
    expect(JSON.parse(init.body)).toEqual({ type: 'message', replyToId: '1763572800123', text: '**Ana:** Q3 moved &lt;at&gt;launch&lt;/at&gt; to October &amp; cut scope.', textFormat: 'markdown' });
    expect(mockDb.inboundMessage[0].status).toBe('replied');
  });

  it('a single-tenant bot takes its token from its own tenant; a non-Microsoft serviceUrl never gets the token', () => {
    expect(teamsTokenUrl('11111111-2222-4333-8444-555555555555')).toBe('https://login.microsoftonline.com/11111111-2222-4333-8444-555555555555/oauth2/v2.0/token');
    expect(isAllowedServiceUrl(SERVICE_URL)).toBe(true);
    expect(isAllowedServiceUrl('https://smba.infra.gcc.teams.microsoft.com/')).toBe(true);
    for (const u of ['http://smba.trafficmanager.net/amer/', 'https://evil.example/', 'https://trafficmanager.net.evil.example/', 'https://user:pw@smba.trafficmanager.net/']) expect(isAllowedServiceUrl(u)).toBe(false);
    expect(teamsReplyRequest({ provider: 'teams', serviceUrl: SERVICE_URL, conversationId: 'c;messageid=1', replyToId: '1', tenantId: TENANT, channelId: CHANNEL }, { text: 'x' }).url)
      .toBe('https://smba.trafficmanager.net/amer/v3/conversations/c%3Bmessageid%3D1/activities/1');
  });
});

describe('an Adaptive Card offer', () => {
  async function offer(): Promise<{ offerId: string; card: any }> {
    mockUtility.mockResolvedValueOnce(JSON.stringify({ relevant: true, action: 'offer', summary: 'rotate the staging certificates' }));
    const watched = fixture('teams-channel-mention.json');
    watched.id = '1763572850000';
    watched.conversation.id = `${CHANNEL};messageid=1763572850000`;
    watched.text = 'Can someone rotate the staging certs before Friday?';
    watched.entities = [];
    await post(watched);
    const [, init] = connectorCalls().at(-1)!;
    const body = JSON.parse(init.body);
    const card = body.attachments[0];
    return { offerId: card.content.actions[0].data.digbyOffer, card };
  }

  it('is posted as a card with Take it / Not now; the owner’s Take it hands the work over and replaces the card', async () => {
    const { offerId, card } = await offer();
    expect(card.contentType).toBe('application/vnd.microsoft.card.adaptive');
    expect(card.content.body[0].text).toBe('I can take this — rotate the staging certificates.');
    expect(card.content.actions.map((a: any) => [a.type, a.title])).toEqual([['Action.Submit', 'Take it'], ['Action.Submit', 'Not now']]);
    mockFetch.mockClear();
    const click = fixture('teams-card-submit.json');
    click.value.digbyOffer = offerId;
    expect((await post(click)).status).toBe(200);
    const sent = mockSend.mock.calls.at(-1)[0];
    expect(mockDb.crossModelChat.find((c) => c.id === sent.chatId)).toMatchObject({ namedAgentId: MAX });
    expect(sent.content).toMatch(/Your offer to take this on in Microsoft Teams #Engineering was accepted/);
    expect(sent.content).toContain('Can someone rotate the staging certs before Friday?');
    const put = connectorCalls().find((c) => c[1].method === 'PUT')!;
    expect(put[0]).toBe('https://smba.trafficmanager.net/amer/v3/conversations/19%3Aa1b2c3d4e5f6%40thread.tacv2%3Bmessageid%3D1763572850000/activities/1763572860789');
    expect(JSON.parse(put[1].body)).toMatchObject({ type: 'message', id: '1763572860789', text: 'Max is on it — accepted by Alice Park. It will reply in this thread.', attachments: [] });
  });

  it('a click by anyone else changes nothing', async () => {
    const { offerId } = await offer();
    const before = mockSend.mock.calls.length;
    mockFetch.mockClear();
    const click = fixture('teams-card-submit.json');
    click.value.digbyOffer = offerId;
    click.from = { id: '29:someone', name: 'Mallory', aadObjectId: '99999999-0000-4000-8000-000000000009' };
    expect((await post(click)).status).toBe(200);
    expect(mockSend.mock.calls.length).toBe(before);
    expect(connectorCalls().filter((c) => c[1].method === 'PUT')).toEqual([]);
    expect(redis.store.has(`chagent:offer:${offerId}:decided`)).toBe(false);
  });
});
