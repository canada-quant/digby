/**
 * Ticket 05840607 — the OWNER-CARD HOLD.
 *
 * Prod shape this replays: ticket 6706dd61 (utility seat times out on a
 * keyless instance) had already landed its code half (PRs #19/#24) and its
 * only remaining work was ONE ask-only owner action —
 * set_model_role_fallback(utility → a live model), a tool that every
 * unattended machine run can only get AUTO-DENIED. The ticket stayed
 * in_progress, so the dispatcher kept re-dispatching it: THREE coding lanes
 * (99d299bc, 50371df3, 5e26d5a8) each spent a whole run re-deriving the same
 * conclusion and re-flagging the same card (oq_4eecde07 → oq_0d3d2d55
 * supersession inside one hour).
 *
 * The fix: before spawning, the drain reads the owner's OPEN cards (ONE
 * bounded query) and holds any ticket a card names — no lane, no slot, no
 * claim, no daily-cap token — recording the card id on the ticket's
 * adminNote. The card resolving (answered OR dismissed) releases the hold on
 * the next drain, with no wake and no write of its own.
 *
 * Pins: the hold + note, the release on answer/dismiss, a card naming a
 * DIFFERENT ticket, the kill switch, the abandoned-card age valve, fail-open
 * on an unreadable ledger, a live dedicated lane keeping its row, and a
 * lane-written note never being overwritten.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

type Row = {
  id: string; type: string; title: string; description: string; priority: number; source: string;
  status: string; adminNote: string | null; context: any; createdAt: Date; updatedAt: Date; userId?: string | null;
  user?: { role?: string | null } | null;
};
let tickets: Row[] = [];
let runs: Array<{ sessionId: string; status: string; createdAt: Date; updatedAt: Date }> = [];
let ownerCards: Array<{ id: string; userId: string; chatId?: string; question: string; status: string; createdAt: Date }> = [];
const chats = new Map<string, { userId: string; projectId: string | null; archivedAt: Date | null }>();

function matchesWhere(r: Row, where: any): boolean {
  if (!where) return true;
  if (where.id && typeof where.id === 'string' && r.id !== where.id) return false;
  if (where.id?.in && !where.id.in.includes(r.id)) return false;
  if (typeof where.status === 'string' && r.status !== where.status) return false;
  if (where.status?.in && !where.status.in.includes(r.status)) return false;
  if (where.updatedAt?.gte && r.updatedAt < where.updatedAt.gte) return false;
  return true;
}

import { withEmptyHouseRuleReads } from './ticket-dispatch.mock.9dacab1a';

/** The drain's owner-card read (05840607): `where: { userId, status: 'open' }`.
 *  The house-rule lane read is `where: { chatId: { in } , status: 'open' }` —
 *  modelled too, so a suite that never seeds a card still answers faithfully. */
const ownerCardRead = async ({ where }: any) => {
  if (!Array.isArray(ownerCards)) return [];
  return ownerCards
    .filter((c) => (where?.status === undefined || c.status === where.status))
    .filter((c) => (where?.userId === undefined || c.userId === where.userId))
    .filter((c) => (where?.chatId?.in === undefined || where.chatId.in.includes(c.chatId)))
    .map((c) => ({ id: c.id, question: c.question, createdAt: c.createdAt, chatId: c.chatId }));
};
const mockOwnerQuestionFindMany = jest.fn(ownerCardRead);

const mockPrisma: any = {
  crossModelChat: {
    findUnique: jest.fn(async ({ where }: any) => {
      const c = chats.get(where.id);
      return c ? { ...c } : null;
    }),
  },
  crossModelProject: {
    findUnique: jest.fn(async () => null),
  },
  userFeatureRequest: {
    findMany: jest.fn(async ({ where }: any) => tickets
      .filter((r) => matchesWhere(r, where))
      .sort((a, b) => b.priority - a.priority || +a.createdAt - +b.createdAt)
      .map((r) => ({ ...r, context: r.context ? JSON.parse(JSON.stringify(r.context)) : r.context }))),
    updateMany: jest.fn(async ({ where, data }: any) => {
      let count = 0;
      for (const r of tickets) {
        if (!matchesWhere(r, where)) continue;
        Object.assign(r, data, { updatedAt: new Date() });
        count++;
      }
      return { count };
    }),
    update: jest.fn(async () => ({})),
  },
  agentRun: {
    findMany: jest.fn(async ({ where }: any) => runs.filter((r) => where.sessionId.in.includes(r.sessionId))),
    count: jest.fn(async ({ where }: any) => runs.filter((r) => r.sessionId === where.sessionId
      && (!where.status?.in || where.status.in.includes(r.status))
      && (!where.updatedAt?.gte || r.updatedAt >= where.updatedAt.gte)).length),
  },
  ownerQuestion: { findMany: (...a: any[]) => mockOwnerQuestionFindMany(...(a as [any])) },
  chatCodingState: { findMany: jest.fn(async () => []) },
  chatSchedule: { findMany: jest.fn(async () => []) },
  contextStoreEntry: { findUnique: jest.fn(async () => null) },
};
withEmptyHouseRuleReads(mockPrisma);
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));

