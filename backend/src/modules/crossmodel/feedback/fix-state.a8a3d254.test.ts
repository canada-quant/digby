/**
 * Ticket a8a3d254 (family tool-failure-streak) — the done-bar REFUSED a
 * correct machine close three times with the same sentence:
 *
 *   fix_not_live … commit 822f7335… is not in the repo (GitHub compare 404 —
 *   never pushed, or no common base)
 *
 * The commit WAS on main (and deployed). The gate was wrong, and its wording
 * asserted a fact it had never established. Reproduced deterministically this
 * run against the live repo:
 *
 *   | probe                                                        | result |
 *   | compare/822f7335…main   + Authorization (repo-visible token)   | 200    |
 *   | compare/822f7335…main   + no token                            | 404    |
 *   | GET /repos/example-org/crossmodel                              | 200, private:true |
 *
 * GitHub answers 404 — deliberately, to hide its existence — for a PRIVATE
 * repo the credential cannot see. On that read alone a BLIND credential is
 * identical to an ABSENT sha, so the pre-fix branch (`if 404 ⇒ merged:false,
 * "not in the repo"`) turned "I cannot see this repo" into a statement about
 * the commit. That is the defect: an evidence gate that reports an
 * unverifiable read as a negative fact, and (because the lane-home fallback
 * only fired when the owner had NO token at all) never retried with a
 * credential that COULD see the repo.
 *
 * WHY IT MATTERS BEYOND ONE TICKET: the done-bar is the only path to `done`
 * for a machine close on the private platform repo. Every blind close is
 * refused, the ticket is re-dispatched into a fresh lane, and that lane
 * re-does already-shipped work — the exact duplicate-PR class the dispatcher
 * exists to prevent.
 *
 * DETECTOR-RECALL REPLAY (this is an evidence gate; the change must never
 * widen it): every prior true positive is replayed below — the same
 * a8a3d254 evidence still refuses when the credential CAN see the repo, an
 * unmerged sha still refuses, a repo the credential is PROVEN blind to still
 * refuses (as UNVERIFIABLE, never as merged), and the fail-safe contract
 * (never throws, never suppresses a reopen on missing data) still holds.
 *
 * Mock discipline mirrors fix-state.cf5f9718.test.ts: only the token seam,
 * the prisma lane-home/telemetry reads and the network fetch are stubbed —
 * the REAL resolver, parser and verdict logic run.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockPrisma: any = {
  loopMetric: { findMany: jest.fn() },
  crossModelProject: { findUnique: jest.fn() },
  crossModelChat: { findUnique: jest.fn() },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));

const mockGetValidToken = jest.fn();
jest.mock('../github/token-manager', () => ({ __esModule: true, getValidToken: mockGetValidToken }));

import { resolveFixStateFromEvidence, resolveTicketFixState, parseClosureEvidenceNote } from './fix-state';

const TICKET = 'a8a3d254-8756-48e2-8943-288e357c196f';
const SLUG = 'example-org/crossmodel';
// The real merge commit the story turns on (#2788, ticket 1f53e447).
const FIX_SHA = '822f7335adc65540aa844f85efe7bfb5a5a46e8b';
const DEPLOY_RUN = '42574167820';
// The ticket OWNER (a different account from the platform operator who holds
// the pipeline credential) — the real production shape: a token that EXISTS
// but cannot see the private repo.
const TICKET_OWNER = 'f6ebaacd-1111-4222-8333-444455556666';
const LANE_HOME_OWNER = '83e4fbf9-1111-4222-8333-444455556666';

const BLIND = 'gh-token-owner-blind'; // present, cannot see the private repo → GitHub 404s everything
const VISIBLE = 'gh-token-operator-visible'; // the platform credential that CAN see it

let seen: Array<{ url: string; token: string }> = [];

/**
 * Route-based GitHub stub, staged by CREDENTIAL so the blindness ladder is
 * exercised for real:
 *   - nothing is visible to BLIND (every read 404s — the private-repo shape)
 *   - VISIBLE sees the repo, the compare result and the Actions run
 */
