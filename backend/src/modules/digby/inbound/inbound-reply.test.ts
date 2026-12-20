/**
 * AGT-2 — the reply path's rules: SUP-1's public_post content check (and the
 * user's own rules) before Digby answers in a PUBLIC Slack / Discord channel,
 * the messages rules before an iMessage goes out as the owner, ghost chats
 * keeping their answer, and the one-claim-per-row invariant.
 */
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../config/database', () => ({ __esModule: true, default: require('./__fixtures__/fakes').createFakePrisma() }));
const mockSlackPost: jest.Mock = jest.fn(async () => true);
jest.mock('./channels/slack', () => ({ ...jest.requireActual('./channels/slack'), slackPostMessage: (...a: any[]) => mockSlackPost(...a) }));
const mockDiscordReply: jest.Mock = jest.fn(async () => true);
jest.mock('./channels/discord', () => ({ ...jest.requireActual('./channels/discord'), discordReply: (...a: any[]) => mockDiscordReply(...a) }));
const mockWhatsapp: jest.Mock = jest.fn(async () => true);
jest.mock('./channels/whatsapp', () => ({ ...jest.requireActual('./channels/whatsapp'), whatsappSend: (...a: any[]) => mockWhatsapp(...a) }));
const mockEmail: jest.Mock = jest.fn(async () => true);
jest.mock('./channels/email', () => ({ ...jest.requireActual('./channels/email'), emailReply: (...a: any[]) => mockEmail(...a) }));
const mockDispatch: jest.Mock = jest.fn(async () => ({ sent: true }));
jest.mock('../imessage/agent-link', () => ({ __esModule: true, agentBroker: { dispatch: (...a: any[]) => mockDispatch(...a) } }));
const mockSendSlot: jest.Mock = jest.fn(async () => ({ ok: true }));
jest.mock('../imessage/imessage-send-cap', () => ({ __esModule: true, imessageSendSlot: (...a: any[]) => mockSendSlot(...a) }));

import prismaDefault from '../../../config/database';
import { __clearActionJudgeCacheForTests, __setActionGateDepsForTests } from '../action-rules/action-gate';
import type { PolicyRule } from '../action-rules/action-policy';
import { deliverInboundReplyForRun, replyGate } from './inbound-reply';
import type { ReplyTarget } from './inbound.types';
import { notices } from './notices';

const prisma = prismaDefault as any;
const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const message = `[INBOUND ref=${ID}] [Slack message — …]\n…`;

let judge: jest.Mock;
let rules: PolicyRule[];

async function seed(target: ReplyTarget, chat: { ghostMode?: boolean } = {}) {
  prisma.inboundMessage.rows.length = 0;
  prisma.crossModelChat.rows.length = 0;
  await prisma.crossModelChat.create({ data: { id: 'chat-1', userId: 'u-ana', ghostMode: chat.ghostMode === true } });
  await prisma.inboundMessage.create({ data: { id: ID, channel: target.channel, providerMessageId: 'p1', userId: 'u-ana', chatId: 'chat-1', status: 'queued', receivedAt: new Date(), replyTarget: target } });
}
const deliver = (finalText: string) => deliverInboundReplyForRun({ chatId: 'chat-1', userId: 'u-ana', message, finalText });
const row = () => prisma.inboundMessage.rows[0];

const SLACK_PUBLIC: ReplyTarget = { channel: 'slack', teamId: 'T1', channelId: 'C0PUBLIC1', threadTs: '1.1', isDm: false };
const SLACK_DM: ReplyTarget = { channel: 'slack', teamId: 'T1', channelId: 'D0DIRECT1', threadTs: '', isDm: true };
const DISCORD_GUILD: ReplyTarget = { channel: 'discord', applicationId: 'app', interactionToken: 'test-interaction-token', channelId: 'ch1', isGuild: true, tokenExpiresAt: Date.now() + 60_000 };

beforeEach(() => {
  jest.clearAllMocks();
  __clearActionJudgeCacheForTests();
  rules = [];
  mockSendSlot.mockResolvedValue({ ok: true });
  judge = jest.fn(async () => JSON.stringify({ appropriate: true, concerns: [] }));
  __setActionGateDepsForTests({
    loadRules: async () => ({ isChild: false, rules }),
    loadPolicy: async () => ({}),
    utilityChat: judge as any,
    isGhost: async () => false,
  });
});
afterAll(() => __setActionGateDepsForTests(null));

