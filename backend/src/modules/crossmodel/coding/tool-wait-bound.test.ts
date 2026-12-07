/**
 * 2026-11-24 — the pure wait bound (coding/tool-wait-bound.ts): the loop stops WAITING on a web read at the
 * caller's time limit or on a cancel; the read's own result comes back untouched when it finishes first.
 * 2026-11-26 (FB-1 lever 1, todo bc85d6b1): read-only connector reads join the bound — pinned below.
 */
import {
  raceToolWait, isWaitBoundedTool, isWaitBoundedWebTool, waitBoundedToolDecision, toolWaitBoundDisabled, toolWaitConnectorReadsDisabled,
  WAIT_BOUNDED_TOOLS, WAIT_BOUNDED_WEB_TOOLS, WAIT_BOUNDED_CONNECTOR_READS, TOOL_WAIT_CANCELLED_RESULT,
  TOOL_WAIT_BOUND_DISABLED_ENV, TOOL_WAIT_CONNECTOR_READS_DISABLED_ENV,
} from './tool-wait-bound';
import { INTEGRATION_TOOL_NAMES, INTEGRATION_WRITE_TOOL_NAMES, MICROSOFT_TOOL_NAMES, MICROSOFT_WRITE_TOOL_NAMES } from './integration-tool-schema';

const later = <T>(ms: number, v: T): Promise<T> => new Promise((r) => { const t = setTimeout(() => r(v), ms); (t as any).unref?.(); });

describe('the closed set of tools the loop may stop waiting on', () => {
  it('the web reads are exactly the 2026-11-24 eight', () => {
    expect([...WAIT_BOUNDED_WEB_TOOLS].sort()).toEqual([
      'scrape_as_html', 'scrape_as_markdown', 'scrape_batch', 'search_engine', 'web_fetch', 'web_pipe', 'web_search', 'youtube_pipe',
    ]);
  });
  it('the full set is the web reads UNION the read-only connector reads (FB-1 lever 1, 2026-11-26)', () => {
    expect([...WAIT_BOUNDED_TOOLS].sort()).toEqual([...new Set([...WAIT_BOUNDED_WEB_TOOLS, ...WAIT_BOUNDED_CONNECTOR_READS])].sort());
  });
  it('the connector set is DERIVED from the static registry: every connector read, never a write (the load-time pushes are subtracted)', () => {
    for (const n of INTEGRATION_TOOL_NAMES) expect(WAIT_BOUNDED_CONNECTOR_READS.has(n)).toBe(!INTEGRATION_WRITE_TOOL_NAMES.has(n));
    for (const n of MICROSOFT_TOOL_NAMES) expect(WAIT_BOUNDED_CONNECTOR_READS.has(n)).toBe(!MICROSOFT_WRITE_TOOL_NAMES.includes(n));
  });
  it('no write-shaped name ever joins the wait-bounded set (a future connector write that forgets its write-array registration is caught here)', () => {
    const WRITE_VERB = /(?:^|_)(?:send|post|create|update|delete|remove|trash|insert|upload|append|write|manage|modify|reply|revoke|store|publish|share)(?:_|$)/;
    for (const n of WAIT_BOUNDED_TOOLS) expect({ name: n, writeShaped: WRITE_VERB.test(n) }).toEqual({ name: n, writeShaped: false });
  });
  it.each(['web_pipe', 'youtube_pipe', 'search_engine', 'scrape_as_markdown'])('%s (web) is bounded', (n) => { expect(isWaitBoundedTool(n)).toBe(true); });
  it.each(['gmail_search', 'slack_get_channel_history', 'sheets_get_data', 'imessage_list_chats', 'calendar_free_busy'])('%s (a read-only connector read) is bounded', (n) => { expect(isWaitBoundedTool(n)).toBe(true); });
  it.each(['gmail_send_email', 'slack_post_message', 'asana_update_task', 'calendar_create_event', 'calendar_update_event', 'calendar_delete_event', 'calendar_rsvp_event', 'onedrive_upload_file'])('%s (a connector WRITE) is never bounded', (n) => { expect(isWaitBoundedTool(n)).toBe(false); });
  // Anything that can change something must be waited out — the model that never saw the receipt would run it again.
  it.each([
    'send_chat_message', 'start_coding_session', 'run_command', 'write_file', 'browser_task', 'computer_task', 'schedule_message',
    'notify_user', 'delegate', 'generate_image', 'remember_fact', 'search_memory', 'mcp_notion_search', '', undefined, null, 42,
  ])('%p is never bounded', (n) => { expect(isWaitBoundedTool(n)).toBe(false); });
});

