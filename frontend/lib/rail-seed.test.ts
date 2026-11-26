/**
 * lib/rail-seed.ts — the sidebar's chat list kept on the device across page
 * loads (owner 2026-11-25, on a phone: "why am i always waiting so long to
 * load these chats even though i just had them open a second ago").
 *
 * The in-memory retained list (chat-view-cache.ts) dies with the document; a
 * phone reloads the document constantly, so every reload walked the
 * skeletons. These tests pin what the device copy keeps, what it refuses to
 * keep, and that it can only ever be a first paint for the SAME user.
 */
import { describe, expect, it } from 'vitest';
import {
  RAIL_SEED_KEY, RAIL_SEED_MAX_ROWS, RAIL_SEED_TTL_MS, RAIL_SEED_VERSION,
  clearRailSeed, patchRailSeed, railSeedOwner, readRailSeed, sanitizeRailRow, userIdFromToken, writeRailSeed,
  type SeedStorage,
} from './rail-seed';

const memoryStore = (): SeedStorage & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => { data.set(k, v); }, removeItem: (k) => { data.delete(k); } };
};

const NOW = Date.parse('2026-11-25T03:00:00Z');
const row = (id: string, extra: Record<string, unknown> = {}) => ({
  id, title: `Chat ${id}`, mode: 'auto', projectId: null, parentChatId: null, displayParentChatId: null, userId: 'u1',
  messages: [], messageCount: 12, lastMessage: 'the first fifty characters of the newest message…',
  lastMessageAt: '2026-11-25T02:00:00.000Z', lastMessageRole: 'assistant', lastMessageOrigin: null,
  running: true, awaitingInput: true, awaitingKind: 'question', hasActiveSchedule: false, isSupervisor: false, isProjectSupervisor: false,
  codeCapable: true, hasWorkspaceState: false, ghostMode: false, archivedAt: null,
  shareLink: { shareToken: 'tok', isActive: true }, systemPrompt: 'be brief',
  createdAt: '2026-11-20T00:00:00.000Z', updatedAt: '2026-11-25T02:00:00.000Z', ...extra,
});
const jwt = (payload: Record<string, unknown>) => `h.${Buffer.from(JSON.stringify(payload)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}.s`;

describe('what a kept row holds', () => {
  it('keeps the fields the rail renders', () => {
    expect(sanitizeRailRow(row('c1'))).toEqual({
      id: 'c1', title: 'Chat c1', mode: 'auto', messages: [], userId: 'u1',
      projectId: null, parentChatId: null, displayParentChatId: null, messageCount: 12,
      lastMessageAt: '2026-11-25T02:00:00.000Z', lastMessageRole: 'assistant', lastMessageOrigin: null,
      hasActiveSchedule: false, isSupervisor: false, isProjectSupervisor: false, codeCapable: true, hasWorkspaceState: false,
      ghostMode: false, archivedAt: null, createdAt: '2026-11-20T00:00:00.000Z', updatedAt: '2026-11-25T02:00:00.000Z',
    });
  });

  it('never keeps message text, a system prompt or a share link', () => {
    const kept = sanitizeRailRow(row('c1')) as unknown as Record<string, unknown>;
    expect(kept.lastMessage).toBeUndefined();
    expect(kept.systemPrompt).toBeUndefined();
    expect(kept.shareLink).toBeUndefined();
    expect(JSON.stringify(kept)).not.toContain('first fifty characters');
  });

  it('never keeps live state — a spinner must come from the server, not from yesterday', () => {
    const kept = sanitizeRailRow(row('c1')) as unknown as Record<string, unknown>;
    expect(kept.running).toBeUndefined();
    expect(kept.awaitingInput).toBeUndefined();
    expect(kept.awaitingKind).toBeUndefined();
  });

  it('never keeps a ghost-mode chat', () => {
    expect(sanitizeRailRow(row('g1', { ghostMode: true }))).toBeNull();
  });

  it('drops a row it cannot vouch for (the version-skew guard)', () => {
    expect(sanitizeRailRow(null)).toBeNull();
    expect(sanitizeRailRow('c1')).toBeNull();
    expect(sanitizeRailRow(row('', {}))).toBeNull();
    expect(sanitizeRailRow(row('c1', { title: 42 }))).toBeNull();
    expect(sanitizeRailRow(row('c1', { updatedAt: 'not a date' }))).toBeNull();
    expect(sanitizeRailRow(row('c1', { createdAt: undefined }))).toBeNull();
    expect(sanitizeRailRow(row('c1', { mode: undefined }))).toBeNull();
    // a wrong-typed OPTIONAL field is left out, the row survives
    const kept = sanitizeRailRow(row('c1', { projectId: 7, codeCapable: 'yes', lastMessageAt: 'soon' })) as unknown as Record<string, unknown>;
    expect(kept.id).toBe('c1');
    expect('projectId' in kept).toBe(false);
    expect('codeCapable' in kept).toBe(false);
    expect('lastMessageAt' in kept).toBe(false);
  });
});

