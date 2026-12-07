/**
 * Claim-side drain guard (ticket 41b65cc8) — unit tests.
 *
 * Pins the PURE retirement rule (the freshness clause is what keeps a newly
 * deployed worker from parking itself: only a flip at/after the worker's own
 * start retires it), the one-way latch (a flip BACK to my color must never
 * resurrect me — blue-green alternates), fail-closed 'unknown' (torn tee
 * write) WITHOUT latching, and the kill switch.
 *
 * The guard's fs reads are INJECTED here (deterministic, no real files);
 * worker.test.ts exercises the real-file path end-to-end through startWorker.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import {
  workerRetirementSignal,
  startClaimDrainGuard,
  workerActiveColorFile,
  workerOwnColor,
  WORKER_ACTIVE_COLOR_FILE_DEFAULT,
} from './worker-drain-guard';

const ENV = (over: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  BG_COLOR: 'blue',
  WORKER_ACTIVE_COLOR_FILE: '/tmp/does-not-matter-41b65cc8',
  ...over,
});

const statOf = (mtimeMs: number) => () => ({ mtimeMs });
const readOf = (content: string) => () => content;

describe('workerRetirementSignal (pure rule)', () => {
  it('no own color → disabled (box C / self-host / dev: guard inert)', () => {
    expect(workerRetirementSignal({ color: '', file: { color: 'green', mtimeMs: 1000 }, startedAtMs: 500 })).toBe('disabled');
  });
  it('no file → no-signal', () => {
    expect(workerRetirementSignal({ color: 'blue', file: null, startedAtMs: 500 })).toBe('no-signal');
  });
  it('file names my color → live', () => {
    expect(workerRetirementSignal({ color: 'blue', file: { color: 'blue', mtimeMs: 1000 }, startedAtMs: 500 })).toBe('live');
  });
  it('mismatch + flip PREDATES my start → fresh-boot (I am the incoming color — the deploy that created me has not flipped the file to my color yet)', () => {
    expect(workerRetirementSignal({ color: 'green', file: { color: 'blue', mtimeMs: 999 }, startedAtMs: 1000 })).toBe('fresh-boot');
  });
  it('mismatch + flip at/after my start → retired (THE incident: worker started 09:35Z, flip 15:44Z)', () => {
    expect(workerRetirementSignal({ color: 'blue', file: { color: 'green', mtimeMs: 1000 }, startedAtMs: 500 })).toBe('retired');
    // boundary: equal ms counts as retired (the write did NOT predate the start)
    expect(workerRetirementSignal({ color: 'blue', file: { color: 'green', mtimeMs: 1000 }, startedAtMs: 1000 })).toBe('retired');
  });
});

describe('startClaimDrainGuard', () => {
  it('live: claims allowed, no latch, no onRetired', () => {
    const onRetired = jest.fn();
    const g = startClaimDrainGuard({ env: ENV(), startedAtMs: 500, fsStat: statOf(1000), fsRead: readOf('blue'), onRetired });
    expect(g.allowsClaims()).toBe(true);
    expect(g.latched()).toBe(false);
    expect(onRetired).not.toHaveBeenCalled();
    expect(g.lastSignal()).toBe('live');
  });

  it('retired: blocks claims, latches ONE-WAY, fires onRetired exactly once with the flip facts', () => {
    const onRetired = jest.fn();
    const g = startClaimDrainGuard({ env: ENV(), startedAtMs: 500, fsStat: statOf(1000), fsRead: readOf('green'), onRetired });
    expect(g.allowsClaims()).toBe(false);
    expect(g.latched()).toBe(true);
    expect(onRetired).toHaveBeenCalledTimes(1);
    expect(onRetired).toHaveBeenCalledWith({ color: 'blue', activeColor: 'green', flippedAtMs: 1000 });
    // The latch is checked BEFORE any read: even a file flipped back to my
    // own color (blue-green alternates!) must never resurrect this drainer.
    expect(g.allowsClaims()).toBe(false);
  });

  it('fresh-boot: a flip that predates my start does NOT retire me (else every new worker would park itself on boot)', () => {
    const onRetired = jest.fn();
    const g = startClaimDrainGuard({ env: { ...ENV(), BG_COLOR: 'green' }, startedAtMs: 2000, fsStat: statOf(1000), fsRead: readOf('blue'), onRetired });
    expect(g.allowsClaims()).toBe(true);
    expect(g.latched()).toBe(false);
    expect(onRetired).not.toHaveBeenCalled();
    expect(g.lastSignal()).toBe('fresh-boot');
  });

  it('no file (ENOENT) → claims allowed (guard inert — box C / self-host / local dev)', () => {
    const g = startClaimDrainGuard({
      env: ENV(),
      startedAtMs: 500,
      fsStat: () => { const e: any = new Error('no file'); e.code = 'ENOENT'; throw e; },
      fsRead: readOf('green'),
    });
    expect(g.allowsClaims()).toBe(true);
    expect(g.latched()).toBe(false);
  });

  it('unreadable file (non-ENOENT stat error) → FAIL-CLOSED for this tick, no latch, recovers when readable', () => {
    const onRetired = jest.fn();
    let statThrows = true;
    const g = startClaimDrainGuard({
      env: ENV(),
      startedAtMs: 500,
      fsStat: () => { if (statThrows) { const e: any = new Error('EACCES'); e.code = 'EACCES'; throw e; } return { mtimeMs: 1000 }; },
      fsRead: readOf('green'),
      onRetired,
    });
    expect(g.allowsClaims()).toBe(false); // fail-closed: cannot prove liveness
    expect(g.latched()).toBe(false);      // ...but nothing latched on an error
    expect(onRetired).not.toHaveBeenCalled();
    statThrows = false;
    expect(g.allowsClaims()).toBe(false); // now readable → the real retirement
    expect(g.latched()).toBe(true);
    expect(onRetired).toHaveBeenCalledTimes(1);
  });

  it('torn tee write (empty / partial / non-color content) → unknown: fail-closed this tick, never a false latch', () => {
    for (const content of ['', '   ', 'gre', 'purple', 'BlueGreen']) {
      const onRetired = jest.fn();
      const g = startClaimDrainGuard({ env: ENV(), startedAtMs: 500, fsStat: statOf(1000), fsRead: readOf(content), onRetired });
      expect(g.allowsClaims()).toBe(false); // unproven signal → no claims
      expect(g.latched()).toBe(false);      // ...and no permanent park on garbage
      expect(onRetired).not.toHaveBeenCalled();
    }
    // 'BLUE' with whitespace+case normalization is NOT garbage — it is live:
    const g2 = startClaimDrainGuard({ env: ENV(), startedAtMs: 500, fsStat: statOf(1000), fsRead: readOf(' Blue \n') });
    expect(g2.allowsClaims()).toBe(true);
    expect(g2.lastSignal()).toBe('live');
  });

  it('read error after a good stat → unknown (fail-closed, no latch)', () => {
    const g = startClaimDrainGuard({
      env: ENV(),
      startedAtMs: 500,
      fsStat: statOf(1000),
      fsRead: () => { throw new Error('EIO'); },
    });
    expect(g.allowsClaims()).toBe(false);
    expect(g.latched()).toBe(false);
  });

  it('no BG_COLOR → guard disabled, claims always allowed', () => {
    const g = startClaimDrainGuard({ env: ENV({ BG_COLOR: '' }), startedAtMs: 500, fsStat: statOf(1000), fsRead: readOf('green') });
    expect(g.allowsClaims()).toBe(true);
    expect(g.lastSignal()).toBe('never-read'); // disabled short-circuits before any read
  });

  it('kill switch WORKER_CLAIM_DRAIN_GUARD_DISABLED=1 → claims allowed even when retired', () => {
    const onRetired = jest.fn();
    const g = startClaimDrainGuard({
      env: ENV({ WORKER_CLAIM_DRAIN_GUARD_DISABLED: '1' }),
      startedAtMs: 500,
      fsStat: statOf(1000),
      fsRead: readOf('green'),
      onRetired,
    });
    expect(g.allowsClaims()).toBe(true);
    expect(g.latched()).toBe(false);
    expect(onRetired).not.toHaveBeenCalled();
  });

  it('onRetired throwing never breaks the claim block (the latch is the guard, the hook is telemetry)', () => {
    const g = startClaimDrainGuard({
      env: ENV(),
      startedAtMs: 500,
      fsStat: statOf(1000),
      fsRead: readOf('green'),
      onRetired: () => { throw new Error('hook blew up'); },
    });
    expect(g.allowsClaims()).toBe(false);
    expect(g.latched()).toBe(true);
    expect(g.allowsClaims()).toBe(false);
  });
});

describe('env resolution', () => {
  it('WORKER_ACTIVE_COLOR_FILE overrides; default is the /repo compose mount', () => {
    expect(workerActiveColorFile({})).toBe(WORKER_ACTIVE_COLOR_FILE_DEFAULT);
    expect(workerActiveColorFile({ WORKER_ACTIVE_COLOR_FILE: '  /x/.active-color  ' })).toBe('/x/.active-color');
    expect(workerOwnColor({ BG_COLOR: ' Blue ' })).toBe('blue');
    expect(workerOwnColor({})).toBe('');
  });
});
