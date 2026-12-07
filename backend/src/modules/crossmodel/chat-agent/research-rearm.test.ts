/**
 * research-rearm — a research run that died with its process is started again (2026-11-24).
 *
 * The production case: a research run in its own chat was killed when its box was stopped for maintenance. Nothing
 * was queued, nothing was running, both cards said "running" and stayed that way. These tests replay that state
 * and every neighbouring one the sweep must NOT mistake for it.
 */
import {
  rearmOneResearchRun, sweepLostResearchRuns, researchRearmDisabled, researchRearmGraceMs, researchRearmMax,
  researchEntryAgeMs, researchRoundAlreadySettled, researchCardState, backfillOpenResearch,
  RESEARCH_BACKFILL_WINDOW_MS, RESEARCH_BACKFILL_MAX, type ResearchBackfillDeps,
  RESEARCH_REARM_GRACE_MS_DEFAULT, RESEARCH_REARM_MAX_DEFAULT, RESEARCH_REARM_CONFIRM_MS, RESEARCH_REARM_NOTE,
  type ResearchRearmDeps, type ResearchCardState, type ResearchRearmOutcome,
} from './research-rearm';
import type { OpenResearchEntry } from './research-child';

const mockFindUnique = jest.fn();
jest.mock('../../../config/database', () => ({ __esModule: true, default: { crossModelMessage: { findUnique: (...a: any[]) => mockFindUnique(...a) } } }));
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() } }));

const NOW = new Date('2026-11-24T12:00:00.000Z');
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();

const entry = (over: Partial<OpenResearchEntry> = {}): OpenResearchEntry => ({
  v: 1, childChatId: 'child-1', parentChatId: 'parent-1', userId: 'u1', taskId: 'rc-task-1',
  anchorRowId: 'anchor-1', parentRowId: 'prow-1', createdAt: minutesAgo(30), rearms: 0, ...over,
});

interface World {
  busy: boolean; queued: boolean; requeue: boolean;
  chat: { archived: boolean } | null;
  card: ResearchCardState;
  claim: boolean;
  rows: { question: string; quickTake: string } | null;
  armThrows: boolean;
  posted: { rowId: string; failed: boolean } | null;
}
const world = (over: Partial<World> = {}): World => ({
  busy: false, queued: false, requeue: false, chat: { archived: false }, card: 'running', claim: true,
  rows: { question: 'Research solid-state batteries', quickTake: 'A first picture from memory.' }, armThrows: false, posted: null, ...over,
});

function harness(w: World, env: Record<string, string | undefined> = {}) {
  const calls = {
    armed: [] as Array<{ entry: OpenResearchEntry; rows: { question: string; quickTake: string } }>,
    updates: [] as Array<Record<string, unknown>>,
    closed: [] as string[],
    failed: [] as string[],
    settledDone: [] as Array<{ child: string; rowId: string }>,
    parentStopped: [] as string[],
    drained: [] as string[],
    records: [] as Array<{ outcome: ResearchRearmOutcome; why?: string }>,
    order: [] as string[],
  };
  const deps: ResearchRearmDeps = {
    now: () => NOW,
    isBusy: async () => { calls.order.push('busy'); return w.busy; },
    hasQueued: async () => { calls.order.push('queued'); return w.queued; },
    requeuePending: async () => { calls.order.push('requeue'); return w.requeue; },
    chat: async () => { calls.order.push('chat'); return w.chat; },
    cardState: async () => { calls.order.push('card'); return w.card; },
    claim: async () => { calls.order.push('claim'); return w.claim; },
    postedResult: async () => { calls.order.push('posted'); return w.posted; },
    settleDone: async (e, rowId) => { calls.settledDone.push({ child: e.childChatId, rowId }); },
    rows: async () => w.rows,
    arm: async (e, rows) => { if (w.armThrows) throw new Error('queue down'); calls.armed.push({ entry: e, rows }); },
    update: async (_e, patch) => { calls.updates.push(patch); },
    close: async (id) => { calls.closed.push(id); },
    settleFailed: async (e) => { calls.failed.push(e.childChatId); },
    settleParentStopped: async (e) => { calls.parentStopped.push(e.parentChatId); },
    drain: (chatId) => { calls.drained.push(chatId); },
    record: (row) => { calls.records.push({ outcome: row.outcome, ...(row.why ? { why: row.why } : {}) }); },
    env,
  };
  return { deps, calls };
}

