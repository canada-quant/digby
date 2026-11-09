/**
 * G2.5 red-window MERGE-TIME gate (feedback ticket 2bccefe0, 2026-10-18) —
 * the merge-time FRESH verdict the PR-head guard check cannot provide.
 *
 * THE GAP THIS CLOSES (PR #1754, the 2026-10-18 15:11–15:37Z window): the
 * red-window guard (scripts/deploy/red-window-guard.sh via
 * .github/workflows/red-window-guard.yml) mints its verdict on the PR HEAD
 * at push time, and the platform's merge gate (G2) reads only the check-run
 * CONCLUSION — so a merge can land inside an open red window by riding a
 * verdict minted BEFORE the window opened: #1754 merged 15:16:54Z carrying
 * a guard SUCCESS minted 15:07:18Z (run 39139038689) while main's deploy
 * run 39139333344 had already concluded failure at 15:16:04Z — 50 seconds
 * of observable red a fresh read would have caught. The guard workflow
 * itself ARMED CORRECTLY and HELD for every merge whose verdict was minted
 * inside the window (docs lane 881326a8 was blocked 15:24:46Z).
 *
 * This leaf classifies main's window state from a LIVE Actions snapshot at
 * MERGE time — the same single-source rule the script's jq implements:
 *   - ANY deploy.yml run on the target branch still ACTIVE (queued /
 *     in_progress / pending-hole) → UNPROVEN. The verdict still CARRIES the
 *     newest CONCLUDED run it shadows (ticket 5e3453bb): only a completed run
 *     can CLEAR a window, so an active run may not launder a red one.
 *     `self-merge.service.ts` G2.5 refuses when the shadow is RED (as a TIMING
 *     class, so the merge intent holds and lands the merge once the wave
 *     concludes CLEAN) and admits a CLEAN shadow — holding every coalescing
 *     wave would stall the fleet behind the serialized ~40-min deploy queue
 *     (measured 86.4 % occupancy, 2026-11-02T22:56Z..2026-11-04T04:39Z).
 *   - else the NEWEST COMPLETED run by CONCLUSION time (updated_at — a
 *     long-running older run can conclude after a newer one); conclusion
 *     'failure' → RED (the window) UNLESS a COMPLETED success proves the
 *     relevant head actually deployed (RWG-1, 2026-11-08 — see below);
 *     anything else (success / cancelled — cancelled = a coalesced wave, the
 *     newer run carries the commit — / timed_out) → CLEAN;
 *   - no completed runs at all → CLEAN (fresh repo).
 *
 * RWG-1 DEPLOY PROOF (2026-11-08): a RED conclusion is DEFEATED when a
 * COMPLETED `success` in the same single snapshot ran on the SAME head_sha as
 * the newest completed (failing) run, or on the current base head. Live shape
 * that forced it: run 42466352018 SUCCEEDED on 9dcf17e8 at 09:46:39Z, then a
 * redundant 42466833865 FAILED on that SAME sha at 09:50:04Z — the gate read
 * RED and refused PR #2743 while every box served 9dcf17e8 and nothing was in
 * flight. A duplicate run of the same workflow on the same commit failing says
 * the RE-RUN broke, not that the deliverable regressed. This is NOT a
 * weakening: the proof must be an actual success on that exact sha (or on the
 * head), and a newest failure with NO such proof still answers RED (the
 * 2026-09-24 incident shape, and "main advanced past a failed deploy with
 * nothing green since").
 *
 * PARITY CONTRACT: the selection rule mirrors scripts/deploy/red-window-guard.sh
 * VERBATIM (one unfiltered `actions/runs?per_page=100` snapshot, client-side
 * path+branch filter, newest-completed-by-updated_at). The parity pin
 * (red-window-merge-gate.2bccefe0.test.ts) reads the SHIPPED script and
 * fails when its jq decision arms change, so this mirror cannot drift
 * silently — edit the script and this leaf together.
 *
 * DELIBERATE ASYMMETRY (ticket 5e3453bb): the script's jq still answers a bare
 * "unproven none none none none" for an active run, because at PUSH time it can
 * afford to be lenient — the check re-runs on every push and the deploy queue is
 * busy most of the day. This leaf carries the shadowed verdict because it feeds
 * the MERGE-time gate, which is the last word before a merge lands: it may be
 * STRICTER than the check (it is, above) and must never be laxer. Both surfaces
 * still agree on 'red' and 'clean'; only the unproven detail differs, and the
 * leaf only ever ADDS a refusal there.
 *
 * The gate itself (I/O, labels, base-branch scope, refusal shape) lives in
 * self-merge.service.ts G2.5 — this file is pure helpers only, same shape
 * as detector-change-guard.ts. Kill switch: RED_WINDOW_MERGE_GATE_DISABLED=1.
 */

