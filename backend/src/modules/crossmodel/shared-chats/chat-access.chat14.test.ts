/**
 * CHAT-14 — TENANCY: membership is enforced on every chat route and on the run
 * stream, through the ONE funnel (crossmodel.service getChatAccess) — driven
 * here with the REAL service over a stateful fake store, and the REAL
 * controller handlers on top of it.
 *
 * Pins:
 *  - getChatAccess: the owner is 'owner'; an ACTIVE member is 'read' (like a
 *    project viewer — never 'write', which would also open settings / rename);
 *    a stranger, a PENDING invitee, a REMOVED member, and a member of a chat
 *    that turned ghost are all 'none';
 *  - the chat GET carries the additive `shared` field (role + count) only for
 *    a chat with members;
 *  - a non-member gets 404 on the transcript GET, the queue, the schedules
 *    and the run STREAM (GET /chats/:id/stream); a member gets through;
 *  - a member attached to the run stream is CUT OFF the moment the owner
 *    removes them (the kick closes the response with CHAT_ACCESS_REVOKED);
 *  - members never re-share: the public share-link service refuses them.
 */

jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/database', () => ({ __esModule: true, default: require('./shared-chats.testkit').fakeDb }));
jest.mock('../../../config/env', () => ({ __esModule: true, env: { NODE_ENV: 'test' } }));
jest.mock('../../digby/platform/platform.service', () => ({ __esModule: true }));
jest.mock('../context.service', () => ({ __esModule: true, default: {} }));
jest.mock('../integrations/moonshot.integration', () => ({ __esModule: true, default: {} }));
jest.mock('../upload.controller', () => ({ __esModule: true, loadAttachment: jest.fn() }));
jest.mock('../feedback/feedback.service', () => ({ FEEDBACK_TYPES: ['positive', 'negative'] }));
jest.mock('../langgraph/memory.graph', () => ({ updateContextAsync: jest.fn() }));
jest.mock('../view/view-mode', () => ({ resolveViewMode: jest.fn(async () => 'full'), resolveViewModeForRequest: jest.fn(async () => 'full') }));
jest.mock('../integrations/qwen-kid.integration', () => ({ streamKidResponse: jest.fn(), generateKidStatus: jest.fn() }));
jest.mock('../mcp-search', () => ({ searchWithBrightData: jest.fn() }));
jest.mock('../browser-agent', () => ({ runBrowserAgentSession: jest.fn() }));
jest.mock('../integration-context', () => ({ buildIntegrationContext: jest.fn(), buildIntegrationContextBounded: jest.fn() }));
jest.mock('../rate-limit.service', () => ({
  checkDeepResearchQuota: jest.fn(), reserveDeepResearchQuota: jest.fn(), getDeepResearchDailyLimit: jest.fn(),
  getAllDeepResearchUsageToday: jest.fn(), invalidateLimitCache: jest.fn(),
}));
jest.mock('../../digby/coding/coding-data.service', () => ({ getChatCapability: jest.fn(async () => ({ codeCapable: false, hasWorkspaceState: false, workspaceReady: false })) }));
jest.mock('../../digby/chat-agent/chat-busy', () => ({ isChatBusy: jest.fn(async () => false) }));
jest.mock('../../digby/chat-agent/run-event-mirror', () => ({ attachRemoteChatRun: jest.fn(), replayFinishedRemoteRun: jest.fn(async () => false) }));
jest.mock('../../digby/coding/schedule.service', () => ({ listSchedules: jest.fn(async () => []) }));
jest.mock('../../digby/chat-agent/queue-controls', () => ({ listUserQueue: jest.fn(async () => []) }));
jest.mock('../../digby/platform/chat-events', () => ({ publishChatListEvent: jest.fn() }));
jest.mock('../push/web-push-notify', () => ({ notifyWebPushLazy: jest.fn() }));