/** An entry a previous pass already saw idle, long enough ago to confirm. */
const confirmed = (over: Partial<OpenResearchEntry> = {}) => entry({ idleSeenAt: new Date(NOW.getTime() - RESEARCH_REARM_CONFIRM_MS - 1_000).toISOString(), ...over });

describe('the knobs', () => {
  it('the switch is exactly "1"', () => {
    expect(researchRearmDisabled({})).toBe(false);
    expect(researchRearmDisabled({ RESEARCH_REARM_DISABLED: '0' })).toBe(false);
    expect(researchRearmDisabled({ RESEARCH_REARM_DISABLED: 'true' })).toBe(false);
    expect(researchRearmDisabled({ RESEARCH_REARM_DISABLED: ' 1 ' })).toBe(true);
  });
  it('the grace: default 5 min; a junk or tiny value never means "at once"', () => {
    expect(researchRearmGraceMs({})).toBe(RESEARCH_REARM_GRACE_MS_DEFAULT);
    expect(RESEARCH_REARM_GRACE_MS_DEFAULT).toBe(300_000);
    expect(researchRearmGraceMs({ RESEARCH_REARM_GRACE_MS: 'soon' })).toBe(RESEARCH_REARM_GRACE_MS_DEFAULT);
    expect(researchRearmGraceMs({ RESEARCH_REARM_GRACE_MS: '0' })).toBe(RESEARCH_REARM_GRACE_MS_DEFAULT);
    expect(researchRearmGraceMs({ RESEARCH_REARM_GRACE_MS: '1000' })).toBe(RESEARCH_REARM_GRACE_MS_DEFAULT);
    expect(researchRearmGraceMs({ RESEARCH_REARM_GRACE_MS: '60000' })).toBe(60_000);
  });
  it('the restart cap: default 2, 0 allowed (never restart), clamped to 5, junk falls back', () => {
    expect(researchRearmMax({})).toBe(RESEARCH_REARM_MAX_DEFAULT);
    expect(RESEARCH_REARM_MAX_DEFAULT).toBe(2);
    expect(researchRearmMax({ RESEARCH_REARM_MAX: '0' })).toBe(0);
    expect(researchRearmMax({ RESEARCH_REARM_MAX: '99' })).toBe(5);
    expect(researchRearmMax({ RESEARCH_REARM_MAX: '-1' })).toBe(RESEARCH_REARM_MAX_DEFAULT);
    expect(researchRearmMax({ RESEARCH_REARM_MAX: 'x' })).toBe(RESEARCH_REARM_MAX_DEFAULT);
  });
  it('age counts from the last restart when there was one; a junk stamp reads as very old', () => {
    expect(researchEntryAgeMs({ createdAt: minutesAgo(30) }, NOW)).toBe(30 * 60_000);
    expect(researchEntryAgeMs({ createdAt: minutesAgo(30), lastArmedAt: minutesAgo(2) }, NOW)).toBe(2 * 60_000);
    expect(researchEntryAgeMs({ createdAt: 'not a date' }, NOW)).toBe(Number.MAX_SAFE_INTEGER);
  });
  it('the note to the restarted round claims only what the harness knows', () => {
    expect(RESEARCH_REARM_NOTE).toContain('interrupted before it finished');
    expect(RESEARCH_REARM_NOTE).toContain('nothing from it was posted');
    expect(RESEARCH_REARM_NOTE).toContain('If nothing above shows where it had got to'); // a run that finds its checkpoint continues instead
    expect(RESEARCH_REARM_NOTE).not.toMatch(/\?|sorry|unfortunately/i);
  });
});

