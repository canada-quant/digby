/**
 * postMaintainerAttestation (ticket a946e48f, 2026-11-19) — the merge tool's
 * lane-facing way to BIND an exact-head review attestation. These tests pin the
 * contract the tool handler and the gate both depend on:
 *   - a valid payload is posted as the gate's marker comment and the tool WAITS
 *     for the gate's check run on the head to conclude (success → gateGreen);
 *   - a payload the gate would reject is refused BEFORE anything is posted
 *     (fail-fast: reviewer model == author model, placeholders, head moved);
 *   - a repo without the gate's policy.json gets NO attestation (and no wait);
 *   - a gate that publishes a terminal FAILURE surfaces the gate's own reasons.
 */
import * as sm from './self-merge.service';
import type { GithubApi } from './self-merge.service';
import { buildAttestationPayload, renderAttestationComment } from './maintainer-attestation';

// The service's import chain pulls config/env.ts, which exits on a missing
// DATABASE_URL — the same mocks the self-merge.service.test.ts idiom uses.
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: { userMemory: { findUnique: jest.fn(async () => null) }, ownerQuestion: { findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null) }, crossModelProject: { findMany: jest.fn(async () => []) }, loopMetric: { findMany: jest.fn(async () => []) } },
}));
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: { MERGE_GATE_FAILURE: 'merge_gate_failure', MERGE_WAIT_ONCE: 'merge_wait_once', MERGE_SUCCESS: 'merge_success' },
}));

const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const POLICY = {
  schema_version: 1,
  self_check_name: 'maintainer · exact-head attestation',
  required_checks: ['backend · jest'],
  attestation: { schema_version: 1, marker: 'digby-maintainer-attestation' },
};

const VALID_ARGS = {
  verdict: 'pass',
  headSha: HEAD,
  reviewer: { identity: 'reviewer:reviewer-seat', model: 'glm-5.3', role: 'independent-reviewer' },
  author: { identity: 'lane:f9f9fed9', model: 'deepseek-flash' },
  findings: [],
  tests: { fail_first: true, command: 'cd backend && npx jest' },
};

/** A GithubApi stub driven by a route table, matching the self-merge test idiom. */
function apiFor(routes: (url: string) => { status: number; data: any } | undefined, posted: any[] = []): GithubApi {
  return {
    get: async (url: string) => routes(url) ?? { status: 404, data: null },
    put: async () => ({ status: 200, data: {} }),
    post: async (url: string, body: any) => {
      posted.push({ url, body });
      // A real POST /issues/:n/comments response carries created_at (GitHub's
      // clock) — the stale-vs-fresh discrimination anchors on it.
      return { status: 201, data: { id: 4242, created_at: '2026-11-19T12:00:00.000Z' } };
    },
  };
}

function routesFor(opts: { gateConclusion?: string; gateSummary?: string; policy?: string | null } = {}) {
  return (url: string) => {
    if (url.includes('/pulls/')) return { status: 200, data: { number: 58, head: { sha: HEAD }, base: { sha: '0000000000000000000000000000000000000000' } } };
    if (url.includes('/contents/.github/maintainer/policy.json')) {
      if (opts.policy === null) return { status: 404, data: null };
      return { status: 200, data: JSON.stringify(opts.policy ?? POLICY) };
    }
    if (url.includes('/check-runs')) {
      return {
        status: 200,
        data: { check_runs: [{ name: 'maintainer · exact-head attestation', head_sha: HEAD, status: 'completed', conclusion: opts.gateConclusion ?? 'success', completed_at: '2026-11-19T12:05:00.000Z', output: { summary: opts.gateSummary ?? '' } }] },
      };
    }
    return undefined;
  };
}