import crossModelService from '../crossmodel.service';
import controller from '../crossmodel.controller';
import { startLiveRun, endLiveRun } from '../../digby/coding/live-runs';
import { chatRunKey } from '../../digby/chat-agent/chat-agent.service';
import { removeChatMember } from './chat-members.service';
import { createOrReactivateChatShareLink } from '../sharing.service';
import { __resetChatRoomForTests, __setChatRoomDepsForTests, localMemberConnectionCount } from './chat-room';
import { addChat, addMember, addUser, resetFakeDb, state } from './shared-chats.testkit';

const OWNER = 'owner-0001';
const ANA = 'ana-00001';     // active participant
const BEN = 'ben-00001';     // pending invitee
const EVE = 'eve-00001';     // stranger
const CHAT = 'chat-00001';

const openReqs: Array<Array<() => void>> = [];
const mkReq = (userId: string, over: any = {}): any => {
  const closers: Array<() => void> = [];
  openReqs.push(closers);
  return { params: { id: CHAT }, query: {}, body: {}, user: { id: userId }, on: jest.fn((ev: string, cb: () => void) => { if (ev === 'close') closers.push(cb); }), ...over };
};
afterEach(() => { for (const c of openReqs.splice(0)) for (const cb of c) cb(); });
const mkRes = (): any => {
  const res: any = {
    statusCode: 200, body: undefined, frames: [] as string[], writableEnded: false, headersSent: false,
    socket: { destroy: jest.fn() },
    status: jest.fn((c: number) => { res.statusCode = c; return res; }),
    json: jest.fn((b: any) => { res.body = b; return res; }),
    setHeader: jest.fn(), flushHeaders: jest.fn(),
    write: jest.fn((chunk: string) => { res.frames.push(chunk); return true; }),
    end: jest.fn(() => { res.writableEnded = true; }),
  };
  return res;
};
/** Run a handler; an error passed to next() is mapped like the global handler maps an AppError. */
async function call(handler: any, req: any): Promise<any> {
  const res = mkRes();
  await handler.call(controller, req, res, (err: any) => { res.statusCode = err?.statusCode ?? 500; res.body = { error: err?.message }; });
  return res;
}

beforeEach(() => {
  resetFakeDb();
  __resetChatRoomForTests();
  __setChatRoomDepsForTests({ transport: { publish: async () => 1, subscribe: async () => undefined } });
  for (const id of [OWNER, ANA, BEN, EVE]) addUser({ id, email: `${id}@example.com`, name: id });
  addChat({ id: CHAT, userId: OWNER });
  addMember({ chatId: CHAT, userId: ANA, role: 'participant', status: 'active' });
  addMember({ chatId: CHAT, userId: BEN, role: 'viewer', status: 'pending' });
});

describe('getChatAccess — the one funnel every chat route goes through', () => {
  it('owner → owner; active member → read (never write); stranger / pending → none', async () => {
    expect(await crossModelService.getChatAccess(CHAT, OWNER)).toEqual({ access: 'owner', exists: true });
    expect(await crossModelService.getChatAccess(CHAT, ANA)).toEqual({ access: 'read', exists: true });
    expect(await crossModelService.getChatAccess(CHAT, BEN)).toEqual({ access: 'none', exists: true });
    expect(await crossModelService.getChatAccess(CHAT, EVE)).toEqual({ access: 'none', exists: true });
  });

  it('a removed member and a member of a chat that turned ghost are strangers', async () => {
    await removeChatMember(OWNER, CHAT, ANA);
    expect((await crossModelService.getChatAccess(CHAT, ANA)).access).toBe('none');
    addMember({ chatId: CHAT, userId: ANA });
    state.chats[0].ghostMode = true;
    expect((await crossModelService.getChatAccess(CHAT, ANA)).access).toBe('none');
  });

  it('getChatById: write-level operations stay closed to a participant (403), reads pass with the `shared` field', async () => {
    await expect(crossModelService.getChatById(CHAT, ANA, 'write')).rejects.toMatchObject({ statusCode: 403 });
    const asMember = await crossModelService.getChatById(CHAT, ANA, 'read', { messageLimit: 20 });
    expect(asMember).toMatchObject({ access: 'read', shared: { role: 'participant', memberCount: 1, ownerId: OWNER } });
    const asOwner = await crossModelService.getChatById(CHAT, OWNER, 'read', { messageLimit: 20 });
    expect(asOwner).toMatchObject({ shared: { role: 'owner', memberCount: 1 } });
    addChat({ id: 'chat-plain', userId: OWNER });
    expect((await crossModelService.getChatById('chat-plain', OWNER, 'read', { messageLimit: 20 }) as any).shared).toBeUndefined();
  });
});

