/**
 * REPLAY TEST — ticket a36d6cb2 (2026-11-13): "Post-deploy done-bar refuses to
 * close a TEST-ONLY fix whose sha is main head — ticket stuck in_progress
 * forever until an unrelated code merge rolls boxes".
 *
 * THE MISHAP, AS MECHANICALLY REPRODUCED (evidence read 2026-11-13T11:21Z on
 * ticket 7397c36b): the fix squash cfbe8fba WAS main head and CI-green, and its
 * whole diff was `src/modules/crossmodel/platform/owner-questions.*.test.ts`.
 * The machine `done` close was refused verbatim: "no box runs the fix sha
 * cfbe8fba, main head (cfbe8fba) or a descendant of the fix; boxes report
 * 05e6e034, 05e6e034, 6c24e3ba, …". That refusal could never be satisfied:
 * a `*.test.ts` is hash-EXCLUDED from scripts/deploy/deploy-coding-worker.sh's
 * input hash, so no deploy wave fires and no box is ever BUILT FROM that sha —
 * the deploy view itself classifies every lagging box as kind 'expected' ("the
 * un-rolled delta is a backend test-only or docs-only wave … the skip is by
 * design"). Every replay-test / pin-suite / contract-test fix therefore showed
 * as open work forever, or was closed by spending an owner-anchored run.
 *
 * WHAT THIS FILE PINS
 *  (1) REPLAY of the exact stranding: merged fix == main head, diff = one
 *      `*.test.ts` ⇒ the gate is SATISFIED (it used to refuse), and the reason
 *      says why the strict proof can never exist for it.
 *  (2) THE STRICT BAR IS UNCHANGED for a fix that touches a deploy input: a
 *      backend source path (or the compose file) keeps the pre-fix refusal.
 *  (3) every ambiguity fails CLOSED: no file list, a truncated list, an
 *      unreadable commit — all still refuse.
 *  (4) the kill switch restores the pre-a36d6cb2 behaviour byte-for-byte.
 *  (5) DETECTOR-RECALL REPLAY — this is a LENIENCY change on an evidence gate,
 *      so the gate's PRIOR true positives must still FIRE: a deploy-input
 *      change with no box on it is still refused, a box on a descendant is
 *      still accepted, and a FAILED liveness probe is still refused (it is not
 *      waived by the new exemption).
 */

jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() } }));

const mockPrisma: any = { loopMetric: { findMany: jest.fn() } };
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));

const mockGetValidToken = jest.fn();
jest.mock('../github/token-manager', () => ({ __esModule: true, getValidToken: mockGetValidToken }));

import { resolveFixStateFromEvidence } from './fix-state';
import { pathShipsNoImage, isNonDeployingChange, isWorkerDeployInput } from '../fleet/deploy-inputs';

const TICKET = 'a36d6cb2-8350-486a-bb8c-e831f5ed37a2';
/** The stranded fix squash (7397c36b's PR #18) — main head in the incident. */
const FIX = 'cfbe8fba00000000000000000000000000000000';
/** The boxes' reported shas in the refusal text — all BEFORE the fix. */
const BOX_OLD = '05e6e034';
/** The incident's actual diff: one owner-questions test file. */
const TEST_ONLY_FILES = [
  { filename: 'backend/src/modules/crossmodel/platform/owner-questions.7397c36b.test.ts' },
];
const BACKEND_SOURCE_FILE = [{ filename: 'backend/src/modules/crossmodel/platform/owner-questions.ts' }];

/** box_health rows: the fleet's real shape in the incident — every box on an OLD sha. */
const oldBoxRows = () => [{ createdAt: new Date(), meta: { host: 'box-a', process: 'worker', sha: BOX_OLD } }];

/**
 * Route-based GitHub stub. Every URL is recorded. `commitFiles` is the fix
 * commit's `files` array (undefined = the route 404s, the unreadable shape).
 */
