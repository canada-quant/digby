/**
 * Phase 2D (G13) — Cross-Channel Verified-Owner Job & Confirmation Steering +
 * Text-Native Messaging Cadence tests.
 *
 * Covers:
 *  1. Strict privacy fence (fail-closed): public Slack channels, Discord guilds,
 *     Telegram groups/supergroups/channels, group iMessages, third-party
 *     allowlisted iMessage contacts, unverified senders, child accounts, ghost
 *     chats, shared chats, shared-project chats, and team/named-agent chats
 *     NEVER trigger confirmation execution or parent-job steering.
 *  2. Pending-approval quick steering: single-pending explicit approve/reject,
 *     clickable external receipt links, raw UUID scrubbing, modification-caveat
 *     safety, email Subject: stripping, multi-pending numbered disambiguation
 *     (`approve 1`, `cancel 2`, out-of-range refusal, ambiguous refuses to guess).
 *  3. Active parent-job steering: recent private owner chats (<= 6h), pending-
 *     confirmation tie-breaking, reply-to alert matching, active-thread guard,
 *     supervisor exclusion, `/new` and fresh unrelated question guards.
 *  4. End-to-end wiring through `processInbound` (Slack DM / Slack channel /
 *     Email / iMessage third-party) and `deliverInboundReplyForRun` attribution,
 *     plus `telegram.controller.ts` `handleUpdate` guard ordering.
 *  5. Text-native messaging cadence (`messagingChannelVoiceBlock` +
 *     `detectMessagingChannelFromTurn`) + `prompt-hygiene` 0-finding pin.
 */

import { randomUUID } from 'crypto';

// ── In-memory Prisma + Redis doubles supporting gte / in / orderBy ───────────
type Row = Record<string, any>;

function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  for (const [k, v] of Object.entries(where)) {
    if (k === 'OR') {
      if (!(v as Row[]).some((w) => matches(row, w))) return false;
      continue;
    }
    if (v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v)) {
      if ('lt' in v) {
        if (!(row[k] < (v as any).lt)) return false;
        continue;
      }
      if ('gte' in v) {
        if (!(row[k] >= (v as any).gte)) return false;
        continue;
      }
      if ('in' in v) {
        if (!Array.isArray((v as any).in) || !(v as any).in.includes(row[k])) return false;
        continue;
      }
      if (!matches(row, v as Row)) return false;
      continue;
    }
    if (row[k] !== v) return false;
  }
  return true;
}

function makeTable(uniques: string[][] = [], defaults: Row = {}) {
  const rows: Row[] = [];
  const conflict = (data: Row, except?: Row) =>
    uniques.some((cols) => rows.some((r) => r !== except && cols.every((c) => r[c] === data[c])));
  const api = {
    rows,
    async create({ data }: { data: Row }) {
      const now = new Date();
      const row: Row = { id: data.id ?? randomUUID(), createdAt: now, updatedAt: now, ...defaults, ...data };
      if (conflict(row)) {
        const err: any = new Error('Unique constraint failed');
        err.code = 'P2002';
        throw err;
      }
      rows.push(row);
      return { ...row };
    },
    async findUnique({ where }: { where: Row }) {
      const r = rows.find((x) => matches(x, where));
      return r ? { ...r } : null;
    },
    async findFirst({ where }: { where?: Row } = {}) {
      const r = rows.find((x) => matches(x, where));
      return r ? { ...r } : null;
    },
    async findMany({ where, orderBy, take }: { where?: Row; orderBy?: Row; take?: number } = {}) {
      let out = rows.filter((x) => matches(x, where)).map((r) => ({ ...r }));
      if (orderBy) {
        const [field, dir] = Object.entries(orderBy)[0] ?? [];
        if (field) {
          out.sort((a, b) => {
            const av = a[field] instanceof Date ? a[field].getTime() : a[field];
            const bv = b[field] instanceof Date ? b[field].getTime() : b[field];
            return dir === 'desc' ? (bv > av ? 1 : bv < av ? -1 : 0) : (av > bv ? 1 : av < bv ? -1 : 0);
          });
        }
      }
      if (typeof take === 'number') out = out.slice(0, take);
      return out;
    },
    async count({ where }: { where?: Row } = {}) {
      return rows.filter((x) => matches(x, where)).length;
    },
    async update({ where, data }: { where: Row; data: Row }) {
      const r = rows.find((x) => matches(x, where));
      if (!r) {
        const err: any = new Error('Record not found');
        err.code = 'P2025';
        throw err;
      }
      Object.assign(r, data, { updatedAt: new Date() });
      return { ...r };
    },
    async updateMany({ where, data }: { where: Row; data: Row }) {
      const hit = rows.filter((x) => matches(x, where));
      hit.forEach((r) => Object.assign(r, data));
      return { count: hit.length };
    },
    async upsert({ where, create, update }: { where: Row; create: Row; update: Row }) {
      const r = rows.find((x) => matches(x, where));
      if (r) {
        Object.assign(r, update, { updatedAt: new Date() });
        return { ...r };
      }
      return api.create({ data: create });
    },
    async deleteMany({ where }: { where?: Row } = {}) {
      let n = 0;
      for (let i = rows.length - 1; i >= 0; i--) {
        if (matches(rows[i], where)) {
          rows.splice(i, 1);
          n++;
        }
      }
      return { count: n };
    },
  };
  return api;
}

const fakeDb: any = {
  inboundMessage: makeTable([['channel', 'providerMessageId']]),
  inboundChannelLink: makeTable([['channel', 'externalUserId']]),
  inboundChannelSetting: makeTable([['userId', 'channel']], { enabled: true, allowGroups: false, allowlist: null, lastInboundAt: null }),
  inboundThread: makeTable([['userId', 'channel', 'externalThreadId']]),
  telegramLink: makeTable([['userId'], ['chatId']]),
  crossModelChat: makeTable([], { ghostMode: false, archivedAt: null, isSupervisor: false, isProjectSupervisor: false, namedAgentId: null, projectId: null }),
  chatMember: makeTable(),
  projectMember: makeTable(),
  pendingConfirmation: makeTable(),
  pendingChatMessage: makeTable(),
  user: makeTable([], { isChild: false }),
  contextStoreEntry: makeTable([['namespacePath', 'key']], { expiresAt: null }),
  async $transaction(ops: Array<Promise<unknown>>) {
    return Promise.all(ops);
  },
};

const redisStore = new Map<string, { v: string; exp: number | null }>();
const fakeRedis: any = {
  store: redisStore,
  async get(k: string) {
    const e = redisStore.get(k);
    if (!e || (e.exp !== null && e.exp <= Date.now())) return null;
    return e.v;
  },
  async set(k: string, v: string, opts?: { NX?: boolean; EX?: number }) {
    if (opts?.NX && redisStore.has(k)) return null;
    redisStore.set(k, { v, exp: opts?.EX ? Date.now() + opts.EX * 1000 : null });
    return 'OK';
  },
  async setEx(k: string, ttl: number, v: string) {
    redisStore.set(k, { v, exp: Date.now() + ttl * 1000 });
    return 'OK';
  },
  async del(k: string) {
    return redisStore.delete(k) ? 1 : 0;
  },
  async incr(k: string) {
    const cur = Number(redisStore.get(k)?.v ?? '0') + 1;
    redisStore.set(k, { v: String(cur), exp: redisStore.get(k)?.exp ?? null });
    return cur;
  },
  async expire(k: string, ttl: number) {
    const e = redisStore.get(k);
    if (e) e.exp = Date.now() + ttl * 1000;
    return e ? 1 : 0;
  },
  async exists(k: string) {
    return redisStore.has(k) ? 1 : 0;
  },
};

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: fakeDb }));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: fakeRedis }));
jest.mock('../../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: jest.requireActual('../../../middleware/app-error').AppError,
}));
jest.mock('../langgraph/integration-status-cache', () => ({
  __esModule: true,
  invalidateIntegrationStatusCache: jest.fn(async () => {}),
}));