const kv = new Map<string, string>();
const mockRedisSet = jest.fn(async (key: string, value: string, opts?: any) => {
  if (opts?.NX && kv.has(key)) return null;
  kv.set(key, value);
  return 'OK';
});
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: {
    set: (k: string, v: string, o?: any) => mockRedisSet(k, v, o),
    incr: jest.fn(async (k: string) => { const n = Number(kv.get(k) ?? 0) + 1; kv.set(k, String(n)); return n; }),
    expire: jest.fn(async () => 1),
    del: jest.fn(async (k: string) => { kv.delete(k); return 1; }),
    decr: jest.fn(async (k: string) => { const n = Number(kv.get(k) ?? 0) - 1; kv.set(k, String(n)); return n; }),
  },
}));

let spawnSeq = 0;
const mockStartCodingSession = jest.fn(async (_opts: any) => ({ id: `${String(++spawnSeq).padStart(8, 'a')}-lane-session` }));
const mockSendChatMessage = jest.fn(async () => ({ queued: true }));
const mockArchiveChat = jest.fn(async ({ chatId }: any) => {
  const c = chats.get(chatId);
  if (c) c.archivedAt = new Date();
  return { id: chatId, archived: true };
});
jest.mock('../../digby/platform/platform.service', () => ({
  __esModule: true,
  startCodingSession: (o: any) => mockStartCodingSession(o),
  sendChatMessage: (...a: any[]) => mockSendChatMessage(...(a as [])),
  archiveChat: (o: any) => mockArchiveChat(o),
}));

import {
  drainOpenTicketsToLane, isDispatcherNote, ownerCardHoldNote, ownerCardMentionsTicket,
  ownerCardsForTicket, ownerCardsHoldingTicket, OWNER_CARD_HOLD_NOTE_PREFIX,
} from './ticket-dispatch.service';

const H = 3600_000;
const STANDING = 'b92ef13f-c3f8-487e-8267-767e56543150';
const OWNER = 'owner-1';

function ticket(id: string, over: Partial<Row> = {}): Row {
  return {
    id, type: 'bug_report', title: `Ticket ${id} title words here`, description: `Description of ${id}.`,
    priority: 3, source: 'user', status: 'open', adminNote: null, context: {}, userId: OWNER,
    createdAt: new Date(Date.now() - 60_000), updatedAt: new Date(Date.now() - 60_000), ...over,
  };
}

/** A card shaped exactly as a flagging lane writes one (the live specimen is
 *  oq_0d3d2d55: "Ticket 6706dd61 (utility seat timeouts …) needs ONE click …"). */
function card(id: string, forTicket: string, over: Partial<{ status: string; createdAt: Date; question: string }> = {}) {
  return {
    id, userId: OWNER, chatId: 'lane-owner-1',
    question: `[Digby Self-Host Lab] Ticket ${forTicket.slice(0, 8)} (some title) needs ONE click in Account → Admin → Endpoints → Model roles.`,
    status: 'open', createdAt: new Date(Date.now() - 10 * 60_000), ...over,
  };
}

const byId = (id: string) => tickets.find((t) => t.id === id)!;
const ENV = { ...process.env };

