/**
 * CHAT-14 — the live room: fan-out to every member's stream, presence, and
 * the cut-off (chat-room.ts + the GET /chats/:id/live handler), with the
 * cross-box TRANSPORT mocked as an in-memory pub/sub shared by two "boxes".
 *
 * Pins:
 *  - an event published on box A reaches every subscribed stream on box A
 *    synchronously AND every stream on box B through the transport; a box
 *    never re-delivers its own echo;
 *  - a kick closes every registered connection of THAT member (and only
 *    that member) on every box;
 *  - presence is bounded: entries expire after the TTL, "typing" after its
 *    shorter TTL, snapshots are capped;
 *  - activity hints are only published for a chat with active members;
 *  - the live stream: a stranger gets 404, a guest 401, a kid 403; a member
 *    gets `ready` with presence, then activity / members / presence frames,
 *    and `removed` (terminal) the moment the owner removes them.
 */

jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/database', () => ({ __esModule: true, default: require('./shared-chats.testkit').fakeDb }));
jest.mock('../../../config/env', () => ({ __esModule: true, env: { NODE_ENV: 'test' } }));
jest.mock('../../digby/platform/chat-events', () => ({ publishChatListEvent: jest.fn() }));
jest.mock('../push/web-push-notify', () => ({ notifyWebPushLazy: jest.fn() }));
jest.mock('../../digby/platform/framework-admin', () => ({ frameworkChatHiddenForUser: async () => false, frameworkProjectIdSoft: () => null, isFrameworkAdminUser: async () => false }));

import {
  CHAT_ROOM_CHANNEL, __resetChatRoomForTests, __setChatRoomDepsForTests, beatPresence, kickChatMember, livePresence,
  localMemberConnectionCount, notifyChatRoomActivity, publishChatRoomEvent, refreshPresenceSnapshot, registerMemberConnection,
  subscribeChatRoom, type ChatRoomEvent, type PresenceStore,
} from './chat-room';
import { live } from './chat-members.controller';
import { removeChatMember } from './chat-members.service';
import { SHARED_CHAT_LIMITS } from './shared-chat-limits';
import { addChat, addMember, addUser, resetFakeDb } from './shared-chats.testkit';

const CHAT = 'chat-00001';
const flush = () => new Promise((r) => setImmediate(r));

/** An in-memory pub/sub "Redis" every box shares. */
function makeBus() {
  const subs: Array<(m: string) => void> = [];
  const published: string[] = [];
  return {
    published,
    transport: {
      publish: async (channel: string, message: string) => { published.push(message); expect(channel).toBe(CHAT_ROOM_CHANNEL); for (const s of subs) s(message); return subs.length; },
      subscribe: async (_c: string, on: (m: string) => void) => { subs.push(on); },
    },
  };
}
function memoryPresence(): PresenceStore {
  const h = new Map<string, Map<string, string>>();
  return {
    hSet: async (k, f, v) => { if (!h.has(k)) h.set(k, new Map()); h.get(k)!.set(f, v); },
    hGetAll: async (k) => Object.fromEntries(h.get(k) ?? []),
    hDel: async (k, f) => { h.get(k)?.delete(f); },
    expire: async () => undefined,
  };
}

beforeEach(() => {
  __resetChatRoomForTests();
  resetFakeDb();
});

