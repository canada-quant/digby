/**
 * REPLAY for ticket 9fd8e492 — "merge_pull_request gives up after 10 min while
 * CI p50 is ~40 min, then reports the still-running head as 'CI is RED'".
 *
 * THE MEASURED INCIDENT (loop_metrics merge_gate_failure, 2026-11-13, read live
 * from the platform's own telemetry and re-verified against the GitHub API):
 *
 *   PR #9  head 779e8761: 08:37:38Z {gate:'ci', cause:'CI still running on the
 *                                  head sha', queued:true, waitKind:'ci_pending'}
 *                        08:39:59Z {via:'merge_intent', cause:'CI is RED on the
 *                                  head sha'}   — SAME head, no new commit
 *   PR #12 head e8373134: 08:37:31Z pending  →  08:39:59Z 'CI is RED'
 *   PR #14 head 65575632: 10:41:45Z {waitedMs:600000, ciP50Ms:2379130}
 *                         10:45:34Z 'CI is RED on the head sha'
 *
 * TWO INDEPENDENT DEFECTS produced that lie. Both are pinned here.
 *
 * (a) A SPURIOUS "STILL RUNNING". The merge gate's G2 read
 *     `GET /commits/<sha>/status` and treated `state: 'pending'` as "CI still
 *     running" WITHOUT checking whether a single legacy status existed. That
 *     endpoint answers `{state:'pending', statuses:[]}` for EVERY commit in a
 *     repo that writes no legacy statuses — which is this repo (verified live
 *     against head 65575632 and e8373134: both `state=pending`, `statuses=0`,
 *     `check-runs not completed = 0`). So EVERY head read as running: the tool
 *     slept its entire WAIT-ONCE budget — `waitedMs: 600000` against the repo's
 *     own `ciP50Ms: 2379130` (~39.7 min) — on heads where nothing had started,
 *     then queued an intent anyway. Pending is evidence ONLY when a status exists.
 *
 * (b) THE GATE'S OWN BOOKKEEPING READ AS CI. The maintainer gate publishes check
 *     runs on the PR head: the verdict `maintainer · exact-head attestation` and
 *     the `gate` job. Both are `completed/failure` for ANY block. The intent's
 *     cheap pre-check (`redRuns` = every completed non-OK run) therefore reported
 *     the gate's own block as a CI failure. Measured on PR #14 head 65575632:
 *     the four CI checks (`backend · typecheck + lint`, `backend · jest`,
 *     `frontend · …`, `secret scan (gitleaks)`) are ALL `success`; the only
 *     failure is the attestation check, whose sole published reason is
 *     `attestation_missing_for_head`. The lane was told "CI is RED on the head
 *     sha — read the failing checks, fix, push": a hunt for a code defect in a
 *     head that was never broken.
 *
 * THE FIX. One pure leaf (`head-ci-verdict.ts`) classifies a head for BOTH merge
 * paths: legacy statuses decide nothing when none exist, the gate's own check
 * runs are never CI evidence (its REASONS are classified, never its conclusion),
 * and a wait is planned from the repo's observed CI duration rather than a
 * constant.
 *
 * THE DISCRIMINATORS (each fails on the old code, passes on the new):
 *  - a ci_pending row with NO failing check yields `{verdict:'waiting'}` — never 'red';
 *  - the PR #14 fixture (4 CI checks green + attestation failure) yields a GATE
 *    block naming `attestation_missing_for_head` — never 'CI is RED';
 *  - a completed head with zero legacy statuses is NOT 'waiting';
 *  - a real failing CI check still yields 'red' (the gate is not weakened);
 *  - a CI p50 longer than the single-wait ceiling skips the sleep (worthWaiting
 *    false) so the intent re-arms on CI completion instead of burning 600 s.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import {
  classifyHeadCi, gateReasonCodes, splitGateReasons, CI_OK_CONCLUSIONS,
  GATE_SELF_CHECK_NAME_DEFAULT, GATE_JOB_CHECK_NAME,
} from './head-ci-verdict';

const HEAD = '655756328a22e872701d7943c8eee7297983543d';
const CI_CHECK_NAMES = [
  'backend · typecheck + lint',
  'backend · jest',
  'frontend · typecheck + lint + test + build',
  'secret scan (gitleaks)',
];
const greenCi = () => CI_CHECK_NAMES.map((name) => ({ name, status: 'completed', conclusion: 'success' }));

/** The published verdict check run, exactly as `summarise()` (gate.mjs) renders it. */
function attestationRun(reasons: string[], conclusion: 'success' | 'failure' | 'neutral') {
  const summary = [
    `**${conclusion === 'success' ? 'PASS' : 'BLOCK'}** — exact-head gate for \`${HEAD}\``,
    '',
    'Blocking reasons:',
    ...reasons.map((r) => `- \`${r}\``),
    '',
    'No attestation bound to this head. See `docs/AUTONOMOUS_MAINTAINER.md` § Attestation.',
  ].join('\n');
  return {
    name: GATE_SELF_CHECK_NAME_DEFAULT, status: 'completed', conclusion,
    output: { title: `${conclusion === 'success' ? 'PASS' : 'BLOCK'} — ${reasons.length} reason(s)`, summary },
  };
}