const makeGh = (
  opts: {
    visibleSeesRepo?: boolean;
    visibleCompare?: { status: number; body?: any };
    visibleRun?: { status: number; body?: any };
    blindSeesRepo?: boolean;
    blindCompare?: { status: number; body?: any };
    repoProbeStatus?: number;
  } = {},
) =>
  jest.fn(async (url: any, init: any) => {
    const s = String(url);
    const token = String(init?.headers?.Authorization ?? '').replace('Bearer ', '');
    seen.push({ url: s, token });
    const isVisible = token === VISIBLE;
    const ok = (body: any) => ({ status: 200, ok: true, json: async () => body }) as any;
    const no = (status = 404) => ({ status, ok: false, json: async () => ({}) }) as any;

    // Repo metadata (the blindness discriminator).
    const bareRepo = s.endsWith(`/repos/${SLUG}`);
    if (bareRepo) {
      if (opts.repoProbeStatus && isVisible) return no(opts.repoProbeStatus);
      return isVisible && opts.visibleSeesRepo !== false ? ok({ full_name: SLUG, private: true }) : no();
    }
    if (s.includes('/compare/')) {
      const cmp = isVisible ? opts.visibleCompare : opts.blindCompare;
      if (!cmp) return no();
      if (cmp.status !== 200) return no(cmp.status);
      return ok(cmp.body);
    }
    if (s.includes('/actions/runs/')) {
      const run = isVisible ? opts.visibleRun : undefined;
      if (!run) return no();
      if (run.status !== 200) return no(run.status);
      return ok(run.body);
    }
    return no();
  }) as any;

/** Nothing in the repo is visible to the ticket owner — the a8a3d254 shape. */
const BLIND_BASE = { visibleSeesRepo: true };

const ENV = { ...process.env };

beforeAll(() => {
  delete process.env.DIGBY_INSTANCE;
  delete process.env.GITHUB_REPO_SLUG;
  delete process.env.FIX_STATE_EVIDENCE_REPO_DISABLED;
  delete process.env.FEEDBACK_FIX_STATE_FALLBACK_TOKEN_DISABLED;
  process.env.TICKET_LANE_PROJECT_ID = 'proj-lane-home';
});

afterAll(() => {
  process.env = ENV;
});

beforeEach(() => {
  jest.clearAllMocks();
  seen = [];
  // The ladder: the ticket owner has a token (blind), the lane-home owner
  // holds the platform credential (visible) — the exact production shape that
  // broke, where the old code never even consulted the lane home.
  mockGetValidToken.mockImplementation(async (userId: string) =>
    userId === LANE_HOME_OWNER ? VISIBLE : BLIND,
  );
  mockPrisma.crossModelProject.findUnique.mockResolvedValue({ id: 'proj-lane-home', userId: LANE_HOME_OWNER });
  mockPrisma.crossModelChat.findUnique.mockResolvedValue(null);
  mockPrisma.loopMetric.findMany.mockResolvedValue([]);
});

