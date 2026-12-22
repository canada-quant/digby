/**
 * Tests for shared cross-channel slash commands (/resume, /branch, /stop,
 * /mute, /model, /sethome, /status) + DeadTargetRegistry + pipeline/reply wiring.
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: require('./__fixtures__/fakes').createFakePrisma(),
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: require('./__fixtures__/fakes').createFakeRedis(),
}));
jest.mock('../langgraph/integration-status-cache', () => ({
  __esModule: true,
  invalidateIntegrationStatusCache: jest.fn(async () => {}),
}));

const mockRunner: jest.Mock = jest.fn(async () => 'run-1');
jest.mock('../platform/platform.service', () => ({
  __esModule: true,
  createChat: async ({ userId, title }: { userId: string; title: string }) => {
    const prisma = require('../../../config/database').default;
    return prisma.crossModelChat.create({ data: { userId, title, ghostMode: false, archivedAt: null } });
  },
  sendChatMessage: async (opts: any) => {
    await mockRunner(opts);
    return { queued: true, chatId: opts.chatId, mode: 'thinking' };
  },
}));
const mockSlackPost: jest.Mock = jest.fn(async () => true);
jest.mock('./channels/slack', () => ({
  ...jest.requireActual('./channels/slack'),
  slackPostMessage: (...a: any[]) => mockSlackPost(...a),
}));

import prismaDefault from '../../../config/database';
import redisDefault from '../../../config/redis';
import {
  DEAD_TARGET_SKIP_WINDOW_MS,
  DeadTargetRegistry,
  classifyDeadDeliveryError,
  clearDeadTarget,
  executeInboundSlashCommand,
  formatMuteRemaining,
  getDeadTarget,
  getHomeTarget,
  isChannelMuted,
  isDeadTarget,
  listDeadTargets,
  markDeadTarget,
  parseInboundSlashCommand,
  parseMuteDuration,
  resetDeadTargetRegistryForTests,
} from './slash-commands';
import { storePut } from '../memory/context-store';
import { processInbound } from './inbound-pipeline';
import { deliverInboundReplyForRun } from './inbound-reply';
import { mintPairCode } from './pairing';
import type { InboundMessage, ReplyTarget } from './inbound.types';

const prisma = prismaDefault as any;
const redis = redisDefault as any;
let msgSeq = 0;

function makeSlackDm(text: string, at = new Date('2026-12-20T12:00:00.000Z')): InboundMessage {
  msgSeq += 1;
  return {
    channel: 'slack',
    providerMessageId: `T1:D1:${msgSeq}`,
    externalThreadId: 'T1:D1',
    externalUserId: 'T1:U1',
    senderLabel: '<@U1>',
    text,
    receivedAt: at,
    replyTarget: { channel: 'slack', teamId: 'T1', channelId: 'D1', threadTs: '', isDm: true },
    threadLabel: 'Direct message',
    isPublic: false,
    unknownSenderPolicy: 'hint',
  };
}

function resetAll() {
  for (const k of ['inboundMessage', 'inboundChannelLink', 'inboundChannelSetting', 'inboundThread', 'crossModelChat', 'user', 'pendingChatMessage', 'contextStoreEntry']) {
    prisma[k].rows.length = 0;
  }
  redis.store.clear();
  resetDeadTargetRegistryForTests();
}

beforeEach(() => {
  jest.clearAllMocks();
  resetAll();
});

describe('parseInboundSlashCommand', () => {
  it('supports both / and ! prefixes and Telegram @BotUsername suffixes', () => {
    expect(parseInboundSlashCommand('/resume q3 plan')).toEqual({
      prefix: '/', name: 'resume', args: 'q3 plan', raw: '/resume q3 plan',
    });
    expect(parseInboundSlashCommand('!mute 2h')).toEqual({
      prefix: '!', name: 'mute', args: '2h', raw: '!mute 2h',
    });
    expect(parseInboundSlashCommand('/status@DigbyBot')).toEqual({
      prefix: '/', name: 'status', args: '', raw: '/status@DigbyBot',
    });
    expect(parseInboundSlashCommand('!branch experiment-v2')).toEqual({
      prefix: '!', name: 'branch', args: 'experiment-v2', raw: '!branch experiment-v2',
    });
    expect(parseInboundSlashCommand('/sethome')).toMatchObject({ name: 'sethome', args: '' });
    expect(parseInboundSlashCommand('/stop')).toMatchObject({ name: 'stop', args: '' });
    expect(parseInboundSlashCommand('/model kimi-k3')).toMatchObject({ name: 'model', args: 'kimi-k3' });
  });

  it('never hijacks /start, /help, /new, /reset, /learn, pair <code>, or plain text', () => {
    for (const ignored of ['/start tok123', '/help', '/new fresh topic', '/reset', '/learn', 'pair ABCD1234', 'hello world']) {
      expect(parseInboundSlashCommand(ignored)).toBeNull();
    }
  });
});

describe('mute duration parsing & formatting', () => {
  it('parses 30m, 2h, 1d, bare minutes, off/unmute, and indefinite on/empty', () => {
    expect(parseMuteDuration('30m')).toEqual({ kind: 'duration', durationMs: 30 * 60_000 });
    expect(parseMuteDuration('2h')).toEqual({ kind: 'duration', durationMs: 2 * 3_600_000 });
    expect(parseMuteDuration('1d')).toEqual({ kind: 'duration', durationMs: 86_400_000 });
    expect(parseMuteDuration('15')).toEqual({ kind: 'duration', durationMs: 15 * 60_000 });
    expect(parseMuteDuration('off')).toEqual({ kind: 'off' });
    expect(parseMuteDuration('')).toEqual({ kind: 'indefinite' });
    expect(parseMuteDuration('bogus')).toEqual({ kind: 'invalid' });

    expect(formatMuteRemaining(null)).toContain('/mute off');
    expect(formatMuteRemaining(1000 + 2 * 3_600_000, 1000)).toBe('2h');
    expect(formatMuteRemaining(1000 + 90 * 60_000, 1000)).toBe('1h 30m');
  });
});

describe('executeInboundSlashCommand', () => {
  it('/resume searches chats, skips ghost/archived, and rebinds InboundThread', async () => {
    await prisma.crossModelChat.create({ data: { id: '11111111-1111-1111-1111-111111111111', userId: 'u1', title: 'Q3 Roadmap', ghostMode: false, archivedAt: null } });
    await prisma.crossModelChat.create({ data: { id: '22222222-2222-2222-2222-222222222222', userId: 'u1', title: 'Ghost Secret', ghostMode: true, archivedAt: null } });
    await prisma.crossModelChat.create({ data: { id: '33333333-3333-3333-3333-333333333333', userId: 'u1', title: 'Archived Old', ghostMode: false, archivedAt: new Date() } });

    const ctx = { userId: 'u1', channel: 'slack' as const, externalThreadId: 'T1:D1' };
    const listRes = await executeInboundSlashCommand(ctx, parseInboundSlashCommand('/resume')!);
    expect(listRes.reply).toContain('Q3 Roadmap');
    expect(listRes.reply).not.toContain('Ghost Secret');
    expect(listRes.reply).not.toContain('Archived Old');
    // No raw 36-char UUID dump
    expect(listRes.reply).not.toContain('11111111-1111-1111-1111-111111111111');

    const pickRes = await executeInboundSlashCommand(ctx, parseInboundSlashCommand('/resume roadmap')!);
    expect(pickRes.chatId).toBe('11111111-1111-1111-1111-111111111111');
    expect(pickRes.reply).toContain('Resumed "Q3 Roadmap"');
    expect(prisma.inboundThread.rows[0]).toMatchObject({
      userId: 'u1',
      channel: 'slack',
      externalThreadId: 'T1:D1',
      chatId: '11111111-1111-1111-1111-111111111111',
    });
  });

  it('/branch forks current chat, applies custom name, and rebinds thread', async () => {
    await prisma.crossModelChat.create({ data: { id: 'chat-orig', userId: 'u1', title: 'Main Design', ghostMode: false, archivedAt: null } });
    await prisma.inboundThread.create({ data: { userId: 'u1', channel: 'telegram', externalThreadId: '777', chatId: 'chat-orig' } });
    prisma.crossModelMessage = { findFirst: jest.fn(async () => ({ id: 'msg-last' })) };

    const branchFn = jest.fn(async () => {
      const created = await prisma.crossModelChat.create({ data: { id: 'chat-fork', userId: 'u1', title: 'Branch of Main Design' } });
      return { id: created.id, title: created.title };
    });

    const res = await executeInboundSlashCommand(
      { userId: 'u1', channel: 'telegram', externalThreadId: '777' },
      parseInboundSlashCommand('/branch Alt Proposal')!,
      { branchChatFromMessage: branchFn },
    );
    expect(branchFn).toHaveBeenCalledWith({ userId: 'u1', chatId: 'chat-orig', messageId: 'msg-last' });
    expect(res.chatId).toBe('chat-fork');
    expect(res.reply).toContain('Branched into "Alt Proposal"');
    expect(prisma.inboundThread.rows[0].chatId).toBe('chat-fork');
    delete prisma.crossModelMessage;
  });

  it('/stop cancels active run and /model + /sethome + /status report clean state', async () => {
    await prisma.crossModelChat.create({ data: { id: 'chat-run', userId: 'u1', title: 'Build Fix' } });
    await prisma.inboundThread.create({ data: { userId: 'u1', channel: 'discord', externalThreadId: 'dm:c1', chatId: 'chat-run' } });
    const ctx = {
      userId: 'u1',
      channel: 'discord' as const,
      externalThreadId: 'dm:c1',
      threadLabel: 'Direct message',
      replyTarget: { channel: 'discord' as const, applicationId: 'a1', interactionToken: 't1', channelId: 'c1', isGuild: false, tokenExpiresAt: 9e12 },
    };

    const stopRes = await executeInboundSlashCommand(ctx, parseInboundSlashCommand('!stop')!, {
      cancelActiveRun: async () => ({ stopped: true, kind: 'coding' }),
    });
    expect(stopRes.reply).toContain('Stopping the active run in "Build Fix"');

    const modelRes = await executeInboundSlashCommand(ctx, parseInboundSlashCommand('/model kimi-k2.6')!);
    expect(modelRes.reply).toContain('kimi-k3');

    const homeRes = await executeInboundSlashCommand(ctx, parseInboundSlashCommand('/sethome')!);
    expect(homeRes.reply).toContain('Pinned this discord thread');
    expect((await getHomeTarget('u1', 'discord'))?.externalThreadId).toBe('dm:c1');

    const statusRes = await executeInboundSlashCommand(ctx, parseInboundSlashCommand('/status')!);
    expect(statusRes.reply).toContain('Chat: "Build Fix"');
    expect(statusRes.reply).toContain('Model: kimi-k3');
    expect(statusRes.reply).toContain('Home target: this thread');
  });

  it('zero-token /mute drops ordinary messages in processInbound while !mute off pierces mute', async () => {
    await prisma.user.create({ data: { id: 'u-mute', isChild: false } });
    const { code } = await mintPairCode('slack', 'u-mute');
    await processInbound(makeSlackDm(`pair ${code}`));

    const t0 = new Date('2026-12-20T12:00:00.000Z');
    const muteCmd = await processInbound(makeSlackDm('/mute 30m', t0));
    expect(muteCmd.outcome).toEqual({ status: 'command', command: 'mute' });
    expect(muteCmd.notice).toContain('Muted this thread (30m)');
    expect(await isChannelMuted('u-mute', 'slack', 'T1:D1', t0.getTime() + 60_000)).toBe(true);

    // Ordinary message during mute → dropped silently, zero agent turns!
    const dropped = await processInbound(makeSlackDm('please ignore me while muted', new Date(t0.getTime() + 60_000)));
    expect(dropped.outcome).toEqual({ status: 'muted' });
    expect(dropped.notice).toBeUndefined();
    expect(mockRunner).not.toHaveBeenCalled();

    // `!mute off` pierces mute and resumes normal replies
    const unmute = await processInbound(makeSlackDm('!mute off', new Date(t0.getTime() + 120_000)));
    expect(unmute.outcome).toEqual({ status: 'command', command: 'mute' });
    expect(unmute.notice).toContain('Unmuted');

    const after = await processInbound(makeSlackDm('back online!', new Date(t0.getTime() + 180_000)));
    expect(after.outcome.status).toBe('queued');
    expect(mockRunner).toHaveBeenCalledTimes(1);
  });
});

describe('DeadTargetRegistry', () => {
  it('classifies permanent whole-chat errors and ignores transient or thread-level errors', () => {
    expect(classifyDeadDeliveryError('403 Forbidden: bot was blocked by the user')).toBe('forbidden');
    expect(classifyDeadDeliveryError('Bad Request: chat not found')).toBe('not_found');
    expect(classifyDeadDeliveryError('403 Forbidden: user is deactivated')).toBe('deactivated');
    expect(classifyDeadDeliveryError({ response: { status: 403, data: { error: 'channel_not_found' } } })).toBe('forbidden');
    expect(classifyDeadDeliveryError('Slack error: is_archived')).toBe('deactivated');
    expect(classifyDeadDeliveryError('Discord code 50007: Cannot send messages to this user')).toBe('forbidden');
    expect(classifyDeadDeliveryError('Discord code 10003: Unknown Channel')).toBe('not_found');

    // Never mark dead on transient or message/thread-level failures
    expect(classifyDeadDeliveryError('429 Too Many Requests: retry after 30')).toBeNull();
    expect(classifyDeadDeliveryError('503 Service Unavailable')).toBeNull();
    expect(classifyDeadDeliveryError('ETIMEDOUT')).toBeNull();
    expect(classifyDeadDeliveryError('Bad Request: message to reply not found')).toBeNull();
    expect(classifyDeadDeliveryError('Bad Request: message_thread_id not found')).toBeNull();
  });

  it('marks, queries, and self-heals dead targets + short-circuits deliverInboundReplyForRun', async () => {
    const reg = new DeadTargetRegistry();
    expect(reg.isDeadTarget('telegram', '12345')).toBe(false);
    expect(reg.markDeadTarget('telegram', '12345', '403 bot was blocked by the user')).toBe(true);
    expect(reg.markDeadTarget('telegram', '12345', 'duplicate')).toBe(false);
    expect(reg.isDeadTarget('telegram', '12345')).toBe(true);
    expect(reg.clearDeadTarget('telegram', '12345')).toBe(true);
    expect(reg.isDeadTarget('telegram', '12345')).toBe(false);

    // End-to-end short-circuit on inbound-reply.ts
    const target: ReplyTarget = { channel: 'slack', teamId: 'T1', channelId: 'C_DEAD_1', threadTs: '', isDm: true };
    const id = '11111111-2222-3333-4444-555555555555';
    await prisma.crossModelChat.create({ data: { id: 'c-dead', userId: 'u-dead', ghostMode: false } });
    await prisma.inboundMessage.create({
      data: { id, channel: 'slack', providerMessageId: 'p-dead', userId: 'u-dead', chatId: 'c-dead', status: 'queued', receivedAt: new Date(), replyTarget: target },
    });

    markDeadTarget('slack', 'C_DEAD_1', 'channel_not_found', 'not_found');
    expect(isDeadTarget('slack', 'C_DEAD_1')).toBe(true);
    const outcome = await deliverInboundReplyForRun({
      chatId: 'c-dead',
      userId: 'u-dead',
      message: `[INBOUND ref=${id}] hello`,
      finalText: 'Should not burn flood budget',
    });
    expect(outcome).toBe('failed');
    expect(mockSlackPost).not.toHaveBeenCalled();

    clearDeadTarget('slack', 'C_DEAD_1');
    expect(isDeadTarget('slack', 'C_DEAD_1')).toBe(false);
  });

  it('expires and purges stale marks after the skip window so a dead target is probed, not blackholed', () => {
    const reg = new DeadTargetRegistry();
    const t0 = 1_700_000_000_000;
    expect(reg.markDeadTarget('telegram', '12345', '403 bot was blocked by the user', 'forbidden', t0)).toBe(true);

    // Fresh within the window -> sends stay skipped.
    expect(reg.isDeadTarget('telegram', '12345', t0)).toBe(true);
    expect(reg.isDeadTarget('telegram', '12345', t0 + DEAD_TARGET_SKIP_WINDOW_MS - 1)).toBe(true);
    expect(reg.getDeadTarget('telegram', '12345', t0 + DEAD_TARGET_SKIP_WINDOW_MS - 1)?.markedAt).toBe(t0);
    expect(reg.list(t0 + DEAD_TARGET_SKIP_WINDOW_MS - 1)).toHaveLength(1);

    // At the window boundary the mark expires and is purged -> the next reply probes a real send.
    expect(reg.isDeadTarget('telegram', '12345', t0 + DEAD_TARGET_SKIP_WINDOW_MS)).toBe(false);
    expect(reg.getDeadTarget('telegram', '12345', t0 + DEAD_TARGET_SKIP_WINDOW_MS)).toBeNull();
    expect(reg.list(t0 + DEAD_TARGET_SKIP_WINDOW_MS)).toHaveLength(0);

    // A failed probe re-marks it with a fresh window.
    expect(reg.markDeadTarget('telegram', '12345', '403 bot was blocked by the user', 'forbidden', t0 + DEAD_TARGET_SKIP_WINDOW_MS)).toBe(true);
    expect(reg.isDeadTarget('telegram', '12345', t0 + DEAD_TARGET_SKIP_WINDOW_MS + 1)).toBe(true);
  });

  it('purgeExpired drops only marks past their window', () => {
    const reg = new DeadTargetRegistry();
    const t0 = 2_000_000;
    reg.markDeadTarget('slack', 'C_OLD', 'channel_not_found', 'not_found', t0);
    reg.markDeadTarget('slack', 'C_NEW', 'channel_not_found', 'not_found', t0 + DEAD_TARGET_SKIP_WINDOW_MS);
    expect(reg.purgeExpired(t0 + DEAD_TARGET_SKIP_WINDOW_MS)).toBe(1);
    expect(reg.list(t0 + DEAD_TARGET_SKIP_WINDOW_MS)).toEqual([expect.objectContaining({ targetId: 'C_NEW' })]);
    expect(reg.isDeadTarget('slack', 'C_NEW', t0 + DEAD_TARGET_SKIP_WINDOW_MS)).toBe(true);
  });

  it('hydrate ignores persisted marks whose skip window already expired', async () => {
    const now = Date.now();
    await storePut(['system', 'inbound-dead-targets'], 'registry', {
      entries: {
        'slack:C_STALE': { platform: 'slack', targetId: 'C_STALE', kind: 'not_found', reason: 'channel_not_found', markedAt: now - DEAD_TARGET_SKIP_WINDOW_MS - 1 },
        'slack:C_FRESH': { platform: 'slack', targetId: 'C_FRESH', kind: 'not_found', reason: 'channel_not_found', markedAt: now },
      },
    });
    const reg = new DeadTargetRegistry();
    await reg.hydrate();
    expect(reg.isDeadTarget('slack', 'C_STALE', now)).toBe(false);
    expect(reg.isDeadTarget('slack', 'C_FRESH', now)).toBe(true);
  });

  it('after the skip window expires deliverInboundReplyForRun probes the send and a success clears the dead record', async () => {
    const target: ReplyTarget = { channel: 'slack', teamId: 'T1', channelId: 'C_DEAD_PROBE_OK', threadTs: '', isDm: true };
    const id = '11111111-2222-3333-4444-666666666661';
    await prisma.crossModelChat.create({ data: { id: 'c-probe-ok', userId: 'u-probe-ok', ghostMode: false } });
    await prisma.inboundMessage.create({
      data: { id, channel: 'slack', providerMessageId: 'p-probe-ok', userId: 'u-probe-ok', chatId: 'c-probe-ok', status: 'queued', receivedAt: new Date(), replyTarget: target },
    });

    const t0 = 1_800_000_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(t0);
    try {
      markDeadTarget('slack', 'C_DEAD_PROBE_OK', 'channel_not_found', 'not_found');
      expect(isDeadTarget('slack', 'C_DEAD_PROBE_OK')).toBe(true);

      // Still inside the window -> skipped (anti-spam preserved).
      nowSpy.mockReturnValue(t0 + DEAD_TARGET_SKIP_WINDOW_MS - 1);
      mockSlackPost.mockClear();
      const skippedId = '11111111-2222-3333-4444-666666666660';
      await prisma.inboundMessage.create({
        data: { id: skippedId, channel: 'slack', providerMessageId: 'p-probe-ok-0', userId: 'u-probe-ok', chatId: 'c-probe-ok', status: 'queued', receivedAt: new Date(), replyTarget: target },
      });
      const skipped = await deliverInboundReplyForRun({ chatId: 'c-probe-ok', userId: 'u-probe-ok', message: `[INBOUND ref=${skippedId}] hi`, finalText: 'Skip me' });
      expect(skipped).toBe('failed');
      expect(mockSlackPost).not.toHaveBeenCalled();

      // Window expired -> a real send is attempted; success clears the dead record.
      nowSpy.mockReturnValue(t0 + DEAD_TARGET_SKIP_WINDOW_MS);
      const outcome = await deliverInboundReplyForRun({
        chatId: 'c-probe-ok',
        userId: 'u-probe-ok',
        message: `[INBOUND ref=${id}] hello again`,
        finalText: 'Recovered reply',
      });
      expect(outcome).toBe('sent');
      expect(mockSlackPost).toHaveBeenCalledWith({ channelId: 'C_DEAD_PROBE_OK', threadTs: undefined }, 'Recovered reply');
      expect(prisma.inboundMessage.rows.find((r: any) => r.id === id)).toMatchObject({ status: 'replied' });
      expect(isDeadTarget('slack', 'C_DEAD_PROBE_OK')).toBe(false);
      expect(listDeadTargets()).toEqual([]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('after the skip window expires a failed probe re-marks the target and re-arms the skip', async () => {
    const target: ReplyTarget = { channel: 'slack', teamId: 'T1', channelId: 'C_DEAD_PROBE_FAIL', threadTs: '', isDm: true };
    const id1 = '11111111-2222-3333-4444-666666666662';
    const id2 = '11111111-2222-3333-4444-666666666663';
    await prisma.crossModelChat.create({ data: { id: 'c-probe-fail', userId: 'u-probe-fail', ghostMode: false } });
    await prisma.inboundMessage.create({
      data: { id: id1, channel: 'slack', providerMessageId: 'p-probe-fail-1', userId: 'u-probe-fail', chatId: 'c-probe-fail', status: 'queued', receivedAt: new Date(), replyTarget: target },
    });

    const t0 = 1_800_000_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(t0);
    try {
      markDeadTarget('slack', 'C_DEAD_PROBE_FAIL', 'channel_not_found', 'not_found');
      const tProbe = t0 + DEAD_TARGET_SKIP_WINDOW_MS + 1;
      nowSpy.mockReturnValue(tProbe);
      mockSlackPost.mockRejectedValueOnce(new Error('channel_not_found'));
      const outcome = await deliverInboundReplyForRun({
        chatId: 'c-probe-fail',
        userId: 'u-probe-fail',
        message: `[INBOUND ref=${id1}] hello again`,
        finalText: 'Still dead',
      });
      expect(outcome).toBe('failed');
      expect(mockSlackPost).toHaveBeenCalledTimes(1);
      // The dead-classified failure re-marks the target with a fresh window.
      expect(isDeadTarget('slack', 'C_DEAD_PROBE_FAIL')).toBe(true);
      expect(getDeadTarget('slack', 'C_DEAD_PROBE_FAIL')?.markedAt).toBe(tProbe);

      // The very next reply inside the fresh window skips again (no hammering).
      await prisma.inboundMessage.create({
        data: { id: id2, channel: 'slack', providerMessageId: 'p-probe-fail-2', userId: 'u-probe-fail', chatId: 'c-probe-fail', status: 'queued', receivedAt: new Date(), replyTarget: target },
      });
      mockSlackPost.mockClear();
      nowSpy.mockReturnValue(tProbe + 1_000);
      const skipped = await deliverInboundReplyForRun({
        chatId: 'c-probe-fail',
        userId: 'u-probe-fail',
        message: `[INBOUND ref=${id2}] hello yet again`,
        finalText: 'Should be skipped',
      });
      expect(skipped).toBe('failed');
      expect(mockSlackPost).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('after the skip window expires a failed (false-returning) probe re-marks the target fresh', async () => {
    const target: ReplyTarget = { channel: 'slack', teamId: 'T1', channelId: 'C_DEAD_PROBE_FALSE', threadTs: '', isDm: true };
    const id = '11111111-2222-3333-4444-666666666664';
    await prisma.crossModelChat.create({ data: { id: 'c-probe-false', userId: 'u-probe-false', ghostMode: false } });
    await prisma.inboundMessage.create({
      data: { id, channel: 'slack', providerMessageId: 'p-probe-false-1', userId: 'u-probe-false', chatId: 'c-probe-false', status: 'queued', receivedAt: new Date(), replyTarget: target },
    });

    const t0 = 1_800_000_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(t0);
    try {
      markDeadTarget('slack', 'C_DEAD_PROBE_FALSE', 'channel_not_found', 'not_found');
      const tProbe = t0 + DEAD_TARGET_SKIP_WINDOW_MS + 1;
      nowSpy.mockReturnValue(tProbe);
      mockSlackPost.mockResolvedValueOnce(false);
      const outcome = await deliverInboundReplyForRun({
        chatId: 'c-probe-false',
        userId: 'u-probe-false',
        message: `[INBOUND ref=${id}] hello again`,
        finalText: 'Still dead (soft failure)',
      });
      expect(outcome).toBe('failed');
      expect(mockSlackPost).toHaveBeenCalledTimes(1);
      expect(isDeadTarget('slack', 'C_DEAD_PROBE_FALSE')).toBe(true);
      expect(getDeadTarget('slack', 'C_DEAD_PROBE_FALSE')?.markedAt).toBe(tProbe);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
