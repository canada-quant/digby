/**
 * run-checkpoint — a chat run continues where it was when its process is replaced (2026-11-24).
 *
 * Measured on production: research runs of 59 and 88 minutes against a deploy that waits 25, and every cut a
 * restart from the top. These tests replay the cut at each point of a research run and check what the next
 * process finds: the lead's step, each colleague's own loop, and the reports that were already written.
 */
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() } }));

import {
  ChatRunCheckpointer, createChatRunCheckpointer, chatRunUnitKey, chatRunCheckpointDisabled, chatResumeNotice,
  encodeCheckpoint, decodeCheckpoint, flushAllChatRunCheckpoints, clearLiveChatRunCheckpoints, colleagueLoop,
  completedToolCalls, priorCloneCount, priorDispatches, carryOverCheckpoint, cloneLoop, subtaskOverlap, CLONE_SUBTASK_MIN_OVERLAP, CLONE_SUBTASK_ELSEWHERE_MIN_OVERLAP,
  checkpointFirstAfterMs, checkpointIntervalMs, textFingerprint,
  LEAD_LOOP, CHECKPOINT_MAX_AGE_MS, CHECKPOINT_FIRST_AFTER_MS_DEFAULT, CHECKPOINT_INTERVAL_MS_DEFAULT, RUN_CHECKPOINT_STORE_KIND,
  __liveCheckpointersForTests, __resetCheckpointersForTests,
  type CheckpointIo, type StoredCheckpoint, type CouncilRecord,
} from './run-checkpoint';
import type { RunCheckpoint } from '../coding/run-state';

const UNIT = 't:rc-task-1:r1';
const CHAT = 'chat-1';

/** The durable store: survives "the process" (a new ChatRunCheckpointer over the same Map is the next process). */
function memoryIo(db: Map<string, any> = new Map()): CheckpointIo & { db: Map<string, any>; failPut?: boolean } {
  const io: any = {
    db,
    get: async (k: string) => (db.has(k) ? JSON.parse(JSON.stringify(db.get(k))) : null),
    put: async (k: string, v: any) => { if (io.failPut) throw new Error('store down'); db.set(k, JSON.parse(JSON.stringify(v))); },
    del: async (k: string) => { db.delete(k); },
    keys: async () => [...db.keys()],
  };
  return io;
}

const cp = (step: number, over: Partial<RunCheckpoint> = {}): RunCheckpoint => ({
  version: 1, messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'research the venues' }, ...Array.from({ length: step }, (_, i) => ({ role: 'tool', content: `result ${i}` }))],
  step, stepBudget: 40, phase: 'preModel', compactionCount: 0, modelErrored: false, modelErrorRecoveries: 0,
  repetitionRetries: 0, leakRetries: 0, autoContinueRounds: 0, autoVerifyIters: 0, lastPlanSig: '', lastContinueDiffHash: '',
  continueStalls: 0, selfAudited: false, lastToolSig: '', repeatCount: 0, runStartedAt: 1_000, deadlineOffsetMs: 0,
  recentDiffHashes: [], failureSigCounts: {}, usageRunId: 'usage-1', ...over,
} as RunCheckpoint);

let now = 0;
const tick = (ms: number) => { now += ms; jest.advanceTimersByTime(ms); };
const settle = async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve(); };

function run(io: CheckpointIo, over: Record<string, unknown> = {}) {
  const events: any[] = [];
  const c = new ChatRunCheckpointer({ chatId: CHAT, unit: UNIT, io, now: () => now, runStartedAt: now, onEvent: (e) => events.push(e), env: {}, ...over });
  return { c, events };
}

beforeEach(() => {
  jest.useFakeTimers();
  now = 1_700_000_000_000;
  __resetCheckpointersForTests();
});
afterEach(() => { jest.useRealTimers(); });

describe('the unit of work, the switch, the knobs', () => {
  it('the same string for every attempt of the same work — a round, a rung, a turn', () => {
    expect(chatRunUnitKey({ continuation: { taskId: 'rc-abc', round: 1 } })).toBe('t:rc-abc:r1');
    expect(chatRunUnitKey({ continuation: { taskId: 'rc-abc', round: 2 } })).toBe('t:rc-abc:r2'); // another round is other work
    expect(chatRunUnitKey({ escalation: { ofMessageId: 'row-9', rung: 'research' } })).toBe('e:row-9:research');
    expect(chatRunUnitKey({ turnRowId: 'row-7' })).toBe('m:row-7');
    expect(chatRunUnitKey({ continuation: { taskId: 'rc-abc', round: 1 }, turnRowId: 'row-7' })).toBe('t:rc-abc:r1'); // the round wins
    expect(chatRunUnitKey({})).toBeNull();
    expect(chatRunUnitKey({ turnRowId: null })).toBeNull();
  });

  it('the switch is exactly "1"; with it (or with nothing to key on) there is no checkpointer at all', () => {
    expect(chatRunCheckpointDisabled({})).toBe(false);
    expect(chatRunCheckpointDisabled({ CHAT_RUN_CHECKPOINT_DISABLED: '0' })).toBe(false);
    expect(chatRunCheckpointDisabled({ CHAT_RUN_CHECKPOINT_DISABLED: ' 1 ' })).toBe(true);
    const io = memoryIo();
    expect(createChatRunCheckpointer({ chatId: CHAT, unit: UNIT, io, env: { CHAT_RUN_CHECKPOINT_DISABLED: '1' } })).toBeNull();
    expect(createChatRunCheckpointer({ chatId: CHAT, unit: null, io, env: {} })).toBeNull();
    expect(createChatRunCheckpointer({ chatId: '', unit: UNIT, io, env: {} })).toBeNull();
    expect(createChatRunCheckpointer({ chatId: CHAT, unit: UNIT, io, env: {} })).toBeInstanceOf(ChatRunCheckpointer);
  });

  it('the throttle knobs: defaults, an override, and junk falls back', () => {
    expect(checkpointFirstAfterMs({})).toBe(CHECKPOINT_FIRST_AFTER_MS_DEFAULT);
    expect(checkpointIntervalMs({})).toBe(CHECKPOINT_INTERVAL_MS_DEFAULT);
    expect(checkpointFirstAfterMs({ CHAT_RUN_CHECKPOINT_FIRST_AFTER_MS: '0' })).toBe(0);
    expect(checkpointIntervalMs({ CHAT_RUN_CHECKPOINT_INTERVAL_MS: '5000' })).toBe(5_000);
    expect(checkpointIntervalMs({ CHAT_RUN_CHECKPOINT_INTERVAL_MS: '10' })).toBe(CHECKPOINT_INTERVAL_MS_DEFAULT); // never a write storm
    expect(checkpointIntervalMs({ CHAT_RUN_CHECKPOINT_INTERVAL_MS: 'fast' })).toBe(CHECKPOINT_INTERVAL_MS_DEFAULT);
    expect(RUN_CHECKPOINT_STORE_KIND).toBe('run-checkpoint');
  });

  it('a checkpoint survives the round trip; junk decodes to null', () => {
    const { gz, bytes } = encodeCheckpoint(cp(5));
    expect(bytes).toBeGreaterThan(100);
    expect(decodeCheckpoint(gz)).toEqual(cp(5));
    expect(decodeCheckpoint('not base64 gzip')).toBeNull();
    expect(decodeCheckpoint(encodeCheckpoint({ ...cp(1), messages: [] } as RunCheckpoint).gz)).toBeNull();
    expect(textFingerprint('abc')).toMatch(/^[0-9a-f]{12}$/);
  });
});