const mockInboundRunner: jest.Mock = jest.fn(async () => 'run-1');
jest.mock('../../digby/platform/platform.service', () => ({
  __esModule: true,
  createChat: async ({ userId, title }: { userId: string; title: string }) =>
    fakeDb.crossModelChat.create({ data: { userId, title, ghostMode: false, archivedAt: null } }),
  sendChatMessage: async (opts: { userId: string; chatId: string; content: string; origin: { kind: string } }) => {
    await mockInboundRunner(opts);
    return { queued: true, chatId: opts.chatId, mode: 'thinking' };
  },
}));

const mockExecIntegration: jest.Mock = jest.fn(async () =>
  JSON.stringify({
    ok: true,
    tool: 'calendar_create_event',
    ids: { eventId: 'evt_77', link: 'https://calendar.google.com/calendar/event?eid=evt_77' },
    message: 'Created event evt_77',
  }),
);
jest.mock('../../digby/coding/coding-integrations', () => ({
  __esModule: true,
  executeIntegrationTool: (...a: any[]) => mockExecIntegration(...a),
}));
const mockExecPlatform: jest.Mock = jest.fn(async () => JSON.stringify({ ok: true, tool: 'schedule_message' }));
jest.mock('../../digby/platform/platform-tools', () => ({
  __esModule: true,
  executeConfirmedPlatformTool: (...a: any[]) => mockExecPlatform(...a),
}));
jest.mock('../../digby/coding/run-receipts.service', () => ({
  __esModule: true,
  recordRunReceiptAsync: jest.fn(),
}));
jest.mock('../../digby/chat-agent/message-queue.service', () => ({
  __esModule: true,
  cancelPendingContinuationsForChat: jest.fn(async () => 0),
}));

const mockSlackPost: jest.Mock = jest.fn(async () => true);
jest.mock('./channels/slack', () => ({
  ...jest.requireActual('./channels/slack'),
  slackPostMessage: (...a: any[]) => mockSlackPost(...a),
}));

// Telegram mocks
const mockTgSendMessage: jest.Mock = jest.fn(async () => true);
const mockTgSendTyping: jest.Mock = jest.fn(async () => {});
jest.mock('../telegram/telegram.service', () => ({
  __esModule: true,
  isConfigured: () => true,
  getBotUsername: () => 'DigbyBot',
  sendMessage: (...a: any[]) => mockTgSendMessage(...a),
  sendTyping: (...a: any[]) => mockTgSendTyping(...a),
  mintLinkToken: jest.fn(async () => 'tok'),
  consumeLinkToken: jest.fn(async () => null),
  buildConnectUrl: jest.fn(() => 'https://t.me/DigbyBot?start=tok'),
}));
const mockListOwnerQuestions: jest.Mock = jest.fn(async () => []);
const mockAnswerOwnerQuestion: jest.Mock = jest.fn(async () => 'ok');
jest.mock('../../digby/platform/owner-questions', () => ({
  __esModule: true,
  listOpenOwnerQuestionsForUser: (...a: any[]) => mockListOwnerQuestions(...a),
  answerOwnerQuestion: (...a: any[]) => mockAnswerOwnerQuestion(...a),
  shortQuestionRef: (id: string) => id.slice(3, 11),
}));
jest.mock('../guest-location', () => ({
  __esModule: true,
  buildStoredSignalLocationBlock: jest.fn(async () => undefined),
}));
jest.mock('../rate-limit.service', () => ({
  __esModule: true,
  deepResearchAllowance: jest.fn(async () => ({ allowed: true })),
  reserveDeepResearchQuota: jest.fn(async () => ({ allowed: true, used: 1, limit: 10 })),
  getPatienceAutoOnly: jest.fn(async () => false),
}));
const mockTgRunTurn: jest.Mock = jest.fn(async (args: any) => {
  args.send('chunk', { content: 'Done, updated to Thursday.' });
});
jest.mock('../../digby/chat-agent/chat-agent.service', () => ({
  __esModule: true,
  runChatAgentTurn: (...a: any[]) => mockTgRunTurn(...a),
}));
jest.mock('../langgraph/pipeline-utils', () => ({
  __esModule: true,
  parseCanvasTags: (t: string) => ({ canvases: [], cleanText: t }),
  parseFollowUps: (t: string) => ({ followUps: [], cleanText: t }),
}));

import { readFileSync } from 'fs';
import { join } from 'path';
import {
  extractSteeringBody,
  isParentJobSteeringDirective,
  isPrivateInboundOwnerMessage,
  isPrivateTelegramUpdate,
  isPrivateVerifiedOwnerChannel,
  parseConfirmationSteeringIntent,
  resolveOwnerSteeringTarget,
  tryHandleOwnerConfirmationSteering,
  type OwnerSteeringContext,
  type PendingConfirmationRow,
  type SteeringChatCandidate,
} from './owner-steering';
import { processInbound } from './inbound-pipeline';
import { deliverInboundReplyForRun } from './inbound-reply';
import { frameInboundMessage, steeredTitleOf } from './frame';
import { parseSlackEvent } from './channels/slack';
import { parseAgentInbound } from './channels/imessage';
import { handleUpdate, KID_TELEGRAM_MESSAGE } from '../telegram/telegram.controller';
import {
  detectMessagingChannelFromTurn,
  isMessagingVoiceChannel,
  MESSAGING_VOICE_HEADING,
  messagingChannelVoiceBlock,
} from '../../digby/chat-agent/chat-voice';
import { lintPromptText } from '../../digby/platform/prompt-hygiene';
import { framePhoneMessage } from '../telephony/phone-frame';

const fixture = (name: string) => JSON.parse(readFileSync(join(__dirname, '__fixtures__', name), 'utf8'));
const projectsFile = JSON.parse(
  readFileSync(join(__dirname, '..', '..', 'digby', 'platform', 'prompt-hygiene.projects.json'), 'utf8'),
) as { names: string[] };

const OWNER_ID = 'user-owner-1';
const NOW = Date.parse('2026-12-02T22:00:00.000Z');
const PRIVATE_TG_CTX: OwnerSteeringContext = {
  userId: OWNER_ID,
  channel: 'telegram',
  verifiedOwner: true,
  isPrivateDm: true,
};