describe('chat routes: a non-member is refused, a member gets through', () => {
  const routes: Array<[string, (u: string) => any]> = [
    ['GET /chats/:id', (u) => mkReq(u, { query: { messageLimit: 20 } })],
    ['GET /chats/:id/queue', (u) => mkReq(u)],
    ['GET /chats/:id/schedules', (u) => mkReq(u)],
    ['GET /chats/:id/stream', (u) => mkReq(u)],
  ];
  const handlerFor: Record<string, any> = {
    'GET /chats/:id': controller.getChat,
    'GET /chats/:id/queue': controller.listChatQueue,
    'GET /chats/:id/schedules': controller.listChatSchedules,
    'GET /chats/:id/stream': controller.streamChatRun,
  };

  it.each(routes)('%s → 404 for a stranger, a pending invitee and a removed member', async (name, req) => {
    for (const u of [EVE, BEN]) {
      const res = await call(handlerFor[name], req(u));
      expect([403, 404]).toContain(res.statusCode);
      expect(res.statusCode).toBe(404);
    }
    await removeChatMember(OWNER, CHAT, ANA);
    expect((await call(handlerFor[name], req(ANA))).statusCode).toBe(404);
  });

  it.each(routes)('%s → reached for an active member', async (name, req) => {
    const res = await call(handlerFor[name], req(ANA));
    expect(res.statusCode).toBe(200);
  });
});

describe('the run stream: a removed member is cut off at once', () => {
  it('a member attached to a live run loses the stream the moment the owner removes them', async () => {
    const key = chatRunKey(CHAT);
    startLiveRun(key);
    try {
      const req = mkReq(ANA);
      const res = mkRes();
      await controller.streamChatRun(req, res);
      expect(res.statusCode).toBe(200);
      expect(localMemberConnectionCount(CHAT, ANA)).toBe(1);
      expect(res.writableEnded).toBe(false);

      await removeChatMember(OWNER, CHAT, ANA);

      expect(res.writableEnded).toBe(true);
      const last = JSON.parse(res.frames.filter((f: string) => f.startsWith('data: ')).pop().slice(6));
      expect(last).toEqual({ type: 'error', data: { message: 'You no longer have access to this chat.', code: 'CHAT_ACCESS_REVOKED' } });
      expect(localMemberConnectionCount(CHAT, ANA)).toBe(0);
      await new Promise((r) => setImmediate(r));
      expect(res.socket.destroy).toHaveBeenCalled();
    } finally {
      endLiveRun(key);
    }
  });

  it('the owner\'s own attach is never registered for a cut-off', async () => {
    const key = chatRunKey(CHAT);
    startLiveRun(key);
    try {
      await controller.streamChatRun(mkReq(OWNER), mkRes());
      expect(localMemberConnectionCount(CHAT, OWNER)).toBe(0);
    } finally {
      endLiveRun(key);
    }
  });
});

describe('members never re-share', () => {
  it('the public share-link service refuses a member (no existence leak)', async () => {
    expect(await createOrReactivateChatShareLink({ chatId: CHAT, userId: ANA })).toEqual({ ok: false, reason: 'not_found' });
  });
});
