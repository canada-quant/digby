/**
 * Replay for ticket 3f0faeac — "Post-deploy verifier reopens a fix using rows
 * emitted by boxes still on pre-fix code (metric is build-blind)".
 *
 * THE MEASURED INCIDENT (2026-11-13T01:03-01:06Z, filed by the Fleet
 * Supervisor). Two log-signal tickets closed with a merged fix (squash
 * 28508cf8, PR #4) were REOPENED by the post-deploy verifier at 00:47:45Z —
 * aa78609f on measured 5 and b568e1df on measured 3, both against `<= 2` —
 * while the deploy read at 01:03:55Z showed only 2 of 12 reporting surfaces on
 * main head 28508cf8 and the other 10 still on 139c1b10 / a2cd0d1c. The count
 * was consistent with a fleet MID-WAVE, not with a failed fix, and the
 * verifier could not tell the two apart because the probes count
 * app_error_logs rows by `createdAt` alone and that table carries no
 * emitting-build column.
 *
 * THE FIX (fleet-build-attribution.ts + the verifier's FAIL branch): before a
 * failing count may reopen a ticket, attribute the fleet's build — for each
 * FRESH reporting surface (a box_health row inside the staleness threshold),
 * does the build it runs provably carry the fix (exact sha, or a GitHub
 * compare saying 'ahead'/'identical')? While at least one surface provably
 * runs pre-fix code AND no majority carries the fix, the reopen is HELD (the
 * row stays in awaiting_verification, no dispatch release) and the verdict is
 * re-measured next tick. Detection is NOT weakened: a majority on the fix
 * reopens exactly as before, and the hold is bounded at 24 h from the metric's
 * anchor so a stalled rollout cannot silence a real regression.
 *
 * Layers pinned here: (1) the pure fold (classifyFleetBuild) including the
 * majority rule and unknown-never-evidence; (2) the bound (shouldHoldForWave);
 * (3) the REAL attribution module against seeded box_health rows + a stubbed
 * GitHub compare; (4) verifyTicketRow end to end — the incident shape holds,
 * a genuine post-fix regression still reopens (with the emitting-build
 * evidence in the note), the bound expires, and blind attribution is
 * fail-open.
 *
 * Ticket id 3f0faeac is kept verbatim in this file for the verified-close
 * replayTestPath cite.
 */
const TICKET_3F0FAEAC = '3f0faeac';

const updateMock = jest.fn();
const findManyMock = jest.fn();
const loopMetricFindManyMock = jest.fn();
const appErrorCountMock = jest.fn();

jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    userFeatureRequest: {
      findMany: (...a: unknown[]) => findManyMock(...a),
      update: (...a: unknown[]) => updateMock(...a),
      count: jest.fn(async () => 0),
    },
    loopMetric: {
      findMany: (...a: unknown[]) => loopMetricFindManyMock(...a),
      count: jest.fn(),
    },
    appErrorLog: { count: (...a: unknown[]) => appErrorCountMock(...a) },
  },
}));

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

// The merged ∧ deployed proof is out of scope here (fix-state.*.test.ts own
// it), but the NOTE PARSER is not: attribution is keyed on the fix sha the
// close-time note records, so if the real parser stopped yielding commitSha
// every attribution read would be silently blind and this fix would be a
// no-op. Keep parseClosureEvidenceNote REAL (only the network-bound ancestry
// resolver is stubbed) so this suite reads the same note shape production does.
const FIX_SHA = '28508cf8aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
jest.mock('./fix-state', () => ({
  __esModule: true,
  ...jest.requireActual('./fix-state'),
  resolveFixStateFromEvidence: jest.fn(),
}));
import { resolveFixStateFromEvidence } from './fix-state';

jest.mock('./ticket-dispatch.service', () => ({
  __esModule: true,
  releaseTicketDispatchClaim: jest.fn(async () => undefined),
}));

import {
  classifyFleetBuild,
  shouldHoldForWave,
  readFleetBuildAttribution,
  FLEET_ATTRIBUTION_HOLD_MAX_MS,
} from './fleet-build-attribution';
import { verifyTicketRow } from './ticket-postdeploy-verifier.service';

const METRIC = {
  probe: 'app_error_log_count',
  params: { level: 'error', messagePattern: 'DEEPSEEK_API_KEY not set' },
  operator: '<=',
  target: 2,
  windowHours: 24,
};