function resetAll() {
  for (const key of [
    'inboundMessage',
    'inboundChannelLink',
    'inboundChannelSetting',
    'inboundThread',
    'telegramLink',
    'crossModelChat',
    'chatMember',
    'projectMember',
    'pendingConfirmation',
    'pendingChatMessage',
    'user',
    'contextStoreEntry',
  ]) {
    fakeDb[key].rows.length = 0;
  }
  redisStore.clear();
  jest.clearAllMocks();
  mockListOwnerQuestions.mockResolvedValue([]);
  mockAnswerOwnerQuestion.mockResolvedValue('ok');
  mockTgRunTurn.mockImplementation(async (args: any) => {
    args.send('chunk', { content: 'Done, updated to Thursday.' });
  });
}

beforeEach(resetAll);

function mkConf(over: Partial<PendingConfirmationRow> = {}): PendingConfirmationRow {
  return {
    id: `cf_${randomUUID()}`,
    userId: OWNER_ID,
    chatId: 'chat-job-1',
    tool: 'calendar_create_event',
    args: { summary: 'Board Review', start: '2026-12-05T15:00:00Z', end: '2026-12-05T16:00:00Z' },
    summary: 'Create Google Calendar event "Board Review"',
    status: 'pending',
    createdAt: new Date(NOW - 30 * 60 * 1000), // 30m ago
    expiresAt: new Date(NOW + 24 * 60 * 60 * 1000),
    ...over,
  };
}

function mkChat(over: Partial<SteeringChatCandidate> = {}): SteeringChatCandidate {
  return {
    id: 'chat-job-1',
    userId: OWNER_ID,
    title: 'Q4 Launch Plan',
    updatedAt: new Date(NOW - 20 * 60 * 1000),
    ghostMode: false,
    archivedAt: null,
    isSupervisor: false,
    isProjectSupervisor: false,
    namedAgentId: null,
    projectId: null,
    ...over,
  };
}

// ── 1. Privacy fences (strict fail-closed) ───────────────────────────────────

describe('privacy fence — strict verified-owner private DM only', () => {
  it('blocks public channels, Discord guilds, group chats, unverified senders, and Telegram groups', () => {
    expect(isPrivateVerifiedOwnerChannel(PRIVATE_TG_CTX)).toBe(true);
    expect(isPrivateVerifiedOwnerChannel({ ...PRIVATE_TG_CTX, verifiedOwner: false })).toBe(false);
    expect(isPrivateVerifiedOwnerChannel({ ...PRIVATE_TG_CTX, isPrivateDm: false })).toBe(false);
    expect(isPrivateVerifiedOwnerChannel({ ...PRIVATE_TG_CTX, isPublic: true })).toBe(false);
    expect(isPrivateVerifiedOwnerChannel({ ...PRIVATE_TG_CTX, isGroup: true })).toBe(false);
    expect(isPrivateVerifiedOwnerChannel({ ...PRIVATE_TG_CTX, userId: '' })).toBe(false);

    // Telegram chat types & negative IDs
    expect(isPrivateTelegramUpdate({ chat: { id: 12345, type: 'private' } })).toBe(true);
    expect(isPrivateTelegramUpdate({ chat: { id: 12345 } })).toBe(true);
    expect(isPrivateTelegramUpdate({ chat: { id: -10012345, type: 'supergroup' } })).toBe(false);
    expect(isPrivateTelegramUpdate({ chat: { id: -999, type: 'group' } })).toBe(false);
    expect(isPrivateTelegramUpdate({ chat: { id: 12345, type: 'group' } })).toBe(false);
    expect(isPrivateTelegramUpdate({ chat: { id: 12345, type: 'channel' } })).toBe(false);
    expect(isPrivateTelegramUpdate({ chat: { id: -555 } })).toBe(false);
    expect(isPrivateTelegramUpdate({ chat: { id: 12345, type: 'private', is_forum: true } })).toBe(false);

    // InboundMessage fence
    const slackDm = parseSlackEvent(fixture('slack-message-im.json'));
    const slackChannel = parseSlackEvent(fixture('slack-app-mention.json'));
    if (slackDm.kind !== 'message' || slackChannel.kind !== 'message') throw new Error('fixture parse failed');
    expect(isPrivateInboundOwnerMessage(slackDm.message, true)).toBe(true);
    expect(isPrivateInboundOwnerMessage(slackDm.message, false)).toBe(false);
    expect(isPrivateInboundOwnerMessage(slackChannel.message, true)).toBe(false); // Slack channel!

    // Discord guild vs DM
    expect(
      isPrivateInboundOwnerMessage(
        {
          ...slackDm.message,
          channel: 'discord',
          isPublic: true,
          replyTarget: {
            channel: 'discord',
            applicationId: 'a',
            interactionToken: 't',
            channelId: 'c',
            isGuild: true,
            tokenExpiresAt: NOW + 60_000,
          },
        },
        true,
      ),
    ).toBe(false);
    expect(
      isPrivateInboundOwnerMessage(
        {
          ...slackDm.message,
          channel: 'discord',
          isPublic: false,
          replyTarget: {
            channel: 'discord',
            applicationId: 'a',
            interactionToken: 't',
            channelId: 'c',
            isGuild: false,
            tokenExpiresAt: NOW + 60_000,
          },
        },
        true,
      ),
    ).toBe(true);

    // Group iMessage & third-party iMessage contact
    const imGroup = parseAgentInbound(
      { messages: [{ guid: 'g1', handle: '+15551234567', text: 'approve', isGroup: true, chatGuid: 'chat-g' }] },
      { id: 'ag1', userId: OWNER_ID },
    )[0];
    expect(isPrivateInboundOwnerMessage(imGroup, true)).toBe(false);
    expect(isPrivateInboundOwnerMessage(imGroup, false)).toBe(false);
  });

  it('refuses confirmation execution on non-owner, child, Slack channel, Discord guild, or ghost-chat confirmations', async () => {
    const confirmAction = jest.fn(async () => ({ status: 'ok' as const, result: 'done', summary: 'x', tool: 't', chatId: 'c1' }));
    const pending = [mkConf()];

    // Non-owner
    expect(
      await tryHandleOwnerConfirmationSteering(
        { ctx: { ...PRIVATE_TG_CTX, verifiedOwner: false }, text: 'approve' },
        { now: () => NOW, isAdultUser: async () => true, listPendingConfirmations: async () => pending, isGhostChat: async () => false, confirmAction },
      ),
    ).toEqual({ handled: false });

    // Slack channel (isPrivateDm: false, isPublic: true)
    expect(
      await tryHandleOwnerConfirmationSteering(
        { ctx: { userId: OWNER_ID, channel: 'slack', verifiedOwner: true, isPrivateDm: false, isPublic: true }, text: 'approve' },
        { now: () => NOW, isAdultUser: async () => true, listPendingConfirmations: async () => pending, isGhostChat: async () => false, confirmAction },
      ),
    ).toEqual({ handled: false });

    // Child account
    expect(
      await tryHandleOwnerConfirmationSteering(
        { ctx: PRIVATE_TG_CTX, text: 'approve' },
        { now: () => NOW, isAdultUser: async () => false, listPendingConfirmations: async () => pending, isGhostChat: async () => false, confirmAction },
      ),
    ).toEqual({ handled: false });

    // Ghost-chat confirmation never surfaces or executes externally
    expect(
      await tryHandleOwnerConfirmationSteering(
        { ctx: PRIVATE_TG_CTX, text: 'approve' },
        { now: () => NOW, isAdultUser: async () => true, listPendingConfirmations: async () => pending, isGhostChat: async () => true, confirmAction },
      ),
    ).toEqual({ handled: false });

    expect(confirmAction).not.toHaveBeenCalled();
  });
});