describe('TOOL_WAIT_CONNECTOR_READS_DISABLED', () => {
  it('only "1" turns the connector extension off', () => {
    expect(toolWaitConnectorReadsDisabled({})).toBe(false);
    expect(toolWaitConnectorReadsDisabled({ [TOOL_WAIT_CONNECTOR_READS_DISABLED_ENV]: '' })).toBe(false);
    expect(toolWaitConnectorReadsDisabled({ [TOOL_WAIT_CONNECTOR_READS_DISABLED_ENV]: '0' })).toBe(false);
    expect(toolWaitConnectorReadsDisabled({ [TOOL_WAIT_CONNECTOR_READS_DISABLED_ENV]: 'true' })).toBe(false);
    expect(toolWaitConnectorReadsDisabled({ [TOOL_WAIT_CONNECTOR_READS_DISABLED_ENV]: ' 1 ' })).toBe(true);
  });
  it('waitBoundedToolDecision: web reads always bounded; connector reads unless the switch is armed; everything else never', () => {
    expect(waitBoundedToolDecision('web_pipe', {})).toBe(true);
    expect(waitBoundedToolDecision('web_pipe', { [TOOL_WAIT_CONNECTOR_READS_DISABLED_ENV]: '1' })).toBe(true);
    expect(waitBoundedToolDecision('gmail_search', {})).toBe(true);
    expect(waitBoundedToolDecision('gmail_search', { [TOOL_WAIT_CONNECTOR_READS_DISABLED_ENV]: '1' })).toBe(false);
    expect(waitBoundedToolDecision('gmail_send_email', {})).toBe(false);
    expect(waitBoundedToolDecision('run_command', {})).toBe(false);
    expect(waitBoundedToolDecision(undefined, {})).toBe(false);
    expect(isWaitBoundedWebTool('gmail_search')).toBe(false);
  });
});

describe('TOOL_WAIT_BOUND_DISABLED', () => {
  it('only "1" turns the bound off', () => {
    expect(toolWaitBoundDisabled({})).toBe(false);
    expect(toolWaitBoundDisabled({ [TOOL_WAIT_BOUND_DISABLED_ENV]: '' })).toBe(false);
    expect(toolWaitBoundDisabled({ [TOOL_WAIT_BOUND_DISABLED_ENV]: '0' })).toBe(false);
    expect(toolWaitBoundDisabled({ [TOOL_WAIT_BOUND_DISABLED_ENV]: 'true' })).toBe(false);
    expect(toolWaitBoundDisabled({ [TOOL_WAIT_BOUND_DISABLED_ENV]: ' 1 ' })).toBe(true);
  });
});