const NOW = new Date('2026-11-13T01:10:00Z');
const ANCHORED_1H_AGO = new Date(NOW.getTime() - 1 * 3600_000).toISOString();
const ANCHORED_25H_AGO = new Date(NOW.getTime() - 25 * 3600_000).toISOString();

/**
 * A stored baseline stamp that is NOT vacuous — the incident's rows carry one
 * (the pre-fix window measured well ABOVE the bar, which is what makes the bar
 * able to fail at all). Seeding it keeps the ACCEPTANCE-METRIC-BASELINE
 * vacuity gate out of the way so each case exercises exactly ONE write: the
 * ruling. Without it the gate re-measures a baseline here and a `<=` baseline
 * that already passes closes the row 'done_vacuous', masking the ruling.
 */
const BASELINE = { baseline: 40, measurable: true, vacuous: false, windowStart: '2026-11-12T22:00:00.000Z', windowEnd: '2026-11-13T00:00:00.000Z', at: '2026-11-13T00:00:00.000Z' };

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: '3f0faeac-0000-4000-8000-000000000001',
    type: 'bug_report',
    status: 'awaiting_verification',
    priority: 3,
    adminNote: `[machine-close evidence: commit ${FIX_SHA}; repo example-org/lab]`,
    userId: null,
    context: { acceptanceMetric: METRIC, acceptanceMetricBaseline: BASELINE, verification: { firstLiveAt: ANCHORED_1H_AGO } },
    createdAt: new Date('2026-11-12T22:00:00Z'),
    ...overrides,
  };
}

/**
 * Seed one box_health row per surface, all FRESH (inside the 45-min staleness
 * threshold) — the shape latestBoxHealthRows dedupes to host/process.
 */
function seedSurfaces(surfaces: Array<{ host: string; process: string; sha?: string; ageMin?: number }>) {
  loopMetricFindManyMock.mockResolvedValue(
    surfaces.map((s) => ({
      createdAt: new Date(NOW.getTime() - (s.ageMin ?? 2) * 60_000),
      meta: { host: s.host, process: s.process, ...(s.sha ? { sha: s.sha } : {}), diskPct: 30, memFreePct: 50, load1: 0.4 },
    })),
  );
}

/** Stub the GitHub ancestry compare: `<fix>...<boxSha>` → a compare body. */
function stubCompare(statusBySha: Record<string, string>) {
  (global as any).fetch = jest.fn(async (url: string) => {
    const m = /\/compare\/[^.]{4,40}\.\.\.([0-9a-f]{8})$/.exec(String(url));
    const boxSha = m?.[1] ?? '';
    const status = statusBySha[boxSha];
    if (!status) return { ok: false, status: 404, json: async () => null };
    return { ok: true, status: 200, json: async () => ({ status }) };
  });
}

/**
 * The incident's fleet exactly as the 01:03:55Z deploy read reported it: 2 of
 * 12 reporting surfaces on the fix (on a descendant wave), 10 still pre-fix.
 */
const INCIDENT_FLEET = [
  { host: '4d18d9c920a0', process: 'web', sha: '4d18d9c9' },
  { host: '4d7ad8fbf82e', process: 'worker', sha: '4d7ad8fb' },
  { host: '1237d6d2fc3a', process: 'web', sha: '139c1b10' },
  { host: '7b29963fbd50', process: 'worker', sha: '139c1b10' },
  { host: '190d05c8c213', process: 'worker', sha: '139c1b10' },
  { host: '4e6f4569a471', process: 'web', sha: '139c1b10' },
  { host: '87291ce3949a', process: 'worker', sha: '139c1b10' },
  { host: 'bec7140fef4e', process: 'web', sha: '139c1b10' },
  { host: '767148ee2462', process: 'worker', sha: 'a2cd0d1c' },
  { host: 'd138cafb9bc2', process: 'web', sha: 'a2cd0d1c' },
  { host: 'aaaaaaaaaaaa', process: 'web', sha: '139c1b10' },
  { host: 'bbbbbbbbbbbb', process: 'worker', sha: 'a2cd0d1c' },
];
const INCIDENT_COMPARE: Record<string, string> = {
  '4d18d9c9': 'ahead', // a descendant wave carrying the fix
  '4d7ad8fb': 'ahead',
  '139c1b10': 'behind', // pre-fix: an ancestor of the fix
  'a2cd0d1c': 'behind',
};