describe('saving: nothing for a short turn, then at most one write per interval, the latest wins', () => {
  it('a run that ends inside its first 45 s never writes', async () => {
    const io = memoryIo();
    const { c } = run(io);
    const hook = c.hook(LEAD_LOOP, 'glm-5.3');
    hook(cp(0)); hook(cp(1)); hook(cp(2));
    tick(20_000); await settle();
    expect(io.db.size).toBe(0);
    await c.clear();
    tick(120_000); await settle();
    expect(io.db.size).toBe(0);
  });

  it('the first write lands at 45 s with the LATEST step; later ones are spaced by the interval', async () => {
    const io = memoryIo();
    const { c, events } = run(io);
    const hook = c.hook(LEAD_LOOP, 'glm-5.3');
    hook(cp(0)); tick(10_000); hook(cp(1)); tick(10_000); hook(cp(2));
    tick(25_000); await settle(); // t = 45 s
    const row = io.db.get(`${UNIT}|lead`) as StoredCheckpoint;
    expect(row).toMatchObject({ v: 1, unit: UNIT, loop: 'lead', model: 'glm-5.3', step: 2, phase: 'preModel' });
    expect(decodeCheckpoint(row.gz)!.step).toBe(2);
    // two more steps inside the next interval → still one stored write, then the newest at the interval
    hook(cp(3)); hook(cp(4));
    tick(10_000); await settle();
    expect((io.db.get(`${UNIT}|lead`) as StoredCheckpoint).step).toBe(2);
    tick(20_000); await settle();
    expect((io.db.get(`${UNIT}|lead`) as StoredCheckpoint).step).toBe(4);
    expect(events.filter((e) => e.event === 'saved').map((e) => e.step)).toEqual([2, 4]);
  });

  it('flush writes whatever is pending right away (the shutdown ritual), even inside the first 45 s', async () => {
    const io = memoryIo();
    const { c } = run(io);
    c.hook(LEAD_LOOP, 'glm-5.3')(cp(3));
    c.hook(colleagueLoop('double_checker'), 'deepseek-flash')(cp(7));
    expect(io.db.size).toBe(0);
    const p = flushAllChatRunCheckpoints(); await settle(); await p;
    expect((io.db.get(`${UNIT}|lead`) as StoredCheckpoint).step).toBe(3);
    expect((io.db.get(`${UNIT}|col:double_checker`) as StoredCheckpoint)).toMatchObject({ step: 7, model: 'deepseek-flash' });
  });

  it('a store that fails loses that checkpoint and nothing else — the hook never throws, the next write still lands', async () => {
    const io = memoryIo();
    const { c, events } = run(io);
    const hook = c.hook(LEAD_LOOP, 'glm-5.3');
    io.failPut = true;
    expect(() => hook(cp(1))).not.toThrow();
    tick(45_000); await settle();
    expect(events.some((e) => e.event === 'save_failed')).toBe(true);
    io.failPut = false;
    hook(cp(2));
    tick(30_000); await settle();
    expect((io.db.get(`${UNIT}|lead`) as StoredCheckpoint).step).toBe(2);
  });
});

describe('THE CUT — the next process resumes the lead from its saved step', () => {
  async function cutAt(step: number, db = new Map<string, any>()) {
    const io = memoryIo(db);
    const { c } = run(io);
    c.hook(LEAD_LOOP, 'glm-5.3')(cp(step));
    tick(45_000); await settle();
    return io; // the process is gone: nothing clears the store
  }

  it('same unit, same model → the checkpoint comes back, and the time the run was down is not charged to its deadline', async () => {
    const io = await cutAt(12);
    tick(7 * 60_000); // the run was down for 7 minutes
    const next = run(io);
    const loaded = await next.c.load(LEAD_LOOP, 'glm-5.3');
    expect(loaded).not.toBeNull();
    expect(loaded!.step).toBe(12);
    expect(loaded!.checkpoint.messages).toEqual(cp(12).messages);
    expect(loaded!.checkpoint.deadlineOffsetMs).toBe(7 * 60_000);
    expect(next.events.find((e) => e.event === 'resumed')).toMatchObject({ loop: 'lead', step: 12, ageMs: 7 * 60_000 });
  });

  it.each([
    ['another model answers now', 'kimi-k3', 0, 'other_model'],
    ['older than six hours', 'glm-5.3', CHECKPOINT_MAX_AGE_MS + 60_000, 'too_old'],
  ] as const)('%s → not resumed from (and removed) — the run starts normally', async (_n, model, wait, why) => {
    const io = await cutAt(12);
    tick(wait);
    const next = run(io);
    expect(await next.c.load(LEAD_LOOP, model)).toBeNull();
    expect(next.events.find((e) => e.event === 'refused')).toMatchObject({ why });
    expect(io.db.has(`${UNIT}|lead`)).toBe(false);
  });

  it('an unreadable checkpoint, or none, or a store error → null, never a throw', async () => {
    const io = memoryIo();
    io.db.set(`${UNIT}|lead`, { v: 1, unit: UNIT, loop: 'lead', model: 'glm-5.3', at: new Date(now).toISOString(), step: 3, phase: 'preModel', bytes: 1, gz: 'garbage' });
    expect(await run(io).c.load(LEAD_LOOP, 'glm-5.3')).toBeNull();
    expect(await run(memoryIo()).c.load(LEAD_LOOP, 'glm-5.3')).toBeNull();
    const broken = memoryIo(); (broken as any).get = async () => { throw new Error('store down'); };
    await expect(run(broken).c.load(LEAD_LOOP, 'glm-5.3')).resolves.toBeNull();
  });

  it('another unit never finds it (a new round, another task, another turn)', async () => {
    const io = await cutAt(12);
    const other = new ChatRunCheckpointer({ chatId: CHAT, unit: 't:rc-task-1:r2', io, now: () => now, env: {} });
    expect(await other.load(LEAD_LOOP, 'glm-5.3')).toBeNull();
    expect(io.db.has(`${UNIT}|lead`)).toBe(true); // and it is left alone
  });
});