describe('ticket a8a3d254 — a BLIND compare 404 is UNVERIFIABLE, and the ladder escalates once', () => {
  it('REPLAY (the a8a3d254 refusal): owner token blind + lane-home credential can see the repo ⇒ the fix is proven LIVE, not "not in the repo"', async () => {
    const fetchImpl = makeGh({
      ...BLIND_BASE,
      visibleCompare: { status: 200, body: { status: 'ahead', ahead_by: 9, behind_by: 0 } },
      visibleRun: { status: 200, body: { status: 'completed', conclusion: 'success' } },
    });
    const st = await resolveFixStateFromEvidence(
      { id: TICKET, userId: TICKET_OWNER },
      { commitSha: FIX_SHA, deployRunId: DEPLOY_RUN },
      { fetchImpl },
    );
    expect(st.fixLive).toBe(true);
    expect(st.reason).toContain('ancestor of origin/main');
    expect(st.reason).toContain(`deploy run ${DEPLOY_RUN} concluded success`);
    // The ticket owner tried FIRST, the lane home was ESCALATED to (not
    // pre-empted) — and the second credential is what produced the proof.
    expect(mockGetValidToken).toHaveBeenCalledWith(TICKET_OWNER);
    expect(mockGetValidToken).toHaveBeenCalledWith(LANE_HOME_OWNER);
    expect(seen.some((s) => s.token === VISIBLE && s.url.includes('/compare/'))).toBe(true);
    // The blind credential's 404 was DISCRIMINATED (repo metadata probed), not assumed.
    expect(seen.some((s) => s.token === BLIND && s.url.endsWith(`/repos/${SLUG}`))).toBe(true);
  });

  it('DETECTOR-RECALL REPLAY: the credential CAN see the repo, so the compare 404 is a GENUINE absent sha — it still refuses, naming the verified absence', async () => {
    const fetchImpl = makeGh({
      visibleSeesRepo: true,
      visibleCompare: { status: 404 }, // the sha really is absent
    });
    // Owner IS the visible credential: no escalation needed, no weakening.
    mockGetValidToken.mockResolvedValue(VISIBLE);
    const st = await resolveFixStateFromEvidence(
      { id: TICKET, userId: LANE_HOME_OWNER },
      { commitSha: FIX_SHA },
      { fetchImpl },
    );
    expect(st.fixLive).toBe(false);
    // The negative is still delivered — as a fact, because visibility was proven.
    expect(st.reason).toContain('not in the repo');
    expect(st.reason).toContain('CAN read');
    expect(st.reason).not.toContain('UNVERIFIABLE');
  });

  it('DETECTOR-RECALL REPLAY: BOTH credentials are blind ⇒ still refuses (fail-closed) and never claims the commit is missing', async () => {
    const fetchImpl = makeGh({ visibleSeesRepo: false });
    const st = await resolveFixStateFromEvidence(
      { id: TICKET, userId: TICKET_OWNER },
      { commitSha: FIX_SHA, deployRunId: DEPLOY_RUN },
      { fetchImpl },
    );
    expect(st.fixLive).toBe(false);
    expect(st.reason).toContain('UNVERIFIABLE');
    expect(st.reason).toContain('does NOT mean commit');
    // The blind 404 is never asserted as an absent commit.
    expect(st.reason).not.toContain('is not in the repo (GitHub compare 404 — never pushed');
  });

  it('DETECTOR-RECALL REPLAY: an UNMERGED sha (compare status diverged) still refuses — the bar never loosens, and no escalation is needed', async () => {
    const fetchImpl = makeGh({ visibleCompare: { status: 200, body: { status: 'diverged' } } });
    mockGetValidToken.mockResolvedValue(VISIBLE);
    const st = await resolveFixStateFromEvidence(
      { id: TICKET, userId: TICKET_OWNER },
      { commitSha: FIX_SHA, deployRunId: DEPLOY_RUN },
      { fetchImpl },
    );
    expect(st.fixLive).toBe(false);
    expect(st.reason).toContain('NOT merged');
    // A DEFINITIVE negative never escalates — one compare, no lane-home consult.
    expect(mockGetValidToken).toHaveBeenCalledTimes(1);
    expect(mockGetValidToken).toHaveBeenCalledWith(TICKET_OWNER);
  });

  it('the escalation is BOUNDED: a blind owner + a blind-again lane home costs at most two compares (no loop)', async () => {
    const fetchImpl = makeGh({ visibleSeesRepo: false });
    const st = await resolveFixStateFromEvidence(
      { id: TICKET, userId: TICKET_OWNER },
      { commitSha: FIX_SHA },
      { fetchImpl },
    );
    expect(st.fixLive).toBe(false);
    const compares = seen.filter((s) => s.url.includes('/compare/'));
    // EXACTLY two: the owner's blind compare, then the one escalated retry —
    // an exact bound, not an upper bound (a third would mean a loop).
    expect(compares.length).toBe(2);
    expect(compares.every((c) => c.token === BLIND || c.token === VISIBLE)).toBe(true);
    // And the escalated credential was tried exactly ONCE.
    expect(seen.filter((s) => s.token === VISIBLE && s.url.includes('/compare/')).length).toBe(1);
  });

  it('FAIL-SAFE SURVIVES: a repository probe that errors inconclusively (5xx) refuses as UNVERIFIABLE — never "missing", never merged', async () => {
    const fetchImpl = makeGh({ repoProbeStatus: 503 });
    mockGetValidToken.mockResolvedValue(VISIBLE);
    const st = await resolveFixStateFromEvidence(
      { id: TICKET, userId: TICKET_OWNER },
      { commitSha: FIX_SHA },
      { fetchImpl },
    );
    expect(st.fixLive).toBe(false);
    expect(st.reason).toContain('UNVERIFIABLE');
  });

  it('the happy path still costs ZERO extra reads: a VISIBLE credential with a merged sha never probes repo metadata', async () => {
    const fetchImpl = makeGh({
      visibleCompare: { status: 200, body: { status: 'ahead', ahead_by: 2 } },
      visibleRun: { status: 200, body: { status: 'completed', conclusion: 'success' } },
    });
    mockGetValidToken.mockResolvedValue(VISIBLE);
    const st = await resolveFixStateFromEvidence(
      { id: TICKET, userId: TICKET_OWNER },
      { commitSha: FIX_SHA, deployRunId: DEPLOY_RUN },
      { fetchImpl },
    );
    expect(st.fixLive).toBe(true);
    expect(seen.some((s) => s.url.endsWith(`/repos/${SLUG}`))).toBe(false);
    expect(mockGetValidToken).toHaveBeenCalledTimes(1);
  });

  it('kill switch FEEDBACK_FIX_STATE_FALLBACK_TOKEN_DISABLED=1 still forbids the escalation (owner credential only)', async () => {
    process.env.FEEDBACK_FIX_STATE_FALLBACK_TOKEN_DISABLED = '1';
    try {
      const fetchImpl = makeGh({
        visibleCompare: { status: 200, body: { status: 'ahead' } },
        visibleRun: { status: 200, body: { status: 'completed', conclusion: 'success' } },
      });
      const st = await resolveFixStateFromEvidence(
        { id: TICKET, userId: TICKET_OWNER },
        { commitSha: FIX_SHA, deployRunId: DEPLOY_RUN },
        { fetchImpl },
      );
      expect(st.fixLive).toBe(false);
      expect(st.reason).toContain('UNVERIFIABLE');
      expect(mockGetValidToken).not.toHaveBeenCalledWith(LANE_HOME_OWNER);
    } finally {
      delete process.env.FEEDBACK_FIX_STATE_FALLBACK_TOKEN_DISABLED;
    }
  });

  it('the reopen path (resolveTicketFixState, adminNote evidence) gets the same tri-state — a blind 404 no longer reopens a live fix as "missing"', async () => {
    const fetchImpl = makeGh({
      visibleSeesRepo: true,
      visibleCompare: { status: 200, body: { status: 'ahead', ahead_by: 4 } },
      visibleRun: { status: 200, body: { status: 'completed', conclusion: 'success' } },
    });
    const adminNote = `Fixed.\n[machine-close evidence: commit ${FIX_SHA} (format-verified); repo ${SLUG}; PR https://github.com/${SLUG}/pull/2788; deploy run ${DEPLOY_RUN}]`;
    expect(parseClosureEvidenceNote(adminNote)?.commitSha).toBe(FIX_SHA);
    expect(parseClosureEvidenceNote(adminNote)?.deployRunId).toBe(DEPLOY_RUN);
    const st = await resolveTicketFixState({ id: TICKET, userId: TICKET_OWNER, adminNote }, { fetchImpl });
    expect(st.fixLive).toBe(true);
  });
});