const ENV = { ...process.env };
beforeEach(() => {
  updateMock.mockReset().mockResolvedValue({});
  findManyMock.mockReset();
  loopMetricFindManyMock.mockReset().mockResolvedValue([]);
  appErrorCountMock.mockReset().mockResolvedValue(0);
  (resolveFixStateFromEvidence as jest.Mock).mockResolvedValue({ fixLive: true, reason: 'commit 28508cf8 is an ancestor of origin/main' });
  process.env = { ...ENV };
  process.env.INFRA_WATCH_GITHUB_TOKEN = 'test-token';
  process.env.GITHUB_REPO_SLUG = 'example-org/lab';
  delete process.env.DIGBY_INSTANCE;
});
afterAll(() => { process.env = ENV; delete (global as any).fetch; });

describe(`fleet build attribution — the pure fold (ticket ${TICKET_3F0FAEAC})`, () => {
  it('HOLDS when a minority carries the fix and at least one surface provably does not', () => {
    const out = classifyFleetBuild('28508cf8', [
      { key: 'a/web', sha: '4d18d9c9', carry: 'carries' },
      { key: 'b/worker', sha: '139c1b10', carry: 'not-carries' },
      { key: 'c/web', sha: '139c1b10', carry: 'not-carries' },
    ]);
    expect(out).toMatchObject({ onFix: 1, offFix: 2, reporting: 3, hold: true });
    expect(out.detail).toContain('1/3');
  });

  it('does NOT hold once a majority provably carries the fix — detection is not weakened', () => {
    const out = classifyFleetBuild('28508cf8', [
      { key: 'a/web', sha: '4d18d9c9', carry: 'carries' },
      { key: 'b/worker', sha: '4d7ad8fb', carry: 'carries' },
      { key: 'c/web', sha: '139c1b10', carry: 'not-carries' },
    ]);
    expect(out.hold).toBe(false);
    expect(out).toMatchObject({ onFix: 2, offFix: 1 });
  });

  it('an UNATTRIBUTABLE surface is never evidence either way', () => {
    // 1 carries, 1 unknown: no majority and no PROVABLY off-fix surface ⇒ no hold.
    const unknownOnly = classifyFleetBuild('28508cf8', [
      { key: 'a/web', sha: '4d18d9c9', carry: 'carries' },
      { key: 'b/web', sha: null, carry: 'unknown' },
    ]);
    expect(unknownOnly.hold).toBe(false);
    expect(unknownOnly.unknown).toBe(1);
    // A stale row (blind) is likewise not evidence.
    const blindOnly = classifyFleetBuild('28508cf8', [], 5);
    expect(blindOnly.hold).toBe(false);
    expect(blindOnly.detail).toContain('no fresh reporting surface');
  });

  it('the hold is BOUNDED — a stalled rollout cannot silence a real regression forever', () => {
    const held = { hold: true, detail: '' };
    expect(shouldHoldForWave(held, new Date(NOW.getTime() - 3600_000), NOW)).toBe(true);
    expect(shouldHoldForWave(held, new Date(NOW.getTime() - FLEET_ATTRIBUTION_HOLD_MAX_MS - 60_000), NOW)).toBe(false);
    expect(shouldHoldForWave({ hold: false, detail: '' }, new Date(NOW.getTime() - 60_000), NOW)).toBe(false);
  });
});