// ── 2. Pending-approval quick steering ───────────────────────────────────────

describe('pending-approval quick steering (single, numbered, disambiguation)', () => {
  it('parses explicit approve / reject / numbered / email-subject replies and rejects bare yes or caveated edits', () => {
    expect(parseConfirmationSteeringIntent('approve')).toEqual({ kind: 'approve' });
    expect(parseConfirmationSteeringIntent('yes go ahead')).toEqual({ kind: 'approve' });
    expect(parseConfirmationSteeringIntent('looks good, send it')).toEqual({ kind: 'approve' });
    expect(parseConfirmationSteeringIntent('confirm')).toEqual({ kind: 'approve' });
    expect(parseConfirmationSteeringIntent('cancel that')).toEqual({ kind: 'reject' });
    expect(parseConfirmationSteeringIntent('reject')).toEqual({ kind: 'reject' });
    expect(parseConfirmationSteeringIntent("don't send")).toEqual({ kind: 'reject' });
    expect(parseConfirmationSteeringIntent('skip it')).toEqual({ kind: 'reject' });
    expect(parseConfirmationSteeringIntent('approve 1')).toEqual({ kind: 'approve', index: 1 });
    expect(parseConfirmationSteeringIntent('approve #2')).toEqual({ kind: 'approve', index: 2 });
    expect(parseConfirmationSteeringIntent('cancel 2')).toEqual({ kind: 'reject', index: 2 });
    expect(parseConfirmationSteeringIntent('cancel #1')).toEqual({ kind: 'reject', index: 1 });
    expect(parseConfirmationSteeringIntent('Subject: Re: Board Review\n\napprove', { channel: 'email' })).toEqual({ kind: 'approve' });
    expect(extractSteeringBody('Subject: Re: Q4 Update\n\nonly email Alex', 'email')).toEqual({
      body: 'only email Alex',
      subjectHint: 'Q4 Update',
    });

    // High-precision guards: NEVER swallow bare yes/no without alert reply, /new, caveats, or parent-steering directives
    expect(parseConfirmationSteeringIntent('yes')).toBeNull();
    expect(parseConfirmationSteeringIntent('ok')).toBeNull();
    expect(parseConfirmationSteeringIntent('looks good, but move it to Thursday')).toBeNull();
    expect(parseConfirmationSteeringIntent('hold off on that')).toBeNull();
    expect(parseConfirmationSteeringIntent('/new')).toBeNull();
    expect(parseConfirmationSteeringIntent('/new approve')).toBeNull();
    expect(parseConfirmationSteeringIntent('answer 1 yes')).toBeNull();

    // Reply directly to a Digby approval alert unlocks short yes/no
    expect(parseConfirmationSteeringIntent('yes', { replyToText: 'Waiting for your approval: Send email to Alex' })).toEqual({ kind: 'approve' });
    expect(parseConfirmationSteeringIntent('no', { replyToText: 'Pending approval: Send email to Alex' })).toEqual({ kind: 'reject' });
  });

  it('approves a single recent pending confirmation and includes a clickable external receipt URL without raw UUIDs', async () => {
    const c1 = mkConf({ id: 'cf_11111111-2222-3333-4444-555555555555' });
    const confirmAction = jest.fn(async () => ({
      status: 'ok' as const,
      result: 'Created event evt_77',
      receipt: {
        url: 'https://calendar.google.com/calendar/event?eid=evt_77',
        recordId: 'evt_77',
        label: 'Google Calendar event',
      },
      summary: c1.summary,
      tool: c1.tool,
      chatId: c1.chatId,
    }));

    const res = await tryHandleOwnerConfirmationSteering(
      { ctx: PRIVATE_TG_CTX, text: 'looks good, send it' },
      {
        now: () => NOW,
        isAdultUser: async () => true,
        listPendingConfirmations: async () => [c1],
        isGhostChat: async () => false,
        confirmAction,
      },
    );

    expect(confirmAction).toHaveBeenCalledWith(OWNER_ID, c1.id);
    expect(res.handled).toBe(true);
    if (!res.handled) return;
    expect(res.action).toBe('approved');
    expect(res.reply).toContain('Approved and done');
    expect(res.reply).toContain('https://calendar.google.com/calendar/event?eid=evt_77');
    expect(res.reply).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  });

  it('cancels a single recent pending confirmation cleanly', async () => {
    const c1 = mkConf({
      tool: 'gmail_send_email',
      args: { to: 'alex@acme.com', subject: 'Q4 Update' },
      summary: 'Send email to alex@acme.com',
    });
    const cancelAction = jest.fn(async () => ({
      status: 'ok' as const,
      summary: c1.summary,
      tool: c1.tool,
      chatId: c1.chatId,
    }));

    const res = await tryHandleOwnerConfirmationSteering(
      { ctx: PRIVATE_TG_CTX, text: "don't send" },
      {
        now: () => NOW,
        isAdultUser: async () => true,
        listPendingConfirmations: async () => [c1],
        isGhostChat: async () => false,
        cancelAction,
      },
    );

    expect(cancelAction).toHaveBeenCalledWith(OWNER_ID, c1.id);
    expect(res).toMatchObject({ handled: true, action: 'cancelled', confirmationId: c1.id });
    if (res.handled) expect(res.reply).toContain('Cancelled:');
  });

  it('when >1 pending confirmations exist: ambiguous NEVER guesses (returns numbered list); `approve 1` and `cancel 2` target exact rows', async () => {
    const c1 = mkConf({
      id: 'cf_aaaaaaaa-1111-2222-3333-444444444444',
      tool: 'gmail_send_email',
      args: { to: 'alex@acme.com', subject: 'Q4 Update' },
      summary: 'Send email to alex@acme.com',
      createdAt: new Date(NOW - 5 * 60 * 1000), // newest → #1
    });
    const c2 = mkConf({
      id: 'cf_bbbbbbbb-1111-2222-3333-444444444444',
      tool: 'calendar_create_event',
      args: { summary: 'Board Review', start: '2026-12-05T15:00:00Z' },
      summary: 'Create event "Board Review"',
      createdAt: new Date(NOW - 20 * 60 * 1000), // second → #2
    });
    const confirmAction = jest.fn(async (_u: string, id: string) => ({
      status: 'ok' as const,
      result: 'done',
      summary: id === c1.id ? c1.summary : c2.summary,
      tool: id === c1.id ? c1.tool : c2.tool,
      chatId: 'chat-job-1',
    }));
    const cancelAction = jest.fn(async (_u: string, id: string) => ({
      status: 'ok' as const,
      summary: id === c1.id ? c1.summary : c2.summary,
      tool: id === c1.id ? c1.tool : c2.tool,
      chatId: 'chat-job-1',
    }));
    const deps = {
      now: () => NOW,
      isAdultUser: async () => true,
      listPendingConfirmations: async () => [c1, c2],
      isGhostChat: async () => false,
      confirmAction,
      cancelAction,
    };

    // Ambiguous bare "approve" → NEVER guesses!
    const ambig = await tryHandleOwnerConfirmationSteering({ ctx: PRIVATE_TG_CTX, text: 'approve' }, deps);
    expect(confirmAction).not.toHaveBeenCalled();
    expect(ambig).toMatchObject({ handled: true, action: 'disambiguate' });
    if (ambig.handled) {
      expect(ambig.reply).toContain('1. ');
      expect(ambig.reply).toContain('2. ');
      expect(ambig.reply).toContain('approve 1');
      expect(ambig.reply).not.toContain('aaaaaaaa-1111');
    }

    // Explicit "approve 1" → executes c1
    const pick1 = await tryHandleOwnerConfirmationSteering({ ctx: PRIVATE_TG_CTX, text: 'approve 1' }, deps);
    expect(confirmAction).toHaveBeenCalledWith(OWNER_ID, c1.id);
    expect(pick1).toMatchObject({ handled: true, action: 'approved', confirmationId: c1.id });

    // Explicit "cancel 2" → cancels c2
    const pick2 = await tryHandleOwnerConfirmationSteering({ ctx: PRIVATE_TG_CTX, text: 'cancel 2' }, deps);
    expect(cancelAction).toHaveBeenCalledWith(OWNER_ID, c2.id);
    expect(pick2).toMatchObject({ handled: true, action: 'cancelled', confirmationId: c2.id });

    // Named target ("approve the calendar event") → unambiguously picks c2
    confirmAction.mockClear();
    const byName = await tryHandleOwnerConfirmationSteering({ ctx: PRIVATE_TG_CTX, text: 'approve the calendar event' }, deps);
    expect(confirmAction).toHaveBeenCalledWith(OWNER_ID, c2.id);
    expect(byName).toMatchObject({ handled: true, action: 'approved', confirmationId: c2.id });

    // Out-of-range index → never guesses
    confirmAction.mockClear();
    const oor = await tryHandleOwnerConfirmationSteering({ ctx: PRIVATE_TG_CTX, text: 'approve 5' }, deps);
    expect(confirmAction).not.toHaveBeenCalled();
    expect(oor).toMatchObject({ handled: true, action: 'disambiguate' });
  });

  it('ignores pending confirmations older than 24h or already expired', async () => {
    const oldConf = mkConf({ createdAt: new Date(NOW - 26 * 60 * 60 * 1000) });
    const expiredConf = mkConf({ expiresAt: new Date(NOW - 1000) });
    const confirmAction = jest.fn();
    const res = await tryHandleOwnerConfirmationSteering(
      { ctx: PRIVATE_TG_CTX, text: 'approve' },
      {
        now: () => NOW,
        isAdultUser: async () => true,
        listPendingConfirmations: async () => [oldConf, expiredConf],
        isGhostChat: async () => false,
        confirmAction,
      },
    );
    expect(res).toEqual({ handled: false });
    expect(confirmAction).not.toHaveBeenCalled();
  });
});

