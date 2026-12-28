/**
 * Replay pin — log-signal ticket 3fc80b16 (2026-12-22, family lead 9d50dd9e):
 * "meetings: Google calendar read for 9e3fba7f failed (403 Request failed
 * with status code 403)" — 227 rows in 24 h, ONE ROW PER MINUTE across five
 * distinct hours. The `meetings` worker cron runs every 60 s
 * (MEETINGS_CRON_INTERVAL_SEC) and `readOwnerCalendars` retried the SAME
 * failing Google account on every pass, re-announcing the SAME standing
 * credential/permission failure each time. A 403 on a connected account does
 * not heal inside a minute; the defect is the unlatched per-pass warn (the
 * retry-storm class the sweep exists to catch).
 *
 * Fix: warnCalendarReadOnce (meetings/calendar-read-warn.ts) — one row per
 * (provider, owner prefix, HTTP status) per 24 h, fleet-wide via the shared
 * spawn-claim-store seam (the ghost-undesignated-warn 45e808e0 pattern),
 * fail-open, per-process window when no store is registered, 500 ms claim
 * race so a hung store never stalls the cron pass. The message text is
 * byte-identical (the ticket's own acceptance metric messagePattern
 * "meetings: Google calendar read for" keeps matching real rows — never the
 * 1385 vacuous-pass trap), so the frequency is exactly what the fix bounds.
 * Release switch MEETINGS_CALENDAR_READ_WARN_LATCH_DISABLED=1 restores the
 * pre-fix per-pass warn.
 */
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: mockLogger }));

const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };

import fs from 'fs';
import path from 'path';
import { isExportTree } from '../../../utils/export-mode';
// docker-compose.app.yml is dropped by the public export; pins that read it skip only there.
const IN_EXPORT = isExportTree();

const read = (rel: string): string => fs.readFileSync(path.join(__dirname, rel), 'utf8').replace(/\r\n/g, '\n');
const readRepo = (rel: string): string => fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', '..', rel), 'utf8').replace(/\r\n/g, '\n');

/** A controllable SpawnClaimStore: records every claim, answers per-key. */
function makeFakeStore(claimResult: (key: string) => boolean | 'throw') {
  const calls: Array<{ key: string; value: string; ttlSec: number }> = [];
  return {
    calls,
    store: {
      async claim(key: string, value: string, ttlSec: number) {
        calls.push({ key, value, ttlSec });
        const r = claimResult(key);
        if (r === 'throw') throw new Error('redis unavailable');
        return r;
      },
      async read() { return null; },
      async write() { return; },
      async release() { return; },
      async reclaim() { return false; },
      async ageSec() { return null; },
    },
  };
}

/** The exact newest swept row (ticket 3fc80b16, verbatim). */
const ROW = 'meetings: Google calendar read for 9e3fba7f failed (403 Request failed with status code 403)';
const KEY = 'google:9e3fba7f:403';