describe(`readFleetBuildAttribution — the real read (ticket ${TICKET_3F0FAEAC})`, () => {
  it('attributes the 2026-11-13 fleet: 2 carrying, 10 provably pre-fix ⇒ hold', async () => {
    seedSurfaces(INCIDENT_FLEET);
    stubCompare(INCIDENT_COMPARE);
    const out = await readFleetBuildAttribution(FIX_SHA, { now: NOW });
    expect(out).toMatchObject({ reporting: 12, onFix: 2, offFix: 10, hold: true, fixSha: '28508cf8' });
    expect(out.detail).toContain('2/12');
  });

  it('a STALE surface says what the box RAN, not what it serves — it is not counted', async () => {
    seedSurfaces([
      { host: '4d18d9c920a0', process: 'web', sha: '4d18d9c9' },
      { host: '4d7ad8fbf82e', process: 'worker', sha: '4d7ad8fb' },
      { host: 'stalebox', process: 'web', sha: '139c1b10', ageMin: 120 }, // outside the 45-min threshold
    ]);
    stubCompare(INCIDENT_COMPARE);
    const out = await readFleetBuildAttribution(FIX_SHA, { now: NOW });
    expect(out.reporting).toBe(2);
    expect(out).toMatchObject({ onFix: 2, offFix: 0, hold: false });
  });

  it('FAIL-OPEN: no box_health telemetry at all ⇒ no hold (the pre-fix ruling stands)', async () => {
    loopMetricFindManyMock.mockResolvedValue([]);
    const out = await readFleetBuildAttribution(FIX_SHA, { now: NOW });
    expect(out.hold).toBe(false);
    expect(out.reporting).toBe(0);
  });

  it('FAIL-OPEN: no credential ⇒ no hold (never a guess)', async () => {
    seedSurfaces(INCIDENT_FLEET);
    stubCompare(INCIDENT_COMPARE);
    delete process.env.INFRA_WATCH_GITHUB_TOKEN;
    process.env.FEEDBACK_FIX_STATE_FALLBACK_TOKEN_DISABLED = '1';
    const out = await readFleetBuildAttribution(FIX_SHA, { now: NOW, userId: null });
    expect(out.hold).toBe(false);
    expect(out.detail).toContain('no GitHub credential');
  });

  it('a DRAINING surface is withdrawn — its pre-fix sha is by design, not evidence', async () => {
    // Review finding: a superseded colour finishing claimed runs reports a
    // pre-fix sha BY DESIGN (infra-watch BoxHealth.draining). Counting it as
    // 'not-carries' would hold a genuine regression for the whole drain.
    loopMetricFindManyMock.mockResolvedValue([
      { createdAt: new Date(NOW.getTime() - 60_000), meta: { host: 'web1', process: 'web', sha: '4d18d9c9' } },
      { createdAt: new Date(NOW.getTime() - 60_000), meta: { host: 'old1', process: 'worker', sha: '139c1b10', draining: true } },
    ]);
    stubCompare({ '4d18d9c9': 'ahead' });
    const out = await readFleetBuildAttribution(FIX_SHA, { now: NOW });
    // The drainer is not decided, so it cannot create the off-fix surface a
    // hold requires: 1 carries, 0 prove otherwise ⇒ no hold.
    expect(out).toMatchObject({ onFix: 1, offFix: 0, hold: false });
    expect(out.reporting).toBe(2); // ...but the audit line still names both surfaces
  });

  it('a repo the operator has not allow-listed is REFUSED, never read', async () => {
    seedSurfaces(INCIDENT_FLEET);
    stubCompare(INCIDENT_COMPARE);
    process.env.FIX_STATE_EVIDENCE_REPO_ALLOWLIST = 'some-other/repo';
    const out = await readFleetBuildAttribution(FIX_SHA, { now: NOW, repoSlug: 'example-org/lab' });
    expect(out.hold).toBe(false);
    expect(out.detail).toContain('REPO NOT ALLOWED');
  });

  it('a 404 / unreadable compare is UNKNOWN — it can never become a hold on its own', async () => {
    seedSurfaces([
      { host: '4d18d9c920a0', process: 'web', sha: '4d18d9c9' },
      { host: 'mysterybox', process: 'worker', sha: 'deadbeef' },
    ]);
    stubCompare(INCIDENT_COMPARE); // deadbeef is absent ⇒ 404
    const out = await readFleetBuildAttribution(FIX_SHA, { now: NOW });
    expect(out.unknown).toBe(1);
    expect(out.hold).toBe(false);
  });
});