describe('ticket 9fd8e492 (b) — the gate\'s own bookkeeping is NEVER CI evidence', () => {
  // THE LIVE FIXTURE. Read from the GitHub API this run on PR #14 head 65575632:
  // four CI checks success; ONLY the attestation check failed, with the single
  // published reason `attestation_missing_for_head`.
  const pr14Head = () => [
    ...greenCi(),
    attestationRun(['attestation_missing_for_head'], 'failure'),
    { name: GATE_JOB_CHECK_NAME, status: 'completed', conclusion: 'success' },
  ];

  it('PR #14 head: four green CI checks + an attestation block ⇒ a GATE block naming the reason, NEVER "CI is RED"', () => {
    const v = classifyHeadCi({ checkRuns: pr14Head(), statusCount: 0, combinedStatus: 'pending' });
    expect(v.verdict).toBe('red');
    if (v.verdict !== 'red') throw new Error('unreachable');
    // The defect verbatim: the old intent path said 'CI is RED on the head sha'.
    expect(v.cause).not.toBe('CI is RED on the head sha');
    expect(v.cause).not.toMatch(/^CI is RED/);
    expect(v.kind).toBe('gate');
    expect(v.cause).toContain('attestation_missing_for_head');
  });

  it('the lane is pointed at the GATE, not sent hunting for a code defect in green checks', () => {
    const v = classifyHeadCi({ checkRuns: pr14Head(), statusCount: 0 });
    expect(v.verdict).toBe('red');
    // Every CI check that ran passed — no CI failure may be claimed.
    expect(v.detail.join('\n')).not.toMatch(/backend · jest/);
    expect(v.detail.join('\n')).not.toMatch(/secret scan/);
  });

  it('the `gate` JOB check run is transport, not verdict — its stale red never becomes a CI failure', () => {
    // PR #12 head e8373134 (live): six checks success, a STALE latched `gate` job
    // red, and the published verdict SUCCESS. Reading the job as CI red is the
    // ticket 8a6fa441 latch re-entering through the merge path.
    const v = classifyHeadCi({
      checkRuns: [
        ...greenCi(),
        { name: 'triage', status: 'completed', conclusion: 'success' },
        attestationRun([], 'success'),
        { name: GATE_JOB_CHECK_NAME, status: 'completed', conclusion: 'failure' },
      ],
      statusCount: 0,
    });
    expect(v.verdict).toBe('green');
    expect(v.cause).toBeNull();
  });

  it('a gate verdict that is merely WAITING (all reasons non-terminal) waits — it is never a red', () => {
    const v = classifyHeadCi({
      checkRuns: [...greenCi(), attestationRun(['check_not_green:backend · jest=in_progress'], 'neutral')],
      statusCount: 0,
    });
    expect(v.verdict).toBe('waiting');
    if (v.verdict !== 'waiting') throw new Error('unreachable');
    expect(v.cause).toContain('check_not_green:backend · jest=in_progress');
    expect(v.cause).not.toContain('RED');
  });

  it('a real failing CI check is STILL red — the gate is not weakened by this fix', () => {
    const v = classifyHeadCi({
      checkRuns: [
        ...greenCi().filter((r) => r.name !== 'backend · jest'),
        { name: 'backend · jest', status: 'completed', conclusion: 'failure' },
        attestationRun([], 'success'),
      ],
      statusCount: 0,
    });
    expect(v.verdict).toBe('red');
    if (v.verdict !== 'red') throw new Error('unreachable');
    expect(v.kind).toBe('ci');
    expect(v.cause).toBe('CI is RED on the head sha');
    expect(v.detail.join('\n')).toContain('backend · jest');
  });

  it('an unattested head whose verdict could not be read fails CLOSED (a block, never a pass)', () => {
    const v = classifyHeadCi({
      checkRuns: [
        ...greenCi(),
        { name: GATE_SELF_CHECK_NAME_DEFAULT, status: 'completed', conclusion: 'failure', output: { summary: 'no machine-readable reasons' } },
      ],
      statusCount: 0,
    });
    expect(v.verdict).toBe('red');
    if (v.verdict !== 'red') throw new Error('unreachable');
    expect(v.kind).toBe('gate');
    expect(v.cause).toContain('reasons not published');
  });

  it('gateReasonCodes parses the published markdown and ignores prose', () => {
    const reasons = gateReasonCodes(attestationRun(['a_reason', 'check_not_green:backend · jest=in_progress'], 'failure'));
    expect(reasons).toEqual(['a_reason', 'check_not_green:backend · jest=in_progress']);
    expect(gateReasonCodes(null)).toEqual([]);
    expect(gateReasonCodes({ output: { summary: 'no reasons here' } })).toEqual([]);
  });

  it('splitGateReasons mirrors gate.mjs: only a NON-TERMINAL check verdict is transient; attestation is terminal', () => {
    const { pending, terminal } = splitGateReasons([
      'check_not_green:backend · jest=in_progress',
      'check_not_green:frontend=queued',
      'check_not_green:secret scan (gitleaks)=failure',
      'attestation_missing_for_head',
    ]);
    expect(pending).toEqual(['check_not_green:backend · jest=in_progress', 'check_not_green:frontend=queued']);
    // A stale latched failure and an unattested head are BOTH terminal — the
    // attestation deliberately so (ticket 8a6fa441): the gate's red is the only
    // thing stopping an unattested head from merging.
    expect(terminal).toEqual(['check_not_green:secret scan (gitleaks)=failure', 'attestation_missing_for_head']);
  });
});