describe('fan-out', () => {
  it('delivers to every member stream on this box at once and to other boxes via the transport — never twice', async () => {
    const bus = makeBus();
    __setChatRoomDepsForTests({ transport: bus.transport, presence: memoryPresence() });
    const ana: ChatRoomEvent[] = [];
    const ben: ChatRoomEvent[] = [];
    subscribeChatRoom(CHAT, (e) => ana.push(e));
    subscribeChatRoom(CHAT, (e) => ben.push(e));
    subscribeChatRoom('chat-other', () => { throw new Error('wrong chat'); });
    await flush();

    publishChatRoomEvent(CHAT, { type: 'activity', reason: 'run_started' });
    expect(ana.map((e) => e.type)).toEqual(['activity']); // synchronous, local
    expect(ben).toHaveLength(1);
    await flush();
    expect(ana).toHaveLength(1); // own echo skipped
    expect(bus.published).toHaveLength(1);

    // An event from ANOTHER box (a different sender id) arrives through the transport.
    await bus.transport.publish(CHAT_ROOM_CHANNEL, JSON.stringify({ sender: 'box-b', event: { type: 'members', chatId: CHAT, at: 'now' } }));
    expect(ana.map((e) => e.type)).toEqual(['activity', 'members']);
    expect(ben.map((e) => e.type)).toEqual(['activity', 'members']);
  });

  it('a malformed chat id never rides the wire', async () => {
    const bus = makeBus();
    __setChatRoomDepsForTests({ transport: bus.transport });
    publishChatRoomEvent('bad id!', { type: 'members' });
    await flush();
    expect(bus.published).toEqual([]);
  });

  it('a kick closes that member\'s connections on every box — and nobody else\'s', async () => {
    const bus = makeBus();
    __setChatRoomDepsForTests({ transport: bus.transport });
    const closed: string[] = [];
    registerMemberConnection(CHAT, 'ana-00001', (r) => closed.push(`ana-tab1:${r}`));
    registerMemberConnection(CHAT, 'ana-00001', (r) => closed.push(`ana-tab2:${r}`));
    registerMemberConnection(CHAT, 'ben-00001', (r) => closed.push(`ben:${r}`));
    await flush();
    kickChatMember(CHAT, 'ana-00001', 'removed');
    expect(closed.sort()).toEqual(['ana-tab1:removed', 'ana-tab2:removed']);
    expect(localMemberConnectionCount(CHAT, 'ana-00001')).toBe(0);
    expect(localMemberConnectionCount(CHAT, 'ben-00001')).toBe(1);
    // the same kick from another box closes a connection held here
    await bus.transport.publish(CHAT_ROOM_CHANNEL, JSON.stringify({ sender: 'box-b', event: { type: 'kick', chatId: CHAT, userId: 'ben-00001', reason: 'left', at: 'now' } }));
    expect(closed).toContain('ben:left');
  });

  it('activity hints are published only for a chat with active members', async () => {
    const bus = makeBus();
    __setChatRoomDepsForTests({ transport: bus.transport });
    addUser({ id: 'owner-0001', email: 'o@example.com' });
    addChat({ id: CHAT, userId: 'owner-0001' });
    addChat({ id: 'chat-00002', userId: 'owner-0001' });
    addMember({ chatId: CHAT, userId: 'ana-00001' });
    notifyChatRoomActivity('chat-00002', 'run_started');
    notifyChatRoomActivity(CHAT, 'run_started');
    await flush(); await flush();
    expect(bus.published.map((m) => JSON.parse(m).event.chatId)).toEqual([CHAT]);
  });
});

describe('presence is bounded', () => {
  it('entries expire after the TTL; typing after its shorter TTL; snapshots are capped', () => {
    const now = 1_000_000;
    const raw: Record<string, string> = {
      a: JSON.stringify({ name: 'Ana', state: 'typing', until: now + 10_000, typingUntil: now + 3_000 }),
      b: JSON.stringify({ name: 'Ben', state: 'viewing', until: now - 1 }),
      c: 'garbage',
    };
    const { live: alive, expired } = livePresence(raw, now);
    expect(alive).toEqual([{ userId: 'a', name: 'Ana', state: 'typing', until: now + 10_000, typingUntil: now + 3_000 }]);
    expect(expired.sort()).toEqual(['b', 'c']);
    expect(refreshPresenceSnapshot(alive, now + 5_000)).toEqual([{ userId: 'a', name: 'Ana', state: 'viewing', until: now + 10_000 }]);
    expect(refreshPresenceSnapshot(alive, now + 20_000)).toEqual([]);
    const many: Record<string, string> = {};
    for (let i = 0; i < 50; i++) many[`u${i}`] = JSON.stringify({ name: `U${i}`, until: now + 1000 + i });
    expect(livePresence(many, now).live).toHaveLength(SHARED_CHAT_LIMITS.presenceMax);
  });

  it('a heartbeat publishes the snapshot to every stream; typing is set and expires', async () => {
    __setChatRoomDepsForTests({ transport: makeBus().transport, presence: memoryPresence() });
    const seen: ChatRoomEvent[] = [];
    subscribeChatRoom(CHAT, (e) => seen.push(e));
    const viewers = await beatPresence(CHAT, { id: 'ana-00001', name: 'Ana Lopez' }, { typing: true });
    expect(viewers).toEqual([expect.objectContaining({ userId: 'ana-00001', name: 'Ana Lopez', state: 'typing' })]);
    expect(viewers[0].until - Date.now()).toBeLessThanOrEqual(SHARED_CHAT_LIMITS.presenceTtlMs);
    expect(seen.at(-1)).toMatchObject({ type: 'presence', viewers: [expect.objectContaining({ state: 'typing' })] });
    const after = await beatPresence(CHAT, { id: 'ana-00001', name: 'Ana Lopez' }, { typing: false });
    expect(after[0].state).toBe('viewing');
  });
});