describe(`verifyTicketRow — the reopen is build-aware (ticket ${TICKET_3F0FAEAC})`, () => {
  it('THE INCIDENT: a failing count on a mid-wave fleet does NOT reopen — the row is held', async () => {
    seedSurfaces(INCIDENT_FLEET);
    stubCompare(INCIDENT_COMPARE);
    appErrorCountMock.mockResolvedValue(5); // aa78609f's measured value against <= 2

    const verdict = await verifyTicketRow(row(), NOW);

    expect(verdict).toBe('wave_held');
    expect(updateMock).toHaveBeenCalledTimes(1);
    const arg = updateMock.mock.calls[0][0];
    // NO status change: the row stays in awaiting_verification, so it can
    // never re-enter the dispatch queue and burn a lane on a fixed defect.
    expect(arg.data.status).toBeUndefined();
    expect(arg.data.adminNote).toContain('HOLDING');
    expect(arg.data.adminNote).toContain('BUILD-BLIND');
    expect(arg.data.context.verification.lastVerdict).toBe('wave_held');
    expect(arg.data.context.verification.lastMeasured).toBe(5);
  });

  // DETECTOR-RECALL REPLAY: the verifier's PRIOR true positive is "a fix whose
  // acceptance metric genuinely fails reopens the ticket". This case replays it
  // against a fleet that has fully carried the fix and asserts the reopen STILL
  // FIRES (status=reopened, priority bumped, measured value attached) — the
  // build attribution added by ticket 3f0faeac must never turn a real
  // regression into a hold.
  it('a GENUINE post-fix regression still reopens, and the note carries the emitting-build evidence', async () => {
    // The fleet has fully carried the fix — the count is attributable to it.
    seedSurfaces([
      { host: 'boxa', process: 'web', sha: '4d18d9c9' },
      { host: 'boxb', process: 'worker', sha: '4d7ad8fb' },
      { host: 'boxc', process: 'worker', sha: '99998888' }, // a carrying descendant
    ]);
    stubCompare({ '4d18d9c9': 'ahead', '4d7ad8fb': 'ahead', '99998888': 'ahead' });
    appErrorCountMock.mockResolvedValue(7);

    const verdict = await verifyTicketRow(row(), NOW);

    expect(verdict).toBe('reopened');
    const arg = updateMock.mock.calls[0][0];
    expect(arg.data.status).toBe('reopened');
    expect(arg.data.context.verification.lastMeasured).toBe(7);
    // The secondary ask in the ticket: a reopen should say WHICH build the
    // count came from, so a human can tell a real failure from a wave artifact.
    expect(arg.data.adminNote).toContain('REOPENED');
    expect(arg.data.adminNote).toContain('Emitting-build evidence');
    expect(arg.data.adminNote).toContain('3/3');
  });

  it('past the bound the ruling STANDS — a wave that never converges cannot silence a regression', async () => {
    seedSurfaces(INCIDENT_FLEET);
    stubCompare(INCIDENT_COMPARE);
    appErrorCountMock.mockResolvedValue(5);
    const stale = row({
      context: { acceptanceMetric: METRIC, acceptanceMetricBaseline: BASELINE, verification: { firstLiveAt: ANCHORED_25H_AGO } },
    });

    const verdict = await verifyTicketRow(stale, NOW);

    expect(verdict).toBe('reopened');
    const arg = updateMock.mock.calls[0][0];
    expect(arg.data.status).toBe('reopened');
    // The note must still say WHY it ruled past the hold, so a human sees that
    // the fleet never converged rather than a silent regress-to-old-behaviour.
    expect(arg.data.adminNote).toContain('Emitting-build evidence');
  });

  it('a PASSING metric is untouched by the attribution read — it still reaches deployed_verified', async () => {
    seedSurfaces(INCIDENT_FLEET);
    stubCompare(INCIDENT_COMPARE);
    appErrorCountMock.mockResolvedValue(0);
    const anchored = row({
      context: { acceptanceMetric: METRIC, acceptanceMetricBaseline: BASELINE, verification: { firstLiveAt: ANCHORED_25H_AGO } },
    });

    const verdict = await verifyTicketRow(anchored, NOW);

    expect(verdict).toBe('deployed_verified');
    expect(loopMetricFindManyMock).not.toHaveBeenCalled(); // the build read is FAIL-branch only
  });

  it('FAIL-OPEN: blind attribution (no telemetry) reopens exactly as before the fix', async () => {
    loopMetricFindManyMock.mockResolvedValue([]);
    appErrorCountMock.mockResolvedValue(5);

    const verdict = await verifyTicketRow(row(), NOW);

    expect(verdict).toBe('reopened');
    expect(updateMock.mock.calls[0][0].data.status).toBe('reopened');
  });
});