describe('ticket 9fd8e492 (a) — a zero-status legacy read is NOT "CI still running"', () => {
  it('LIVE PROOF: a fully-completed head with statusCount 0 is green, despite /status answering state=pending', () => {
    // Verified live on head 65575632 this run: /commits/<sha>/status =>
    // {state:'pending', statuses:[]}, check-runs not completed = 0. The old G2
    // read `combined === 'pending'` and waited the full 600 s ceiling.
    const v = classifyHeadCi({
      checkRuns: [...greenCi(), attestationRun([], 'success')],
      statusCount: 0,          // <-- the discriminator
      combinedStatus: 'pending',
    });
    expect(v.verdict).toBe('green');
  });

  it('a REAL pending legacy status (statusCount > 0) still waits — the legacy signal is honoured when it exists', () => {
    const v = classifyHeadCi({
      checkRuns: [...greenCi()], statusCount: 1, combinedStatus: 'pending',
    });
    expect(v.verdict).toBe('waiting');
  });

  it('a REAL failing legacy status still blocks', () => {
    const v = classifyHeadCi({ checkRuns: [...greenCi()], statusCount: 2, combinedStatus: 'failure' });
    expect(v.verdict).toBe('red');
    if (v.verdict !== 'red') throw new Error('unreachable');
    expect(v.kind).toBe('ci');
  });

  it('an omitted statusCount (the intent\'s cheap pre-check) lets no legacy status decide anything', () => {
    expect(classifyHeadCi({ checkRuns: [...greenCi()], combinedStatus: 'pending' }).verdict).toBe('green');
    expect(classifyHeadCi({ checkRuns: [...greenCi()], combinedStatus: 'failure' }).verdict).toBe('green');
  });

  it('an in-progress CI check still waits, and names the check', () => {
    const v = classifyHeadCi({
      checkRuns: [
        ...greenCi().filter((r) => r.name !== 'backend · jest'),
        { name: 'backend · jest', status: 'in_progress', conclusion: null },
      ],
      statusCount: 0,
    });
    expect(v.verdict).toBe('waiting');
    if (v.verdict !== 'waiting') throw new Error('unreachable');
    expect(v.cause).toContain('still running');
    expect(v.cause).toContain('1 check(s)');
  });

  it('the ticket\'s ci_pending-with-no-failures row classifies as WAITING, never RED', () => {
    // The exact state behind rows 08:37:38Z / 10:41:45Z: an in-progress CI check
    // and nothing failing. The assertion the ticket asks for.
    const v = classifyHeadCi({
      checkRuns: [
        ...greenCi().filter((r) => r.name !== 'backend · jest'),
        { name: 'backend · jest', status: 'in_progress', conclusion: null },
        { name: GATE_SELF_CHECK_NAME_DEFAULT, status: 'completed', conclusion: 'failure', output: { summary: '- `check_not_green:backend · jest=in_progress`' } },
      ],
      statusCount: 0, combinedStatus: 'pending',
    });
    expect(v.verdict).toBe('waiting');
    expect(v.verdict).not.toBe('red');
  });

  it('CI_OK_CONCLUSIONS is the G2 rule verbatim — neutral and skipped are not reds', () => {
    expect([...CI_OK_CONCLUSIONS].sort()).toEqual(['neutral', 'skipped', 'success']);
  });
});

/**
 * REVIEWER ROUND (2026-11-13) — an independent adversarial reviewer tried to break
 * the classifier and found four ways it could be WEAKER than the code it replaced.
 * Each is closed here and pinned, because every one of them is a fail-OPEN path:
 * a head that should block reading green, or a block wearing the wrong story.
 */