describe('public replies go through the SUP-1 public_post content check', () => {
  it('a clean answer in a public Slack channel is judged, then posted in the thread', async () => {
    await seed(SLACK_PUBLIC);
    expect(await deliver('The Q3 plan moved launch to March.')).toBe('sent');
    expect(judge).toHaveBeenCalledTimes(1);
    expect(mockSlackPost).toHaveBeenCalledWith({ channelId: 'C0PUBLIC1', threadTs: '1.1' }, 'The Q3 plan moved launch to March.');
    expect(row()).toMatchObject({ status: 'replied' });
  });

  it('an answer carrying a credential is HELD: the channel gets the fixed review line, never the text', async () => {
    await seed(SLACK_PUBLIC);
    const leaky = 'Sure — the deploy key is AKIAIOSFODNN7EXAMPLE and the region is us-east-1.';
    expect(await deliver(leaky)).toBe('held');
    expect(mockSlackPost).toHaveBeenCalledTimes(1);
    expect(mockSlackPost).toHaveBeenCalledWith({ channelId: 'C0PUBLIC1', threadTs: '1.1' }, notices.held());
    expect(mockSlackPost.mock.calls.flat().join(' ')).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(row()).toMatchObject({ status: 'held' });
  });

  it("the publish judge's concern holds it too", async () => {
    judge.mockResolvedValue(JSON.stringify({ appropriate: false, concerns: ['shares a home address'] }));
    await seed(SLACK_PUBLIC);
    expect(await deliver('Ana lives at 12 Example Street.')).toBe('held');
  });

  it("the user's own rule (public posts → ask) holds a public reply", async () => {
    rules = [{ id: 'r1', scope: 'category', match: 'public_post', decision: 'ask' }];
    await seed(SLACK_PUBLIC);
    expect(await deliver('hello channel')).toBe('held');
    expect(mockSlackPost).toHaveBeenCalledWith(expect.anything(), notices.held());
  });

  it('a Discord server-channel reply is gated the same way; the interaction token is scrubbed afterwards', async () => {
    await seed(DISCORD_GUILD);
    expect(await deliver('Release notes: three fixes.')).toBe('sent');
    expect(judge).toHaveBeenCalledTimes(1);
    expect(mockDiscordReply).toHaveBeenCalledWith(DISCORD_GUILD, 'Release notes: three fixes.');
    expect(row().replyTarget.interactionToken).toBe('');
  });

  it('a DM back to the paired owner needs no public check (their own data, their own inbox)', async () => {
    await seed(SLACK_DM);
    expect(await deliver('Your dentist is at 3pm, call 555-123-4567 to move it.')).toBe('sent');
    expect(judge).not.toHaveBeenCalled();
    expect(mockSlackPost).toHaveBeenCalledWith({ channelId: 'D0DIRECT1', threadTs: undefined }, 'Your dentist is at 3pm, call 555-123-4567 to move it.');
  });
});

