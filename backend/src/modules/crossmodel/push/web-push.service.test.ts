/**
 * AGT-1 — browser Web Push service: key custody, subscriptions, payload, send.
 *
 * Over an in-memory stand-in for the two tables + users, the REAL credential
 * cipher (JWT_SECRET set per test), and a stubbed global fetch (no network):
 *  - VAPID bootstrap: generated ONCE, reused, private key encrypted at rest,
 *    a peer's concurrent create wins; an undecryptable key disables push
 *    quietly (no throw, no fetch) instead of regenerating;
 *  - subscriptions: owner-scoped save / remove / list, endpoint allowlist
 *    (no SSRF), key-shape checks, per-user cap, list never leaks endpoint/keys;
 *  - payload: fixed copy per kind + a chat link — never caller text;
 *  - send: one encrypted aes128gcm POST per browser that DECRYPTS (user-agent
 *    side) to exactly the payload; 404/410 prune; other failures keep the row;
 *    a network failure never throws and logs once; child accounts and users
 *    with no subscriptions never reach the network.
 */

import { createDecipheriv, createECDH, createHmac } from 'crypto';

type SubRow = { id: string; userId: string; endpoint: string; p256dh: string; auth: string; userAgent: string | null; createdAt: Date; lastSuccessAt: Date | null };
type KeyRow = { id: string; publicKey: string; privateKeyEnc: string; createdAt: Date };

const mockState = {
  subs: [] as SubRow[],
  keys: [] as KeyRow[],
  users: new Map<string, { isChild: boolean }>(),
  seq: 0,
  createRace: null as null | (() => void),
};

function mockMatch(row: any, where: any): boolean {
  return Object.entries(where ?? {}).every(([k, v]) => {
    if (v && typeof v === 'object' && Array.isArray((v as any).in)) return (v as any).in.includes(row[k]);
    return row[k] === v;
  });
}
function mockPick(row: any, select?: Record<string, boolean>) {
  if (!select) return { ...row };
  const out: any = {};
  for (const k of Object.keys(select)) if (select[k]) out[k] = row[k];
  return out;
}

jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    webPushVapidKey: {
      findUnique: jest.fn(async ({ where }: any) => mockState.keys.find((r) => r.id === where.id) ?? null),
      create: jest.fn(async ({ data }: any) => {
        if (mockState.createRace) { const race = mockState.createRace; mockState.createRace = null; race(); }
        if (mockState.keys.some((r) => r.id === data.id)) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        const row = { ...data, createdAt: new Date() };
        mockState.keys.push(row);
        return row;
      }),
    },
    webPushSubscription: {
      upsert: jest.fn(async ({ where, create, update, select }: any) => {
        const existing = mockState.subs.find((r) => r.endpoint === where.endpoint);
        if (existing) { Object.assign(existing, update); return mockPick(existing, select); }
        const row: SubRow = { id: `sub-${++mockState.seq}`, userAgent: null, lastSuccessAt: null, createdAt: new Date(Date.now() + mockState.seq), ...create };
        mockState.subs.push(row);
        return mockPick(row, select);
      }),
      findMany: jest.fn(async ({ where, orderBy, skip, select }: any) => {
        let rows = mockState.subs.filter((r) => mockMatch(r, where));
        if (orderBy?.createdAt === 'desc') rows = [...rows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        if (skip) rows = rows.slice(skip);
        return rows.map((r) => mockPick(r, select));
      }),
      deleteMany: jest.fn(async ({ where }: any) => {
        const before = mockState.subs.length;
        mockState.subs = mockState.subs.filter((r) => !mockMatch(r, where));
        return { count: before - mockState.subs.length };
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const rows = mockState.subs.filter((r) => mockMatch(r, where));
        rows.forEach((r) => Object.assign(r, data));
        return { count: rows.length };
      }),
    },
    user: {
      findUnique: jest.fn(async ({ where }: any) => mockState.users.get(where.id) ?? null),
    },
  },
}));

const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: mockLogger }));

import prisma from '../../../config/database';
import { decryptValue } from '../../digby/coding/credentials.service';
import { fromB64Url, toB64Url, vapidKeysMatch } from './web-push-crypto';
import {
  WEB_PUSH_MAX_SUBSCRIPTIONS_PER_USER,
  buildWebPushPayload,
  getVapidKeys,
  getWebPushConfig,
  isAllowedPushEndpoint,
  listWebPushSubscriptions,
  notifyWebPush,
  removeWebPushSubscriptionByEndpoint,
  removeWebPushSubscriptionById,
  resetWebPushStateForTests,
  saveWebPushSubscription,
  validateSubscriptionInput,
  vapidSubject,
} from './web-push.service';