describe('reviewer round — the classifier is never weaker than the code it replaced', () => {
  it('P1: a REAL required check named `maintainer · …` is still CI — its red is never swallowed', () => {
    // The broad `maintainer · ` prefix exclusion would hide this on a user project
    // that names a required check that way. Excluding gate ARTIFACTS must never
    // exclude someone else's CI.
    const v = classifyHeadCi({
      checkRuns: [
        ...greenCi().filter((r) => r.name !== 'backend · jest'),
        { name: 'maintainer · smoke', status: 'completed', conclusion: 'failure' },
      ],
      statusCount: 0,
    });
    expect(v.verdict).toBe('red');
    if (v.verdict !== 'red') throw new Error('unreachable');
    expect(v.kind).toBe('ci');
    expect(v.cause).toBe('CI is RED on the head sha');
  });

  it('P6: a legacy status set whose combined state is unreadable blocks — it never defaults open', () => {
    // Old G2 was `statuses.length > 0 && combined !== 'success'` — RED. A partial
    // read answering '' must not become green.
    const v = classifyHeadCi({ checkRuns: [...greenCi()], statusCount: 3, combinedStatus: '' });
    expect(v.verdict).toBe('red');
    if (v.verdict !== 'red') throw new Error('unreachable');
    expect(v.kind).toBe('ci');
  });

  it('P2/P3: a gate that CRASHED (red job, no verdict published) blocks as the GATE, never as "CI is RED"', () => {
    // gateExitCode() exits non-zero exactly when the verdict could not be recorded.
    const v = classifyHeadCi({
      checkRuns: [...greenCi(), { name: GATE_JOB_CHECK_NAME, status: 'completed', conclusion: 'failure' }],
      statusCount: 0,
    });
    expect(v.verdict).toBe('red');
    if (v.verdict !== 'red') throw new Error('unreachable');
    expect(v.kind).toBe('gate');
    expect(v.cause).not.toBe('CI is RED on the head sha');
    expect(v.cause).toContain('could not record a verdict');
  });

  it('P5: duplicate verdict runs resolve NEWEST-first — a stale PASS never outranks the newest BLOCK', () => {
    // Mirrors gate.mjs checkVerdictFor (newest-first). `.find()` (API order) would
    // let a stale PASS publish green on a blocked head.
    const stalePass = { ...attestationRun([], 'success'), completed_at: '2026-11-13T10:00:00Z' };
    const newestBlock = {
      ...attestationRun(['attestation_missing_for_head'], 'failure'),
      completed_at: '2026-11-13T10:30:00Z',
    };
    const v = classifyHeadCi({ checkRuns: [...greenCi(), stalePass, newestBlock], statusCount: 0 });
    expect(v.verdict).toBe('red');
    if (v.verdict !== 'red') throw new Error('unreachable');
    expect(v.cause).toContain('attestation_missing_for_head');
  });

  it('P5 (inverse): a verdict published AFTER a block (a heal) wins, so the head can go green again', () => {
    const olderBlock = {
      ...attestationRun(['attestation_missing_for_head'], 'failure'),
      completed_at: '2026-11-13T10:00:00Z',
    };
    const newerPass = { ...attestationRun([], 'success'), completed_at: '2026-11-13T10:30:00Z' };
    const v = classifyHeadCi({ checkRuns: [...greenCi(), olderBlock, newerPass], statusCount: 0 });
    expect(v.verdict).toBe('green');
  });

  it('a RENAMED verdict run still has its REASONS read — a policy rename never launders an attestation block', () => {
    // policy.json → self_check_name is a reviewable diff; a rename must not turn a
    // blocking verdict into an unrecognised (and therefore ignored) check run.
    const renamed = {
      ...attestationRun(['attestation_missing_for_head'], 'failure'),
      name: 'maintainer · attestation v2',
    };
    const v = classifyHeadCi({ checkRuns: [...greenCi(), renamed], statusCount: 0 });
    expect(v.verdict).toBe('red');
    if (v.verdict !== 'red') throw new Error('unreachable');
    expect(v.kind).toBe('gate');
    expect(v.cause).toContain('attestation_missing_for_head');
  });

  it('a configured gateCheckName override is honoured (the policy seam)', () => {
    const run = { name: 'my-org · verdict', status: 'completed', conclusion: 'failure', output: { summary: '- `attestation_missing_for_head`' } };
    const v = classifyHeadCi({ checkRuns: [...greenCi(), run], statusCount: 0, gateCheckName: 'my-org · verdict' });
    expect(v.verdict).toBe('red');
    if (v.verdict !== 'red') throw new Error('unreachable');
    expect(v.kind).toBe('gate');
  });
});