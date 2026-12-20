/**
 * SUP-3 — agents as teammates in Slack, through the AGT-2 pipeline's parts:
 * the verified Events API body → the router → the agent's thread chat (ledger,
 * frame, queue) → the run's answer → back in the thread (SUP-1 first).
 *
 * Real: the router, triage plumbing, claims (on an in-memory Redis), offers,
 * dispatch, the frame, inbound-reply → channel-reply, the runtime loader and
 * the memory tools, the interactivity endpoint (signature + parse) over HTTP.
 * Mocked: the database (the SUP-2 fake that evaluates real WHERE clauses),
 * the platform send / create-chat seam, the SUP-1 gate verdict, the inbox
 * staging, Slack's HTTP API (axios) and the utility model.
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
jest.mock('../view/view-mode', () => ({ isAdminViewer: () => false }));
jest.mock('../telegram/telegram.controller', () => ({
  linkedUserKind: async (id: string) => {
    const u = (require('../../../config/database').default as any);
    const row = await u.user.findUnique({ where: { id }, select: { isChild: true } });
    return !row ? 'missing' : row.isChild ? 'child' : 'adult';
  },
}));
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
const mockStage: jest.Mock = jest.fn(async () => ({ confirmationId: 'cf_1', summary: 's', expiresInMinutes: 1, expiresAt: 0 }));
jest.mock('../../digby/platform/pending-confirmations', () => ({ __esModule: true, registerPendingConfirmation: (...a: unknown[]) => mockStage(...a) }));
const mockAxios: jest.Mock = jest.fn();
jest.mock('axios', () => ({ __esModule: true, default: { post: (...a: unknown[]) => mockAxios(...a) } }));

import express from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import redisDefault from '../../../config/redis';
import { routeSlackEventBody } from './teammate.controller';
import { routeChannelEvent, __setChannelRouterDepsForTests } from './channel-router';
import { parseSlackChannelEvent, encodeOfferValue, SLACK_OFFER_ACCEPT, SLACK_OFFER_DECLINE } from './slack-teammate';
import { deliverInboundReplyForRun } from '../inbound/inbound-reply';
import { postHeldChannelReply, HELD_NOTICE, HELD_REPLY_TOOL } from './channel-reply';
import { loadNamedAgentForRun } from '../named-agents/named-agent-runtime';
import { runNamedAgentMemoryTool } from '../named-agents/named-agent-memory';
import { CHANNEL_LIMITS } from './channel-binding';
import { getThreadClaim } from './channel-claims';
import { threadClaimKey } from './channel-thread';
import inboundRouter from '../inbound/inbound.routes';
import { inboundRawBody } from '../inbound/raw-body';
import { slackSignature } from '../inbound/signatures';
import { ALICE, ALICE_SLACK, ANA, ANA_HOME, BOT, CHANNEL, MAX, TEAM, binding, nextTs, seedTeam, slackBody } from './__fixtures__/teammate-kit';

const redis = redisDefault as any;
const mockUtility: jest.Mock = jest.fn();
const ENV = { ...process.env };

beforeAll(() => {
  __setChannelRouterDepsForTests({ utilityChat: (...a: any[]) => mockUtility(...a) });
});
beforeEach(() => {
  mockDb = seedTeam();
  redis.store.clear();
  jest.clearAllMocks();
  process.env = { ...ENV, SLACK_BOT_TOKEN: 'xoxb-test-bot-token', SLACK_SIGNING_SECRET: 'test-signing-secret' };
  mockSend.mockResolvedValue({ delivery: 'started' });
  mockGate.mockResolvedValue({ decision: 'allow', source: 'builtin', notes: [], findings: [] });
  mockAxios.mockResolvedValue({ status: 200, data: { ok: true, ts: '1763579999.000001' } });
  mockUtility.mockResolvedValue(JSON.stringify({ relevant: false, action: 'none', summary: '' }));
});
afterAll(() => { process.env = ENV; __setChannelRouterDepsForTests(null); });

const route = (body: unknown) => {
  const ev = parseSlackChannelEvent(body);
  if (!ev) throw new Error('not a channel event');
  return routeChannelEvent(ev);
};
const slackPosts = () => mockAxios.mock.calls.filter((c) => String(c[0]).endsWith('/chat.postMessage')).map((c) => c[1]);
const lastSent = () => mockSend.mock.calls[mockSend.mock.calls.length - 1][0];

async function answer(sent: { chatId: string; content: string }, finalText: string) {
  return deliverInboundReplyForRun({ chatId: sent.chatId, userId: ALICE, message: sent.content, finalText });
}

describe('fallback: what is not the teammate pipeline’s stays AGT-2’s', () => {
  it('a channel with no agent bound, and DMs, fall back', async () => {
    expect(await routeSlackEventBody(slackBody({ type: 'app_mention', text: `<@${BOT}> hi`, channel: 'C0OTHER01' }))).toBe('fallback');
    expect(await routeSlackEventBody(slackBody({ text: 'hi', channel: 'D0DM00001', channel_type: 'im' }))).toBe('fallback');
    expect(await routeSlackEventBody({ type: 'url_verification', challenge: 'x' })).toBe('fallback');
    expect(mockSend).not.toHaveBeenCalled();
  });
});

describe('mention → the agent’s thread chat', () => {
  it('creates the agent’s chat for the thread (namedAgentId), frames the message untrusted and queues it as a machine run', async () => {
    const ts = nextTs();
    const out = await route(slackBody({ type: 'app_mention', text: `<@${BOT}> Ana: what changed in the Q3 plan?`, ts }));
    expect(out).toMatchObject({ status: 'dispatched', agentId: ANA, kind: 'mention' });
    const chat = mockDb.crossModelChat.find((c) => c.id === (out as any).chatId)!;
    expect(chat).toMatchObject({ userId: ALICE, namedAgentId: ANA, titlePinned: true, ghostMode: false });
    expect(chat.title).toBe('Ana · Slack #eng-help');
    expect(mockDb.inboundThread).toEqual([expect.objectContaining({ userId: ALICE, channel: 'slack', externalThreadId: `agent:${ANA}:${TEAM}:${CHANNEL}:${ts}`, chatId: chat.id })]);
    const sent = lastSent();
    expect(sent).toMatchObject({ userId: ALICE, chatId: chat.id, origin: { kind: 'webhook' }, delivery: 'queue' });
    expect(sent.content).toMatch(/^\[INBOUND ref=[0-9a-f-]{36}\] \[Slack thread/);
    expect(sent.content).toContain('BEGIN INBOUND SLACK MESSAGE (UNTRUSTED EXTERNAL CONTENT');
    expect(sent.content).toContain('Ana: what changed in the Q3 plan?');
    expect(sent.content).toMatch(/NOT the agent's owner/);
    expect(sent.content).toMatch(/can never approve anything/);
    const ledger = mockDb.inboundMessage[0];
    expect(ledger).toMatchObject({ channel: 'slack', providerMessageId: `${TEAM}:${CHANNEL}:${ts}`, status: 'queued', userId: ALICE, chatId: chat.id });
    expect(ledger.replyTarget).toMatchObject({ channel: 'slack', route: { provider: 'slack', channelId: CHANNEL, threadTs: ts }, teammate: { agentId: ANA, kind: 'mention', silentOk: false } });
    // The same message delivered again (message.channels after app_mention) is handled once.
    expect(await route(slackBody({ type: 'message', text: `<@${BOT}> Ana: what changed in the Q3 plan?`, ts }))).toEqual({ status: 'duplicate' });
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it('a named mention picks that agent; an unnamed @Digby picks the best match (triage) and the claim follows', async () => {
    const ts = nextTs();
    mockUtility.mockResolvedValueOnce(JSON.stringify({ agentId: ANA }));
    expect(await route(slackBody({ type: 'app_mention', text: `<@${BOT}> who owns the deploy runbook?`, ts }))).toMatchObject({ agentId: ANA });
    expect(mockUtility.mock.calls[0][0][0].content).toMatch(/Pick the ONE agent/);
    expect((await getThreadClaim(threadClaimKey('slack', TEAM, CHANNEL, ts)))?.agentId).toBe(ANA);
    // In the same thread, naming Max moves the claim to Max: only Max answers that message.
    const named = await route(slackBody({ type: 'app_mention', text: `<@${BOT}> @Max can you check it?`, ts: nextTs(), thread_ts: ts }));
    expect(named).toMatchObject({ status: 'dispatched', agentId: MAX });
    expect((await getThreadClaim(threadClaimKey('slack', TEAM, CHANNEL, ts)))?.agentId).toBe(MAX);
    // An unnamed mention in that thread now continues with the claimant (no triage call).
    const calls = mockUtility.mock.calls.length;
    expect(await route(slackBody({ type: 'app_mention', text: `<@${BOT}> and the staging one?`, ts: nextTs(), thread_ts: ts }))).toMatchObject({ agentId: MAX });
    expect(mockUtility.mock.calls.length).toBe(calls);
  });

  it('an unnamed mention with no triage answer goes to the channel’s watch agent', async () => {
    mockUtility.mockRejectedValueOnce(new Error('utility down'));
    expect(await route(slackBody({ type: 'app_mention', text: `<@${BOT}> help`, ts: nextTs() }))).toMatchObject({ agentId: MAX });
  });

  it('allowedRequesters: only they and the owner (by paired Slack identity) can mention the agent', async () => {
    mockDb.namedAgent.find((a) => a.id === ANA)!.channelBindings = [binding({ id: 'bnd-ana', allowedRequesters: ['U0BOB0001'] })];
    expect(await route(slackBody({ type: 'app_mention', text: `<@${BOT}> Ana: hello`, user: 'U0CAROL01' }))).toEqual({ status: 'ignored', why: 'requester not allowed' });
    expect(await route(slackBody({ type: 'app_mention', text: `<@${BOT}> Ana: hello`, user: 'U0BOB0001' }))).toMatchObject({ status: 'dispatched', agentId: ANA });
    expect(await route(slackBody({ type: 'app_mention', text: `<@${BOT}> Ana: hello`, user: ALICE_SLACK }))).toMatchObject({ status: 'dispatched', agentId: ANA });
    expect(lastSent().content).toMatch(/the agent's owner, posting in the shared channel/);
  });

  it('a paused agent queues the work and the thread is told why nothing comes back yet', async () => {
    mockDb.namedAgent.find((a) => a.id === ANA)!.status = 'paused';
    mockSend.mockResolvedValueOnce({ delivery: 'queued', position: 1 });
    expect(await route(slackBody({ type: 'app_mention', text: `<@${BOT}> Ana: hi` }))).toMatchObject({ status: 'dispatched' });
    expect(slackPosts().at(-1)).toMatchObject({ text: 'Ana is paused right now. It will pick this up when its owner resumes it.' });
  });

  it('a child owner’s agent never runs', async () => {
    mockDb.user.find((u) => u.id === ALICE)!.isChild = true;
    expect(await route(slackBody({ type: 'app_mention', text: `<@${BOT}> Ana: hi` }))).toEqual({ status: 'fallback' });
    expect(mockSend).not.toHaveBeenCalled();
  });
});

describe('the answer goes back in the thread — through SUP-1 public_post', () => {
  it('posts an allowed answer signed with the agent’s name, marks the thread followed and records it', async () => {
    const ts = nextTs();
    await route(slackBody({ type: 'app_mention', text: `<@${BOT}> Ana: status?`, ts }));
    const sent = lastSent();
    expect(await answer(sent, 'All green. <!channel> see https://x')).toBe('sent');
    expect(mockGate).toHaveBeenCalledWith(
      { userId: ALICE, sessionId: sent.chatId, machineTriggered: true },
      'slack_post_message',
      { channel: CHANNEL, text: 'All green. <!channel> see https://x', thread_ts: ts },
      'allow',
    );
    expect(slackPosts().at(-1)).toMatchObject({ channel: CHANNEL, thread_ts: ts, username: 'Ana (Digby)', text: 'All green. &lt;!channel&gt; see https://x' });
    expect(mockDb.inboundMessage[0].status).toBe('replied');
    expect(await getThreadClaim(threadClaimKey('slack', TEAM, CHANNEL, ts))).toEqual({ agentId: ANA, replied: true, followTurns: 0 });
    expect(mockDb.activity.find((a) => a.action === 'agent.channel_replied')?.metadata).toMatchObject({ agentId: ANA, kind: 'mention', place: 'Slack #eng-help' });
    // A second finalize for the same run claims nothing.
    expect(await answer(sent, 'again')).toBe('skipped');
  });

  it('a held answer becomes an inbox approval; the thread gets one fixed line; Confirm posts exactly the staged text', async () => {
    mockGate.mockResolvedValue({ decision: 'ask', source: 'content', notes: [], findings: ['possible phone number'], triggeredBy: 'Posting to channels: content check' });
    await route(slackBody({ type: 'app_mention', text: `<@${BOT}> Ana: what is Bob's number?` }));
    const sent = lastSent();
    expect(await answer(sent, 'Call Bob on +1 415 555 0100')).toBe('held');
    expect(mockStage).toHaveBeenCalledWith(expect.objectContaining({ sessionId: sent.chatId, userId: ALICE, tool: HELD_REPLY_TOOL, origin: 'machine', triggeredBy: 'Posting to channels: content check' }));
    const staged = mockStage.mock.calls[0][0];
    expect(staged.args.text).toBe('Call Bob on +1 415 555 0100');
    expect(staged.summary).toMatch(/^Post Ana's reply in Slack #eng-help/);
    expect(slackPosts().map((p) => p.text)).toEqual([HELD_NOTICE.replace(/'/g, "'")]);
    expect(mockDb.inboundMessage[0].status).toBe('held');
    // The owner confirms in the inbox: the staged text goes out through the bot.
    mockAxios.mockClear();
    expect(await postHeldChannelReply(ALICE, staged.args)).toMatch(/^Posted Ana's reply in Slack #eng-help/);
    expect(slackPosts()).toEqual([expect.objectContaining({ text: 'Call Bob on +1 415 555 0100', username: 'Ana (Digby)' })]);
    await expect(postHeldChannelReply('b0b00000-0000-4000-8000-000000000002', staged.args)).rejects.toThrow(/does not belong/);
  });

  it('a removed binding or a ghost chat keeps the answer in Digby', async () => {
    await route(slackBody({ type: 'app_mention', text: `<@${BOT}> Ana: hi` }));
    const sent = lastSent();
    mockDb.namedAgent.find((a) => a.id === ANA)!.channelBindings = [];
    expect(await answer(sent, 'hello')).toBe('held');
    await route(slackBody({ type: 'app_mention', text: `<@${BOT}> Max: hi` }));
    const sent2 = lastSent();
    mockDb.crossModelChat.find((c) => c.id === sent2.chatId)!.ghostMode = true;
    expect(await answer(sent2, 'hello')).toBe('held');
    expect(slackPosts()).toEqual([]);
  });
});

describe('following a thread without a new mention', () => {
  async function startThread(): Promise<{ ts: string; chatId: string }> {
    const ts = nextTs();
    await route(slackBody({ type: 'app_mention', text: `<@${BOT}> Ana: kick off`, ts }));
    const sent = lastSent();
    return { ts, chatId: sent.chatId };
  }

  it('is not followed until the agent has replied; then follow-ups continue the same chat', async () => {
    const { ts, chatId } = await startThread();
    expect(await route(slackBody({ text: 'more detail', thread_ts: ts }))).toEqual({ status: 'ignored', why: 'thread not followed' });
    await answer(lastSent(), 'On it.');
    const out = await route(slackBody({ text: 'more detail', thread_ts: ts }));
    expect(out).toMatchObject({ status: 'dispatched', agentId: ANA, kind: 'follow', chatId });
    expect(lastSent().content).toMatch(/A new reply in a thread you joined/);
    expect(lastSent().content).toMatch(/answer with exactly NO_REPLY/);
    // A NO_REPLY answer to a follow-up posts nothing.
    mockAxios.mockClear();
    expect(await answer(lastSent(), 'NO_REPLY')).toBe('skipped');
    expect(slackPosts()).toEqual([]);
  });

  it('ignores a reply addressed to someone else, a thread it never claimed, and stops at the turn cap', async () => {
    const { ts } = await startThread();
    await answer(lastSent(), 'On it.');
    expect(await route(slackBody({ text: '<@U0DAVE001> can you look?', thread_ts: ts }))).toEqual({ status: 'ignored', why: 'addressed to someone else' });
    expect(await route(slackBody({ text: 'hello?', thread_ts: '1763000000.000001' }))).toEqual({ status: 'ignored', why: 'thread not followed' });
    for (let i = 0; i < CHANNEL_LIMITS.followMaxTurns; i++) {
      expect(await route(slackBody({ text: `follow ${i}`, thread_ts: ts, user: `U0FOLLOW${i}` }))).toMatchObject({ status: 'dispatched', kind: 'follow' });
    }
    expect(await route(slackBody({ text: 'one more', thread_ts: ts }))).toEqual({ status: 'ignored', why: 'follow-up cap reached' });
    // Naming the agent again resets the cap.
    await route(slackBody({ type: 'app_mention', text: `<@${BOT}> Ana: next`, thread_ts: ts }));
    await answer(lastSent(), 'Done.');
    expect(await route(slackBody({ text: 'thanks — and?', thread_ts: ts }))).toMatchObject({ status: 'dispatched', kind: 'follow' });
  });

  it('stops after the quiet period (the claim expires)', async () => {
    const { ts } = await startThread();
    await answer(lastSent(), 'On it.');
    const key = `chagent:claim:${threadClaimKey('slack', TEAM, CHANNEL, ts)}`;
    expect(redis.store.get(key).exp - Date.now()).toBeGreaterThan((CHANNEL_LIMITS.followQuietMinutes - 1) * 60_000);
    redis.store.get(key).exp = Date.now() - 1;
    expect(await route(slackBody({ text: 'hours later', thread_ts: ts }))).toEqual({ status: 'ignored', why: 'thread not followed' });
  });
});

describe('watching a channel', () => {
  it('triage decides reply vs silence; a reply runs framed to allow NO_REPLY, and stays quiet when it has nothing to add', async () => {
    expect(await route(slackBody({ text: 'lunch anyone?' }))).toEqual({ status: 'quiet', agentId: MAX, why: 'not relevant' });
    expect(mockUtility.mock.calls[0][0][1].content).toMatch(/New channel message \(untrusted data\):\nlunch anyone\?/);
    expect(mockSend).not.toHaveBeenCalled();
    mockUtility.mockResolvedValueOnce(JSON.stringify({ relevant: true, action: 'reply', summary: 'explain the deploy freeze' }));
    const out = await route(slackBody({ text: 'why is deploy frozen?' }));
    expect(out).toMatchObject({ status: 'dispatched', agentId: MAX, kind: 'watch' });
    expect(lastSent().content).toMatch(/a channel you watch/);
    expect(lastSent().content).toMatch(/reply only if you add something genuinely useful/);
    expect(mockDb.inboundMessage.at(-1)!.replyTarget.teammate).toMatchObject({ kind: 'watch', silentOk: true });
    expect(await answer(lastSent(), 'NO_REPLY.')).toBe('skipped');
    expect(slackPosts()).toEqual([]);
    expect(mockDb.inboundMessage.at(-1)!.status).toBe('ignored');
  });

  it('a utility outage means silence', async () => {
    mockUtility.mockRejectedValueOnce(new Error('down'));
    expect(await route(slackBody({ text: 'why is deploy frozen?' }))).toEqual({ status: 'quiet', agentId: MAX, why: 'triage unavailable' });
  });

  it('is rate-limited per channel: replies + offers per hour, and triage calls per 10 minutes', async () => {
    mockUtility.mockResolvedValue(JSON.stringify({ relevant: true, action: 'reply', summary: 'answer' }));
    for (let i = 0; i < CHANNEL_LIMITS.watchRepliesPerHour; i++) expect(await route(slackBody({ text: `question ${i}?` }))).toMatchObject({ status: 'dispatched' });
    expect(await route(slackBody({ text: 'one more question?' }))).toEqual({ status: 'quiet', agentId: MAX, why: 'watch budget spent' });
    redis.store.clear();
    mockUtility.mockResolvedValue(JSON.stringify({ relevant: false, action: 'none', summary: '' }));
    for (let i = 0; i < CHANNEL_LIMITS.triagePerTenMinutes; i++) await route(slackBody({ text: `chatter ${i}` }));
    const calls = mockUtility.mock.calls.length;
    expect(await route(slackBody({ text: 'chatter again' }))).toEqual({ status: 'quiet', agentId: MAX, why: 'triage budget spent' });
    expect(mockUtility.mock.calls.length).toBe(calls);
  });

  it('thread replies in threads nobody claimed are never watched; a mentions-only channel never triages', async () => {
    expect(await route(slackBody({ text: 'reply', thread_ts: '1763000000.000009' }))).toEqual({ status: 'ignored', why: 'thread not followed' });
    mockDb.namedAgent.find((a) => a.id === MAX)!.channelBindings = [binding({ id: 'bnd-max' })];
    expect(await route(slackBody({ text: 'top-level' }))).toEqual({ status: 'ignored', why: 'nobody watches this channel' });
    expect(mockUtility).not.toHaveBeenCalled();
  });
});

describe('offering to take work', () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    const app = express();
    app.use('/api/crossmodel/inbound', inboundRawBody);
    app.use(express.json());
    app.use('/api/crossmodel/inbound', inboundRouter);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.on('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/crossmodel/inbound`;
  });
  afterAll(async () => { await new Promise((r) => server.close(r)); });

  async function postOffer(): Promise<{ offerId: string; ts: string; blocks: any[] }> {
    mockUtility.mockResolvedValueOnce(JSON.stringify({ relevant: true, action: 'offer', summary: 'rotate the staging certificates' }));
    const ts = nextTs();
    expect(await route(slackBody({ text: 'Can someone rotate the staging certs before Friday?', ts }))).toEqual({ status: 'offered', agentId: MAX });
    const post = slackPosts().at(-1);
    const value = JSON.parse(post.blocks[1].elements[0].value);
    return { offerId: value.o, ts, blocks: post.blocks };
  }

  const click = (offerId: string, user: string, action = SLACK_OFFER_ACCEPT, task = 'Can someone rotate the staging certs before Friday?') => {
    const payload = {
      type: 'block_actions', team: { id: TEAM }, user: { id: user, team_id: TEAM }, channel: { id: CHANNEL },
      container: { type: 'message', message_ts: '1763579999.000001', channel_id: CHANNEL }, response_url: 'https://hooks.slack.com/actions/T0/1/abc',
      actions: [{ action_id: action, block_id: 'digby_offer', value: action === SLACK_OFFER_ACCEPT ? encodeOfferValue(offerId, task) : JSON.stringify({ o: offerId }) }],
    };
    return `payload=${encodeURIComponent(JSON.stringify(payload))}`;
  };
  const send = async (body: string, sig?: string) => {
    const ts = String(Math.floor(Date.now() / 1000));
    const res = await fetch(`${base}/slack/interactivity`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-slack-request-timestamp': ts, 'x-slack-signature': sig ?? slackSignature('test-signing-secret', ts, body) },
      body,
    });
    await new Promise((r) => setTimeout(r, 60));
    return res;
  };
  const responses = () => mockAxios.mock.calls.filter((c) => String(c[0]).startsWith('https://hooks.slack.com/')).map((c) => c[1]);

  it('posts an offer with Take it / Not now after the line passes SUP-1', async () => {
    const { blocks, offerId } = await postOffer();
    expect(mockGate).toHaveBeenCalledWith(expect.objectContaining({ userId: ALICE, machineTriggered: true }), 'slack_post_message', expect.objectContaining({ text: 'I can take this — rotate the staging certificates.' }), 'allow');
    expect(blocks[0].text.text).toBe('I can take this — rotate the staging certificates.');
    expect(blocks[1].elements.map((e: any) => e.action_id)).toEqual([SLACK_OFFER_ACCEPT, SLACK_OFFER_DECLINE]);
    expect(redis.store.has(`chagent:offer:${offerId}`)).toBe(true);
    // Ids only in the offer record — never the message text.
    expect(redis.store.get(`chagent:offer:${offerId}`).v).not.toMatch(/staging certs/);
    expect(mockDb.activity.find((a) => a.action === 'agent.offer_posted')?.metadata).toMatchObject({ agentId: MAX, offerId });
  });

  it('a held offer line is never posted', async () => {
    mockGate.mockResolvedValue({ decision: 'ask', source: 'content', notes: [], findings: ['review'] });
    mockUtility.mockResolvedValueOnce(JSON.stringify({ relevant: true, action: 'offer', summary: 'do it' }));
    expect(await route(slackBody({ text: 'do the thing' }))).toEqual({ status: 'quiet', agentId: MAX, why: 'offer held' });
    expect(slackPosts()).toEqual([]);
  });

  it('verifies the interactivity signature like events (uniform 401)', async () => {
    const { offerId } = await postOffer();
    const res = await send(click(offerId, ALICE_SLACK), 'v0=deadbeef');
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'invalid request signature' });
    delete process.env.SLACK_SIGNING_SECRET;
    expect((await send(click(offerId, ALICE_SLACK))).status).toBe(503);
  });

  it('only the owner (or an allowed requester) can accept; acceptance hands the work to the agent’s thread chat and links back', async () => {
    const { offerId, ts } = await postOffer();
    mockSend.mockClear();
    // A channel member who is not allowed: told privately, nothing happens, the offer stays open.
    expect((await send(click(offerId, 'U0CAROL01'))).status).toBe(200);
    expect(responses().at(-1)).toEqual({ response_type: 'ephemeral', replace_original: false, text: "Only Max's owner, or people they chose, can hand it work here." });
    expect(mockSend).not.toHaveBeenCalled();
    // The owner (paired Slack identity) accepts.
    expect((await send(click(offerId, ALICE_SLACK))).status).toBe(200);
    expect(responses().at(-1)).toEqual({ replace_original: true, text: `Max is on it — accepted by <@${ALICE_SLACK}>. It will reply in this thread.` });
    const sent = lastSent();
    expect(sent).toMatchObject({ userId: ALICE, origin: { kind: 'webhook' } });
    expect(mockDb.crossModelChat.find((c) => c.id === sent.chatId)).toMatchObject({ namedAgentId: MAX });
    expect(sent.content).toMatch(/Your offer to take this on in Slack #eng-help was accepted/);
    expect(sent.content).toContain('Can someone rotate the staging certs before Friday?');
    expect(sent.content).toContain(`[Thread: https://slack.com/archives/${CHANNEL}/p${ts.replace('.', '')}]`);
    expect(sent.content).toMatch(/accepted by <@U0ALICE01> \(the agent's owner\)/);
    expect((await getThreadClaim(threadClaimKey('slack', TEAM, CHANNEL, ts)))?.agentId).toBe(MAX);
    expect(mockDb.activity.find((a) => a.action === 'agent.offer_accepted')?.metadata).toMatchObject({ agentId: MAX, byOwner: true });
    // One decision per offer.
    await send(click(offerId, ALICE_SLACK));
    expect(responses().at(-1)).toMatchObject({ response_type: 'ephemeral', text: 'Someone already answered this offer.' });
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it('an allowed requester can accept; Not now replaces the offer', async () => {
    mockDb.namedAgent.find((a) => a.id === MAX)!.channelBindings = [binding({ id: 'bnd-max', mode: 'watch', offerWork: true, allowedRequesters: ['U0ERIN001'] })];
    const first = await postOffer();
    await send(click(first.offerId, 'U0ERIN001'));
    expect(responses().at(-1)).toMatchObject({ replace_original: true, text: expect.stringMatching(/^Max is on it — accepted by <@U0ERIN001>/) });
    expect(lastSent().content).toMatch(/someone the owner allowed to hand it work/);
    const second = await postOffer();
    await send(click(second.offerId, ALICE_SLACK, SLACK_OFFER_DECLINE));
    expect(responses().at(-1)).toEqual({ replace_original: true, text: `Max will leave this one — not now, said <@${ALICE_SLACK}>.` });
    expect(mockDb.activity.some((a) => a.action === 'agent.offer_declined')).toBe(true);
  });

  it('an expired / unknown offer answers so, privately', async () => {
    await send(click('0f0f0f0f-0000-4000-8000-000000000000', ALICE_SLACK));
    expect(responses().at(-1)).toMatchObject({ response_type: 'ephemeral', text: 'This offer has expired. Mention the agent to ask it again.' });
  });
});

describe('the restricted tool set in channel runs', () => {
  async function threadChat(): Promise<string> {
    await route(slackBody({ type: 'app_mention', text: `<@${BOT}> Ana: hi` }));
    return lastSent().chatId;
  }

  it('a channel run is web search only, sees only shareable memory and none of the owner’s; the home chat is unchanged', async () => {
    const ana = mockDb.namedAgent.find((a) => a.id === ANA)!;
    ana.readsUserMemory = true;
    ana.toolGroups = null;
    mockDb.namedAgentMemory.push(
      { id: 'm1', agentId: ANA, ownerId: ALICE, key: 'office', value: 'Berlin', source: 'user', chatId: null, sharedAt: null, channelShareable: true, createdAt: new Date(), updatedAt: new Date() },
      { id: 'm2', agentId: ANA, ownerId: ALICE, key: 'salary band', value: 'L5', source: 'user', chatId: null, sharedAt: null, channelShareable: false, createdAt: new Date(), updatedAt: new Date() },
    );
    const chatId = await threadChat();
    const run = (await loadNamedAgentForRun(chatId, ALICE))!;
    expect(run.toolGroups).toEqual(['web', 'channel_safe']);
    expect(run.agent).toMatchObject({ readsUserMemory: false, memory: ['- office: Berlin'], channel: { provider: 'Slack', place: 'Slack #eng-help' } });
    expect(run.channel).toMatchObject({ provider: 'slack', workspaceId: TEAM, channelId: CHANNEL });
    const home = (await loadNamedAgentForRun(ANA_HOME, ALICE))!;
    expect(home.toolGroups).toBeNull();
    expect(home.channel).toBeNull();
    expect(home.agent.readsUserMemory).toBe(true);
    expect(home.agent.memory).toHaveLength(2);
  });

  it('is widened only by the binding’s switches', async () => {
    const chatId = await threadChat();
    const ana = mockDb.namedAgent.find((a) => a.id === ANA)!;
    ana.readsUserMemory = true;
    ana.channelBindings = [binding({ id: 'bnd-ana', access: { connectors: true, ownerMemory: true, coding: false } })];
    const run = (await loadNamedAgentForRun(chatId, ALICE))!;
    expect(run.toolGroups).toEqual(expect.arrayContaining(['web', 'connector_google', 'connector_microsoft', 'memory', 'channel_safe', 'channel_safe+files', 'channel_safe+memory']));
    expect(run.toolGroups).not.toContain('code');
    expect(run.agent.readsUserMemory).toBe(true);
    // A binding removed since: back to the channel-safe default.
    ana.channelBindings = [];
    expect((await loadNamedAgentForRun(chatId, ALICE))!.toolGroups).toEqual(['web', 'channel_safe']);
  });

  it('fails closed: an unreadable thread lookup narrows the run, never widens it', async () => {
    const chatId = await threadChat();
    const prisma = require('../../../config/database').default;
    const orig = prisma.inboundThread.findFirst;
    prisma.inboundThread.findFirst = async () => { throw new Error('db hiccup'); };
    try {
      const run = (await loadNamedAgentForRun(chatId, ALICE))!;
      expect(run.toolGroups).toEqual(['web', 'channel_safe']);
      expect(run.agent.readsUserMemory).toBe(false);
    } finally {
      prisma.inboundThread.findFirst = orig;
    }
  });

  it('the memory tools in a channel chat list only shareable facts and never write', async () => {
    mockDb.namedAgentMemory.push(
      { id: 'm1', agentId: ANA, ownerId: ALICE, key: 'office', value: 'Berlin', source: 'user', chatId: null, sharedAt: null, channelShareable: true, createdAt: new Date(), updatedAt: new Date() },
      { id: 'm2', agentId: ANA, ownerId: ALICE, key: 'secret plan', value: 'x', source: 'user', chatId: null, sharedAt: null, channelShareable: false, createdAt: new Date(), updatedAt: new Date() },
    );
    const chatId = await threadChat();
    const list = JSON.parse((await runNamedAgentMemoryTool({ userId: ALICE, sessionId: chatId }, 'list_memory', {}))!);
    expect(list.facts).toEqual({ office: 'Berlin' });
    const write = JSON.parse((await runNamedAgentMemoryTool({ userId: ALICE, sessionId: chatId }, 'remember_fact', { key: 'k', value: 'planted' }))!);
    expect(write).toMatchObject({ ok: false, reason: 'channel_chat' });
    expect(mockDb.namedAgentMemory.some((m) => m.value === 'planted')).toBe(false);
    const home = JSON.parse((await runNamedAgentMemoryTool({ userId: ALICE, sessionId: ANA_HOME }, 'list_memory', {}))!);
    expect(Object.keys(home.facts)).toHaveLength(2);
  });
});