describe('the end of a run', () => {
  it('a finished run deletes everything of ITS unit and nothing else', async () => {
    const io = memoryIo();
    io.db.set('t:other-task:r1|lead', { keep: true });
    const { c, events } = run(io);
    c.hook(LEAD_LOOP, 'glm-5.3')(cp(4));
    tick(45_000); await settle();
    await c.councilBegin([{ seat: 'triple_checker', model: 'kimi-k3' }]); // the dispatch starts, then the seat works
    c.hook(colleagueLoop('triple_checker'), 'kimi-k3')(cp(2));
    tick(30_000); await settle();
    expect([...io.db.keys()].filter((k) => k.startsWith(`${UNIT}|`)).sort()).toEqual([`${UNIT}|col:triple_checker`, `${UNIT}|council`, `${UNIT}|lead`]);
    await c.clear();
    expect([...io.db.keys()]).toEqual(['t:other-task:r1|lead']);
    expect(events.some((e) => e.event === 'cleared')).toBe(true);
    expect(__liveCheckpointersForTests()).toBe(0);
    // a straggler that reports a checkpoint after the end writes nothing
    c.hook(LEAD_LOOP, 'glm-5.3')(cp(9));
    tick(120_000); await settle();
    expect([...io.db.keys()]).toEqual(['t:other-task:r1|lead']);
  });

  it('a PAUSED round (a newer message came in) keeps its checkpoint — written out, not deleted — and the re-queued round resumes from it', async () => {
    const io = memoryIo();
    const { c } = run(io);
    c.hook(LEAD_LOOP, 'glm-5.3')(cp(6));
    await c.detach();
    expect((io.db.get(`${UNIT}|lead`) as StoredCheckpoint).step).toBe(6);
    expect(__liveCheckpointersForTests()).toBe(0);
    tick(60_000);
    const loaded = await run(io).c.load(LEAD_LOOP, 'glm-5.3');
    expect(loaded!.step).toBe(6);
  });

  it('once the process is going down nothing is deleted: a run that ends in its last seconds may already be re-queued', async () => {
    const io = memoryIo();
    const { c } = run(io);
    c.hook(LEAD_LOOP, 'glm-5.3')(cp(8));
    const p = flushAllChatRunCheckpoints(); await settle(); await p;
    await c.clear();
    expect((io.db.get(`${UNIT}|lead`) as StoredCheckpoint).step).toBe(8);
  });

  it('once the process is going down nothing NEWER is saved either: what the flush wrote is the state the next process resumes', async () => {
    const io = memoryIo();
    const { c } = run(io);
    const hook = c.hook(LEAD_LOOP, 'glm-5.3');
    hook(cp(8));
    const p = flushAllChatRunCheckpoints(); await settle(); await p;
    hook(cp(9)); // the run is still going in the process's last seconds
    tick(120_000); await settle();
    expect((io.db.get(`${UNIT}|lead`) as StoredCheckpoint).step).toBe(8);
  });

  it('a run that THREW has its checkpoints deleted by chat id (a failed run is not resumed)', async () => {
    const io = memoryIo();
    const { c } = run(io);
    c.hook(LEAD_LOOP, 'glm-5.3')(cp(2));
    tick(45_000); await settle();
    expect(io.db.size).toBe(1);
    await clearLiveChatRunCheckpoints('some-other-chat');
    expect(io.db.size).toBe(1);
    await clearLiveChatRunCheckpoints(CHAT);
    expect(io.db.size).toBe(0);
  });
});