describe('postMaintainerAttestation (ticket a946e48f)', () => {
  let sleepSpy: jest.SpyInstance;
  beforeEach(() => {
    // The wait loop sleeps 15 s per poll — make it instant for tests.
    sleepSpy = jest.spyOn(sm, 'mergeWaitSleep').mockResolvedValue(undefined);
  });
  afterEach(() => sleepSpy.mockRestore());

  it('posts the marker comment and reports gateGreen when the gate publishes success', async () => {
    const posted: any[] = [];
    const api = apiFor(routesFor({ gateConclusion: 'success' }), posted);
    const r = await sm.postMaintainerAttestation(api, 'o', 'r', 58, VALID_ARGS);
    expect(r.posted).toBe(true);
    expect(r.gateGreen).toBe(true);
    expect(r.commentId).toBe(4242);
    expect(r.headSha).toBe(HEAD);
    expect(posted).toHaveLength(1);
    expect(posted[0].url).toContain('/issues/58/comments');
    expect(posted[0].body.body).toContain('<!-- digby-maintainer-attestation:begin -->');
    expect(posted[0].body.body).toContain('<!-- digby-maintainer-attestation:end -->');
    // The payload inside the comment carries the digest and the required checks.
    const json = JSON.parse(posted[0].body.body.split('```json')[1].split('```')[0]);
    expect(json.head_sha).toBe(HEAD);
    expect(json.verdict).toBe('pass');
    expect(json.reviewer.model).toBe('glm-5.3');
    expect(json.author.model).toBe('deepseek-flash');
    expect(json.checks_reviewed).toEqual(['backend · jest']);
    expect(typeof json.digest).toBe('string');
  });

  it('refuses self-review BEFORE posting anything (reviewer model == author model)', async () => {
    const posted: any[] = [];
    const api = apiFor(routesFor(), posted);
    const r = await sm.postMaintainerAttestation(api, 'o', 'r', 58, { ...VALID_ARGS, reviewer: { ...VALID_ARGS.reviewer, model: 'deepseek-flash' } });
    expect(r.posted).toBe(false);
    expect(r.reason).toContain('not an independent review');
    expect(posted).toHaveLength(0);
  });

  it('refuses a placeholder reviewer model before posting', async () => {
    const posted: any[] = [];
    const api = apiFor(routesFor(), posted);
    const r = await sm.postMaintainerAttestation(api, 'o', 'r', 58, { ...VALID_ARGS, reviewer: { ...VALID_ARGS.reviewer, model: 'unset' } });
    expect(r.posted).toBe(false);
    expect(r.reason).toContain('reviewer.model is required');
    expect(posted).toHaveLength(0);
  });

  it('refuses when the head moved since the review (attestation.headSha mismatch)', async () => {
    const posted: any[] = [];
    const api = apiFor(routesFor(), posted);
    const r = await sm.postMaintainerAttestation(api, 'o', 'r', 58, { ...VALID_ARGS, headSha: 'b2c3d4e5f60718293a4b5c6d7e8f901234567890' });
    expect(r.posted).toBe(false);
    expect(r.reason).toContain('head has moved');
    expect(posted).toHaveLength(0);
  });

  it('skips posting on a repo without the gate policy (and does not wait)', async () => {
    const posted: any[] = [];
    const api = apiFor(routesFor({ policy: null }), posted);
    const r = await sm.postMaintainerAttestation(api, 'o', 'r', 58, VALID_ARGS);
    expect(r.posted).toBe(false);
    expect(r.reason).toContain('not enabled');
    expect(posted).toHaveLength(0);
    expect(r.waitMs).toBeUndefined();
  });

  it('surfaces the gate’s own reasons when it publishes a terminal failure', async () => {
    const posted: any[] = [];
    const api = apiFor(routesFor({ gateConclusion: 'failure', gateSummary: '- `open_blocking_findings:1`\n- `attestation_fail_on_record`' }), posted);
    const r = await sm.postMaintainerAttestation(api, 'o', 'r', 58, VALID_ARGS);
    expect(r.posted).toBe(true);
    expect(r.gateGreen).toBe(false);
    expect(r.gateReasons).toEqual(['open_blocking_findings:1', 'attestation_fail_on_record']);
    expect(r.reason).toContain('open_blocking_findings:1');
    expect(posted).toHaveLength(1);
  });

  it('STALE vs FRESH: a terminal failure run published BEFORE the comment does not end the wait — the fresh success does (reviewer finding #1)', async () => {
    const posted: any[] = [];
    // The comment posts at 12:00:00Z. A STALE failure run exists from 11:00:00Z
    // (the gate's push-trigger evaluation, before any attestation). The gate's
    // FRESH success lands at 12:02:00Z. The wait must ignore the stale run and
    // converge on the fresh one — in ONE call.
    const COMMENT_CREATED_AT = '2026-11-19T12:00:00.000Z';
    let polls = 0;
    const api = apiFor((url) => {
      if (url.includes('/pulls/')) return { status: 200, data: { number: 58, head: { sha: HEAD }, base: { sha: null } } };
      if (url.includes('/policy.json')) return { status: 200, data: JSON.stringify(POLICY) };
      if (url.includes('/check-runs')) {
        polls += 1;
        return {
          status: 200,
          data: {
            check_runs: [
              // FRESH: after the comment — the gate's verdict on THIS payload.
              { name: 'maintainer · exact-head attestation', head_sha: HEAD, status: 'completed', conclusion: 'success', completed_at: '2026-11-19T12:02:00.000Z' },
              // STALE: before the comment — the pre-attestation deadlock failure.
              { name: 'maintainer · exact-head attestation', head_sha: HEAD, status: 'completed', conclusion: 'failure', completed_at: '2026-11-19T11:00:00.000Z', output: { summary: '- `attestation_missing_for_head`' } },
            ],
          },
        };
      }
      return undefined;
    }, posted);
    const r = await sm.postMaintainerAttestation(api, 'o', 'r', 58, VALID_ARGS);
    expect(r.posted).toBe(true);
    expect(r.gateGreen).toBe(true);
    expect(polls).toBe(1); // the FIRST poll already saw the fresh success — one call
    expect(posted).toHaveLength(1);
  });

  it('STALE vs FRESH: a FRESH failure (published after the comment) still fails fast with the gate’s reasons', async () => {
    const posted: any[] = [];
    const api = apiFor((url) => {
      if (url.includes('/pulls/')) return { status: 200, data: { number: 58, head: { sha: HEAD }, base: { sha: null } } };
      if (url.includes('/policy.json')) return { status: 200, data: JSON.stringify(POLICY) };
      if (url.includes('/check-runs')) {
        return {
          status: 200,
          data: {
            check_runs: [
              { name: 'maintainer · exact-head attestation', head_sha: HEAD, status: 'completed', conclusion: 'failure', completed_at: '2026-11-19T12:01:00.000Z', output: { summary: '- `open_blocking_findings:1`' } },
              { name: 'maintainer · exact-head attestation', head_sha: HEAD, status: 'completed', conclusion: 'failure', completed_at: '2026-11-19T11:00:00.000Z', output: { summary: '- `attestation_missing_for_head`' } },
            ],
          },
        };
      }
      return undefined;
    }, posted);
    const r = await sm.postMaintainerAttestation(api, 'o', 'r', 58, VALID_ARGS);
    expect(r.gateGreen).toBe(false);
    expect(r.gateReasons).toEqual(['open_blocking_findings:1']); // the FRESH failure's reasons, not the stale one's
    expect(r.reason).toContain('open_blocking_findings:1');
    expect(r.reason).not.toContain('attestation_missing_for_head');
  });

  it('reports the no-verdict case when the gate never publishes within the ceiling', async () => {
    const posted: any[] = [];
    // A gate run that is still in_progress forever → the wait ceiling is hit.
    const api = apiFor((url) => {
      if (url.includes('/pulls/')) return { status: 200, data: { number: 58, head: { sha: HEAD }, base: { sha: null } } };
      if (url.includes('/policy.json')) return { status: 200, data: JSON.stringify(POLICY) };
      if (url.includes('/check-runs')) return { status: 200, data: { check_runs: [{ name: 'maintainer · exact-head attestation', head_sha: HEAD, status: 'in_progress', conclusion: null }] } };
      return undefined;
    }, posted);
    const r = await sm.postMaintainerAttestation(api, 'o', 'r', 58, VALID_ARGS);
    expect(r.posted).toBe(true);
    expect(r.gateGreen).toBe(false);
    expect(r.reason).toContain('did not publish a verdict');
    expect(posted).toHaveLength(1);
  });

  it('BLOCKER 1: accepts policy.json already JSON-parsed as an object by axios', async () => {
    const posted: any[] = [];
    const api = apiFor((url) => {
      if (url.includes('/pulls/')) return { status: 200, data: { number: 58, head: { sha: HEAD }, base: { sha: null } } };
      // Axios 1.x parses valid JSON bodies even with Accept: application/vnd.github.raw
      if (url.includes('/policy.json')) return { status: 200, data: POLICY };
      if (url.includes('/status')) {
        return {
          status: 200,
          data: {
            statuses: [
              { context: 'maintainer · exact-head attestation', state: 'success', description: 'PASS', updated_at: '2026-11-19T12:01:00.000Z' },
            ],
          },
        };
      }
      return undefined;
    }, posted);
    const r = await sm.postMaintainerAttestation(api, 'o', 'r', 58, VALID_ARGS);
    expect(r.posted).toBe(true);
    expect(r.gateGreen).toBe(true);
    expect(posted).toHaveLength(1);
  });

  it('BLOCKER 2: polls Commit Status API for upstream verdict, ignores stale failure, and reads full reasons from maintainer · verdict report check run', async () => {
    const posted: any[] = [];
    const api = apiFor((url) => {
      if (url.includes('/pulls/')) return { status: 200, data: { number: 58, head: { sha: HEAD }, base: { sha: null } } };
      if (url.includes('/policy.json')) return { status: 200, data: POLICY };
      if (url.includes('/status')) {
        return {
          status: 200,
          data: {
            statuses: [
              { context: 'maintainer · exact-head attestation', state: 'failure', description: 'BLOCK — 2 reason(s): truncated...', updated_at: '2026-11-19T12:02:00.000Z' },
              { context: 'maintainer · exact-head attestation', state: 'failure', description: 'BLOCK — stale', updated_at: '2026-11-19T11:00:00.000Z' },
            ],
          },
        };
      }
      if (url.includes('/check-runs')) {
        return {
          status: 200,
          data: {
            check_runs: [
              { name: 'maintainer · verdict report', head_sha: HEAD, status: 'completed', conclusion: 'neutral', completed_at: '2026-11-19T12:02:00.000Z', output: { summary: '- `identity_bound_approval_missing`\n- `base_not_current`' } },
            ],
          },
        };
      }
      return undefined;
    }, posted);
    const r = await sm.postMaintainerAttestation(api, 'o', 'r', 58, VALID_ARGS);
    expect(r.posted).toBe(true);
    expect(r.gateGreen).toBe(false);
    expect(r.gateReasons).toEqual(['identity_bound_approval_missing', 'base_not_current']);
  });

  it('MAJOR 3: refuses when headSha is omitted (prevents head-move race)', async () => {
    const posted: any[] = [];
    const api = apiFor(routesFor(), posted);
    const { headSha: _omitted, ...noHead } = VALID_ARGS;
    const r = await sm.postMaintainerAttestation(api, 'o', 'r', 58, noHead);
    expect(r.posted).toBe(false);
    expect(r.reason).toContain('headSha is required');
    expect(posted).toHaveLength(0);
  });

  it('CYCLE 32 MAJOR 1 (dedup): reuses a fresh, authorized, integrity-verified equivalent attestation comment (even with reordered findings)', async () => {
    const posted: any[] = [];
    const policyWithAuthor = { ...POLICY, attestation: { ...POLICY.attestation, allowed_attestation_authors: ['pasta-paul'], max_age_hours: 72 } };
    const f1 = { severity: 'minor', summary: 'first', resolved: true };
    const f2 = { severity: 'note', summary: 'second', resolved: true };
    const recentIso = new Date(Date.now() - 5 * 60_000).toISOString();
    const afterIso = new Date(Date.now() - 60_000).toISOString();
    const existingPayload = buildAttestationPayload({
      policy: policyWithAuthor,
      pr: { number: 58, head: { sha: HEAD }, base: { sha: null } },
      args: { ...VALID_ARGS, findings: [f1, f2] },
      now: recentIso,
    });
    const existingBody = renderAttestationComment(existingPayload, 'digby-maintainer-attestation');
    const api = apiFor((url) => {
      if (url.includes('/pulls/')) return { status: 200, data: { number: 58, head: { sha: HEAD }, base: { sha: null } } };
      if (url.includes('/policy.json')) return { status: 200, data: policyWithAuthor };
      if (url.includes('/issues/58/comments')) return { status: 200, data: [{ id: 7777, created_at: recentIso, user: { login: 'pasta-paul' }, body: existingBody }] };
      if (url.includes('/status')) {
        return {
          status: 200,
          data: { statuses: [{ context: 'maintainer · exact-head attestation', state: 'success', description: 'PASS', updated_at: afterIso }] },
        };
      }
      return undefined;
    }, posted);
    const r = await sm.postMaintainerAttestation(api, 'o', 'r', 58, { ...VALID_ARGS, findings: [f2, f1] });
    expect(r.posted).toBe(true);
    expect(r.reused).toBe(true);
    expect(r.commentId).toBe(7777);
    expect(r.gateGreen).toBe(true);
    expect(posted).toHaveLength(0);
  });

  it('MAJOR 1 (pagination): paginates >100 PR comments so dedup finds a fresh attestation on page 2', async () => {
    const posted: any[] = [];
    const recentIso = new Date(Date.now() - 5 * 60_000).toISOString();
    const afterIso = new Date(Date.now() - 60_000).toISOString();
    const existingPayload = buildAttestationPayload({
      policy: POLICY,
      pr: { number: 58, head: { sha: HEAD }, base: { sha: null } },
      args: VALID_ARGS,
      now: recentIso,
    });
    const existingBody = renderAttestationComment(existingPayload, 'digby-maintainer-attestation');
    const page1 = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, created_at: recentIso, user: { login: 'chatter' }, body: `comment ${i}` }));
    const page2 = [{ id: 9001, created_at: recentIso, user: { login: 'pasta-paul' }, body: existingBody }];
    const api = apiFor((url) => {
      if (url.includes('/pulls/')) return { status: 200, data: { number: 58, head: { sha: HEAD }, base: { sha: null } } };
      if (url.includes('/policy.json')) return { status: 200, data: POLICY };
      if (url.includes('/issues/58/comments') && url.includes('&page=1')) return { status: 200, data: page1 };
      if (url.includes('/issues/58/comments') && url.includes('&page=2')) return { status: 200, data: page2 };
      if (url.includes('/status')) {
        return { status: 200, data: { statuses: [{ context: 'maintainer · exact-head attestation', state: 'success', description: 'PASS', updated_at: afterIso }] } };
      }
      return undefined;
    }, posted);
    const r = await sm.postMaintainerAttestation(api, 'o', 'r', 58, VALID_ARGS);
    expect(r.posted).toBe(true);
    expect(r.reused).toBe(true);
    expect(r.commentId).toBe(9001);
    expect(posted).toHaveLength(0);
  });

  it('MAJOR 3 (safe reuse): refuses to reuse expired, unauthorized, tampered, or deficient-args comments and posts fresh instead', async () => {
    const policyStrict = { ...POLICY, attestation: { ...POLICY.attestation, allowed_attestation_authors: ['pasta-paul'], max_age_hours: 72 } };
    const recentIso = new Date(Date.now() - 5 * 60_000).toISOString();
    const expiredIso = new Date(Date.now() - 80 * 3600_000).toISOString();
    const afterIso = new Date(Date.now() + 60_000).toISOString();

    const expiredPayload = buildAttestationPayload({ policy: policyStrict, pr: { number: 58, head: { sha: HEAD }, base: { sha: null } }, args: VALID_ARGS, now: expiredIso });
    const unauthPayload = buildAttestationPayload({ policy: policyStrict, pr: { number: 58, head: { sha: HEAD }, base: { sha: null } }, args: VALID_ARGS, now: recentIso });
    const deficientPayload = buildAttestationPayload({ policy: policyStrict, pr: { number: 58, head: { sha: HEAD }, base: { sha: null } }, args: { ...VALID_ARGS, tests: { fail_first: false } }, now: recentIso });
    const tamperedPayload = { ...unauthPayload, digest: '0000000000000000000000000000000000000000000000000000000000000000' };

    const badComments = [
      { id: 101, created_at: expiredIso, user: { login: 'pasta-paul' }, body: renderAttestationComment(expiredPayload, 'digby-maintainer-attestation') },
      { id: 102, created_at: recentIso, user: { login: 'random-stranger' }, body: renderAttestationComment(unauthPayload, 'digby-maintainer-attestation') },
      { id: 103, created_at: recentIso, user: { login: 'pasta-paul' }, body: renderAttestationComment(deficientPayload, 'digby-maintainer-attestation') },
      { id: 104, created_at: recentIso, user: { login: 'pasta-paul' }, body: renderAttestationComment(tamperedPayload, 'digby-maintainer-attestation') },
    ];

    const posted: any[] = [];
    const api = apiFor((url) => {
      if (url.includes('/pulls/')) return { status: 200, data: { number: 58, head: { sha: HEAD }, base: { sha: null } } };
      if (url.includes('/policy.json')) return { status: 200, data: policyStrict };
      if (url.includes('/issues/58/comments')) return { status: 200, data: badComments };
      if (url.includes('/status')) {
        return { status: 200, data: { statuses: [{ context: 'maintainer · exact-head attestation', state: 'success', description: 'PASS', updated_at: afterIso }] } };
      }
      return undefined;
    }, posted);
    const r = await sm.postMaintainerAttestation(api, 'o', 'r', 58, VALID_ARGS);
    expect(r.posted).toBe(true);
    expect(r.reused).toBeUndefined();
    expect(r.commentId).toBe(4242);
    expect(posted).toHaveLength(1);
  });

  it('MAJOR 3 (rejected-comment escape): posts fresh if the gate already rejected the matching comment artifact', async () => {
    const recentIso = new Date(Date.now() - 10 * 60_000).toISOString();
    const failIso = new Date(Date.now() - 5 * 60_000).toISOString();
    const passIso = new Date(Date.now() + 60_000).toISOString();
    const existingPayload = buildAttestationPayload({ policy: POLICY, pr: { number: 58, head: { sha: HEAD }, base: { sha: null } }, args: VALID_ARGS, now: recentIso });
    const posted: any[] = [];
    let statusCalls = 0;
    const api = apiFor((url) => {
      if (url.includes('/pulls/')) return { status: 200, data: { number: 58, head: { sha: HEAD }, base: { sha: null } } };
      if (url.includes('/policy.json')) return { status: 200, data: POLICY };
      if (url.includes('/issues/58/comments')) return { status: 200, data: [{ id: 8888, created_at: recentIso, user: { login: 'pasta-paul' }, body: renderAttestationComment(existingPayload, 'digby-maintainer-attestation') }] };
      if (url.includes('/status')) {
        statusCalls += 1;
        if (statusCalls === 1) {
          return { status: 200, data: { statuses: [{ context: 'maintainer · exact-head attestation', state: 'failure', description: 'BLOCK — 1 reason(s): attestation_expired', updated_at: failIso }] } };
        }
        return { status: 200, data: { statuses: [{ context: 'maintainer · exact-head attestation', state: 'success', description: 'PASS', updated_at: passIso }] } };
      }
      return undefined;
    }, posted);
    const r = await sm.postMaintainerAttestation(api, 'o', 'r', 58, VALID_ARGS);
    expect(r.posted).toBe(true);
    expect(r.reused).toBeUndefined();
    expect(r.commentId).toBe(4242);
    expect(posted).toHaveLength(1);
  });

  it('CYCLE 32 MAJOR 2 + MINOR: keeps polling on multi-reason transient Commit Status (check_not_green=in_progress + check_missing), and succeeds when CI finishes', async () => {
    const posted: any[] = [];
    let statusCalls = 0;
    const api = apiFor((url) => {
      if (url.includes('/pulls/')) return { status: 200, data: { number: 58, head: { sha: HEAD }, base: { sha: null } } };
      if (url.includes('/policy.json')) return { status: 200, data: POLICY };
      if (url.includes('/status')) {
        statusCalls += 1;
        if (statusCalls === 1) {
          return {
            status: 200,
            data: { statuses: [{ context: 'maintainer · exact-head attestation', state: 'failure', description: 'BLOCK — 2 reason(s): check_not_green:backend · jest=in_progress, check_missing:frontend · build', updated_at: '2026-11-19T12:00:30.000Z' }] },
          };
        }
        return {
          status: 200,
          data: { statuses: [{ context: 'maintainer · exact-head attestation', state: 'success', description: 'PASS', updated_at: '2026-11-19T12:02:00.000Z' }] },
        };
      }
      return undefined;
    }, posted);
    const r = await sm.postMaintainerAttestation(api, 'o', 'r', 58, VALID_ARGS);
    expect(r.posted).toBe(true);
    expect(r.gateGreen).toBe(true);
    expect(statusCalls).toBe(2);
    expect(posted).toHaveLength(1);
  });

  it('CYCLE 32 MINORS: accepts abbreviated headSha prefix, honors policy.report_check_name, and refuses policy missing self_check_name without sleeping', async () => {
    const posted: any[] = [];
    const customPolicy = { ...POLICY, report_check_name: 'custom · report' };
    const api = apiFor((url) => {
      if (url.includes('/pulls/')) return { status: 200, data: { number: 58, head: { sha: HEAD }, base: { sha: null } } };
      if (url.includes('/policy.json')) return { status: 200, data: customPolicy };
      if (url.includes('/status')) {
        return { status: 200, data: { statuses: [{ context: 'maintainer · exact-head attestation', state: 'failure', description: 'BLOCK', updated_at: '2026-11-19T12:01:00.000Z' }] } };
      }
      if (url.includes('/check-runs')) {
        return { status: 200, data: { check_runs: [{ name: 'custom · report', head_sha: HEAD, status: 'completed', conclusion: 'neutral', completed_at: '2026-11-19T12:01:00.000Z', output: { summary: '- `base_not_current`' } }] } };
      }
      return undefined;
    }, posted);
    const r = await sm.postMaintainerAttestation(api, 'o', 'r', 58, { ...VALID_ARGS, headSha: HEAD.slice(0, 10) });
    expect(r.posted).toBe(true);
    expect(r.gateReasons).toEqual(['base_not_current']);

    const posted2: any[] = [];
    const apiNoSelfCheck = apiFor((url) => {
      if (url.includes('/pulls/')) return { status: 200, data: { number: 58, head: { sha: HEAD }, base: { sha: null } } };
      if (url.includes('/policy.json')) return { status: 200, data: { schema_version: 1, attestation: { schema_version: 1, marker: 'm' } } };
      return undefined;
    }, posted2);
    const r2 = await sm.postMaintainerAttestation(apiNoSelfCheck, 'o', 'r', 58, VALID_ARGS);
    expect(r2.posted).toBe(false);
    expect(r2.reason).toContain('self_check_name');
    expect(posted2).toHaveLength(0);
  });
});