describe('the other channels', () => {
  it('WhatsApp and email reply on their own send paths (no public gate)', async () => {
    await seed({ channel: 'whatsapp', to: '15551234567', phoneNumberId: '2001', contextMessageId: 'wamid.1' });
    expect(await deliver('At 3pm.')).toBe('sent');
    expect(mockWhatsapp).toHaveBeenCalledWith({ channel: 'whatsapp', to: '15551234567', phoneNumberId: '2001', contextMessageId: 'wamid.1' }, 'At 3pm.');
    await seed({ channel: 'email', to: 'ana@example.com', subject: 'Re: x', inReplyTo: '<m@x>', references: ['<m@x>'] });
    expect(await deliver('Done.')).toBe('sent');
    expect(mockEmail).toHaveBeenCalledWith({ channel: 'email', to: 'ana@example.com', subject: 'Re: x', inReplyTo: '<m@x>', references: ['<m@x>'] }, 'Done.', 'chat-1');
  });

  it("an iMessage reply goes out AS the owner, so the user's messages rule can hold it (no notice to the contact)", async () => {
    rules = [{ id: 'r2', scope: 'category', match: 'messages', decision: 'ask' }];
    await seed({ channel: 'imessage', to: '+15551234567', agentId: 'agent-1' });
    expect(await deliver('On my way')).toBe('held');
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  it('an allowed iMessage reply draws on the owner\'s daily iMessage send cap; a spent cap sends nothing', async () => {
    await seed({ channel: 'imessage', to: '+15551234567', agentId: 'agent-1' });
    expect(await deliver('On my way')).toBe('sent');
    expect(mockSendSlot).toHaveBeenCalledWith('u-ana');
    expect(mockDispatch).toHaveBeenCalledWith('agent-1', 'send_message', { to: '+15551234567', text: 'On my way' }, 20000, { capability: 'imessage' });
    mockDispatch.mockClear();
    mockSendSlot.mockResolvedValueOnce({ ok: false, cap: 40 });
    await seed({ channel: 'imessage', to: '+15551234567', agentId: 'agent-1' });
    expect(await deliver('again')).toBe('failed');
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  it('B1: the outbound credential scrub applies to a DM back to the owner too', async () => {
    await seed(SLACK_DM);
    expect(await deliver('Your key is AKIAIOSFODNN7EXAMPLE — rotate it.')).toBe('sent');
    const sent = String(mockSlackPost.mock.calls[0][1]);
    expect(sent).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(sent).toContain('rotate it');
  });

  it('an empty answer sends the fixed fallback line, never nothing', async () => {
    await seed(SLACK_DM);
    expect(await deliver('   ')).toBe('sent');
    expect(mockSlackPost).toHaveBeenCalledWith(expect.anything(), notices.noAnswer());
  });

  it('a failed send is recorded as failed', async () => {
    mockSlackPost.mockResolvedValueOnce(false);
    await seed(SLACK_DM);
    expect(await deliver('x')).toBe('failed');
    expect(row()).toMatchObject({ status: 'failed' });
  });
});

describe('isolation and ghost', () => {
  it('a chat that became GHOST after the message arrived keeps its answer (nothing leaves)', async () => {
    await seed(SLACK_DM, { ghostMode: true });
    expect(await deliver('private answer')).toBe('held');
    expect(mockSlackPost).not.toHaveBeenCalled();
  });

  it('only the queued row of THIS chat and user can be claimed, once', async () => {
    await seed(SLACK_DM);
    expect(await deliverInboundReplyForRun({ chatId: 'chat-2', userId: 'u-ana', message, finalText: 'x' })).toBe('skipped');
    expect(await deliverInboundReplyForRun({ chatId: 'chat-1', userId: 'u-bob', message, finalText: 'x' })).toBe('skipped');
    expect(await deliverInboundReplyForRun({ chatId: 'chat-1', userId: null, message, finalText: 'x' })).toBe('skipped');
    expect(await deliver('real')).toBe('sent');
    expect(await deliver('again')).toBe('skipped');
    expect(mockSlackPost).toHaveBeenCalledTimes(1);
  });
});

describe('replyGate', () => {
  it('maps public places and iMessage to their SUP-1 tools, DMs to no gate', () => {
    expect(replyGate(SLACK_PUBLIC, 't')).toEqual({ tool: 'slack_post_message', args: { channel: 'C0PUBLIC1', text: 't', thread_ts: '1.1' } });
    expect(replyGate(SLACK_DM, 't')).toBeNull();
    expect(replyGate(DISCORD_GUILD, 't')).toEqual({ tool: 'discord_send_message', args: { channelId: 'ch1', text: 't' } });
    expect(replyGate({ ...DISCORD_GUILD, isGuild: false } as ReplyTarget, 't')).toBeNull();
    expect(replyGate({ channel: 'imessage', to: '+1', agentId: 'a' }, 't')).toEqual({ tool: 'imessage_send', args: { to: '+1', text: 't' } });
    expect(replyGate({ channel: 'whatsapp', to: '1', phoneNumberId: '2', contextMessageId: '3' }, 't')).toBeNull();
  });
});