describe('THE RESEARCH COUNCIL — nobody researches the same leg twice', () => {
  const SEATS = [{ seat: 'double_checker', model: 'deepseek-flash' }, { seat: 'triple_checker', model: 'kimi-k3' }];
  const council = (io: ReturnType<typeof memoryIo>) => io.db.get(`${UNIT}|council`) as CouncilRecord | undefined;

  /** Process 1: the lead reaches step `leadStep`, dispatches both seats, and they work for a while. */
  async function dispatching(leadStep: number) {
    const io = memoryIo();
    const { c } = run(io);
    const lead = c.hook(LEAD_LOOP, 'glm-5.3');
    lead(cp(leadStep));                                   // step top
    lead(cp(leadStep, { phase: 'dispatch' }));            // right before dispatch_colleagues runs
    tick(45_000); await settle();
    const kept = await c.councilBegin(SEATS);
    expect(kept).toEqual({ double_checker: {}, triple_checker: {} }); // a fresh run: everyone starts normally
    const dc = c.hook(colleagueLoop('double_checker'), 'deepseek-flash');
    const tc = c.hook(colleagueLoop('triple_checker'), 'kimi-k3');
    return { io, c, lead, dc, tc };
  }

  it('a fresh dispatch records which seats are out, stamped with the lead\'s step', async () => {
    const { io } = await dispatching(5);
    expect(council(io)).toMatchObject({ v: 1, leadStep: 5, completed: false, seats: { double_checker: { status: 'running' }, triple_checker: { status: 'running' } } });
  });

  it('CUT WHILE BOTH ARE WORKING: each seat resumes from its own saved step (not from its mission)', async () => {
    const { io, dc, tc } = await dispatching(5);
    dc(cp(14)); tc(cp(9));
    tick(45_000); await settle();
    // ── the process is replaced ──
    tick(3 * 60_000);
    const next = run(io);
    expect((await next.c.load(LEAD_LOOP, 'glm-5.3'))!.step).toBe(5);
    const kept = await next.c.councilBegin(SEATS); // the resumed lead dispatches again
    expect(kept.double_checker.report).toBeUndefined();
    expect(kept.double_checker.resume!.step).toBe(14);
    expect(kept.triple_checker.resume!.step).toBe(9);
    expect(next.events.filter((e) => e.event === 'seat_resumed').map((e) => e.loop).sort()).toEqual(['col:double_checker', 'col:triple_checker']);
  });

  it('CUT AFTER ONE SEAT REPORTED: that seat hands its report back at once; only the other one works on', async () => {
    const { io, c, dc, tc } = await dispatching(5);
    dc(cp(20)); tc(cp(9));
    tick(45_000); await settle();
    await c.councilSeatDone('double_checker', 'REPORT A: timelines audited, 14 sources.');
    expect(io.db.has(`${UNIT}|col:double_checker`)).toBe(false); // its loop is no longer needed
    tick(60_000);
    const next = run(io);
    await next.c.load(LEAD_LOOP, 'glm-5.3');
    const kept = await next.c.councilBegin(SEATS);
    expect(kept.double_checker).toEqual({ report: 'REPORT A: timelines audited, 14 sources.' });
    expect(kept.triple_checker.resume!.step).toBe(9);
    expect(next.events.some((e) => e.event === 'seat_reused' && e.loop === 'col:double_checker')).toBe(true);
  });

  it('CUT RIGHT AFTER THE DISPATCH RETURNED (the lead had not saved its result yet): both reports are handed back, nothing runs', async () => {
    const { io, c } = await dispatching(5);
    await c.councilSeatDone('double_checker', 'REPORT A');
    await c.councilSeatDone('triple_checker', 'REPORT B');
    await c.councilClose();
    expect(council(io)).toMatchObject({ completed: true });
    // ── cut here: the lead's stored checkpoint is still step 5 (before the dispatch) ──
    const next = run(io);
    expect((await next.c.load(LEAD_LOOP, 'glm-5.3'))!.step).toBe(5);
    expect(await next.c.councilBegin(SEATS)).toEqual({ double_checker: { report: 'REPORT A' }, triple_checker: { report: 'REPORT B' } });
  });

  it('once the lead has saved the dispatch result, the record is gone — written AT ONCE, not after the interval', async () => {
    const { io, c, lead } = await dispatching(5);
    await c.councilSeatDone('double_checker', 'REPORT A');
    await c.councilSeatDone('triple_checker', 'REPORT B');
    await c.councilClose();
    lead(cp(6)); // the lead's next step top: its transcript now holds both reports
    await settle(); // no timer advance — the write is forced
    expect((io.db.get(`${UNIT}|lead`) as StoredCheckpoint).step).toBe(6);
    expect(council(io)).toBeUndefined();
    // a cut now resumes the lead at step 6; a SECOND dispatch it issues starts everyone fresh
    const next = run(io);
    expect((await next.c.load(LEAD_LOOP, 'glm-5.3'))!.step).toBe(6);
    expect(await next.c.councilBegin(SEATS)).toEqual({ double_checker: {}, triple_checker: {} });
  });

  it('a STALE record of an earlier dispatch (its delete was lost) is never mistaken for the one in flight', async () => {
    const { io, c, lead } = await dispatching(5);
    await c.councilSeatDone('double_checker', 'OLD REPORT A');
    await c.councilClose();
    // the lead moves on and saves step 8, but the record's delete fails
    const realDel = io.del; (io as any).del = async (k: string) => { if (k.endsWith('|council')) throw new Error('store down'); return realDel(k); };
    lead(cp(8)); await settle();
    (io as any).del = realDel;
    expect(council(io)).toMatchObject({ leadStep: 5, completed: true });
    const next = run(io);
    expect((await next.c.load(LEAD_LOOP, 'glm-5.3'))!.step).toBe(8);
    // the record was issued at step 5 — before the step the lead resumed at — so it describes work already in the transcript
    expect(await next.c.councilBegin(SEATS)).toEqual({ double_checker: {}, triple_checker: {} });
    expect(council(io)).toMatchObject({ leadStep: 8, completed: false });
  });

  it('a second dispatch in the SAME process never reuses the first one\'s reports', async () => {
    const { io, c } = await dispatching(5);
    await c.councilSeatDone('double_checker', 'REPORT A');
    await c.councilClose();
    expect(await c.councilBegin(SEATS)).toEqual({ double_checker: {}, triple_checker: {} });
    expect(council(io)).toMatchObject({ completed: false, seats: { double_checker: { status: 'running' } } });
  });

  it('a run that did NOT resume its lead ignores any stored record (it starts the research from the question)', async () => {
    const { io } = await dispatching(5);
    const fresh = run(io); // no lead load
    expect(await fresh.c.councilBegin(SEATS)).toEqual({ double_checker: {}, triple_checker: {} });
  });

  // 2026-11-25 — seen in the production pause test: the resumed lead worded its dispatch again (another opening
  // sentence). A resumed seat's saved work answers the brief it HAD.
  it('a seat that RESUMES keeps the mission it was given; a seat that starts over takes the new wording', async () => {
    const io = memoryIo();
    const first = run(io);
    const lead = first.c.hook(LEAD_LOOP, 'glm-5.3');
    lead(cp(5)); lead(cp(5, { phase: 'dispatch' }));
    tick(45_000); await settle();
    await first.c.councilBegin([
      { seat: 'double_checker', model: 'deepseek-flash', mission: 'Establish the dated primary-source timeline.' },
      { seat: 'triple_checker', model: 'kimi-k3', mission: 'Check every technical claim against independent tests.' },
    ]);
    expect((io.db.get(`${UNIT}|council`) as CouncilRecord).seats.double_checker).toMatchObject({ status: 'running', mission: 'Establish the dated primary-source timeline.' });
    first.c.hook(colleagueLoop('double_checker'), 'deepseek-flash')(cp(14)); // the Double Checker had worked; the Triple Checker had saved nothing
    tick(45_000); await settle();

    const next = run(io);
    await next.c.load(LEAD_LOOP, 'glm-5.3');
    const kept = await next.c.councilBegin([
      { seat: 'double_checker', model: 'deepseek-flash', mission: 'Company-by-company audit of the announced dates.' },
      { seat: 'triple_checker', model: 'kimi-k3', mission: 'Stress-test the technical claims.' },
    ]);
    expect(kept.double_checker.resume!.step).toBe(14);
    expect(kept.double_checker.mission).toBe('Establish the dated primary-source timeline.');
    expect(kept.triple_checker.resume).toBeNull();
    expect(kept.triple_checker.mission).toBeUndefined();
    // …and the record says what each seat is now working to (a second cut finds the same)
    const rec = io.db.get(`${UNIT}|council`) as CouncilRecord;
    expect(rec.seats.double_checker.mission).toBe('Establish the dated primary-source timeline.');
    expect(rec.seats.triple_checker.mission).toBe('Stress-test the technical claims.');
  });

  it('a seat whose model changed starts fresh; a seat that was not in the cut dispatch starts fresh', async () => {
    const { io, dc } = await dispatching(5);
    dc(cp(14));
    tick(45_000); await settle();
    const next = run(io);
    await next.c.load(LEAD_LOOP, 'glm-5.3');
    const kept = await next.c.councilBegin([{ seat: 'double_checker', model: 'qwen3.6-27b' }, { seat: 'triple_checker', model: 'kimi-k3' }]);
    expect(kept.double_checker.resume).toBeNull();
    expect(next.events.find((e) => e.event === 'refused')).toMatchObject({ loop: 'col:double_checker', why: 'other_model' });
    expect(kept.triple_checker.resume).toBeNull(); // it had saved nothing yet
  });

  it('a seat that had moved to its configured BACKUP model resumes on the backup; any other model is still refused', async () => {
    const seatRow = (step: number, model: string) => { const { gz, bytes } = encodeCheckpoint(cp(step)); return { v: 1, unit: UNIT, loop: 'col:double_checker', model, at: new Date(now).toISOString(), step, phase: 'preModel', bytes, gz }; };
    const { io } = await dispatching(5);
    const first = run(io);
    await first.c.load(LEAD_LOOP, 'glm-5.3');
    // the double checker's saved loop was written by its backup model
    io.db.set(`${UNIT}|col:double_checker`, seatRow(11, 'qwen3.6-27b'));
    const kept = await first.c.councilBegin([{ seat: 'double_checker', model: 'deepseek-flash', fallback: 'qwen3.6-27b' }, { seat: 'triple_checker', model: 'kimi-k3' }]);
    expect(kept.double_checker.resume).toMatchObject({ step: 11, model: 'qwen3.6-27b' });
    // …but a model that is neither the seat's nor its backup is refused as before
    const { io: io2 } = await dispatching(5);
    const second = run(io2);
    await second.c.load(LEAD_LOOP, 'glm-5.3');
    io2.db.set(`${UNIT}|col:double_checker`, seatRow(11, 'some-other-model'));
    const kept2 = await second.c.councilBegin([{ seat: 'double_checker', model: 'deepseek-flash', fallback: 'qwen3.6-27b' }, { seat: 'triple_checker', model: 'kimi-k3' }]);
    expect(kept2.double_checker.resume).toBeNull();
    expect(second.events.find((e) => e.event === 'refused')).toMatchObject({ loop: 'col:double_checker', why: 'other_model' });
  });

  it('the store being down never blocks a dispatch: every seat starts normally', async () => {
    const io = memoryIo(); (io as any).put = async () => { throw new Error('store down'); };
    const { c } = run(io);
    await expect(c.councilBegin(SEATS)).resolves.toEqual({ double_checker: {}, triple_checker: {} });
    await expect(c.councilSeatDone('double_checker', 'x')).resolves.toBeUndefined();
    await expect(c.councilClose()).resolves.toBeUndefined();
  });
});