describe('THE PRODUCTION CASE — nothing running, nothing queued, the card still says running', () => {
  it('the first sighting is only recorded: nothing is started on one look', async () => {
    const { deps, calls } = harness(world());
    expect(await rearmOneResearchRun(entry(), deps)).toBe('suspect');
    expect(calls.armed).toHaveLength(0);
    expect(calls.updates).toEqual([{ idleSeenAt: NOW.toISOString() }]);
    expect(calls.order).not.toContain('claim'); // no claim taken for a look
  });

  it('a second look too soon after the first does not confirm (and does not move the first sighting)', async () => {
    const { deps, calls } = harness(world());
    expect(await rearmOneResearchRun(entry({ idleSeenAt: new Date(NOW.getTime() - 30_000).toISOString() }), deps)).toBe('suspect');
    expect(calls.armed).toHaveLength(0);
    expect(calls.updates).toEqual([]);
  });

  it('the second sighting starts the SAME round again: same task, same card, question + quick take from the child', async () => {
    const { deps, calls } = harness(world());
    const e = confirmed();
    expect(await rearmOneResearchRun(e, deps)).toBe('rearmed');
    expect(calls.armed).toEqual([{ entry: e, rows: { question: 'Research solid-state batteries', quickTake: 'A first picture from memory.' } }]);
    expect(calls.updates).toEqual([{ rearms: 1, lastArmedAt: NOW.toISOString(), idleSeenAt: null }]);
    expect(calls.drained).toEqual(['child-1']);
    expect(calls.failed).toEqual([]);
    expect(calls.closed).toEqual([]); // still open — it is running again
    expect(calls.records).toEqual([{ outcome: 'rearmed' }]);
  });

  it('checks in the safe order: busy BEFORE the card (a live run saves its result before it frees the chat)', async () => {
    const { deps, calls } = harness(world());
    await rearmOneResearchRun(confirmed(), deps);
    expect(calls.order).toEqual(['busy', 'queued', 'requeue', 'chat', 'card', 'claim', 'posted']);
  });

  it('a run that had in fact FINISHED (its result row is there, only the card write was lost) is delivered, never run again', async () => {
    const { deps, calls } = harness(world({ posted: { rowId: 'child-result-row', failed: false } }));
    expect(await rearmOneResearchRun(confirmed(), deps)).toBe('delivered_late');
    expect(calls.settledDone).toEqual([{ child: 'child-1', rowId: 'child-result-row' }]);
    expect(calls.armed).toHaveLength(0);
    expect(calls.failed).toEqual([]);
    expect(calls.updates).toEqual([]); // not a restart
  });

  it('…also when the user archived the research chat meanwhile: the findings exist, so they are delivered', async () => {
    const { deps, calls } = harness(world({ chat: { archived: true }, posted: { rowId: 'child-result-row', failed: false } }));
    expect(await rearmOneResearchRun(confirmed(), deps)).toBe('delivered_late');
    expect(calls.settledDone).toHaveLength(1);
    expect(calls.failed).toEqual([]);
  });

  it('a run that had posted its own FAILURE line is settled as failed — a thrown research run is not retried', async () => {
    const { deps, calls } = harness(world({ posted: { rowId: 'child-failed-row', failed: true } }));
    expect(await rearmOneResearchRun(confirmed(), deps)).toBe('failed');
    expect(calls.failed).toEqual(['child-1']);
    expect(calls.armed).toHaveLength(0);
    expect(calls.records).toEqual([{ outcome: 'failed', why: 'failed_row' }]);
  });

  it('after the last allowed restart the run is told as failed — never restarted for ever', async () => {
    const { deps, calls } = harness(world());
    expect(await rearmOneResearchRun(confirmed({ rearms: 2, lastArmedAt: minutesAgo(9) }), deps)).toBe('failed');
    expect(calls.armed).toHaveLength(0);
    expect(calls.failed).toEqual(['child-1']);
    expect(calls.records).toEqual([{ outcome: 'failed', why: 'restarts_spent' }]);
  });

  it('RESEARCH_REARM_MAX=0: a lost run is told as failed at once (no restart)', async () => {
    const { deps, calls } = harness(world(), { RESEARCH_REARM_MAX: '0' });
    expect(await rearmOneResearchRun(confirmed(), deps)).toBe('failed');
    expect(calls.armed).toHaveLength(0);
    expect(calls.failed).toEqual(['child-1']);
  });

  it('a research chat the user archived is never restarted — the asking chat is told it did not finish', async () => {
    const { deps, calls } = harness(world({ chat: { archived: true } }));
    expect(await rearmOneResearchRun(confirmed(), deps)).toBe('failed');
    expect(calls.armed).toHaveLength(0);
    expect(calls.failed).toEqual(['child-1']);
    expect(calls.records).toEqual([{ outcome: 'failed', why: 'archived' }]);
  });

  it('rows that cannot be read (the question or the quick take is gone) → failed, not a blank research', async () => {
    const { deps, calls } = harness(world({ rows: null }));
    expect(await rearmOneResearchRun(confirmed(), deps)).toBe('failed');
    expect(calls.armed).toHaveLength(0);
    expect(calls.records).toEqual([{ outcome: 'failed', why: 'rows_missing' }]);
  });

  it('a restart that could not be queued is retried later and is NOT counted', async () => {
    const { deps, calls } = harness(world({ armThrows: true }));
    expect(await rearmOneResearchRun(confirmed(), deps)).toBe('arm_failed');
    expect(calls.updates).toEqual([]); // rearms untouched
    expect(calls.drained).toEqual([]);
    expect(calls.failed).toEqual([]);
  });

  it('another process holds the restart claim → this one does nothing', async () => {
    const { deps, calls } = harness(world({ claim: false }));
    expect(await rearmOneResearchRun(confirmed(), deps)).toBe('claimed');
    expect(calls.armed).toHaveLength(0);
    expect(calls.failed).toEqual([]);
  });
});