describe('write → read on a cold load', () => {
  it('the same user reads back the rows that were written, without the fleet\'s own chats', () => {
    const store = memoryStore();
    writeRailSeed('u1', [row('c1'), row('fleet-1'), row('c2')], { hiddenIds: new Set(['fleet-1']), filtered: true, now: NOW, store });
    const rows = readRailSeed('u1', { now: NOW + 60_000, store });
    expect(rows!.map((r) => r.id)).toEqual(['c1', 'c2']);
    expect(railSeedOwner({ store })).toBe('u1');
    expect(JSON.parse(store.data.get(RAIL_SEED_KEY)!).v).toBe(RAIL_SEED_VERSION);
  });

  it('REPRO: a list written before the fleet-hidden set is known is NOT painted (an admin would see fleet chats flash)', () => {
    const store = memoryStore();
    writeRailSeed('u1', [row('c1'), row('fleet-1')], { filtered: false, now: NOW, store });
    expect(readRailSeed('u1', { now: NOW, store })).toBeNull();
    // the probe lands: the page re-writes with the set known
    writeRailSeed('u1', [row('c1'), row('fleet-1')], { hiddenIds: new Set(['fleet-1']), filtered: true, now: NOW, store });
    expect(readRailSeed('u1', { now: NOW, store })!.map((r) => r.id)).toEqual(['c1']);
  });

  it('another user never reads it — and no user means nothing is read or written', () => {
    const store = memoryStore();
    writeRailSeed('u1', [row('c1')], { filtered: true, now: NOW, store });
    expect(readRailSeed('u2', { now: NOW, store })).toBeNull();
    expect(readRailSeed(null, { now: NOW, store })).toBeNull();
    expect(readRailSeed('', { now: NOW, store })).toBeNull();
    const empty = memoryStore();
    writeRailSeed(null, [row('c1')], { filtered: true, now: NOW, store: empty });
    expect(empty.data.size).toBe(0);
  });

  it('ONE entry: a second user\'s write replaces the first — it does not accumulate per user', () => {
    const store = memoryStore();
    writeRailSeed('u1', [row('c1')], { filtered: true, now: NOW, store });
    writeRailSeed('u2', [row('c9')], { filtered: true, now: NOW, store });
    expect(store.data.size).toBe(1);
    expect(readRailSeed('u1', { now: NOW, store })).toBeNull();
    expect(readRailSeed('u2', { now: NOW, store })!.map((r) => r.id)).toEqual(['c9']);
  });

  it('expires after a week, refuses an entry stamped in the future, ignores another version and unreadable JSON', () => {
    const store = memoryStore();
    writeRailSeed('u1', [row('c1')], { filtered: true, now: NOW, store });
    expect(readRailSeed('u1', { now: NOW + RAIL_SEED_TTL_MS - 1, store })).not.toBeNull();
    expect(readRailSeed('u1', { now: NOW + RAIL_SEED_TTL_MS + 1, store })).toBeNull();
    expect(readRailSeed('u1', { now: NOW - 5 * 60_000, store })).toBeNull();
    const env = JSON.parse(store.data.get(RAIL_SEED_KEY)!);
    store.setItem(RAIL_SEED_KEY, JSON.stringify({ ...env, v: RAIL_SEED_VERSION + 1 }));
    expect(readRailSeed('u1', { now: NOW, store })).toBeNull();
    store.setItem(RAIL_SEED_KEY, '{not json');
    expect(readRailSeed('u1', { now: NOW, store })).toBeNull();
    expect(railSeedOwner({ store })).toBeNull();
  });

  it('rows are checked again on READ: an entry edited or written by another build cannot inject a row', () => {
    const store = memoryStore();
    store.setItem(RAIL_SEED_KEY, JSON.stringify({
      v: RAIL_SEED_VERSION, userId: 'u1', at: NOW, filtered: true,
      chats: [row('c1'), { id: 'bad', title: 7 }, row('g1', { ghostMode: true }), { ...row('c2'), lastMessage: 'smuggled text', running: true }],
    }));
    const rows = readRailSeed('u1', { now: NOW, store })!;
    expect(rows.map((r) => r.id)).toEqual(['c1', 'c2']);
    expect((rows[1] as unknown as Record<string, unknown>).lastMessage).toBeUndefined();
    expect((rows[1] as unknown as Record<string, unknown>).running).toBeUndefined();
  });

  it('keeps at most the first page, without duplicates; an empty list removes the entry', () => {
    const store = memoryStore();
    const many = [row('c0'), row('c0'), ...Array.from({ length: 60 }, (_, i) => row(`c${i + 1}`))];
    writeRailSeed('u1', many, { filtered: true, now: NOW, store });
    const rows = readRailSeed('u1', { now: NOW, store })!;
    expect(rows).toHaveLength(RAIL_SEED_MAX_ROWS);
    expect(new Set(rows.map((r) => r.id)).size).toBe(RAIL_SEED_MAX_ROWS);
    writeRailSeed('u1', [], { filtered: true, now: NOW, store });
    expect(store.data.has(RAIL_SEED_KEY)).toBe(false);
  });

  it('a storage that throws (quota, private mode) never breaks the page', () => {
    const broken: SeedStorage = {
      getItem: () => { throw new Error('SecurityError'); },
      setItem: () => { throw new Error('QuotaExceededError'); },
      removeItem: () => { throw new Error('SecurityError'); },
    };
    expect(() => writeRailSeed('u1', [row('c1')], { filtered: true, store: broken })).not.toThrow();
    expect(readRailSeed('u1', { store: broken })).toBeNull();
    expect(() => clearRailSeed({ store: broken })).not.toThrow();
    expect(() => patchRailSeed('c1', null, { store: broken })).not.toThrow();
    expect(readRailSeed('u1', { store: null })).toBeNull();
  });
});