describe('raceToolWait', () => {
  it('returns the tool result untouched when it finishes inside the limit', async () => {
    const out = await raceToolWait(later(20, 'RESULT'), { cutAt: Date.now() + 2_000, isCancelled: () => false });
    expect(out).toEqual({ kind: 'done', result: 'RESULT' });
  });

  it('with neither a limit nor a cancel watch it is a plain await', async () => {
    await expect(raceToolWait(later(10, 'R'))).resolves.toEqual({ kind: 'done', result: 'R' });
    await expect(raceToolWait(later(10, 'R'), { cutAt: null })).resolves.toEqual({ kind: 'done', result: 'R' });
  });

  it('stops waiting at the limit; the work is not cancelled and still finishes', async () => {
    let finished = false;
    const work = new Promise<string>((r) => setTimeout(() => { finished = true; r('LATE'); }, 1_500));
    const t0 = Date.now();
    const out = await raceToolWait(work, { cutAt: t0 + 80 });
    expect(out.kind).toBe('time_limit');
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect((out as { waitedMs: number }).waitedMs).toBeGreaterThanOrEqual(70);
    expect(finished).toBe(false);
    await work;
    expect(finished).toBe(true);
  });

  it('a limit already in the past ends the wait at once — unless the work is already done', async () => {
    const t0 = Date.now();
    expect((await raceToolWait(later(3_000, 'x'), { cutAt: t0 - 1 })).kind).toBe('time_limit');
    expect(Date.now() - t0).toBeLessThan(1_500);
  });

  it('work that has ALREADY finished wins over a limit in the past and over a cancel (a pre-started read consumed late)', async () => {
    const finished = Promise.resolve('ALREADY HERE');
    await expect(raceToolWait(finished, { cutAt: Date.now() - 10_000 })).resolves.toEqual({ kind: 'done', result: 'ALREADY HERE' });
    await expect(raceToolWait(finished, { cutAt: Date.now() - 10_000, isCancelled: () => true })).resolves.toEqual({ kind: 'done', result: 'ALREADY HERE' });
    // …also through a few promise hops (the loop wraps the read in its hard-timeout race)
    const wrapped = Promise.race([finished, new Promise<string>(() => {})]).finally(() => {});
    await expect(raceToolWait(wrapped, { cutAt: Date.now() - 10_000 })).resolves.toEqual({ kind: 'done', result: 'ALREADY HERE' });
  });

  it('stops waiting when the run is cancelled, within one poll', async () => {
    let cancelled = false;
    setTimeout(() => { cancelled = true; }, 60);
    const t0 = Date.now();
    const out = await raceToolWait(later(5_000, 'x'), { isCancelled: () => cancelled, pollMs: 25 });
    expect(out.kind).toBe('cancelled');
    expect(Date.now() - t0).toBeLessThan(2_500);
  });

  it('cancel wins over the limit when both hold', async () => {
    const out = await raceToolWait(later(500, 'x'), { cutAt: Date.now() - 1, isCancelled: () => true });
    expect(out.kind).toBe('cancelled');
  });

  it('a throwing isCancelled is treated as "not cancelled"', async () => {
    const out = await raceToolWait(later(30, 'R'), { isCancelled: () => { throw new Error('boom'); }, pollMs: 10 });
    expect(out).toEqual({ kind: 'done', result: 'R' });
  });

  it('a rejection of the work before the limit rejects the wait, as a plain await would', async () => {
    const work = new Promise<string>((_, rej) => setTimeout(() => rej(new Error('tool blew up')), 20));
    await expect(raceToolWait(work, { cutAt: Date.now() + 2_000 })).rejects.toThrow('tool blew up');
  });

  it('a rejection AFTER the wait was abandoned is swallowed (no unhandled rejection)', async () => {
    const seen: unknown[] = [];
    const onUnhandled = (e: unknown) => { seen.push(e); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const work = new Promise<string>((_, rej) => setTimeout(() => rej(new Error('late failure')), 80));
      const out = await raceToolWait(work, { cutAt: Date.now() + 20 });
      expect(out.kind).toBe('time_limit');
      await new Promise((r) => setTimeout(r, 150));
      expect(seen).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('uses the injected clock for the limit', async () => {
    const clock = { t: 1_000 };
    const p = raceToolWait(later(500, 'x'), { cutAt: 1_500, now: () => clock.t, pollMs: 10 });
    setTimeout(() => { clock.t = 1_600; }, 40);
    const out = await p;
    expect(out).toEqual({ kind: 'time_limit', waitedMs: 600 });
  });

  it('the cancelled stand-in text is not a failure shape and names no result', () => {
    expect(TOOL_WAIT_CANCELLED_RESULT).toMatch(/^\(Stopped/);
  });
});