beforeEach(() => {
  jest.clearAllMocks();
  process.env = { ...ENV };
  process.env.TICKET_DISPATCH_ENABLED = 'true';
  process.env.PLATFORM_ENGINEER_CHAT_ID = STANDING;
  for (const k of ['TICKET_DISPATCH_FRESH_LANES_DISABLED', 'TICKET_LANE_CONCURRENCY', 'TICKET_LANE_CONCURRENCY_NIGHT', 'TICKET_LANE_NIGHT_HOURS',
    'TICKET_LANE_NO_RUN_REDISPATCH_HOURS', 'TICKET_LANE_MAX_DISPATCHES', 'TICKET_LANE_LEGACY_REDISPATCH_DISABLED', 'TICKET_LANE_PROJECT_ID',
    'TICKET_DISPATCH_DAILY_CAP', 'TICKET_DISPATCH_ANY_USER', 'TICKET_LANE_OWNER_CARD_HOLD_DISABLED', 'TICKET_LANE_OWNER_CARD_HOLD_MAX_HOURS']) delete process.env[k];
  // A malformed window forces the day cap no matter what hour CI runs.
  process.env.TICKET_LANE_NIGHT_HOURS = 'nope';
  tickets = [];
  runs = [];
  ownerCards = [];
  kv.clear();
  chats.clear();
  spawnSeq = 0;
  // clearAllMocks does NOT restore implementations — a test that swaps the
  // owner-card read (the fail-open pin) would otherwise leak into the rest.
  mockOwnerQuestionFindMany.mockImplementation(ownerCardRead);
  chats.set(STANDING, { userId: OWNER, projectId: 'proj-crossmodel', archivedAt: null });
});
afterAll(() => { process.env = ENV; });

describe('05840607 pure matchers', () => {
  it('ownerCardMentionsTicket matches the shapes a flagging lane writes, and NOTHING else', () => {
    const id = '6706dd61-19d3-4128-b20a-de4068c0effe';
    // The live specimen's wording + the held-ticket escalator's wording.
    expect(ownerCardMentionsTicket('[Digby Self-Host Lab] Ticket 6706dd61 (utility seat timeouts) needs ONE click', id)).toBe(true);
    expect(ownerCardMentionsTicket('[Held ticket 6706dd61] close this ticket or keep it held?', id)).toBe(true);
    expect(ownerCardMentionsTicket('ticket #6706dd61 — approve?', id)).toBe(true);
    // A DIFFERENT ticket whose id merely shares the first 8 chars would be a
    // different prefix, so only a same-prefix id can collide — and then the
    // 9th char must be a non-hex boundary.
    expect(ownerCardMentionsTicket('Ticket 6706dd61a (same first 8 hex chars) needs a click', id)).toBe(false);
    expect(ownerCardMentionsTicket('Ticket 99999999 (another ticket entirely) needs a click', id)).toBe(false);
    // An incidental 8-hex run that is not introduced by the word "ticket".
    expect(ownerCardMentionsTicket('deploy sha 6706dd61 went red', id)).toBe(false);
    // A short / malformed id never matches (a prefix of 7 chars is not a ticket ref).
    expect(ownerCardMentionsTicket('Ticket 6706dd6 needs a click', '6706dd6')).toBe(false);
  });

  it('ownerCardHoldNote names the card id, is a dispatcher note (so later drains own it), and caps the list', () => {
    const note = ownerCardHoldNote(['oq_0d3d2d55-2cd4-4acf-b8b3-fd97310cef5a']);
    expect(note.startsWith(OWNER_CARD_HOLD_NOTE_PREFIX)).toBe(true);
    expect(note).toContain('oq_0d3d2d55-2cd4-4acf-b8b3-fd97310cef5a');
    expect(isDispatcherNote(note)).toBe(true);
    const many = ownerCardHoldNote(['oq_a', 'oq_b', 'oq_c', 'oq_d']);
    expect(many).toContain('(+1 more)');
  });

  it('the age valve drops a card past the window and keeps one inside it', () => {
    const now = Date.now();
    const cards = [
      { id: 'oq_fresh', question: 'Ticket 6706dd61 needs a click', createdAt: new Date(now - 2 * H) },
      { id: 'oq_stale', question: 'Ticket 6706dd61 needs a click', createdAt: new Date(now - 9 * 24 * H) },
    ];
    expect(ownerCardsHoldingTicket(cards, '6706dd61-19d3-4128-b20a-de4068c0effe', now, 168 * H)).toEqual(['oq_fresh']);
    // Every card inside a wide valve; none inside a narrow one.
    expect(ownerCardsHoldingTicket(cards, '6706dd61-19d3-4128-b20a-de4068c0effe', now, 30 * 24 * H)).toEqual(['oq_fresh', 'oq_stale']);
    expect(ownerCardsHoldingTicket(cards, '6706dd61-19d3-4128-b20a-de4068c0effe', now, 1 * H)).toEqual([]);
    expect(ownerCardsForTicket(cards, '6706dd61-19d3-4128-b20a-de4068c0effe')).toEqual(['oq_fresh', 'oq_stale']);
  });
});