/** The deploy workflow the window watches (same path the script pins). */
export const DEPLOY_WORKFLOW_PATH = '.github/workflows/deploy.yml';

/** The PR label that lawfully overrides a red window (deploy-repair PRs). */
export const DEPLOY_FIX_LABEL = 'deploy-fix';

export function redWindowMergeGateDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = String(env.RED_WINDOW_MERGE_GATE_DISABLED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}

/** A deploy.yml run row from the Actions list-runs snapshot (the fields the
 *  script's jq reads; extra API fields are ignored). */
export interface RedWindowRun {
  id?: number | string | null;
  status?: string | null;
  conclusion?: string | null;
  head_sha?: string | null;
  head_branch?: string | null;
  path?: string | null;
  updated_at?: string | null;
}

export type RedWindowState = 'red' | 'clean' | 'unproven';

export interface RedWindowVerdict {
  state: RedWindowState;
  /** The newest completed run the verdict rests on (absent on a fresh repo).
   *  When a deploy PROOF defeats a failure (RWG-1) this names the proving
   *  SUCCESS, not the defeated failing run. */
  runId?: string;
  runSha?: string;
  conclusion?: string;
  concludedAt?: string;
  /**
   * RWG-1 (2026-11-08): the redundant FAILING run whose failure was DEFEATED
   * by `runId`'s success on the same head (or on the current base head).
   * Absent when no proof was needed or found. Purely diagnostic — the verdict
   * itself is already `clean`, and self-merge's unproven-shadow arm keys on
   * `conclusion`, which is the proof's `success` in this case.
   */
  defeatedRunId?: string;
  /**
   * UNPROVEN only: how many deploy runs on the branch are still ACTIVE (the
   * reason the window cannot be read). Ticket 5e3453bb.
   */
  activeRuns?: number;
}

/**
 * Classify the red-window state of a branch from ONE unfiltered Actions
 * snapshot — the jq selection rule of red-window-guard.sh, mirrored. Pure.
 *
 * @param runs  every workflow run row the snapshot returned (all workflows,
 *              all branches — the filter is applied here, exactly like the
 *              script's `map(select(.path == $dpath and .head_branch == …))`).
 * @param branchRef the branch whose deploy signal is the window (the PR's
 *        base ref — 'main' for this repo; the script hard-codes main because
 *        it ships in this repo).
 * @param baseHeadSha the current head commit of that branch (the script reads
 *        `branches/main`; the merge-time caller passes the PR's `base.sha`).
 *        A COMPLETED success on this sha proves the head deployed even when
 *        the newest completed run's own sha was superseded. Omitted ⇒ the
 *        proof arm only matches the newest run's own head_sha.
 */