describe('GET /chats/:id/live', () => {
  const OWNER = 'owner-0001';
  const ANA = 'ana-00001';
  const mkRes = () => {
    const res: any = {
      statusCode: 200, frames: [] as string[], writableEnded: false,
      status: jest.fn((c: number) => { res.statusCode = c; return res; }),
      json: jest.fn((b: any) => { res.body = b; return res; }),
      setHeader: jest.fn(), flushHeaders: jest.fn(),
      write: jest.fn((c: string) => { res.frames.push(c); return true; }),
      end: jest.fn(() => { res.writableEnded = true; }),
    };
    return res;
  };
  const events = (res: any) => res.frames.filter((f: string) => f.startsWith('data: ')).map((f: string) => JSON.parse(f.slice(6)));
  const closers: Array<() => void> = [];
  const mkReq = (user: any) => ({ params: { id: CHAT }, query: {}, user, on: (ev: string, cb: () => void) => { if (ev === 'close') closers.push(cb); } }) as any;

  beforeEach(() => {
    __setChatRoomDepsForTests({ transport: makeBus().transport, presence: memoryPresence() });
    addUser({ id: OWNER, email: 'olivia@example.com', name: 'Olivia Owner' });
    addUser({ id: ANA, email: 'ana@example.com', name: 'Ana Lopez' });
    addUser({ id: 'eve-00001', email: 'eve@example.com', name: 'Eve' });
    addChat({ id: CHAT, userId: OWNER });
    addMember({ chatId: CHAT, userId: ANA, role: 'viewer' });
  });
  afterEach(() => { for (const c of closers.splice(0)) c(); });

  it('refuses a guest (401), a kid (403) and a stranger (404)', async () => {
    const guest = mkRes(); await live(mkReq(undefined), guest); expect(guest.statusCode).toBe(401);
    const kid = mkRes(); await live(mkReq({ id: 'kid', isChild: true }), kid); expect(kid.statusCode).toBe(403);
    const eve = mkRes(); await live(mkReq({ id: 'eve-00001' }), eve); expect(eve.statusCode).toBe(404);
  });

  it('a member gets ready + presence, then live activity / members frames, and is removed at once', async () => {
    const owner = mkRes();
    await live(mkReq({ id: OWNER }), owner);
    const ana = mkRes();
    await live(mkReq({ id: ANA }), ana);
    expect(events(ana)[0]).toMatchObject({ type: 'ready', data: { role: 'viewer' } });
    expect(events(ana)[0].data.viewers.map((v: any) => v.name).sort()).toEqual(['Ana Lopez', 'Olivia Owner']);
    expect(events(owner).some((e: any) => e.type === 'presence' && e.data.viewers.length === 2)).toBe(true);

    publishChatRoomEvent(CHAT, { type: 'activity', reason: 'run_started' });
    expect(events(ana).at(-1)).toEqual({ type: 'activity', data: { reason: 'run_started' } });
    expect(events(owner).at(-1)).toEqual({ type: 'activity', data: { reason: 'run_started' } });

    await removeChatMember(OWNER, CHAT, ANA);
    expect(events(ana).some((e: any) => e.type === 'removed' && e.data.reason === 'removed')).toBe(true);
    expect(ana.writableEnded).toBe(true);
    expect(owner.writableEnded).toBe(false);
    await flush();
    expect(events(owner).some((e: any) => e.type === 'members')).toBe(true);
  });
});