function fakeGithub(opts: { commitFiles?: Array<{ filename: string }>; commitTruncated?: boolean; boxCompare?: string; mainHead?: string; probeBody?: string } = {}) {
  const calls: string[] = [];
  const impl = (async (url: any) => {
    const s = String(url);
    calls.push(s);
    const json = (status: number, body: any) => ({ status, ok: status < 400, json: async () => body }) as any;
    if (s.includes(`/compare/${FIX}...main`)) return json(200, { status: 'ahead' }); // main is ahead of the fix ⇒ merged
    if (s.endsWith('/commits/main')) return json(200, { sha: opts.mainHead ?? FIX });
    if (s.includes(`/commits/${FIX}`)) {
      if (opts.commitFiles === undefined) return json(404, { message: 'Not Found' });
      return json(200, { sha: FIX, files: opts.commitFiles, ...(opts.commitTruncated ? { truncated: true } : {}) });
    }
    const cmp = /\/compare\/[0-9a-f]+\.\.\.([0-9a-f]+)$/.exec(s);
    if (cmp) return json(200, { status: opts.boxCompare ?? 'behind' });
    if (/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+$/.test(s)) return json(200, { private: true });
    return json(404, {});
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const ENV = { ...process.env };

beforeAll(() => {
  delete process.env.DIGBY_INSTANCE;
  delete process.env.GITHUB_REPO_SLUG;
  delete process.env.FIX_STATE_EVIDENCE_REPO_DISABLED;
  delete process.env.FIX_STATE_LIVENESS_PROBE_DISABLED;
  delete process.env.FIX_STATE_BOX_ANCESTRY_DISABLED;
  delete process.env.FIX_STATE_NON_DEPLOYING_EXEMPT_DISABLED;
  process.env.TICKET_LANE_PROJECT_ID = 'proj-lane-home';
});

afterAll(() => {
  process.env = ENV;
});

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.FIX_STATE_NON_DEPLOYING_EXEMPT_DISABLED;
  mockGetValidToken.mockResolvedValue('tok');
  mockPrisma.loopMetric.findMany.mockResolvedValue(oldBoxRows());
});

describe('ticket a36d6cb2 — a test-only fix whose sha is main head is LIVE on merge', () => {
  it('REPLAY: merged ∧ main head ∧ a *.test.ts-only diff ⇒ the gate is SATISFIED (it refused before the fix)', async () => {
    const gh = fakeGithub({ commitFiles: TEST_ONLY_FILES, mainHead: FIX });
    const st = await resolveFixStateFromEvidence({ id: TICKET, userId: 'u1' }, { commitSha: FIX }, { fetchImpl: gh.impl });

    // The pre-fix (and still-correct) half is reported: the fix IS merged.
    expect(st.reason).toContain('is an ancestor of origin/main');
    // The stranding's own evidence is still narrated — no box runs the fix…
    expect(st.reason).toContain(`no box runs the fix sha ${FIX.slice(0, 8)}`);
    // …and the exemption turns that from a refusal into a proof, naming WHY.
    expect(st.fixLive).toBe(true);
    expect(st.reason).toContain('ships in no image');
    expect(st.reason).toContain('no wave can ever be built from this sha');
    expect(st.reason).toContain('main head carries it on merge');
    // It read the FIX COMMIT's own file list — the primary source, not a guess.
    expect(gh.calls.some((u) => u.includes(`/commits/${FIX}`))).toBe(true);
  });

  it('a markdown-only fix at the repo ROOT takes the same exemption', async () => {
    const gh = fakeGithub({ commitFiles: [{ filename: 'README.md' }, { filename: 'AGENTS.md' }] });
    const st = await resolveFixStateFromEvidence({ id: TICKET, userId: 'u1' }, { commitSha: FIX }, { fetchImpl: gh.impl });
    expect(st.fixLive).toBe(true);
    expect(st.reason).toContain('ships in no image');
  });

  it('a mixed test + root-markdown diff is still exempt', async () => {
    const gh = fakeGithub({
      commitFiles: [...TEST_ONLY_FILES, { filename: 'README.md' }, { filename: '.digby/notes/learnings.md' }],
    });
    const st = await resolveFixStateFromEvidence({ id: TICKET, userId: 'u1' }, { commitSha: FIX }, { fetchImpl: gh.impl });
    expect(st.fixLive).toBe(true);
  });

  it('SECOND BLOCKING review finding: docs/ is NOT exempt — the frontend help mirror bakes it', async () => {
    // frontend/scripts/sync-help-docs.mjs mirrors ten docs/*.md into
    // frontend/content/help/*.md; frontend/Dockerfile bakes that dir and
    // frontend/lib/help-docs.ts serves it at request time. So a docs-only
    // change DOES reach a running container — through the frontend, not the
    // worker — and no wave in this pipeline rebuilds the frontend.
    const gh = fakeGithub({ commitFiles: [{ filename: 'docs/SELF_HOST.md' }] });
    const st = await resolveFixStateFromEvidence({ id: TICKET, userId: 'u1' }, { commitSha: FIX }, { fetchImpl: gh.impl });
    expect(st.fixLive).toBe(false);
    expect(st.reason).toContain('must be proven live the strict way');
  });

  it('KILL SWITCH: FIX_STATE_NON_DEPLOYING_EXEMPT_DISABLED=1 restores the pre-a36d6cb2 refusal byte-for-byte', async () => {
    process.env.FIX_STATE_NON_DEPLOYING_EXEMPT_DISABLED = '1';
    const gh = fakeGithub({ commitFiles: TEST_ONLY_FILES, mainHead: FIX });
    const st = await resolveFixStateFromEvidence({ id: TICKET, userId: 'u1' }, { commitSha: FIX }, { fetchImpl: gh.impl });
    expect(st.fixLive).toBe(false);
    expect(st.reason).toContain(`no box runs the fix sha ${FIX.slice(0, 8)}`);
    // The exemption never even reads the commit — the pre-fix call shape is intact.
    expect(gh.calls.some((u) => u.includes(`/commits/${FIX}`))).toBe(false);
  });
});

describe('ticket a36d6cb2 — THE STRICT BAR IS UNCHANGED for a fix that touches a deploy input', () => {
  it('a backend SOURCE file in the diff keeps the refusal (a wave must roll for it)', async () => {
    const gh = fakeGithub({ commitFiles: BACKEND_SOURCE_FILE, mainHead: FIX });
    const st = await resolveFixStateFromEvidence({ id: TICKET, userId: 'u1' }, { commitSha: FIX }, { fetchImpl: gh.impl });
    expect(st.fixLive).toBe(false);
    expect(st.reason).toContain('must be proven live the strict way');
    expect(st.reason).toContain('owner-questions.ts');
  });

  it('one source file among test files still keeps the refusal (the exemption needs EVERY path to be non-deploying)', async () => {
    const gh = fakeGithub({ commitFiles: [...TEST_ONLY_FILES, ...BACKEND_SOURCE_FILE] });
    const st = await resolveFixStateFromEvidence({ id: TICKET, userId: 'u1' }, { commitSha: FIX }, { fetchImpl: gh.impl });
    expect(st.fixLive).toBe(false);
  });

  it('the compose file (a worker runtime-env input) keeps the refusal', async () => {
    const gh = fakeGithub({ commitFiles: [{ filename: 'docker-compose.app.yml' }] });
    const st = await resolveFixStateFromEvidence({ id: TICKET, userId: 'u1' }, { commitSha: FIX }, { fetchImpl: gh.impl });
    expect(st.fixLive).toBe(false);
  });

  it('a frontend change ships in the frontend image, so it is NOT exempt', async () => {
    const gh = fakeGithub({ commitFiles: [{ filename: 'frontend/lib/sw-version.ts' }] });
    const st = await resolveFixStateFromEvidence({ id: TICKET, userId: 'u1' }, { commitSha: FIX }, { fetchImpl: gh.impl });
    expect(st.fixLive).toBe(false);
  });
});

describe('ticket a36d6cb2 — every ambiguity fails CLOSED', () => {
  it('an unreadable commit (404) is NOT proof that nothing deployed', async () => {
    const gh = fakeGithub({ commitFiles: undefined });
    const st = await resolveFixStateFromEvidence({ id: TICKET, userId: 'u1' }, { commitSha: FIX }, { fetchImpl: gh.impl });
    expect(st.fixLive).toBe(false);
    expect(st.reason).toContain('file list is unavailable');
  });

  it('an empty file list is NOT proof', async () => {
    const gh = fakeGithub({ commitFiles: [] });
    const st = await resolveFixStateFromEvidence({ id: TICKET, userId: 'u1' }, { commitSha: FIX }, { fetchImpl: gh.impl });
    expect(st.fixLive).toBe(false);
    expect(st.reason).toContain('no changed files');
  });

  it('a list at GitHub\'s 300-file cap may be TRUNCATED, so it is not proof either', async () => {
    const atCap = Array.from({ length: 300 }, (_, i) => ({ filename: `backend/src/x${i}.test.ts` }));
    const gh = fakeGithub({ commitFiles: atCap });
    const st = await resolveFixStateFromEvidence({ id: TICKET, userId: 'u1' }, { commitSha: FIX }, { fetchImpl: gh.impl });
    expect(st.fixLive).toBe(false);
    expect(st.reason).toContain('truncated');
  });
});

describe('DETECTOR-RECALL REPLAY — the done-bar\'s PRIOR true positives still FIRE after the leniency', () => {
  it('a box on a DESCENDANT of the fix still proves it live, with its own reason (unchanged)', async () => {
    const boxSha = '9d94558b';
    mockPrisma.loopMetric.findMany.mockResolvedValue([{ createdAt: new Date(), meta: { host: 'box-a', process: 'worker', sha: boxSha } }]);
    // No commit-file route needed: the ancestor proof fires before the exemption.
    const gh = fakeGithub({ boxCompare: 'ahead' });
    const st = await resolveFixStateFromEvidence({ id: TICKET, userId: 'u1' }, { commitSha: FIX }, { fetchImpl: gh.impl });
    expect(st.fixLive).toBe(true);
    expect(st.reason).toContain('carries the fix');
    // The exemption is never consulted — the existing proof wins unchanged.
    expect(gh.calls.some((u) => u.includes(`/commits/${FIX}`))).toBe(false);
  });

  it('a deploy-input change with no box on it is STILL refused (the true positive the bar exists for)', async () => {
    const gh = fakeGithub({ commitFiles: [{ filename: 'backend/src/modules/crossmodel/feedback/fix-state.ts' }], mainHead: FIX });
    const st = await resolveFixStateFromEvidence({ id: TICKET, userId: 'u1' }, { commitSha: FIX }, { fetchImpl: gh.impl });
    expect(st.fixLive).toBe(false);
    expect(st.reason).toContain(`no box runs the fix sha ${FIX.slice(0, 8)}`);
  });

  it('a recorded liveness probe that FAILED is not waived by the exemption (a surface that dropped the fix still refuses)', async () => {
    const probeFetchImpl = jest.fn(async () => ({ status: 200, ok: true, headers: { get: () => null }, text: async () => 'nothing shipped here', json: async () => ({}) })) as any;
    const gh = fakeGithub({ commitFiles: TEST_ONLY_FILES });
    const st = await resolveFixStateFromEvidence(
      { id: TICKET, userId: 'u1' },
      { commitSha: FIX, livenessProbe: { url: 'https://example.test/', expect: ['Save to My Decks'] } },
      {
        fetchImpl: gh.impl,
        probeFetchImpl,
        doLookup: (jest.fn(async () => [{ address: '76.76.21.21', family: 4 }]) as unknown) as any,
      },
    );
    expect(st.fixLive).toBe(false);
    // The probe's refusal is the verdict — the exemption never overrides it.
    expect(gh.calls.some((u) => u.includes(`/commits/${FIX}`))).toBe(false);
  });
});

describe('deploy-inputs leaf (one definition shared by the done-bar and the deploy view)', () => {
  it('isWorkerDeployInput mirrors deploy-coding-worker.sh: backend source + the compose file only', () => {
    expect(isWorkerDeployInput('backend/src/modules/crossmodel/feedback/fix-state.ts')).toBe(true);
    expect(isWorkerDeployInput('backend/prisma/schema.prisma')).toBe(true);
    expect(isWorkerDeployInput('docker-compose.app.yml')).toBe(true);
    // …and the exclusions the script's find(1) makes.
    expect(isWorkerDeployInput('backend/src/x.test.ts')).toBe(false);
    expect(isWorkerDeployInput('backend/README.md')).toBe(false);
    expect(isWorkerDeployInput('backend/.env.local')).toBe(false);
    expect(isWorkerDeployInput('backend/dist/x.js')).toBe(false);
    expect(isWorkerDeployInput('frontend/lib/sw.js')).toBe(false);
    expect(isWorkerDeployInput('docs/FRAMEWORK_OPERATOR.md')).toBe(false);
  });

  it('pathShipsNoImage is NARROW: allow-list of locations, never a bare suffix', () => {
    expect(pathShipsNoImage('backend/src/modules/x/y.test.ts')).toBe(true);
    // The deploy script's hash excludes `*.test.ts` ONLY — a backend .py file
    // (even a pytest one) is still in the input hash, so the BELT keeps it
    // strict and a wave proves it.
    expect(pathShipsNoImage('backend/src/y_test.py')).toBe(false);
    expect(pathShipsNoImage('README.md')).toBe(true);
    expect(pathShipsNoImage('.digby/notes/learnings.md')).toBe(true);
    // docs/ is STRICT — frontend/scripts/sync-help-docs.mjs mirrors ten of its
    // files into the baked, request-time-served frontend help content.
    expect(pathShipsNoImage('docs/OPERATOR.md')).toBe(false);
    // Not exempt — each of these is built, shipped or wired somewhere.
    expect(pathShipsNoImage('backend/src/x.ts')).toBe(false);
    // A *.spec.ts under backend/ is NOT hash-excluded by the deploy script, so
    // a wave DOES roll for it — the strict bar is satisfiable, and it stays.
    expect(pathShipsNoImage('backend/src/modules/x/y.spec.ts')).toBe(false);
    // A __tests__ directory under backend/ is NOT hash-excluded either.
    expect(pathShipsNoImage('backend/src/modules/x/__tests__/y.ts')).toBe(false);
    expect(pathShipsNoImage('frontend/lib/x.ts')).toBe(false);
    expect(pathShipsNoImage('docker-compose.app.yml')).toBe(false);
    expect(pathShipsNoImage('.github/workflows/ci.yml')).toBe(false);
    // `scripts/` is the deploy path (the worker deploy script lives there) — a
    // python test under it is NOT waved through, because no rule here proves
    // scripts/ is outside the deploy machinery. Fail closed.
    expect(pathShipsNoImage('scripts/deploy/x.sh')).toBe(false);
    expect(pathShipsNoImage('scripts/e2e/test_suite.py')).toBe(false);
    // BELT: a path the deploy script counts as a worker input is never exempt,
    // whatever else would match — `backend/docs/**` is a docs DIRECTORY but its
    // .ts files are still backend sources in the input hash.
    expect(pathShipsNoImage('backend/docs/x.ts')).toBe(false);
  });

  it('BLOCKING review finding, pinned: a *.md that is BAKED into an image is NOT exempt', () => {
    // frontend/Dockerfile does `COPY --from=build /app/content ./content` and
    // frontend/lib/help-docs.ts readFileSync()es these at REQUEST time, so a
    // blanket `*.md` rule would let a help-doc fix close as "live" while every
    // deployed frontend kept serving the old text. Suffix rules are the bug.
    expect(pathShipsNoImage('frontend/content/help/self-host.md')).toBe(false);
    expect(pathShipsNoImage('frontend/README.md')).toBe(false);
    expect(pathShipsNoImage('backend-mcp/README.md')).toBe(false);
    // Backend markdown IS hash-excluded by the deploy script, so it stays exempt.
    expect(pathShipsNoImage('backend/README.md')).toBe(true);
    // Root markdown is in no build context (every Dockerfile's context is its
    // own subdirectory) — so it is exempt, and only at the root.
    expect(pathShipsNoImage('README.md')).toBe(true);
    expect(pathShipsNoImage('AGENTS.md')).toBe(true);
    // docs/ is NOT exempt: sync-help-docs.mjs mirrors ten of its files into the
    // frontend content dir the image bakes and serves at request time.
    expect(pathShipsNoImage('docs/FRAMEWORK_OPERATOR.md')).toBe(false);
    expect(pathShipsNoImage('docs/SELF_HOST.md')).toBe(false);
    expect(pathShipsNoImage('packages/ui/docs/readme.md')).toBe(false);
  });

  it('isNonDeployingChange requires a NON-EMPTY list and all-exempt members', () => {
    expect(isNonDeployingChange([{ filename: 'README.md' }])).toBe(true);
    expect(isNonDeployingChange(['README.md', 'backend/src/b.test.ts'])).toBe(true);
    expect(isNonDeployingChange(['README.md', 'backend/src/b.ts'])).toBe(false);
    // docs/ rides the frontend help mirror, so it is never "non-deploying".
    expect(isNonDeployingChange([{ filename: 'docs/a.md' }])).toBe(false);
    expect(isNonDeployingChange([])).toBe(false);
    expect(isNonDeployingChange(null)).toBe(false);
    expect(isNonDeployingChange([{ filename: '' }])).toBe(false);
  });
});