export function classifyRedWindow(runs: RedWindowRun[], branchRef: string, baseHeadSha?: string): RedWindowVerdict {
  const onBranch: RedWindowRun[] = (Array.isArray(runs) ? runs : []).filter(
    (r) => String(r?.path ?? '') === DEPLOY_WORKFLOW_PATH && String(r?.head_branch ?? '') === String(branchRef ?? ''),
  );
  // The newest COMPLETED run by CONCLUSION time (updated_at): a long-running
  // older run can conclude after a newer one, and the jq's sort_by is the same
  // lexicographic ISO-8601 Z-suffix sort reproduced here.
  const completed = onBranch
    .filter((r) => String(r?.status ?? '') === 'completed')
    .sort((a, b) => String(b?.updated_at ?? '').localeCompare(String(a?.updated_at ?? '')));
  const newest = completed[0];
  const newestFailed = !!newest && String(newest.conclusion ?? '') === 'failure';
  const head = String(baseHeadSha ?? '');
  // RWG-1 deploy proof: a COMPLETED success on the newest run's own sha, or on
  // the branch head, defeats a failure — the redundant-re-run shape (live
  // 2026-11-08: 42466352018 success on 9dcf17e8 09:46:39Z, duplicate
  // 42466833865 failure on that same sha 09:50:04Z). Scanned over the WHOLE
  // newest-first list (the jq does the same), so an out-of-order updated_at
  // cannot hide it. It must be an actual SUCCESS row on one of those shas: a
  // green on an unrelated commit proves nothing, and a newest failure with no
  // such row stays RED (the 2026-09-24 incident shape).
  // Review F3 (2026-11-08): the sha comparison requires a NON-EMPTY sha on both
  // sides. Without that, two rows whose head_sha is null compare equal and a
  // null-sha success would fabricate a proof — the one place this arm could
  // invert the fail-closed direction. Not reachable on deploy.yml (always a
  // real sha) but cheap to close.
  const newestSha = String(newest?.head_sha ?? '');
  const proof = newestFailed
    ? completed.find((r) => {
      if (String(r?.conclusion ?? '') !== 'success') return false;
      const sha = String(r?.head_sha ?? '');
      if (!sha) return false;
      return (newestSha !== '' && sha === newestSha) || (head !== '' && sha === head);
    })
    : undefined;
  // The verdict RESTS on the proving success when one exists, else the newest.
  const rested = proof ?? newest;
  const base: RedWindowVerdict = rested
    ? {
      state: newestFailed && !proof ? 'red' : 'clean',
      runId: rested.id != null ? String(rested.id) : undefined,
      runSha: rested.head_sha ? String(rested.head_sha).slice(0, 8) : undefined,
      conclusion: rested.conclusion ? String(rested.conclusion) : undefined,
      concludedAt: rested.updated_at ? String(rested.updated_at) : undefined,
      ...(proof && newest?.id != null ? { defeatedRunId: String(newest.id) } : {}),
    }
    : { state: 'clean' };

  // ANY active run shadows everything older going FORWARD — the jq's rule, kept
  // for parity with red-window-guard.sh. But an active run does NOT erase the
  // newest CONCLUDED verdict: only a completed run can clear a red window
  // (ticket 5e3453bb). The verdict therefore CARRIES that shadow (runId /
  // conclusion / concludedAt) so the merge-time gate can tell a benign
  // coalescing wave (clean shadow) from an in-flight run LAUNDERING a red
  // window — the fail-open this leaf used to hand back as a bare 'unproven'.
  const active = onBranch.filter((r) => String(r?.status ?? '') !== 'completed');
  if (active.length) {
    return { ...base, state: 'unproven', activeRuns: active.length };
  }
  if (!newest) return { state: 'clean' };
  // `base` already carries the post-proof verdict: RWG-1 leaves it 'clean' (with
  // the proving success in runId and the defeated failure in defeatedRunId)
  // when a completed success proves the head deployed, and 'red' otherwise. So
  // an in-flight wave over a DEFEATED failure shadows a CLEAN verdict — it is
  // the ordinary coalescing wave and must not be turned back into a refusal
  // (which would re-introduce RWG-1's false red one layer down).
  return base;
}