describe('STATES THAT ARE NOT A LOST RUN', () => {
  it('inside the grace: not even probed (the run was just created or just restarted)', async () => {
    const { deps, calls } = harness(world());
    expect(await rearmOneResearchRun(entry({ createdAt: minutesAgo(2) }), deps)).toBe('young');
    expect(await rearmOneResearchRun(entry({ createdAt: minutesAgo(60), lastArmedAt: minutesAgo(1) }), deps)).toBe('young');
    expect(calls.order).toEqual([]);
    expect(calls.records).toEqual([]); // the quiet outcomes write no row
  });

  it.each([
    ['a live run', { busy: true }, 'busy'],
    ['a queued round (armed, held for a newer message, or waiting for the drain)', { queued: true }, 'queued'],
    ['a deploy re-queue entry waiting (the graceful path owns the restart)', { requeue: true }, 'requeue_pending'],
  ] as const)('%s → left alone', async (_n, over, outcome) => {
    const { deps, calls } = harness(world(over));
    expect(await rearmOneResearchRun(confirmed(), deps)).toBe(outcome);
    expect(calls.armed).toHaveLength(0);
    expect(calls.failed).toEqual([]);
    expect(calls.closed).toEqual([]);
    // …and the earlier idle sighting no longer counts: a restart needs two sightings with nothing alive between.
    expect(calls.updates).toEqual([{ idleSeenAt: null }]);
  });

  it('alive with no earlier sighting writes nothing (every tick of every healthy run)', async () => {
    const { deps, calls } = harness(world({ busy: true }));
    expect(await rearmOneResearchRun(entry(), deps)).toBe('busy');
    expect(calls.updates).toEqual([]);
    expect(calls.records).toEqual([]);
  });

  it.each([['settled'], ['missing']] as const)('the card is %s → off the list, nothing started', async (card) => {
    const { deps, calls } = harness(world({ card }));
    expect(await rearmOneResearchRun(confirmed(), deps)).toBe('settled');
    expect(calls.closed).toEqual(['child-1']);
    expect(calls.armed).toHaveLength(0);
    expect(calls.failed).toEqual([]);
  });

  it('the research chat was deleted → off the list, and the asking chat\'s card stops saying "running"', async () => {
    const { deps, calls } = harness(world({ chat: null }));
    expect(await rearmOneResearchRun(confirmed(), deps)).toBe('gone');
    expect(calls.closed).toEqual(['child-1']);
    expect(calls.parentStopped).toEqual(['parent-1']);
    expect(calls.armed).toHaveLength(0);
  });

  it('a probe that cannot tell THROWS out — it is never read as idle', async () => {
    const { deps, calls } = harness(world());
    deps.isBusy = async () => { throw new Error('redis down'); };
    await expect(rearmOneResearchRun(confirmed(), deps)).rejects.toThrow('redis down');
    expect(calls.armed).toHaveLength(0);
  });

  it('a card read that fails THROWS out — a database hiccup never takes a live run off the list', async () => {
    const { deps, calls } = harness(world());
    deps.cardState = async () => { throw new Error('db down'); };
    await expect(rearmOneResearchRun(confirmed(), deps)).rejects.toThrow('db down');
    expect(calls.closed).toEqual([]);
  });
});

