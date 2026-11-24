/**
 * PRE-FINALIZE ABORT ROW.
 *
 * The bug: `startDetachedChatRun`'s catch pushed an 'error' event to the live
 * stream and fired the run_failed hook, but persisted NOTHING. A run that threw
 * before its finalize left the transcript holding only the user's message — on
 * reload / reconnect / to a later machine wake the turn looked like it had never
 * been answered at all.
 *
 * These pins hold the two halves of a correct fix at once: the row MUST be
 * written when the run persisted nothing, and MUST NOT be written when it did
 * (a throw from a post-finalize step is the dominant real case — a duplicate
 * assistant row would corrupt the transcript and the reload path).
 */
import { persistPreFinalizeAbortRow, PRE_FINALIZE_ABORT_LOOKBACK_MS, type PreFinalizeAbortDeps } from './pre-finalize-abort';
import { isHarnessErrorNote, EMPTY_RUN_FALLBACK_NOTE, RUN_ABORTED_NOTE, runAbortedNote } from '../coding/harness-error-notes';

function deps(existingRows: number): PreFinalizeAbortDeps & { created: any[]; counted: Array<{ chatId: string; since: Date }> } {
  const created: any[] = [];
  const counted: Array<{ chatId: string; since: Date }> = [];
  return {
    created,
    counted,
    countAssistantRowsSince: async (chatId: string, since: Date) => {
      counted.push({ chatId, since });
      return existingRows;
    },
    createAbortRow: async (args) => {
      created.push(args);
      return { id: 'abort-row-1' };
    },
    touchChat: async () => undefined,
  };
}