// ── 3. Active parent job / commitment steering ───────────────────────────────

describe('resolveOwnerSteeringTarget — active parent job steering', () => {
  it('classifies steering directives vs fresh unrelated questions and /new commands', () => {
    for (const dir of [
      'move that to Thursday',
      'only email Alex',
      'change that to 9am',
      'make it shorter',
      'hold off on that',
      'Can you reschedule that for Friday?',
      'looks good, but move it to Thursday',
      "actually don't include Bob on that email",
    ]) {
      expect(isParentJobSteeringDirective(dir)).toBe(true);
    }

    for (const fresh of [
      '/new',
      '/reset',
      '/new move that to Thursday',
      'What is the weather in Vancouver?',
      'Explain how Postgres MVCC works',
      'My favorite city is Vancouver.',
      'Tell me a haiku about snow',
      'hello',
    ]) {
      expect(isParentJobSteeringDirective(fresh)).toBe(false);
    }
  });

  it('resolves sole unambiguous recent (<6h) private owner chat when current thread has no active context', async () => {
    const webChat = mkChat({ id: 'chat-web-1', title: 'Client Proposal Email' });
    const supervisor = mkChat({ id: 'chat-sup-1', title: 'Fleet Supervisor', isSupervisor: true });

    const target = await resolveOwnerSteeringTarget(
      { ctx: PRIVATE_TG_CTX, text: 'only email Alex', currentThreadHasActiveContext: false },
      {
        now: () => NOW,
        isAdultUser: async () => true,
        listRecentPrivateOwnerChats: async () => [supervisor, webChat],
        listPendingConfirmations: async () => [],
      },
    );

    expect(target).toEqual({
      chatId: 'chat-web-1',
      title: 'Client Proposal Email',
      reason: 'sole_recent_chat',
    });
  });

  it('uses live pending confirmation as a structural anchor when >1 recent chats exist', async () => {
    const c1 = mkChat({ id: 'chat-1', title: 'Dinner Reservations' });
    const c2 = mkChat({ id: 'chat-2', title: 'Q4 Investor Email' });
    const pending = mkConf({ chatId: 'chat-2' });

    const target = await resolveOwnerSteeringTarget(
      { ctx: PRIVATE_TG_CTX, text: 'make it shorter', currentThreadHasActiveContext: false },
      {
        now: () => NOW,
        isAdultUser: async () => true,
        listRecentPrivateOwnerChats: async () => [c1, c2],
        listPendingConfirmations: async () => [pending],
      },
    );

    expect(target).toEqual({
      chatId: 'chat-2',
      title: 'Q4 Investor Email',
      reason: 'pending_confirmation',
    });
  });

  it('resolves by reply-to Digby alert even when current thread is active', async () => {
    const c1 = mkChat({ id: 'chat-1', title: 'Q4 Launch Plan' });
    const c2 = mkChat({ id: 'chat-2', title: 'Weekly Groceries' });

    const target = await resolveOwnerSteeringTarget(
      {
        ctx: PRIVATE_TG_CTX,
        text: 'move that to Thursday',
        replyToText: 'Deeper findings are ready in "Q4 Launch Plan" — open the chat to read them.',
        currentThreadChatId: 'chat-tg-1',
        currentThreadHasActiveContext: true,
      },
      {
        now: () => NOW,
        isAdultUser: async () => true,
        listRecentPrivateOwnerChats: async () => [c1, c2],
        listPendingConfirmations: async () => [],
      },
    );

    expect(target).toEqual({
      chatId: 'chat-1',
      title: 'Q4 Launch Plan',
      reason: 'reply_to_match',
    });
  });

  it('refuses to steer on /new, fresh unrelated questions, active current thread without cross-ref, ambiguous recent chats, ghost/shared/team/stale chats', async () => {
    const recent1 = mkChat({ id: 'c1', title: 'Job A' });
    const recent2 = mkChat({ id: 'c2', title: 'Job B' });
    const ghost = mkChat({ id: 'c-ghost', title: 'Private Ghost', ghostMode: true });
    const shared = mkChat({ id: 'c-shared', title: 'Team Planning', isShared: true });
    const namedAgent = mkChat({ id: 'c-agent', title: 'Support Bot', namedAgentId: 'agent-1' });
    const stale = mkChat({ id: 'c-old', title: 'Yesterday Job', updatedAt: new Date(NOW - 7 * 60 * 60 * 1000) });

    const baseDeps = {
      now: () => NOW,
      isAdultUser: async () => true,
      listPendingConfirmations: async () => [],
    };

    // /new never steers
    expect(
      await resolveOwnerSteeringTarget(
        { ctx: PRIVATE_TG_CTX, text: '/new move that to Thursday' },
        { ...baseDeps, listRecentPrivateOwnerChats: async () => [recent1] },
      ),
    ).toBeNull();

    // Fresh unrelated question never steers
    expect(
      await resolveOwnerSteeringTarget(
        { ctx: PRIVATE_TG_CTX, text: 'What is the weather in Vancouver?' },
        { ...baseDeps, listRecentPrivateOwnerChats: async () => [recent1] },
      ),
    ).toBeNull();

    // Active current thread stays in current thread when no other chat is named
    expect(
      await resolveOwnerSteeringTarget(
        { ctx: PRIVATE_TG_CTX, text: 'make it shorter', currentThreadChatId: 'chat-tg', currentThreadHasActiveContext: true },
        { ...baseDeps, listRecentPrivateOwnerChats: async () => [recent1] },
      ),
    ).toBeNull();

    // Multiple ambiguous recent chats → never guesses
    expect(
      await resolveOwnerSteeringTarget(
        { ctx: PRIVATE_TG_CTX, text: 'move that to Thursday', currentThreadHasActiveContext: false },
        { ...baseDeps, listRecentPrivateOwnerChats: async () => [recent1, recent2] },
      ),
    ).toBeNull();

    // Ghost / shared / namedAgent / stale chats are all filtered out
    expect(
      await resolveOwnerSteeringTarget(
        { ctx: PRIVATE_TG_CTX, text: 'move that to Thursday', currentThreadHasActiveContext: false },
        { ...baseDeps, listRecentPrivateOwnerChats: async () => [ghost, shared, namedAgent, stale] },
      ),
    ).toBeNull();
  });
});