describe('one pass over the list', () => {
  it('handles each listed run on its own and returns the counts', async () => {
    const { deps, calls } = harness(world());
    const counts = await sweepLostResearchRuns(async () => [confirmed({ childChatId: 'a' }), entry({ childChatId: 'b', createdAt: minutesAgo(1) }), entry({ childChatId: 'c' })], deps);
    expect(counts).toEqual({ rearmed: 1, young: 1, suspect: 1 });
    expect(calls.drained).toEqual(['a']);
  });

  it('RESEARCH_REARM_DISABLED=1: the list is not even read', async () => {
    const { deps, calls } = harness(world(), { RESEARCH_REARM_DISABLED: '1' });
    const list = jest.fn(async () => [confirmed()]);
    expect(await sweepLostResearchRuns(list, deps)).toEqual({});
    expect(list).not.toHaveBeenCalled();
    expect(calls.order).toEqual([]);
  });
});

describe('the card reader + the drain-time guard', () => {
  const STASH = { taskId: 'rc-task-1', ofMessageId: 'anchor-1' };
  beforeEach(() => mockFindUnique.mockReset());

  it('reads running / settled / missing from the anchor row', async () => {
    mockFindUnique.mockResolvedValueOnce({ chatId: 'child-1', metadata: { task: { taskId: 'rc-task-1', status: 'running' } } });
    expect(await researchCardState('child-1', STASH)).toBe('running');
    for (const status of ['done', 'failed', 'waiting_user']) {
      mockFindUnique.mockResolvedValueOnce({ chatId: 'child-1', metadata: { task: { taskId: 'rc-task-1', status } } });
      expect(await researchCardState('child-1', STASH)).toBe('settled');
    }
    mockFindUnique.mockResolvedValueOnce(null);
    expect(await researchCardState('child-1', STASH)).toBe('missing');
    mockFindUnique.mockResolvedValueOnce({ chatId: 'another-chat', metadata: { task: { taskId: 'rc-task-1', status: 'running' } } });
    expect(await researchCardState('child-1', STASH)).toBe('missing');
    mockFindUnique.mockResolvedValueOnce({ chatId: 'child-1', metadata: { task: { taskId: 'rc-other', status: 'done' } } });
    expect(await researchCardState('child-1', STASH)).toBe('missing');
    mockFindUnique.mockResolvedValueOnce({ chatId: 'child-1', metadata: null });
    expect(await researchCardState('child-1', STASH)).toBe('missing');
  });

  it('a read error is thrown, not turned into a state', async () => {
    mockFindUnique.mockRejectedValueOnce(new Error('db down'));
    await expect(researchCardState('child-1', STASH)).rejects.toThrow('db down');
  });

  it('a queued research round whose card already settled must not run', async () => {
    mockFindUnique.mockResolvedValue({ chatId: 'child-1', metadata: { task: { taskId: 'rc-task-1', status: 'done' } } });
    expect(await researchRoundAlreadySettled('child-1', STASH, {})).toBe(true);
  });

  it('a round whose card still says running runs (a resumed round, a deploy re-queue, a real restart)', async () => {
    mockFindUnique.mockResolvedValue({ chatId: 'child-1', metadata: { task: { taskId: 'rc-task-1', status: 'running' } } });
    expect(await researchRoundAlreadySettled('child-1', STASH, {})).toBe(false);
  });

  it('never drops on doubt: a missing card or a read error reads as "run it"', async () => {
    mockFindUnique.mockResolvedValueOnce(null);
    expect(await researchRoundAlreadySettled('child-1', STASH, {})).toBe(false);
    mockFindUnique.mockRejectedValueOnce(new Error('db down'));
    expect(await researchRoundAlreadySettled('child-1', STASH, {})).toBe(false);
  });

  it('only research rounds are judged — any other continuation costs no read', async () => {
    expect(await researchRoundAlreadySettled('chat-1', { taskId: '0b1f3c9e-plain-round', ofMessageId: 'row-1' }, {})).toBe(false);
    expect(mockFindUnique).not.toHaveBeenCalled();
  });

  it('the switch turns the guard off with the sweep', async () => {
    mockFindUnique.mockResolvedValue({ chatId: 'child-1', metadata: { task: { taskId: 'rc-task-1', status: 'done' } } });
    expect(await researchRoundAlreadySettled('child-1', STASH, { RESEARCH_REARM_DISABLED: '1' })).toBe(false);
    expect(mockFindUnique).not.toHaveBeenCalled();
  });
});