describe('what a resumed loop is told', () => {
  it('the lead: where it is, what not to redo, and to finish — never a question, never an id or a date', () => {
    const n = chatResumeNotice({ who: 'lead' });
    expect(n.startsWith('[HARNESS NOTICE — not typed by the user]')).toBe(true);
    expect(n).toContain('resuming from its saved state');
    expect(n).toContain('do not redo them');
    expect(n).toContain('Continue from where you stopped and finish the work');
    expect(n).not.toMatch(/\?|20\d\d-\d\d-\d\d|ticket|deploy run/i);
  });

  it('a colleague is told to finish with its report', () => {
    expect(chatResumeNotice({ who: 'colleague' })).toContain('Continue your mission from where you stopped and finish with your written report.');
  });

  it('an attempt that takes over a FAILED attempt is not told the process restarted (nothing did)', () => {
    const n = chatResumeNotice({ who: 'colleague', cause: 'attempt_failed' });
    expect(n.startsWith('[HARNESS NOTICE — not typed by the user]')).toBe(true);
    expect(n).toContain('The previous attempt at this work stopped partway through on a technical failure');
    expect(n).toContain('do not redo them');
    expect(n).toContain('Tool results above are from that attempt.');
    expect(n).not.toMatch(/restart/i);
    expect(n).toContain('Continue your mission from where you stopped and finish with your written report.');
    expect(n).not.toMatch(/\?|20\d\d-\d\d-\d\d|ticket|deploy run|model/i);
  });

  it('calls that already executed are named as never-repeat; messages typed while it was paused govern', () => {
    const n = chatResumeNotice({
      who: 'lead',
      alreadyExecuted: ['send_chat_message → sent'],
      newMessages: [{ role: 'user', content: 'actually skip the Annex,   only compare two' }, { role: 'assistant', content: 'Understood.' }],
    });
    expect(n).toContain('ALREADY EXECUTED before the restart');
    expect(n).toContain('send_chat_message → sent');
    expect(n).toContain('the user\'s newest message governs');
    expect(n).toContain('User: actually skip the Annex, only compare two');
    expect(n).toContain('Reply: Understood.');
    expect(chatResumeNotice({ who: 'lead' })).not.toContain('NEW IN THIS CHAT');
  });
});

// 2026-11-25 — production: a PAUSED research run wrote its stopped seats down as done and dropped the record.
describe('a stopped loop is never written down as a report, and a run that let go writes nothing more', () => {
  it('"(Stopped.)" and an empty text are not reports', async () => {
    const io = memoryIo();
    const { c } = run(io);
    c.hook(LEAD_LOOP, 'glm-5.3')(cp(2));
    await c.councilBegin([{ seat: 'double_checker', model: 'deepseek-flash' }]);
    await c.councilSeatDone('double_checker', '(Stopped.)');
    await c.councilSeatDone('double_checker', '   ');
    expect((io.db.get(`${UNIT}|council`) as any).seats.double_checker.status).toBe('running');
    await c.councilSeatDone('double_checker', 'A real report with findings.');
    expect((io.db.get(`${UNIT}|council`) as any).seats.double_checker).toMatchObject({ status: 'done', report: 'A real report with findings.' });
  });
  it('after detach (a paused run) a late seat report and a late close change nothing', async () => {
    const io = memoryIo();
    const { c } = run(io);
    c.hook(LEAD_LOOP, 'glm-5.3')(cp(2));
    await c.councilBegin([{ seat: 'double_checker', model: 'deepseek-flash' }]);
    await c.detach();
    await c.councilSeatDone('double_checker', 'A report that arrives after the run let go.');
    await c.councilClose();
    expect(io.db.get(`${UNIT}|council`)).toMatchObject({ completed: false, seats: { double_checker: { status: 'running' } } });
  });
});