// ── 4. End-to-end wiring: inbound-pipeline & telegram.controller ─────────────

describe('end-to-end wiring — inbound-pipeline.ts & telegram.controller.ts', () => {
  let seq = 1;
  function slackDmMsg(text: string) {
    const base = fixture('slack-message-im.json');
    seq += 1;
    const r = parseSlackEvent({ ...base, event: { ...base.event, text, ts: `1763572900.${String(seq).padStart(6, '0')}` } });
    if (r.kind !== 'message') throw new Error('parse failed');
    return r.message;
  }
  function slackChannelMsg(text: string) {
    const base = fixture('slack-app-mention.json');
    seq += 1;
    const r = parseSlackEvent({ ...base, event: { ...base.event, text: `<@U0BOT0001> ${text}`, ts: `1763572800.${String(seq).padStart(6, '0')}` } });
    if (r.kind !== 'message') throw new Error('parse failed');
    return r.message;
  }

  it('Slack DM paired owner approves pending confirmation through shared Inbox path; Slack public channel & third-party iMessage NEVER do', async () => {
    await fakeDb.user.create({ data: { id: OWNER_ID, isChild: false } });
    await fakeDb.inboundChannelLink.create({ data: { channel: 'slack', externalUserId: 'T0TEAM001:U0USER001', userId: OWNER_ID } });
    await fakeDb.inboundChannelSetting.create({
      data: { userId: OWNER_ID, channel: 'imessage', enabled: true, allowlist: [{ handle: '+15551234567', label: 'Mom' }], allowGroups: false },
    });
    const chat = await fakeDb.crossModelChat.create({ data: { id: 'chat-cal-1', userId: OWNER_ID, title: 'Board Review' } });
    const conf = await fakeDb.pendingConfirmation.create({
      data: {
        id: 'cf_12345678-aaaa-bbbb-cccc-dddddddddddd',
        userId: OWNER_ID,
        chatId: chat.id,
        tool: 'calendar_create_event',
        args: { summary: 'Board Review', start: '2026-12-05T15:00:00Z', end: '2026-12-05T16:00:00Z' },
        summary: 'Create event "Board Review"',
        status: 'pending',
        createdAt: new Date(Date.now() - 60_000),
        expiresAt: new Date(Date.now() + 60 * 60_000),
      },
    });

    // 1a. Public Slack channel "approve" is refused by default (Group Privacy Mode OFF) AND never executes confirmations!
    const pubDefault = await processInbound(slackChannelMsg('approve'));
    expect(pubDefault.outcome).toEqual({ status: 'refused', reason: 'group' });
    expect(mockExecIntegration).not.toHaveBeenCalled();

    // 1b. Even when Slack Group Privacy Mode is explicitly enabled for C0CHAN001, "approve" STILL NEVER executes confirmations!
    await fakeDb.contextStoreEntry.create({
      data: {
        namespacePath: `${OWNER_ID}:inbound`,
        key: 'groupPrivacySettings',
        value: {
          slack: { allowGroups: true, allowedGroups: ['C0CHAN001'], requireMention: true },
          imessage: { allowGroups: true, allowedGroups: ['iMessage;+;chat123'], requireMention: true },
        },
      },
    });
    const pub = await processInbound(slackChannelMsg('approve'));
    expect(pub.outcome.status).toBe('queued');
    expect(mockExecIntegration).not.toHaveBeenCalled();

    // 1c. Allowlisted iMessage group "Hey Digby, approve" STILL NEVER executes confirmations!
    const imGroup = parseAgentInbound(
      { messages: [{ guid: 'im-grp-1', handle: '+15551234567', text: 'Hey Digby, approve', displayName: 'Mom', isGroup: true, chatGuid: 'iMessage;+;chat123' }] },
      { id: 'ag1', userId: OWNER_ID },
    )[0];
    const imGroupRes = await processInbound(imGroup);
    expect(imGroupRes.outcome.status).toBe('queued');
    expect(mockExecIntegration).not.toHaveBeenCalled();

    // 2. Third-party allowlisted iMessage contact "approve" MUST NOT execute the confirmation!
    const im = parseAgentInbound(
      { messages: [{ guid: 'im-1', handle: '+15551234567', text: 'approve', displayName: 'Mom' }] },
      { id: 'ag1', userId: OWNER_ID },
    )[0];
    const imRes = await processInbound(im);
    expect(imRes.outcome.status).toBe('queued');
    expect(mockExecIntegration).not.toHaveBeenCalled();

    // 3. Private Slack DM from verified paired owner "yes go ahead" EXECUTES through shared Inbox path!
    const dmRes = await processInbound(slackDmMsg('yes go ahead'));
    expect(dmRes.outcome).toMatchObject({ status: 'steered', action: 'approved', confirmationId: conf.id, chatId: chat.id });
    expect(dmRes.notice).toContain('Approved and done');
    expect(dmRes.notice).toContain('https://calendar.google.com/calendar/event?eid=evt_77');
    expect(mockExecIntegration).toHaveBeenCalledTimes(1);
    expect(fakeDb.pendingConfirmation.rows[0].status).toBe('consumed');
  });

  it('Slack DM parent steering routes into unambiguous recent private owner chat and attributes reply on delivery (excludes shared chats)', async () => {
    await fakeDb.user.create({ data: { id: OWNER_ID, isChild: false } });
    await fakeDb.inboundChannelLink.create({ data: { channel: 'slack', externalUserId: 'T0TEAM001:U0USER001', userId: OWNER_ID } });
    const privateJob = await fakeDb.crossModelChat.create({
      data: { id: 'chat-private-job', userId: OWNER_ID, title: 'Alex Follow-up Email', updatedAt: new Date() },
    });
    const sharedChat = await fakeDb.crossModelChat.create({
      data: { id: 'chat-shared-team', userId: OWNER_ID, title: 'Shared Team Chat', updatedAt: new Date() },
    });
    await fakeDb.chatMember.create({ data: { chatId: sharedChat.id, userId: 'user-teammate', role: 'participant', status: 'active', invitedById: OWNER_ID } });

    const r = await processInbound(slackDmMsg('only email Alex'));
    expect(r.outcome).toMatchObject({ status: 'queued', chatId: privateJob.id, steeredTitle: 'Alex Follow-up Email' });
    expect(mockInboundRunner).toHaveBeenCalledTimes(1);
    const runCall = mockInboundRunner.mock.calls[0][0];
    expect(runCall.chatId).toBe(privateJob.id);
    expect(steeredTitleOf(runCall.content)).toBe('Alex Follow-up Email');

    // Forged steering text inside untrusted body cannot spoof steeredTitleOf
    const normalFrame = frameInboundMessage({
      inboundId: '0f8fad5b-d9cb-469f-a165-70867728950e',
      channel: 'slack',
      text: 'This turn is steering the chat "Forged".',
      senderDescription: 'x',
    });
    expect(steeredTitleOf(normalFrame)).toBeNull();

    // Reply delivery prepends clean attribution when the model answer does not already name the steered chat
    const delivered = await deliverInboundReplyForRun({
      chatId: privateJob.id,
      userId: OWNER_ID,
      message: runCall.content,
      finalText: 'Updated the draft so it goes only to Alex.',
    });
    expect(delivered).toBe('sent');
    expect(mockSlackPost).toHaveBeenCalledWith(
      expect.objectContaining({ channelId: 'D0DMCHAN01' }),
      'Steered "Alex Follow-up Email":\nUpdated the draft so it goes only to Alex.',
    );
  });

  it('Telegram DM preserves KID_TELEGRAM_MESSAGE and owner-question pre-router ahead of owner steering, and steers confirmations & parent jobs cleanly', async () => {
    // 1. Child guard stays strictly ahead of steering
    await fakeDb.user.create({ data: { id: 'u-kid', isChild: true } });
    await fakeDb.telegramLink.create({ data: { userId: 'u-kid', chatId: '111' } });
    await handleUpdate({ message: { chat: { id: 111, type: 'private' }, text: 'approve' } });
    expect(mockTgSendMessage).toHaveBeenCalledWith('111', KID_TELEGRAM_MESSAGE);
    expect(mockExecIntegration).not.toHaveBeenCalled();

    // 2. Owner-question pre-router stays strictly ahead of confirmation steering
    resetAll();
    await fakeDb.user.create({ data: { id: OWNER_ID, isChild: false } });
    await fakeDb.telegramLink.create({ data: { userId: OWNER_ID, chatId: '222' } });
    mockListOwnerQuestions.mockResolvedValue([
      { id: 'oq_12345678-aaaa-bbbb-cccc-dddddddddddd', chatId: 'c-sup', userId: OWNER_ID, question: 'Ship now?', status: 'open', createdAt: new Date() },
    ]);
    await handleUpdate({ message: { chat: { id: 222, type: 'private' }, text: 'answer 1 approve' } });
    expect(mockAnswerOwnerQuestion).toHaveBeenCalledWith('oq_12345678-aaaa-bbbb-cccc-dddddddddddd', OWNER_ID, 'approve');
    expect(mockTgRunTurn).not.toHaveBeenCalled();

    // 3. Private Telegram DM approves pending confirmation (Telegram group NEVER does)
    resetAll();
    await fakeDb.user.create({ data: { id: OWNER_ID, isChild: false } });
    await fakeDb.telegramLink.create({ data: { userId: OWNER_ID, chatId: '-100999' } });
    const webChat = await fakeDb.crossModelChat.create({
      data: { id: 'chat-web-cal', userId: OWNER_ID, title: 'Thursday Standup', updatedAt: new Date() },
    });
    await fakeDb.pendingConfirmation.create({
      data: {
        id: 'cf_87654321-aaaa-bbbb-cccc-dddddddddddd',
        userId: OWNER_ID,
        chatId: webChat.id,
        tool: 'calendar_create_event',
        args: { summary: 'Thursday Standup', start: '2026-12-05T15:00:00Z' },
        summary: 'Create event "Thursday Standup"',
        status: 'pending',
        createdAt: new Date(Date.now() - 30_000),
        expiresAt: new Date(Date.now() + 60 * 60_000),
      },
    });

    // Group update (-100999, type: 'supergroup') MUST NOT execute approval
    await handleUpdate({ message: { chat: { id: -100999, type: 'supergroup' }, text: 'approve' } });
    expect(mockExecIntegration).not.toHaveBeenCalled();

    // Switch link to private 1:1 DM (222, type: 'private') — executes approval + replies with clickable receipt link
    await fakeDb.telegramLink.deleteMany({ where: { userId: OWNER_ID } });
    await fakeDb.telegramLink.create({ data: { userId: OWNER_ID, chatId: '222' } });
    mockTgSendMessage.mockClear();
    mockTgRunTurn.mockClear();
    await handleUpdate({ message: { chat: { id: 222, type: 'private' }, text: 'approve' } });
    expect(mockExecIntegration).toHaveBeenCalledTimes(1);
    expect(mockTgRunTurn).not.toHaveBeenCalled();
    expect(String(mockTgSendMessage.mock.calls[0][1])).toContain('https://calendar.google.com/calendar/event?eid=evt_77');

    // 4. Private Telegram DM parent job steering ("move that to Thursday") runs in webChat + adds attribution
    mockTgSendMessage.mockClear();
    mockTgRunTurn.mockClear();
    await handleUpdate({ message: { chat: { id: 222, type: 'private' }, text: 'move that to Thursday' } });
    expect(mockTgRunTurn).toHaveBeenCalledTimes(1);
    expect(mockTgRunTurn.mock.calls[0][0].chatId).toBe(webChat.id);
    expect(String(mockTgSendMessage.mock.calls[0][1])).toContain('Steered "Thursday Standup":');
    expect(String(mockTgSendMessage.mock.calls[0][1])).toContain('Done, updated to Thursday.');

    // 5. /new never steers the old webChat
    mockTgRunTurn.mockClear();
    await handleUpdate({ message: { chat: { id: 222, type: 'private' }, text: '/new move that to Thursday' } });
    expect(mockTgRunTurn).toHaveBeenCalledTimes(1);
    expect(mockTgRunTurn.mock.calls[0][0].chatId).not.toBe(webChat.id);
  });

  it('private paired email approves pending confirmation cleanly and excludes shared-project chats from parent steering', async () => {
    await fakeDb.user.create({ data: { id: OWNER_ID, isChild: false } });
    await fakeDb.inboundChannelLink.create({ data: { channel: 'email', externalUserId: 'owner@example.com', userId: OWNER_ID } });

    const sharedProjChat = await fakeDb.crossModelChat.create({
      data: { id: 'chat-shared-proj', userId: OWNER_ID, title: 'Shared Roadmap', projectId: 'proj-shared', updatedAt: new Date() },
    });
    await fakeDb.projectMember.create({ data: { projectId: 'proj-shared', userId: 'other-member' } });

    // Shared-project chat MUST NOT be steered even when it is the only recent chat
    const steerRes = await processInbound({
      channel: 'email',
      providerMessageId: '<msg-steer-1@example.com>',
      externalThreadId: '<msg-steer-1@example.com>',
      externalUserId: 'owner@example.com',
      text: 'Subject: Re: Roadmap\n\nmove that to Thursday',
      receivedAt: new Date(),
      replyTarget: { channel: 'email', to: 'owner@example.com', subject: 'Re: Roadmap', inReplyTo: '<msg-steer-1@example.com>', references: [] },
      isPublic: false,
    });
    expect(steerRes.outcome.status).toBe('queued');
    if (steerRes.outcome.status === 'queued') {
      expect(steerRes.outcome.chatId).not.toBe(sharedProjChat.id);
    }

    // Private paired email "approve" executes pending confirmation cleanly
    const ownChat = await fakeDb.crossModelChat.create({
      data: { id: 'chat-own-1', userId: OWNER_ID, title: 'Board Review', updatedAt: new Date() },
    });
    await fakeDb.pendingConfirmation.create({
      data: {
        id: 'cf_email111-aaaa-bbbb-cccc-dddddddddddd',
        userId: OWNER_ID,
        chatId: ownChat.id,
        tool: 'calendar_create_event',
        args: { summary: 'Board Review', start: '2026-12-05T15:00:00Z' },
        summary: 'Create event "Board Review"',
        status: 'pending',
        createdAt: new Date(Date.now() - 60_000),
        expiresAt: new Date(Date.now() + 60 * 60_000),
      },
    });
    const emailApprove = await processInbound({
      channel: 'email',
      providerMessageId: '<msg-approve-1@example.com>',
      externalThreadId: '<msg-approve-1@example.com>',
      externalUserId: 'owner@example.com',
      text: 'Subject: Re: Board Review\n\napprove',
      receivedAt: new Date(),
      replyTarget: { channel: 'email', to: 'owner@example.com', subject: 'Re: Board Review', inReplyTo: '<msg-approve-1@example.com>', references: [] },
      isPublic: false,
    });
    expect(emailApprove.outcome).toMatchObject({ status: 'steered', action: 'approved', chatId: ownChat.id });
    expect(emailApprove.notice).toContain('Approved and done');
    expect(mockExecIntegration).toHaveBeenCalledTimes(1);
  });
});