// The listing is written when a research chat is created — so the runs lost on the day this shipped were on no
// list. The backfill finds those (and only those) and lists them; the sweep then restarts them like any other.
describe('runs that were stuck before the listing existed are picked up once', () => {
  const LINK = { childChatId: 'child-old', parentChatId: 'parent-old', parentRowId: 'prow-old', userId: 'u1', taskId: 'rc-old', createdAt: '2026-11-24T10:00:00.000Z' };
  function bf(over: Partial<ResearchBackfillDeps> = {}) {
    const registered: any[] = [];
    const since: Date[] = [];
    const deps: ResearchBackfillDeps = {
      now: () => NOW,
      claim: async () => true,
      candidates: async (s) => { since.push(s); return ['child-old']; },
      listed: async () => new Set<string>(),
      link: async () => LINK,
      delivered: async () => false,
      runningAnchor: async () => 'anchor-old',
      register: async (e) => { registered.push(e); return true; },
      ...over,
    };
    return { deps, registered, since };
  }

  it('THIS MORNING\'S RUN: not listed, link present, never delivered, card still running → listed with the ids the restart needs', async () => {
    const { deps, registered, since } = bf();
    expect(await backfillOpenResearch(deps)).toBe(1);
    expect(registered).toEqual([{ childChatId: 'child-old', parentChatId: 'parent-old', userId: 'u1', taskId: 'rc-old', anchorRowId: 'anchor-old', parentRowId: 'prow-old', createdAt: '2026-11-24T10:00:00.000Z' }]);
    expect(NOW.getTime() - since[0].getTime()).toBe(RESEARCH_BACKFILL_WINDOW_MS); // only recent chats are looked at
  });

  const NOT_LISTED: Array<[string, Partial<ResearchBackfillDeps>]> = [
    ['already listed', { listed: async () => new Set(['child-old']) }],
    ['no link row — a user\'s own chat that happens to be titled "Research …"', { link: async () => null }],
    ['a link that belongs to another chat', { link: async () => ({ ...LINK, childChatId: 'someone-else' }) }],
    ['findings already delivered', { delivered: async () => true }],
    ['card settled / stopped / missing', { runningAnchor: async () => null }],
  ];
  it.each(NOT_LISTED)('%s → not listed', async (_n, over) => {
    const { deps, registered } = bf(over);
    expect(await backfillOpenResearch(deps)).toBe(0);
    expect(registered).toEqual([]);
  });

  it('another process holds the window\'s claim → nothing is read', async () => {
    const candidates = jest.fn(async () => ['child-old']);
    const { deps } = bf({ claim: async () => false, candidates });
    expect(await backfillOpenResearch(deps)).toBe(0);
    expect(candidates).not.toHaveBeenCalled();
  });

  it('is bounded, counts only what was really written, and never throws', async () => {
    const many = Array.from({ length: RESEARCH_BACKFILL_MAX + 40 }, (_, i) => `c${i}`);
    const seen: string[] = [];
    const a = bf({ candidates: async () => many, link: async (id) => { seen.push(id); return { ...LINK, childChatId: id }; }, register: async () => false });
    expect(await backfillOpenResearch(a.deps)).toBe(0); // register said "not written"
    expect(seen).toHaveLength(RESEARCH_BACKFILL_MAX);
    const b = bf({ candidates: async () => { throw new Error('db down'); } });
    await expect(backfillOpenResearch(b.deps)).resolves.toBe(0);
  });
});