describe('log-signal 3fc80b16 — the meetings calendar-read warn is latched to one row per key per 24 h', () => {
  beforeEach(() => {
    jest.resetModules();
    delete process.env.MEETINGS_CALENDAR_READ_WARN_LATCH_DISABLED;
    mockLogger.warn.mockClear();
    require('../platform/spawn-claim-store').resetSpawnClaimStoreForTests();
  });

  /** Fresh latch + seam instances from the SAME registry. */
  function load() {
    const latch = require('./calendar-read-warn');
    const seam = require('../platform/spawn-claim-store');
    return { latch, seam, log: mockLogger };
  }

  it('THE DEFECT, documented — with the latch kill-switched off, every cron pass re-warns (the pre-fix per-pass contract, kept as the release switch)', async () => {
    process.env.MEETINGS_CALENDAR_READ_WARN_LATCH_DISABLED = '1';
    const { latch, log } = load();
    await latch.warnCalendarReadOnce(KEY, ROW);
    await latch.warnCalendarReadOnce(KEY, ROW);
    await latch.warnCalendarReadOnce(KEY, ROW);
    expect(log.warn).toHaveBeenCalledTimes(3);
    expect(log.warn).toHaveBeenCalledWith(ROW);
  });

  it('no store registered → the per-process contract holds (first call warns, repeats suppressed)', async () => {
    const { latch, log } = load();
    await latch.warnCalendarReadOnce(KEY, ROW);
    await latch.warnCalendarReadOnce(KEY, ROW);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(ROW);
  });

  it('a fresh 24h window claims digby:meetings:calendar-read-warn:<key> (NX, 86400s) and warns ONCE — the row is byte-identical to the swept line', async () => {
    const fake = makeFakeStore(() => true);
    const { latch, seam, log } = load();
    seam.registerSpawnClaimStore(fake.store);
    await latch.warnCalendarReadOnce(KEY, ROW);
    await latch.warnCalendarReadOnce(KEY, ROW);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]).toMatchObject({ key: `digby:meetings:calendar-read-warn:${KEY}`, ttlSec: 86400 });
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(ROW);
  });

  it('THE FIX — a LOST claim (another process announced within 24h) does NOT re-warn', async () => {
    const fake = makeFakeStore(() => false);
    const { latch, seam, log } = load();
    seam.registerSpawnClaimStore(fake.store);
    await latch.warnCalendarReadOnce(KEY, ROW);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('two PROCESSES within the window → exactly ONE warn, emitted by the winner (the rotated-worker shape a per-process-only latch gets wrong)', async () => {
    const fake = makeFakeStore(() => true);
    const seam0 = require('../platform/spawn-claim-store');
    seam0.registerSpawnClaimStore(fake.store);
    const p1 = require('./calendar-read-warn');
    await p1.warnCalendarReadOnce(KEY, ROW);
    expect(mockLogger.warn).toHaveBeenCalledTimes(1);
    jest.resetModules();
    const seam2 = require('../platform/spawn-claim-store');
    seam2.registerSpawnClaimStore(makeFakeStore(() => false).store);
    const p2 = require('./calendar-read-warn');
    await p2.warnCalendarReadOnce(KEY, ROW);
    await p2.warnCalendarReadOnce(KEY, ROW);
    expect(mockLogger.warn).toHaveBeenCalledTimes(1);
  });

  it('a status CHANGE is always heard — a new HTTP status claims its own key and re-announces (403 → 401)', async () => {
    const fake = makeFakeStore(() => true);
    const { latch, seam, log } = load();
    seam.registerSpawnClaimStore(fake.store);
    await latch.warnCalendarReadOnce(KEY, ROW);
    const row401 = ROW.replace('403', '401');
    await latch.warnCalendarReadOnce('google:9e3fba7f:401', row401);
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(fake.calls.map((c) => c.key)).toEqual([
      `digby:meetings:calendar-read-warn:${KEY}`,
      'digby:meetings:calendar-read-warn:google:9e3fba7f:401',
    ]);
  });

  it('fail-open — a store error never breaks the cron pass (the per-process latch bounds this process)', async () => {
    const fake = makeFakeStore(() => 'throw');
    const { latch, seam, log } = load();
    seam.registerSpawnClaimStore(fake.store);
    await latch.warnCalendarReadOnce(KEY, ROW);
    await latch.warnCalendarReadOnce(KEY, ROW);
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it('a store whose claim HANGS (Redis stopped mid-pass: node-redis queues while reconnecting) does not stall the pass: the race times out, fail-open, this process warns once', async () => {
    const hanging = {
      claim: () => new Promise<boolean>(() => { /* never settles — the outage shape */ }),
      async read() { return null; },
      async write() { return; },
      async release() { return; },
      async reclaim() { return false; },
      async ageSec() { return null; },
    };
    const { latch, seam, log } = load();
    seam.registerSpawnClaimStore(hanging);
    const t0 = Date.now();
    await latch.warnCalendarReadOnce(KEY, ROW);
    expect(Date.now() - t0).toBeLessThan(5000); // bounded by the 500ms race, not the outage
    expect(log.warn).toHaveBeenCalledTimes(1);
    await latch.warnCalendarReadOnce(KEY, ROW);
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it('a STABLE process re-claims once its local 24h window lapses (no permanent silence on a rarely-rotating box)', async () => {
    const fake = makeFakeStore(() => true);
    const { latch, seam, log } = load();
    seam.registerSpawnClaimStore(fake.store);
    try {
      await latch.warnCalendarReadOnce(KEY, ROW);
      expect(log.warn).toHaveBeenCalledTimes(1);
      const realNow = Date.now;
      try {
        Date.now = () => realNow() + 24 * 60 * 60 * 1000 + 1;
        await latch.warnCalendarReadOnce(KEY, ROW);
      } finally { Date.now = realNow; }
      expect(log.warn).toHaveBeenCalledTimes(2);
      expect(fake.calls).toHaveLength(2);
    } finally {
      jest.restoreAllMocks();
    }
  });

  it('the emit sites route BOTH calendar arms through the latch with the pre-fix message template and the release switch', () => {
    const mc = read('./meeting-calendar.ts');
    expect(mc).toContain("import { warnCalendarReadOnce } from './calendar-read-warn'");
    expect(mc).toContain('await warnCalendarReadOnce(');
    expect(mc).toContain('`meetings: Google calendar read for ${ownerId.slice(0, 8)} failed (${status} ${String(err?.message ?? err).slice(0, 80)})`');
    expect(mc).toContain('`meetings: Microsoft calendar read for ${ownerId.slice(0, 8)} failed (${String(err?.message ?? err).slice(0, 80)})`');
    // No bare unwatched logger.warn left on either arm.
    expect(mc).not.toMatch(/logger\.warn\(`meetings: (?:Google|Microsoft) calendar read for/);
    const latch = read('./calendar-read-warn.ts');
    expect(latch).toContain('MEETINGS_CALENDAR_READ_WARN_LATCH_DISABLED');
    expect(latch).toContain('CALENDAR_READ_WARN_WINDOW_SEC = 24 * 60 * 60');
    expect(latch).toContain("from '../platform/spawn-claim-store'");
  });

  it('the release switch is documented in selfhost.env.example', () => {
    expect(readRepo('selfhost.env.example')).toContain('MEETINGS_CALENDAR_READ_WARN_LATCH_DISABLED=');
  });
});