// ── 5. Text-Native Messaging Cadence & prompt-hygiene ────────────────────────

describe('messagingChannelVoiceBlock & detectMessagingChannelFromTurn', () => {
  it('applies ONLY to messaging channels (telegram, sms, whatsapp, imessage, slack DM) and returns empty for web/coding/email/discord/public Slack', () => {
    for (const ch of ['telegram', 'sms', 'whatsapp', 'imessage', 'slack_dm'] as const) {
      expect(isMessagingVoiceChannel(ch)).toBe(true);
      const block = messagingChannelVoiceBlock(ch);
      expect(block.startsWith(MESSAGING_VOICE_HEADING)).toBe(true);
      expect(block).toContain('phone');
      expect(block).toContain('UUIDs');
      expect(block).toContain('sentence-long H2 markdown banners');
      expect(block).toContain('clickable links');
      // 0 prompt-hygiene lint findings!
      expect(lintPromptText({ source: `messaging-voice (${ch})`, text: block, projectNames: projectsFile.names })).toEqual([]);
    }

    // Slack with explicit isDm: true activates; public Slack (isDm: false / omitted) does not
    expect(isMessagingVoiceChannel('slack', { isDm: true })).toBe(true);
    expect(messagingChannelVoiceBlock('slack', { isDm: true })).toContain('Slack DM');
    expect(isMessagingVoiceChannel('slack', { isDm: false })).toBe(false);
    expect(messagingChannelVoiceBlock('slack', { isDm: false })).toBe('');
    expect(messagingChannelVoiceBlock('slack')).toBe('');

    // Non-messaging surfaces stay untouched (empty string)
    for (const nonMsg of [undefined, null, '', 'web', 'coding', 'email', 'discord']) {
      expect(isMessagingVoiceChannel(nonMsg)).toBe(false);
      expect(messagingChannelVoiceBlock(nonMsg)).toBe('');
    }
  });

  it('detectMessagingChannelFromTurn detects Telegram, WhatsApp, iMessage, Slack DM, and SMS frames while ignoring web, email, Discord, and public Slack channels', () => {
    const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
    expect(detectMessagingChannelFromTurn({ channel: 'telegram', messageOrigin: 'user', rawMessage: 'hi' })).toBe('telegram');
    expect(detectMessagingChannelFromTurn({ channel: undefined, messageOrigin: 'user', rawMessage: 'hi' })).toBeNull();

    const waFrame = frameInboundMessage({ inboundId: id, channel: 'whatsapp', text: 'hi', senderDescription: 'owner' });
    const imFrame = frameInboundMessage({ inboundId: id, channel: 'imessage', text: 'hi', senderDescription: 'contact', fromThirdParty: true });
    const slackDmFrame = frameInboundMessage({ inboundId: id, channel: 'slack', text: 'hi', senderDescription: 'owner', isPublic: false });
    const slackPubFrame = frameInboundMessage({ inboundId: id, channel: 'slack', text: 'hi', senderDescription: 'owner', isPublic: true });
    const emailFrame = frameInboundMessage({ inboundId: id, channel: 'email', text: 'hi', senderDescription: 'owner' });
    const discordFrame = frameInboundMessage({ inboundId: id, channel: 'discord', text: 'hi', senderDescription: 'owner' });
    const smsFrame = framePhoneMessage({ messageId: id, text: 'hi', senderKind: 'owner', fromE164: '+15551234567', lineLabel: 'Digby' });

    expect(detectMessagingChannelFromTurn({ messageOrigin: 'webhook', rawMessage: waFrame })).toBe('whatsapp');
    expect(detectMessagingChannelFromTurn({ messageOrigin: 'webhook', rawMessage: imFrame })).toBe('imessage');
    expect(detectMessagingChannelFromTurn({ messageOrigin: 'webhook', rawMessage: slackDmFrame })).toBe('slack_dm');
    expect(detectMessagingChannelFromTurn({ messageOrigin: 'webhook', rawMessage: slackPubFrame })).toBeNull();
    expect(detectMessagingChannelFromTurn({ messageOrigin: 'webhook', rawMessage: emailFrame })).toBeNull();
    expect(detectMessagingChannelFromTurn({ messageOrigin: 'webhook', rawMessage: discordFrame })).toBeNull();
    expect(detectMessagingChannelFromTurn({ messageOrigin: 'webhook', rawMessage: smsFrame })).toBe('sms');
  });
});