// 2026-11-25 — production: a resumed colleague spawned three clones on top of the two it had used before the cut.
describe('what a resumed loop had already used is read from its saved transcript', () => {
  const call = (id: string, name: string, result?: string) => [
    { role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name, arguments: '{}' } }] },
    ...(result === undefined ? [] : [{ role: 'tool', tool_call_id: id, content: result }]),
  ];
  const CLONE_REFUSALS = ['Clone limit reached', 'Not enough time left in your deadline for a clone'];
  const DISPATCH_REFUSALS = ['Dispatch limit reached', 'No valid tasks'];
  const real = (t: string) => t.trim().length > 20 && !/^\(.*(failed|stopped responding).*\)$/i.test(t.trim());

  it('a call counts only when its result is in the transcript', () => {
    const msgs = [...call('a', 'spawn_self', 'report 1'), ...call('b', 'search_engine', 'hits'), ...call('c', 'spawn_self')];
    expect(completedToolCalls(msgs, 'spawn_self')).toEqual([{ id: 'a', result: 'report 1' }]);
    expect(completedToolCalls(msgs, 'search_engine')).toHaveLength(1);
    expect(completedToolCalls(null, 'spawn_self')).toEqual([]);
    expect(completedToolCalls([{ role: 'assistant' }, 'junk', { role: 'tool' }], 'spawn_self')).toEqual([]);
  });
  it('several calls in one turn, and a non-string result, are read', () => {
    const msgs = [
      { role: 'assistant', content: '', tool_calls: [{ id: 'a', function: { name: 'spawn_self' } }, { id: 'b', function: { name: 'spawn_self' } }] },
      { role: 'tool', tool_call_id: 'a', content: 'one' }, { role: 'tool', tool_call_id: 'b', content: [{ type: 'text', text: 'two' }] },
    ];
    expect(completedToolCalls(msgs, 'spawn_self').map((c) => c.id)).toEqual(['a', 'b']);
  });
  it('clones: completed spawns count, refusals and the call in flight do not', () => {
    const msgs = [...call('a', 'spawn_self', 'report 1'), ...call('b', 'spawn_self', 'Clone limit reached (3).'), ...call('c', 'spawn_self', '  Not enough time left in your deadline for a clone — cover it yourself.'), ...call('d', 'spawn_self', 'report 2'), ...call('e', 'spawn_self')];
    expect(priorCloneCount(msgs, CLONE_REFUSALS)).toBe(2);
    expect(priorCloneCount([], CLONE_REFUSALS)).toBe(0);
  });
  it('dispatch rounds: a round that came back counts with its real reports; a refused call is not a round', () => {
    const long = 'the timelines were audited against primary sources and three slipped. ';
    const msgs = [
      ...call('a', 'dispatch_colleagues', `=== REPORT: Double Checker ===\n${long}\n\n=== REPORT: Triple Checker ===\n(Triple Checker stopped responding after 10 min)`),
      ...call('b', 'dispatch_colleagues', 'No valid tasks (model must be double_checker or triple_checker) — no dispatch round was used.'),
      ...call('c', 'dispatch_colleagues', `=== REPORT: Triple Checker ===\n${long}`),
      ...call('d', 'dispatch_colleagues', 'Dispatch limit reached (4 rounds) — synthesize with what the council has gathered.'),
      ...call('e', 'dispatch_colleagues'),
    ];
    expect(priorDispatches(msgs, DISPATCH_REFUSALS, real)).toEqual({ rounds: 2, realReports: 2 });
  });
  it('a round whose reports can no longer be read counts ONE real report (never "the council returned nothing")', () => {
    const msgs = call('a', 'dispatch_colleagues', '[tool result cleared — 23,880 chars; restore with …]');
    expect(priorDispatches(msgs, DISPATCH_REFUSALS, real)).toEqual({ rounds: 1, realReports: 1 });
  });
  it('a round where nobody reported stays zero real reports', () => {
    const msgs = call('a', 'dispatch_colleagues', '=== REPORT: Double Checker ===\n(Double Checker stopped responding after 10 min)');
    expect(priorDispatches(msgs, DISPATCH_REFUSALS, real)).toEqual({ rounds: 1, realReports: 0 });
  });
});