const realFetch = global.fetch;
const TEST_JWT_SECRET = 'a'.repeat(40) + '1234';
const flush = () => new Promise((r) => setTimeout(r, 0));

/** A browser-side subscription: real P-256 key pair, deterministic low-entropy 16-byte value. */
function browser(endpoint: string) {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const sixteen = Buffer.from('0123456789abcdef', 'latin1');
  return {
    endpoint,
    privateKey: ecdh.getPrivateKey(),
    input: { endpoint, p256dh: toB64Url(ecdh.getPublicKey()), auth: toB64Url(sixteen) },
    sixteen,
    publicKey: ecdh.getPublicKey(),
  };
}

const hmac = (k: Buffer, d: Buffer) => createHmac('sha256', k).update(d).digest();
/** User-agent-side decrypt (RFC 8291/8188 with raw HMACs). */
function decryptAt(b: ReturnType<typeof browser>, body: Buffer): string {
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const ua = createECDH('prime256v1');
  ua.setPrivateKey(b.privateKey);
  const prkKey = hmac(b.sixteen, ua.computeSecret(asPublic));
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from('WebPush: info\0', 'latin1'), b.publicKey, asPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01', 'latin1')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01', 'latin1')).subarray(0, 12);
  const rec = body.subarray(21 + idlen);
  const d = createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(rec.subarray(rec.length - 16));
  const padded = Buffer.concat([d.update(rec.subarray(0, rec.length - 16)), d.final()]);
  expect(padded[padded.length - 1]).toBe(0x02);
  return padded.subarray(0, padded.length - 1).toString('utf8');
}

type Call = { url: string; init: any };
function stubFetch(statusFor: (url: string) => number | Error): Call[] {
  const calls: Call[] = [];
  global.fetch = (async (url: any, init: any) => {
    calls.push({ url: String(url), init });
    const s = statusFor(String(url));
    if (s instanceof Error) throw s;
    return { ok: s >= 200 && s < 300, status: s } as any;
  }) as any;
  return calls;
}

const FCM = 'https://fcm.googleapis.com/fcm/send/device-one';
const MOZ = 'https://updates.push.services.mozilla.com/wpush/v2/device-two';

beforeEach(() => {
  mockState.subs = [];
  mockState.keys = [];
  mockState.users = new Map([['u1', { isChild: false }], ['u2', { isChild: false }], ['kid', { isChild: true }]]);
  mockState.seq = 0;
  mockState.createRace = null;
  process.env.JWT_SECRET = TEST_JWT_SECRET;
  delete process.env.MODEL_PROFILE;
  delete process.env.FRONTEND_URL;
  resetWebPushStateForTests();
  jest.clearAllMocks();
});

afterAll(() => {
  global.fetch = realFetch;
});