describe('local changes and sign-out', () => {
  it('a deleted chat cannot come back on the next cold load', () => {
    const store = memoryStore();
    writeRailSeed('u1', [row('c1'), row('c2')], { filtered: true, now: NOW, store });
    patchRailSeed('c1', null, { store });
    expect(readRailSeed('u1', { now: NOW, store })!.map((r) => r.id)).toEqual(['c2']);
    patchRailSeed('c2', null, { store });
    expect(store.data.has(RAIL_SEED_KEY)).toBe(false);
  });

  it('a rename / archive / move is carried; the entry\'s age is not refreshed by it', () => {
    const store = memoryStore();
    writeRailSeed('u1', [row('c1'), row('c2')], { filtered: true, now: NOW, store });
    patchRailSeed('c1', { title: 'Renamed', projectId: 'p9', archivedAt: '2026-11-25T02:30:00.000Z' }, { store });
    const env = JSON.parse(store.data.get(RAIL_SEED_KEY)!);
    expect(env.at).toBe(NOW);
    expect(readRailSeed('u1', { now: NOW, store })![0]).toMatchObject({ id: 'c1', title: 'Renamed', projectId: 'p9', archivedAt: '2026-11-25T02:30:00.000Z' });
  });

  it('a chat that turns ghost is removed; a patch for a row not kept changes nothing', () => {
    const store = memoryStore();
    writeRailSeed('u1', [row('c1'), row('c2')], { filtered: true, now: NOW, store });
    const before = store.data.get(RAIL_SEED_KEY);
    patchRailSeed('nope', { title: 'x' }, { store });
    expect(store.data.get(RAIL_SEED_KEY)).toBe(before);
    patchRailSeed('c1', { ghostMode: true }, { store });
    expect(readRailSeed('u1', { now: NOW, store })!.map((r) => r.id)).toEqual(['c2']);
  });

  it('sign-out removes the entry', () => {
    const store = memoryStore();
    writeRailSeed('u1', [row('c1')], { filtered: true, now: NOW, store });
    clearRailSeed({ store });
    expect(store.data.size).toBe(0);
    expect(readRailSeed('u1', { now: NOW, store })).toBeNull();
  });
});

describe('userIdFromToken — which copy to paint before the sign-in check answers', () => {
  it('reads the user id from the token payload (url-safe base64, no padding)', () => {
    expect(userIdFromToken(jwt({ userId: 'u1', email: 'a@example.test', role: 'USER' }))).toBe('u1');
    expect(userIdFromToken(jwt({ userId: 'cmüser~?>', role: 'USER' }))).toBe('cmüser~?>');
  });

  it('answers null for anything that is not a token carrying a user id', () => {
    expect(userIdFromToken(null)).toBeNull();
    expect(userIdFromToken('')).toBeNull();
    expect(userIdFromToken('not-a-token')).toBeNull();
    expect(userIdFromToken('a.b')).toBeNull();
    expect(userIdFromToken('a.%%%.c')).toBeNull();
    expect(userIdFromToken(jwt({ sub: 'u1' }))).toBeNull();
    expect(userIdFromToken(jwt({ userId: 42 }))).toBeNull();
    expect(userIdFromToken(jwt({ userId: '' }))).toBeNull();
  });
});