// 2026-11-25 — production: a colleague's model failed 21 minutes into its mission and its backup started over.
describe('what an attempt that failed hands the next one', () => {
  const worked = [{ role: 'system', content: 's' }, { role: 'user', content: 'the mission' }, { role: 'assistant', content: '', tool_calls: [{ id: 'a', type: 'function', function: { name: 'search_engine', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 'a', content: 'hits' }];

  it('the saved state with the failure counters cleared and the clock restarted — everything else as it was', () => {
    const failed = cp(6, { messages: worked, modelErrored: true, modelErrorRecoveries: 3, transientRecoveries: 5, repetitionRetries: 2, leakRetries: 1, compactionCount: 2, runStartedAt: now - 21 * 60_000, deadlineOffsetMs: 40_000, stepBudget: 30 } as Partial<RunCheckpoint>);
    const out = carryOverCheckpoint(failed, 'seat-model', worked, now)!;
    expect(out.model).toBe('seat-model');
    expect(out.step).toBe(6);
    expect(out.checkpoint).toMatchObject({ modelErrored: false, modelErrorRecoveries: 0, transientRecoveries: 0, repetitionRetries: 0, leakRetries: 0 });
    expect(out.checkpoint).toMatchObject({ step: 6, stepBudget: 30, compactionCount: 2, messages: worked });
    // the next attempt's clock starts now: the 21 minutes are not counted against what its caller gives it
    expect(now - out.checkpoint.runStartedAt - out.checkpoint.deadlineOffsetMs).toBe(0);
    // the failed attempt's own object is untouched
    expect(failed.modelErrored).toBe(true);
    expect(failed.deadlineOffsetMs).toBe(40_000);
  });

  it('nothing to hand on: no state, no completed tool round, or a call that was still in flight at step 0', () => {
    expect(carryOverCheckpoint(null, 'm', [])).toBeNull();
    expect(carryOverCheckpoint(undefined, 'm', worked)).toBeNull();
    const fresh = [{ role: 'system', content: 's' }, { role: 'user', content: 'the mission' }];
    expect(carryOverCheckpoint(cp(0, { messages: fresh }), 'm', fresh, now)).toBeNull();
    // a dispatch-phase state whose only call had no result: the caller's rewind leaves no tool result
    expect(carryOverCheckpoint(cp(0, { messages: worked.slice(0, 3), phase: 'dispatch' }), 'm', fresh, now)).toBeNull();
    expect(carryOverCheckpoint(cp(2, { messages: worked }), 'm', 'not a transcript', now)).toBeNull();
    expect(carryOverCheckpoint({ ...cp(2, { messages: worked }), version: 2 } as any, 'm', worked, now)).toBeNull();
  });

  it('a state with no usable start time still hands on (the clock simply starts at zero)', () => {
    const out = carryOverCheckpoint(cp(3, { messages: worked, runStartedAt: undefined as any }), 'm', worked, now)!;
    expect(out.checkpoint.deadlineOffsetMs).toBe(0);
  });
});

// 2026-11-25 — a colleague spends most of its time waiting on its clones (production: 39 of 40 minutes), and a clone
// in flight at a cut was redone from the top: the parent's saved state is rewound to before the spawn.
describe('A COLLEAGUE\'S CLONES — a spawn issued again at the same place finds the clone that was there', () => {
  const SEAT = 'triple_checker';
  const TASK = 'Build the Toyota and Idemitsu timeline: every announced date for sulfide solid-state cells, with the primary source for each.';
  const AGAIN = 'Build the timeline for Toyota and Idemitsu — each announced date for their sulfide solid-state cells, with a primary source per date.';
  const OTHER = 'Summarise the regulatory approvals needed in the European Union for lithium metal anodes in passenger vehicles.';
  const rec = (io: ReturnType<typeof memoryIo>, step: number, ord: number) => io.db.get(`${UNIT}|clone:${SEAT}:s${step}:${ord}`);
  const loopRow = (io: ReturnType<typeof memoryIo>, step: number, ord: number) => io.db.get(`${UNIT}|${cloneLoop(SEAT, step, ord)}`);

  it('two wordings of one brief overlap far above the guard; another leg of the mission does not reach it', () => {
    expect(subtaskOverlap(TASK, AGAIN)).toBeGreaterThan(0.5);
    expect(subtaskOverlap(TASK, OTHER)).toBeLessThan(CLONE_SUBTASK_MIN_OVERLAP);
    expect(subtaskOverlap('', TASK)).toBe(0);
    expect(subtaskOverlap(TASK, TASK)).toBe(1);
  });

  it('a new clone: nothing is found, a record of it is written, and its loop is saved under the place it was spawned at', async () => {
    const io = memoryIo();
    const { c } = run(io);
    expect(await c.cloneBegin(SEAT, 6, 1, TASK, 'kimi-k3')).toEqual({});
    expect(rec(io, 6, 1)).toMatchObject({ v: 1, subtask: TASK, status: 'running' });
    c.hook(cloneLoop(SEAT, 6, 1), 'kimi-k3')(cp(4));
    tick(45_000); await settle();
    expect(loopRow(io, 6, 1)).toMatchObject({ loop: 'col:triple_checker:s6:1', model: 'kimi-k3', step: 4 });
  });

  it('CUT WITH THE CLONE MID-WORK: the spawn issued again at the same place resumes the clone\'s own loop — and keeps the sub-task it was given', async () => {
    const io = memoryIo();
    const first = run(io);
    await first.c.cloneBegin(SEAT, 6, 1, TASK, 'kimi-k3');
    first.c.hook(cloneLoop(SEAT, 6, 1), 'kimi-k3')(cp(9));
    tick(45_000); await settle();
    // ── the process is replaced; the parent resumes from before the spawn and issues it again, in other words ──
    tick(4 * 60_000);
    const next = run(io);
    const left = await next.c.cloneBegin(SEAT, 6, 1, AGAIN, 'kimi-k3');
    expect(left.resume!.step).toBe(9);
    expect(left.subtask).toBe(TASK);
    expect(left.overlap).toBeGreaterThan(0.5);
    expect(left.report).toBeUndefined();
    // the four minutes the run was down are not counted against the clone's own time
    expect(left.resume!.checkpoint.deadlineOffsetMs).toBeGreaterThanOrEqual(4 * 60_000);
    expect(next.events.some((e) => e.event === 'clone_resumed' && e.loop === 'col:triple_checker:s6:1' && e.step === 9)).toBe(true);
  });

  it('CUT AFTER THE CLONE REPORTED (its parent had not saved the result yet): the report is handed back, nothing runs', async () => {
    const io = memoryIo();
    const first = run(io);
    await first.c.cloneBegin(SEAT, 6, 1, TASK, 'kimi-k3');
    first.c.hook(cloneLoop(SEAT, 6, 1), 'kimi-k3')(cp(9));
    tick(45_000); await settle();
    await first.c.cloneDone(SEAT, 6, 1, TASK, 'CLONE REPORT: nine dated announcements, each with its source.');
    expect(loopRow(io, 6, 1)).toBeUndefined(); // its loop is no longer needed
    expect(rec(io, 6, 1)).toMatchObject({ status: 'done', subtask: TASK });
    const next = run(io);
    const left = await next.c.cloneBegin(SEAT, 6, 1, AGAIN, 'kimi-k3');
    expect(left.report).toBe('CLONE REPORT: nine dated announcements, each with its source.');
    expect(left.resume).toBeUndefined();
    expect(next.events.some((e) => e.event === 'clone_reused')).toBe(true);
  });

  it('the same place but ANOTHER sub-task entirely: nothing is reused — the new clone starts clean and the old loop is gone', async () => {
    const io = memoryIo();
    const first = run(io);
    await first.c.cloneBegin(SEAT, 6, 1, TASK, 'kimi-k3');
    first.c.hook(cloneLoop(SEAT, 6, 1), 'kimi-k3')(cp(9));
    tick(45_000); await settle();
    const next = run(io);
    expect(await next.c.cloneBegin(SEAT, 6, 1, OTHER, 'kimi-k3')).toEqual({});
    expect(loopRow(io, 6, 1)).toBeUndefined();
    expect(rec(io, 6, 1)).toMatchObject({ subtask: OTHER, status: 'running' });
    expect(next.events.some((e) => e.event === 'clone_other_subtask')).toBe(true);
  });

  it('another place (a later step, or the second spawn of the step) is another clone', async () => {
    const io = memoryIo();
    const first = run(io);
    await first.c.cloneBegin(SEAT, 6, 1, TASK, 'kimi-k3');
    first.c.hook(cloneLoop(SEAT, 6, 1), 'kimi-k3')(cp(9));
    tick(45_000); await settle();
    const next = run(io);
    expect(await next.c.cloneBegin(SEAT, 7, 1, TASK, 'kimi-k3')).toEqual({});
    expect(await next.c.cloneBegin(SEAT, 6, 2, TASK, 'kimi-k3')).toEqual({});
    expect(await next.c.cloneBegin('double_checker', 6, 1, TASK, 'kimi-k3')).toEqual({});
  });

  // 2026-11-25 — the production pause test: one resumed colleague issued its spawn again at the same step (its clone
  // resumed); the other ran a lookup first and issued it a step later — and its clone, ten minutes in, started over.
  describe('the regenerated turn is not a replay: a resumed parent\'s clone is found at ANOTHER place by what it was asked', () => {
    const left = async (step = 6) => {
      const io = memoryIo();
      const first = run(io);
      await first.c.cloneBegin(SEAT, step, 1, TASK, 'kimi-k3');
      first.c.hook(cloneLoop(SEAT, step, 1), 'kimi-k3')(cp(9));
      tick(45_000); await settle();
      return io;
    };

    it('MID-WORK, one step later: the clone resumes, keeps its sub-task, and MOVES to the new place (record and saved loop)', async () => {
      const io = await left(6);
      const next = run(io);
      const out = await next.c.cloneBegin(SEAT, 7, 1, AGAIN, 'kimi-k3', [], 6);
      expect(out.resume!.step).toBe(9);
      expect(out.subtask).toBe(TASK);
      expect(rec(io, 6, 1)).toBeUndefined();
      expect(loopRow(io, 6, 1)).toBeUndefined();
      expect(rec(io, 7, 1)).toMatchObject({ status: 'running', subtask: TASK });
      expect(loopRow(io, 7, 1)).toMatchObject({ loop: 'col:triple_checker:s7:1', step: 9 }); // a cut right now still finds it
      expect(next.events.find((e) => e.event === 'clone_resumed')).toMatchObject({ loop: 'col:triple_checker:s7:1', why: 'from col:triple_checker:s6:1' });
      // …and it is found there by the next process, at the same place this time
      const third = run(io);
      expect((await third.c.cloneBegin(SEAT, 7, 1, AGAIN, 'kimi-k3', [], 6)).resume!.step).toBe(9);
    });

    it('ALREADY REPORTED, at another place: the report is handed back and the record moves', async () => {
      const io = await left(6);
      const first = run(io);
      await first.c.cloneDone(SEAT, 6, 1, TASK, 'CLONE REPORT: nine dated announcements.');
      const next = run(io);
      const out = await next.c.cloneBegin(SEAT, 8, 2, AGAIN, 'kimi-k3', [], 6);
      expect(out.report).toBe('CLONE REPORT: nine dated announcements.');
      expect(rec(io, 6, 1)).toBeUndefined();
      expect(rec(io, 8, 2)).toMatchObject({ status: 'done', subtask: TASK });
    });

    it('only for a parent that RESUMED: without the step it resumed at, nothing elsewhere is looked for', async () => {
      const io = await left(6);
      const next = run(io);
      expect(await next.c.cloneBegin(SEAT, 7, 1, AGAIN, 'kimi-k3')).toEqual({});
      expect(rec(io, 6, 1)).toMatchObject({ status: 'running' }); // untouched
    });

    it('a clone spawned BEFORE the step the parent resumed at is never a candidate (its report is in the parent\'s saved transcript)', async () => {
      const io = await left(4);
      const next = run(io);
      expect(await next.c.cloneBegin(SEAT, 7, 1, AGAIN, 'kimi-k3', [], 6)).toEqual({});
    });

    it('a clone THIS run began is never offered to another spawn of this run (two legs of one mission share words)', async () => {
      const io = memoryIo();
      const { c } = run(io);
      await c.cloneBegin(SEAT, 6, 1, TASK, 'kimi-k3', [], 6);
      c.hook(cloneLoop(SEAT, 6, 1), 'kimi-k3')(cp(9));
      tick(45_000); await settle();
      expect(await c.cloneBegin(SEAT, 6, 2, AGAIN, 'kimi-k3', [], 6)).toEqual({});
      await c.cloneDone(SEAT, 6, 1, TASK, 'CLONE REPORT.');
      expect(await c.cloneBegin(SEAT, 7, 1, AGAIN, 'kimi-k3', [], 6)).toEqual({});
    });

    it('elsewhere the wording IS the identity: a brief that only shares the mission\'s vocabulary is not taken', async () => {
      const io = await left(6);
      const next = run(io);
      const sibling = 'Build the Nissan and Honda timeline: the dates each announced for oxide cells, and which analyst reports doubt them.';
      const o = subtaskOverlap(TASK, sibling);
      expect(o).toBeGreaterThanOrEqual(CLONE_SUBTASK_MIN_OVERLAP * 0.5);
      expect(o).toBeLessThan(CLONE_SUBTASK_ELSEWHERE_MIN_OVERLAP);
      expect(await next.c.cloneBegin(SEAT, 7, 1, sibling, 'kimi-k3', [], 6)).toEqual({});
      expect(rec(io, 6, 1)).toMatchObject({ status: 'running', subtask: TASK }); // still there for the spawn that does ask for it
      expect((await next.c.cloneBegin(SEAT, 8, 1, AGAIN, 'kimi-k3', [], 6)).resume!.step).toBe(9);
    });

    it('the same place still wins over another place', async () => {
      const io = await left(6);
      const first = run(io);
      await first.c.cloneBegin(SEAT, 7, 1, AGAIN, 'kimi-k3');
      first.c.hook(cloneLoop(SEAT, 7, 1), 'kimi-k3')(cp(3));
      tick(45_000); await settle();
      const next = run(io);
      const out = await next.c.cloneBegin(SEAT, 7, 1, TASK, 'kimi-k3', [], 6);
      expect(out.resume!.step).toBe(3);
      expect(rec(io, 6, 1)).toMatchObject({ status: 'running' });
    });
  });

  it('a clone saved by ANOTHER model is not resumed — unless that model is the seat\'s configured backup', async () => {
    const io = memoryIo();
    const first = run(io);
    await first.c.cloneBegin(SEAT, 6, 1, TASK, 'kimi-k3');
    first.c.hook(cloneLoop(SEAT, 6, 1), 'backup-model')(cp(9)); // the clone had moved to the seat's backup
    tick(45_000); await settle();
    const a = run(memoryIo(new Map(io.db)));
    expect(await a.c.cloneBegin(SEAT, 6, 1, TASK, 'kimi-k3')).toEqual({});
    expect(a.events.some((e) => e.event === 'refused' && e.why === 'other_model')).toBe(true);
    const b = run(memoryIo(new Map(io.db)));
    const left = await b.c.cloneBegin(SEAT, 6, 1, TASK, 'kimi-k3', ['backup-model']);
    expect(left.resume!.model).toBe('backup-model');
  });

  it('a stopped or empty clone is never written down as done', async () => {
    const io = memoryIo();
    const { c } = run(io);
    await c.cloneBegin(SEAT, 6, 1, TASK, 'kimi-k3');
    await c.cloneDone(SEAT, 6, 1, TASK, '(Stopped.)');
    await c.cloneDone(SEAT, 6, 1, TASK, '   ');
    expect(rec(io, 6, 1)).toMatchObject({ status: 'running' });
  });

  it('a seat that starts its mission from the top finds nothing its earlier clones left; another seat\'s clones are untouched', async () => {
    const io = memoryIo();
    const { c } = run(io);
    await c.cloneBegin(SEAT, 6, 1, TASK, 'kimi-k3');
    c.hook(cloneLoop(SEAT, 6, 1), 'kimi-k3')(cp(9));
    await c.cloneBegin(SEAT, 8, 1, OTHER, 'kimi-k3');
    await c.cloneDone(SEAT, 8, 1, OTHER, 'CLONE REPORT on approvals.');
    await c.cloneBegin('double_checker', 3, 1, TASK, 'deepseek-flash');
    tick(45_000); await settle();
    await c.cloneReset(SEAT);
    expect([...io.db.keys()].filter((k) => k.includes(SEAT))).toEqual([]);
    expect(io.db.has(`${UNIT}|clone:double_checker:s3:1`)).toBe(true);
    // …and a state that was still pending is not written afterwards
    tick(60_000); await settle();
    expect([...io.db.keys()].filter((k) => k.includes(SEAT))).toEqual([]);
  });

  it('a seat that REPORTED takes its clones\' records with it; a finished run leaves none', async () => {
    const io = memoryIo();
    const { c } = run(io);
    c.hook(LEAD_LOOP, 'glm-5.3')(cp(5));
    await c.councilBegin([{ seat: SEAT, model: 'kimi-k3' }]);
    await c.cloneBegin(SEAT, 6, 1, TASK, 'kimi-k3');
    await c.cloneDone(SEAT, 6, 1, TASK, 'CLONE REPORT.');
    await c.councilSeatDone(SEAT, 'SEAT REPORT built on its clone.');
    expect([...io.db.keys()].some((k) => k.includes('clone:'))).toBe(false);
    await c.cloneBegin('double_checker', 2, 1, TASK, 'deepseek-flash');
    await c.clear();
    expect([...io.db.keys()]).toEqual([]);
  });

  it('nothing is written after the run let go of its checkpoints', async () => {
    const io = memoryIo();
    const { c } = run(io);
    await c.detach();
    expect(await c.cloneBegin(SEAT, 6, 1, TASK, 'kimi-k3')).toEqual({});
    await c.cloneDone(SEAT, 6, 1, TASK, 'CLONE REPORT.');
    expect([...io.db.keys()]).toEqual([]);
  });
});