describe('VAPID key bootstrap', () => {
  it('generates ONCE on first use, stores the private key encrypted, and reuses the row', async () => {
    const first = await getVapidKeys();
    expect(mockState.keys).toHaveLength(1);
    const row = mockState.keys[0];
    expect(row.id).toBe('default');
    expect(row.publicKey).toBe(first.publicKey);
    // Encrypted at rest: the stored value is not the scalar, and decrypts to it.
    expect(row.privateKeyEnc).not.toContain(first.privateKey);
    expect(decryptValue(row.privateKeyEnc)).toBe(first.privateKey);
    expect(vapidKeysMatch(first)).toBe(true);

    // A new process (cache cleared) reads the same row — no second create.
    resetWebPushStateForTests();
    const second = await getVapidKeys();
    expect(second).toEqual(first);
    expect(prisma.webPushVapidKey.create).toHaveBeenCalledTimes(1);
  });

  it('caches per process (one DB read for many callers)', async () => {
    await Promise.all([getVapidKeys(), getVapidKeys(), getVapidKeys()]);
    expect(prisma.webPushVapidKey.findUnique).toHaveBeenCalledTimes(1);
  });

  it('a peer that created the row first wins — everyone uses ONE public key', async () => {
    const { generateVapidKeys } = await import('./web-push-crypto');
    const { encryptValue } = await import('../../digby/coding/credentials.service');
    const peer = generateVapidKeys();
    mockState.createRace = () => {
      mockState.keys.push({ id: 'default', publicKey: peer.publicKey, privateKeyEnc: encryptValue(peer.privateKey), createdAt: new Date() });
    };
    const keys = await getVapidKeys();
    expect(keys).toEqual(peer);
    expect(mockState.keys).toHaveLength(1);
  });

  it('a key that no longer decrypts (JWT_SECRET changed) disables push quietly — never regenerated', async () => {
    const original = await getVapidKeys();
    resetWebPushStateForTests();
    process.env.JWT_SECRET = 'b'.repeat(40) + '5678';
    const cfg = await getWebPushConfig();
    expect(cfg).toEqual({ available: false, publicKey: null, sovereign: false });
    expect(mockState.keys).toHaveLength(1);
    expect(mockState.keys[0].publicKey).toBe(original.publicKey); // untouched
    // A send with a subscription present: no throw, no network.
    await saveWebPushSubscription('u1', browser(FCM).input);
    const calls = stubFetch(() => 201);
    await expect(notifyWebPush('u1', { kind: 'question', chatId: 'c1' })).resolves.toEqual({ sent: 0, pruned: 0, failed: 0 });
    expect(calls).toHaveLength(0);
  });

  it('config carries the public key and the sovereign flag', async () => {
    const cfg = await getWebPushConfig();
    expect(cfg.available).toBe(true);
    expect(fromB64Url(cfg.publicKey!)).toHaveLength(65);
    expect(cfg.sovereign).toBe(false);
    process.env.MODEL_PROFILE = 'sovereign';
    expect((await getWebPushConfig()).sovereign).toBe(true);
  });

  it('the VAPID subject is the public https FRONTEND_URL, else the project origin', () => {
    expect(vapidSubject({ FRONTEND_URL: 'https://digby.example.org,https://alt.example' } as any)).toBe('https://digby.example.org');
    expect(vapidSubject({ FRONTEND_URL: 'http://192.168.1.20:3000' } as any)).toBe('https://digby.ai');
    expect(vapidSubject({ FRONTEND_URL: 'https://localhost:3000' } as any)).toBe('https://digby.ai');
    expect(vapidSubject({} as any)).toBe('https://digby.ai');
  });
});