describe('05840607 the drain holds a ticket whose remaining work is an open owner card', () => {
  it('spawns NO lane, writes the card id on the ticket, and leaves it open', async () => {
    // A/B discipline: an OPEN row with no lane and no blockers would ALWAYS
    // spawn (the vacuous-pass trap) — so the hold must be the only thing
    // stopping it. The release pin below flips exactly one input (the card's
    // status) on this same fixture.
    tickets = [ticket('6706dd61-19d3-4128-b20a-de4068c0effe', { status: 'open', priority: 3 })];
    ownerCards = [card('oq_0d3d2d55-2cd4-4acf-b8b3-fd97310cef5a', '6706dd61-19d3-4128-b20a-de4068c0effe')];
    const r = await drainOpenTicketsToLane();
    expect(mockStartCodingSession).not.toHaveBeenCalled();
    expect(mockSendChatMessage).not.toHaveBeenCalled();
    expect(r.batched).toBe(0);
    const t = byId('6706dd61-19d3-4128-b20a-de4068c0effe');
    expect(t.adminNote).toContain('oq_0d3d2d55-2cd4-4acf-b8b3-fd97310cef5a');
    expect(t.adminNote!.startsWith(OWNER_CARD_HOLD_NOTE_PREFIX)).toBe(true);
    // The hold consumes no dispatch: the row keeps its status and takes no
    // dispatchedTo stamp.
    expect(t.status).toBe('open');
    expect(t.context.dispatchedTo).toBeUndefined();
    // And no per-ticket claim was taken (no 30d dedupe token burned).
    expect(kv.has('ticket-dispatch:6706dd61-19d3-4128-b20a-de4068c0effe')).toBe(false);
    // PROOF the fixture spawns absent the hold: the same row, no cards.
    mockStartCodingSession.mockClear();
    ownerCards = [];
    await drainOpenTicketsToLane();
    expect(mockStartCodingSession).toHaveBeenCalledTimes(1);
  });

  it('ONE bounded owner-card read per drain, scoped to the lane-home owner and to OPEN cards', async () => {
    tickets = [ticket('aaaaaaaa-1'), ticket('bbbbbbbb-2'), ticket('cccccccc-3')];
    ownerCards = [card('oq_zzz', 'aaaaaaaa-1')];
    await drainOpenTicketsToLane();
    const reads = mockOwnerQuestionFindMany.mock.calls.map((c: any[]) => c[0]).filter((a: any) => a?.where?.userId === OWNER);
    expect(reads).toHaveLength(1);
    expect(reads[0].where).toMatchObject({ userId: OWNER, status: 'open' });
    expect(reads[0].take).toBeGreaterThan(0);
    // The other two rows still dispatch — a hold is per ticket, never a drain-wide stop.
    expect(mockStartCodingSession).toHaveBeenCalledTimes(2);
  });

  it('an ANSWERED card releases the hold — the next lane verifies the owner answer landed', async () => {
    // Same fixture as the hold pin, ONE input flipped: the card's status.
    const id = '6706dd61-19d3-4128-b20a-de4068c0effe';
    tickets = [ticket(id, { status: 'open', adminNote: ownerCardHoldNote(['oq_0d3d2d55-2cd4-4acf-b8b3-fd97310cef5a']) })];
    ownerCards = [card('oq_0d3d2d55-2cd4-4acf-b8b3-fd97310cef5a', id, { status: 'answered' })];
    await drainOpenTicketsToLane();
    expect(mockStartCodingSession).toHaveBeenCalledTimes(1);
    expect(mockStartCodingSession.mock.calls[0][0].prompt).toContain(id);
    expect(byId(id).context).toMatchObject({ dispatchMode: 'ticket_lane', laneDispatches: 1 });
  });

  it('a DISMISSED card releases the hold the same way (the ask was withdrawn)', async () => {
    const id = '6706dd61-19d3-4128-b20a-de4068c0effe';
    tickets = [ticket(id)];
    ownerCards = [card('oq_4eecde07-da70-4fd6-90d8-a3de706bf52d', id, { status: 'dismissed' })];
    await drainOpenTicketsToLane();
    expect(mockStartCodingSession).toHaveBeenCalledTimes(1);
  });

  it('a card naming a DIFFERENT ticket holds nothing here', async () => {
    tickets = [ticket('aaaaaaaa-1')];
    ownerCards = [card('oq_other', '99999999-aaaa-bbbb-cccc-dddddddddddd')];
    await drainOpenTicketsToLane();
    expect(mockStartCodingSession).toHaveBeenCalledTimes(1);
    expect(byId('aaaaaaaa-1').context).toMatchObject({ dispatchMode: 'ticket_lane' });
  });

  it('KILL SWITCH TICKET_LANE_OWNER_CARD_HOLD_DISABLED=1 restores the pre-fix behaviour byte-for-byte (no read at all)', async () => {
    process.env.TICKET_LANE_OWNER_CARD_HOLD_DISABLED = '1';
    tickets = [ticket('6706dd61-19d3-4128-b20a-de4068c0effe')];
    ownerCards = [card('oq_0d3d2d55-2cd4-4acf-b8b3-fd97310cef5a', '6706dd61-19d3-4128-b20a-de4068c0effe')];
    await drainOpenTicketsToLane();
    expect(mockStartCodingSession).toHaveBeenCalledTimes(1);
    expect(mockOwnerQuestionFindMany.mock.calls.filter((c: any[]) => c[0]?.where?.userId === OWNER)).toHaveLength(0);
  });

  it('the ABANDONED-card age valve (TICKET_LANE_OWNER_CARD_HOLD_MAX_HOURS) lets a stale card stop holding', async () => {
    process.env.TICKET_LANE_OWNER_CARD_HOLD_MAX_HOURS = '24';
    const id = '6706dd61-19d3-4128-b20a-de4068c0effe';
    tickets = [ticket(id)];
    ownerCards = [card('oq_stale', id, { createdAt: new Date(Date.now() - 48 * H) })];
    await drainOpenTicketsToLane();
    expect(mockStartCodingSession).toHaveBeenCalledTimes(1);
    // Inside the valve the same card holds.
    mockStartCodingSession.mockClear();
    tickets = [ticket(id)];
    ownerCards = [card('oq_fresh', id, { createdAt: new Date(Date.now() - 2 * H) })];
    await drainOpenTicketsToLane();
    expect(mockStartCodingSession).not.toHaveBeenCalled();
  });

  it('FAIL OPEN: an unreadable owner-card ledger holds nothing (every row dispatches as before)', async () => {
    tickets = [ticket('6706dd61-19d3-4128-b20a-de4068c0effe')];
    ownerCards = [card('oq_0d3d2d55', '6706dd61-19d3-4128-b20a-de4068c0effe')];
    mockOwnerQuestionFindMany.mockImplementation(async ({ where }: any) => {
      if (where?.userId === OWNER) throw new Error('db down');
      return [];
    });
    await drainOpenTicketsToLane();
    expect(mockStartCodingSession).toHaveBeenCalledTimes(1);
  });

  it('a live dedicated lane keeps its row even with an open card (the hold only stops a FRESH lane)', async () => {
    const at = new Date(Date.now() - 20 * 60_000);
    const id = '6706dd61-19d3-4128-b20a-de4068c0effe';
    chats.set('livecard-0000', { userId: OWNER, projectId: 'proj-crossmodel', archivedAt: null });
    tickets = [ticket(id, {
      status: 'in_progress',
      adminNote: 'PROGRESS 2026-11-13T23:40Z (lane livecard) — measured, carded, waiting.',
      context: { dispatchMode: 'ticket_lane', dispatchedTo: 'livecard-0000', dispatchedAt: at.toISOString(), laneDispatches: 1, laneDispatchEpoch: 0 },
    })];
    runs = [{ sessionId: 'livecard-0000', status: 'running', createdAt: at, updatedAt: new Date() }];
    ownerCards = [card('oq_0d3d2d55', id)];
    await drainOpenTicketsToLane();
    expect(mockStartCodingSession).not.toHaveBeenCalled();
    // The lane's own note is never overwritten by the hold.
    expect(byId(id).adminNote).toBe('PROGRESS 2026-11-13T23:40Z (lane livecard) — measured, carded, waiting.');
  });

  it('never overwrites a lane/human note with the hold note, but does record the card id over the dispatcher\'s own note', async () => {
    const id = '6706dd61-19d3-4128-b20a-de4068c0effe';
    tickets = [ticket(id, { adminNote: 'Queued — ticket lane 5e26d5a8 starts it (dispatched 2026-11-13T23:35:12.644Z, dispatch 3 of 3).' })];
    ownerCards = [card('oq_0d3d2d55', id)];
    await drainOpenTicketsToLane();
    expect(byId(id).adminNote!.startsWith(OWNER_CARD_HOLD_NOTE_PREFIX)).toBe(true);
    expect(byId(id).adminNote).toContain('oq_0d3d2d55');
  });
});