describe('persistPreFinalizeAbortRow — durable pre-finalize failure note', () => {
  it('BEFORE finalize (no assistant row this run): writes exactly ONE honest row', async () => {
    const d = deps(0);
    const outcome = await persistPreFinalizeAbortRow({ chatId: 'chat-1', startedAtMs: 1_700_000_000_000 }, d);

    expect(outcome).toBe('written');
    expect(d.created).toHaveLength(1);
    expect(d.created[0].chatId).toBe('chat-1');
    expect(String(d.created[0].content)).toMatch(/couldn't get an answer out this time/i);
    expect(d.created[0].metadata.harnessNote).toBe('run_aborted');
    // The row must be recognizable as harness output, not lane-authored text —
    // the fleet watchdog's stuck-note backstop reads this predicate.
    expect(isHarnessErrorNote(d.created[0].content)).toBe(true);
  });

  it('AFTER finalize (this run already persisted an assistant row): writes NOTHING', async () => {
    const d = deps(1);
    const outcome = await persistPreFinalizeAbortRow({ chatId: 'chat-1', startedAtMs: 1_700_000_000_000 }, d);

    expect(outcome).toBe('skipped-existing');
    expect(d.created).toHaveLength(0);
  });

  it('the duplicate guard counts only ASSISTANT rows created at/after the run start', async () => {
    const d = deps(0);
    await persistPreFinalizeAbortRow({ chatId: 'chat-9', startedAtMs: 1_700_000_123_456 }, d);
    expect(d.counted).toHaveLength(1);
    expect(d.counted[0].chatId).toBe('chat-9');
    expect(d.counted[0].since.getTime()).toBe(1_700_000_123_456);
  });

  it('an unknown run start (registry already cleared) guards against a BOUNDED look-back, not "now" and not the epoch', async () => {
    const d = deps(0);
    const before = Date.now();
    await persistPreFinalizeAbortRow({ chatId: 'chat-2', startedAtMs: null }, d);
    const after = Date.now();
    // "now" counts zero rows by construction (a duplicate after a post-finalize
    // throw); the epoch counts the chat's ENTIRE history (never written). One
    // turn's wall-clock budget is the window a turn's own rows live in.
    expect(PRE_FINALIZE_ABORT_LOOKBACK_MS).toBe(15 * 60_000);
    const since = d.counted[0].since.getTime();
    expect(since).toBeGreaterThanOrEqual(before - PRE_FINALIZE_ABORT_LOOKBACK_MS - 5);
    expect(since).toBeLessThanOrEqual(after - PRE_FINALIZE_ABORT_LOOKBACK_MS + 5);
  });

  it('with an unknown run start, a reply this turn already wrote (minutes ago) still suppresses a duplicate', async () => {
    // A store with ONE assistant row written 5 minutes ago by this run's finalize.
    const rowAt = Date.now() - 5 * 60_000;
    const created: any[] = [];
    const store: PreFinalizeAbortDeps = {
      countAssistantRowsSince: async (_c, since) => (rowAt >= since.getTime() ? 1 : 0),
      createAbortRow: async (a) => { created.push(a); return { id: 'x' }; },
    };
    await expect(persistPreFinalizeAbortRow({ chatId: 'chat-2b', startedAtMs: null }, store)).resolves.toBe('skipped-existing');
    expect(created).toHaveLength(0);
    // …while a row older than one turn's budget never suppresses it.
    const old: PreFinalizeAbortDeps = { ...store, countAssistantRowsSince: async (_c, since) => (Date.now() - 20 * 60_000 >= since.getTime() ? 1 : 0) };
    await expect(persistPreFinalizeAbortRow({ chatId: 'chat-2c', startedAtMs: null }, old)).resolves.toBe('written');
  });

  it('a run the deploy ritual requeued stands down: no read, no row', async () => {
    const d = deps(0);
    await expect(persistPreFinalizeAbortRow({ chatId: 'chat-r', startedAtMs: Date.now(), requeued: true }, d)).resolves.toBe('skipped-requeued');
    expect(d.counted).toHaveLength(0);
    expect(d.created).toHaveLength(0);
  });

  it('a continuation round stands down: its own path writes a richer failure row', async () => {
    const d = deps(0);
    const outcome = await persistPreFinalizeAbortRow({ chatId: 'chat-3', startedAtMs: Date.now(), continuation: true }, d);
    expect(outcome).toBe('skipped-existing');
    expect(d.created).toHaveLength(0);
    expect(d.counted).toHaveLength(0); // no wasted query either
  });

  it('a seat-config detail already shown to the user is carried; it still reads as a harness note', async () => {
    const d = deps(0);
    await persistPreFinalizeAbortRow(
      { chatId: 'chat-4', startedAtMs: Date.now(), detail: '  The  Lead   seat has no model assigned.  ' },
      d,
    );
    const content = String(d.created[0].content);
    expect(content).toContain('The Lead seat has no model assigned.');
    expect(content).not.toContain('  '); // whitespace flattened
    expect(isHarnessErrorNote(content)).toBe(true);
  });

  it('a machine origin is stamped on the row so machine readers can tell it apart', async () => {
    const d = deps(0);
    await persistPreFinalizeAbortRow({ chatId: 'chat-7', startedAtMs: Date.now(), origin: 'schedule' }, d);
    expect(d.created[0].metadata.origin).toBe('schedule');
    const d2 = deps(0);
    await persistPreFinalizeAbortRow({ chatId: 'chat-8', startedAtMs: Date.now() }, d2);
    expect('origin' in d2.created[0].metadata).toBe(false);
  });

  it('never throws and never double-writes when the store fails', async () => {
    const d = deps(0);
    d.createAbortRow = async () => { throw new Error('db down'); };
    await expect(persistPreFinalizeAbortRow({ chatId: 'chat-5', startedAtMs: Date.now() }, d)).resolves.toBe('skipped-error');

    const d2 = deps(0);
    d2.countAssistantRowsSince = async () => { throw new Error('read down'); };
    await expect(persistPreFinalizeAbortRow({ chatId: 'chat-6', startedAtMs: Date.now() }, d2)).resolves.toBe('skipped-error');
    expect(d2.created).toHaveLength(0); // a failed guard must never create blind
  });

  it('no chatId (anonymous / guest run) is a no-op, not an error path', async () => {
    const d = deps(0);
    await expect(persistPreFinalizeAbortRow({ chatId: '' }, d)).resolves.toBe('skipped-error');
    expect(d.created).toHaveLength(0);
  });

  it('the envelope family stays consistent: the abort note is pinned as a harness note, the empty-run note keeps its own shape', () => {
    expect(isHarnessErrorNote(RUN_ABORTED_NOTE)).toBe(true);
    expect(runAbortedNote()).toBe(RUN_ABORTED_NOTE);
    expect(runAbortedNote('   ')).toBe(RUN_ABORTED_NOTE);
    expect(runAbortedNote('x'.repeat(1000)).length).toBeLessThan(500); // bounded
    expect(isHarnessErrorNote(EMPTY_RUN_FALLBACK_NOTE)).toBe(true);
    expect(isHarnessErrorNote('Here is the answer you asked for.')).toBe(false);
  });
});