describe('subscriptions — owner-scoped CRUD', () => {
  it('accepts only https endpoints on known browser push services (no SSRF)', () => {
    expect(isAllowedPushEndpoint(FCM)).toBe(true);
    expect(isAllowedPushEndpoint(MOZ)).toBe(true);
    expect(isAllowedPushEndpoint('https://web.push.apple.com/QGx')).toBe(true);
    expect(isAllowedPushEndpoint('https://wns2-par02p.notify.windows.com/w/?token=x')).toBe(true);
    expect(isAllowedPushEndpoint('http://fcm.googleapis.com/fcm/send/x')).toBe(false);
    expect(isAllowedPushEndpoint('https://169.254.169.254/latest/meta-data')).toBe(false);
    expect(isAllowedPushEndpoint('https://fcm.googleapis.com.evil.example/x')).toBe(false);
    expect(isAllowedPushEndpoint('https://user:pw@fcm.googleapis.com/x')).toBe(false);
    expect(isAllowedPushEndpoint('https://fcm.googleapis.com:8443/x')).toBe(false);
    expect(isAllowedPushEndpoint('https://backend:4000/api')).toBe(false);
  });

  it('rejects malformed keys', () => {
    const b = browser(FCM);
    expect(validateSubscriptionInput(b.input)).toEqual({ ok: true });
    expect(validateSubscriptionInput({ ...b.input, p256dh: toB64Url(Buffer.alloc(64, 4)) }).ok).toBe(false);
    expect(validateSubscriptionInput({ ...b.input, auth: toB64Url(Buffer.alloc(8)) }).ok).toBe(false);
    expect(validateSubscriptionInput({ ...b.input, endpoint: 'https://example.com/push' }).ok).toBe(false);
  });

  it('save is idempotent per endpoint and refreshes keys', async () => {
    const b = browser(FCM);
    const a = await saveWebPushSubscription('u1', { ...b.input, userAgent: 'Firefox on Linux' });
    const again = await saveWebPushSubscription('u1', b.input);
    expect(again.id).toBe(a.id);
    expect(mockState.subs).toHaveLength(1);
    await expect(saveWebPushSubscription('u1', { ...b.input, endpoint: 'https://evil.example/x' })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('a browser re-subscribed under another account MOVES to that account (never notifies both)', async () => {
    const b = browser(FCM);
    await saveWebPushSubscription('u1', b.input);
    await saveWebPushSubscription('u2', b.input);
    expect(mockState.subs).toHaveLength(1);
    expect(mockState.subs[0].userId).toBe('u2');
  });

  it('remove by endpoint / by id only ever touches the caller\'s own rows', async () => {
    const mine = browser(FCM);
    const theirs = browser(MOZ);
    const { id: myId } = await saveWebPushSubscription('u1', mine.input);
    const { id: theirId } = await saveWebPushSubscription('u2', theirs.input);
    expect(await removeWebPushSubscriptionByEndpoint('u1', theirs.endpoint)).toBe(false);
    expect(await removeWebPushSubscriptionById('u1', theirId)).toBe(false);
    expect(mockState.subs.map((s) => s.id).sort()).toEqual([myId, theirId].sort());
    expect(await removeWebPushSubscriptionById('u1', myId)).toBe(true);
    expect(await removeWebPushSubscriptionByEndpoint('u2', theirs.endpoint)).toBe(true);
    expect(mockState.subs).toHaveLength(0);
  });

  it('list returns the caller\'s browsers WITHOUT endpoint or keys', async () => {
    await saveWebPushSubscription('u1', { ...browser(FCM).input, userAgent: 'Chrome on macOS' });
    await saveWebPushSubscription('u2', browser(MOZ).input);
    const list = await listWebPushSubscriptions('u1');
    expect(list).toHaveLength(1);
    expect(Object.keys(list[0]).sort()).toEqual(['createdAt', 'id', 'lastSuccessAt', 'userAgent']);
    expect(list[0].userAgent).toBe('Chrome on macOS');
  });

  it('caps a user at WEB_PUSH_MAX_SUBSCRIPTIONS_PER_USER browsers (oldest dropped)', async () => {
    for (let i = 0; i < WEB_PUSH_MAX_SUBSCRIPTIONS_PER_USER + 2; i++) {
      await saveWebPushSubscription('u1', browser(`https://fcm.googleapis.com/fcm/send/d${i}`).input);
    }
    const rows = mockState.subs.filter((s) => s.userId === 'u1');
    expect(rows).toHaveLength(WEB_PUSH_MAX_SUBSCRIPTIONS_PER_USER);
    expect(rows.some((r) => r.endpoint.endsWith('/d0'))).toBe(false);
    expect(rows.some((r) => r.endpoint.endsWith(`/d${WEB_PUSH_MAX_SUBSCRIPTIONS_PER_USER + 1}`))).toBe(true);
  });
});

describe('payload builder — never message content', () => {
  it('builds fixed copy per kind + a chat link, ignoring any extra caller fields', () => {
    const p = buildWebPushPayload({
      kind: 'question', chatId: 'chat-123',
      // Anything a careless caller might try to smuggle through:
      question: 'What is the production DB password?', text: 'secret plan', title: 'pwned', body: 'leak',
    } as any, 1_000);
    expect(p).toEqual({
      v: 1, kind: 'question', title: 'Digby has a question', body: 'Open the chat to answer.',
      url: '/?chatId=chat-123', tag: 'digby-question-chat-123', chatId: 'chat-123', ts: 1_000,
    });
    const json = JSON.stringify(p);
    for (const s of ['password', 'secret plan', 'pwned', 'leak']) expect(json).not.toContain(s);
  });

  it('every kind has fixed generic copy', () => {
    expect(buildWebPushPayload({ kind: 'approval', chatId: 'c' })).toMatchObject({ title: 'Approval needed', body: 'Digby is waiting for your go-ahead.' });
    expect(buildWebPushPayload({ kind: 'run_finished', chatId: 'c' })).toMatchObject({ title: 'Digby finished', body: 'Your run finished — tap to open.' });
    expect(buildWebPushPayload({ kind: 'run_finished', chatId: 'c', continuation: true })).toMatchObject({ body: 'Your task finished — tap to open.' });
    expect(buildWebPushPayload({ kind: 'test' })).toMatchObject({ title: 'Digby', body: 'Browser notifications are on.', url: '/' });
    expect(buildWebPushPayload({ kind: 'bogus' as any })).toMatchObject({ kind: 'test' });
  });

  it('a chat id that is not an opaque id (text, a URL, a sentinel) is dropped', () => {
    for (const bad of ['hello world', 'https://evil.example', '../../x', 'anon-123', 'chatless-abc', 'x'.repeat(200)]) {
      const p = buildWebPushPayload({ kind: 'question', chatId: bad });
      expect(p.chatId).toBeUndefined();
      expect(p.url).toBe('/');
    }
  });
});

describe('notifyWebPush — send, prune, never throw', () => {
  it('POSTs one aes128gcm message per browser that decrypts to exactly the payload', async () => {
    const one = browser(FCM);
    const two = browser(MOZ);
    await saveWebPushSubscription('u1', one.input);
    await saveWebPushSubscription('u1', two.input);
    await saveWebPushSubscription('u2', browser('https://web.push.apple.com/other-user').input);
    const calls = stubFetch(() => 201);
    const res = await notifyWebPush('u1', { kind: 'approval', chatId: 'chat-9' });
    expect(res).toEqual({ sent: 2, pruned: 0, failed: 0 });
    expect(calls.map((c) => c.url).sort()).toEqual([FCM, MOZ].sort()); // the right user's browsers only
    const keys = await getVapidKeys();
    for (const c of calls) {
      const h = c.init.headers;
      expect(c.init.method).toBe('POST');
      expect(h['Content-Encoding']).toBe('aes128gcm');
      expect(h['Content-Type']).toBe('application/octet-stream');
      expect(h.TTL).toBe('86400');
      expect(h.Urgency).toBe('high');
      expect(h.Topic).toMatch(/^[A-Za-z0-9_-]{1,32}$/);
      expect(h.Authorization).toMatch(new RegExp(`^vapid t=[\\w-]+\\.[\\w-]+\\.[\\w-]+, k=${keys.publicKey}$`));
      const b = c.url === FCM ? one : two;
      const payload = JSON.parse(decryptAt(b, Buffer.from(c.init.body)));
      expect(payload).toMatchObject({ v: 1, kind: 'approval', title: 'Approval needed', url: '/?chatId=chat-9' });
    }
    expect(mockState.subs.filter((s) => s.userId === 'u1').every((s) => s.lastSuccessAt instanceof Date)).toBe(true);
  });

  it('404 and 410 delete the subscription; a 500 keeps it', async () => {
    const gone404 = browser('https://fcm.googleapis.com/fcm/send/gone404');
    const gone410 = browser('https://fcm.googleapis.com/fcm/send/gone410');
    const flaky = browser('https://fcm.googleapis.com/fcm/send/flaky');
    for (const b of [gone404, gone410, flaky]) await saveWebPushSubscription('u1', b.input);
    stubFetch((url) => (url.endsWith('gone404') ? 404 : url.endsWith('gone410') ? 410 : 500));
    const res = await notifyWebPush('u1', { kind: 'question', chatId: 'c1' });
    expect(res).toEqual({ sent: 0, pruned: 2, failed: 1 });
    expect(mockState.subs.map((s) => s.endpoint)).toEqual([flaky.endpoint]);
    expect(mockState.subs[0].lastSuccessAt).toBeNull();
  });

  it('an unreachable push service (air-gap) never throws and logs ONE warning per process', async () => {
    await saveWebPushSubscription('u1', browser(FCM).input);
    stubFetch(() => Object.assign(new TypeError('fetch failed'), { name: 'TypeError' }));
    await expect(notifyWebPush('u1', { kind: 'run_finished', chatId: 'c1' })).resolves.toEqual({ sent: 0, pruned: 0, failed: 1 });
    await notifyWebPush('u1', { kind: 'run_finished', chatId: 'c1' });
    await notifyWebPush('u1', { kind: 'run_finished', chatId: 'c1' });
    await flush();
    const warns = mockLogger.warn.mock.calls.filter((c) => String(c[0]).includes('could not reach a browser push service'));
    expect(warns).toHaveLength(1);
    expect(mockState.subs).toHaveLength(1); // a network failure is not a dead subscription
  });

  it('a DB failure is swallowed too (fire-and-forget contract)', async () => {
    (prisma.webPushSubscription.findMany as jest.Mock).mockRejectedValueOnce(new Error('db down'));
    await expect(notifyWebPush('u1', { kind: 'question' })).resolves.toEqual({ sent: 0, pruned: 0, failed: 0 });
  });

  it('a child account never receives push, even with a stale subscription row', async () => {
    mockState.subs.push({ id: 's-kid', userId: 'kid', ...browser(FCM).input, userAgent: null, createdAt: new Date(), lastSuccessAt: null });
    const calls = stubFetch(() => 201);
    expect(await notifyWebPush('kid', { kind: 'question', chatId: 'c1' })).toEqual({ sent: 0, pruned: 0, failed: 0 });
    expect(calls).toHaveLength(0);
  });

  it('a user with no subscriptions costs one findMany — no user read, no key load, no network', async () => {
    const calls = stubFetch(() => 201);
    expect(await notifyWebPush('u1', { kind: 'question', chatId: 'c1' })).toEqual({ sent: 0, pruned: 0, failed: 0 });
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
    expect(prisma.webPushVapidKey.findUnique).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
    expect(await notifyWebPush('', { kind: 'question' })).toEqual({ sent: 0, pruned: 0, failed: 0 });
  });
});
