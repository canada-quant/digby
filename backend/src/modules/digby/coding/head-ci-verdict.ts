/**
 * HEAD-CI VERDICT (ticket 9fd8e492, 2026-11-13) — the ONE pure classifier the
 * two merge paths share: the merge gate's G2 (self-merge.service.evaluateMergeGates)
 * and the merge-intent cron's cheap pre-check (merge-intent.service step 4).
 *
 * WHY THIS EXISTS. Two independent defects were measured live on this repo,
 * 2026-11-13, both producing the SAME user-visible lie ("CI is RED on the head
 * sha") on heads whose code was never at fault:
 *
 * (a) A SPURIOUS "STILL RUNNING". `GET /commits/<sha>/status` answers
 *     `{"state":"pending","total_count":0}` for EVERY commit in this repo — that
 *     endpoint reads LEGACY commit statuses and none are written here. G2 computed
 *     `pending = badRuns.some(not completed) || combined === 'pending'` with no
 *     regard for whether a single status existed, so every head read as "CI still
 *     running". Measured rows (loop_metrics merge_gate_failure, kind ci_pending):
 *     `waitedMs: 600000` against the repo's own `ciP50Ms: 2379130` (~39.7 min) —
 *     the tool spent its entire WAIT-ONCE budget on a head where NOTHING ran, then
 *     queued an intent anyway. Pending is evidence ONLY when a status exists.
 *
 * (b) THE GATE'S OWN BOOKKEEPING READ AS CI. The maintainer gate publishes check
 *     runs on the PR head — the verdict `maintainer · exact-head attestation` and
 *     the `gate` job. Both are `completed/failure` for ANY block, including one
 *     whose only reason is `attestation_missing_for_head` (no CI check failed at
 *     all) or `check_not_green:*=in_progress|queued` (CI merely not finished yet;
 *     ticket 8a6fa441 publishes those `neutral`, but a `failure` published before
 *     that fix is still latched on older heads). Both merge paths counted every
 *     check run on the head as CI evidence, so a head whose four required checks
 *     were ALL green was reported to the lane as a CI failure. Measured on PR #14
 *     head 65575632 (four CI checks success; only `attestation_missing_for_head`
 *     blocking) and PR #12 head e8373134 (six success; a stale latched `gate` job).
 *     The gate's bookkeeping is never CI evidence: it is the gate's OPINION, whose
 *     REASONS are classified here — never its conclusion, which for a `neutral`
 *     pending verdict and a terminal `failure` block is the same field.
 *
 * SAFETY INVARIANT (read before touching this file). This classifier can only
 * ever move a verdict between `waiting` and a BLOCK — it can NEVER admit a head.
 * Both callers merge only after the FULL gate engine passes on the exact head;
 * `waiting` is a retry signal, not a pass. A terminal gate reason
 * (`attestation_missing_for_head`) stays BLOCKING, exactly as ticket 8a6fa441
 * designed it — the defect fixed here is that it was NAMED "CI is RED", which
 * sent lanes to "read the failing checks, fix, push" on code that was never
 * broken. It is now reported by its real reason.
 */

/** A finished check-run with one of these conclusions is not a red check (the G2 gate's own rule). */
export const CI_OK_CONCLUSIONS = ['success', 'neutral', 'skipped'] as const;

/**
 * Check-run verdicts meaning "this check has not finished yet", as opposed to a
 * conclusion that something is actually wrong with the head. Mirrors
 * `.github/maintainer/gate.mjs` NON_TERMINAL_CHECK_VERDICTS — the gate's reason
 * codes carry the verdict after the LAST `=` (`check_not_green:<name>=queued`).
 */
export const NON_TERMINAL_CHECK_VERDICTS: ReadonlySet<string> = new Set([
  'in_progress', 'queued', 'pending', 'waiting', 'requested', 'expected',
]);

/** The gate workflow's own JOB check run — its transport, not its verdict (scripts/maintainer/gate-run.mjs). */
export const GATE_JOB_CHECK_NAME = 'gate';

/** `policy.json → self_check_name` — the ONE check run that carries the gate's verdict. */
export const GATE_SELF_CHECK_NAME_DEFAULT = 'maintainer · exact-head attestation';

/**
 * The gate's verdict check run, under its CONFIGURED name or any renamed variant.
 * `policy.json → self_check_name` is the contract, but a rename is exactly when a
 * hard-coded constant starts lying: a verdict we no longer recognise by exact name
 * must still have its REASONS read (that is the whole point), never be demoted to a
 * plain CI red nor laundered into `green`. A rename is recognised by shape — a
 * `maintainer · …attestation…` run — deliberately NARROWER than the bare
 * `maintainer · ` prefix, which would swallow a user project's real required check
 * of that name and hide a genuine red (reviewer P1, 2026-11-13).
 */
const GATE_VERDICT_PREFIX = 'maintainer · ';

function isGateVerdictRunName(name: string, selfName: string): boolean {
  if (name === selfName) return true;
  return name.startsWith(GATE_VERDICT_PREFIX) && /attestation/i.test(name);
}

/**
 * The NEWEST verdict check run, not the first one in the API's array order.
 * A head can carry several (`gate.mjs` PATCHes, and a re-run mints a fresh run —
 * measured: heads cfbe8fba and 05e6e034 each carried three `gate` job runs).
 * `.find()` would let a stale PASS outrank the newest BLOCK and publish `green`
 * on a blocked head; `gate.mjs` itself sorts newest-first (`checkVerdictFor`),
 * and this mirrors it. Falls back to API order only when no run carries a
 * timestamp. Pure.
 */
function pickNewestVerdictRun<T extends HeadCiCheckRun>(runs: ReadonlyArray<T>, selfName: string): T | null {
  const candidates = runs.filter((r) => {
    const name = String(r?.name ?? '');
    return !!name && isGateVerdictRunName(name, selfName);
  });
  if (!candidates.length) return null;
  const stamp = (r: HeadCiCheckRun): number => {
    for (const key of ['completed_at', 'started_at'] as const) {
      const raw = r?.[key];
      if (typeof raw === 'string' && raw) {
        const at = Date.parse(raw);
        if (Number.isFinite(at)) return at;
      }
    }
    return -1;
  };
  return candidates.reduce((best, r) => (stamp(r) > stamp(best) ? r : best), candidates[0]);
}

/**
 * The reason codes a published gate verdict carries in its markdown summary.
 * `summarise()` (gate.mjs) writes them as `- \`<reason>\`` lines under
 * "Blocking reasons:". Unparseable / reason-less summaries yield [].
 */
export function gateReasonCodes(checkRun: { output?: { summary?: unknown } | null } | null | undefined): string[] {
  const summary = typeof checkRun?.output?.summary === 'string' ? checkRun.output.summary : '';
  if (!summary) return [];
  const out: string[] = [];
  for (const line of summary.split('\n')) {
    const m = line.trim().match(/^-\s+`([^`]+)`$/);
    if (m) out.push(m[1].trim());
  }
  return out;
}

/**
 * Split gate reason codes into TRANSIENT (nothing is wrong yet, the gate simply
 * evaluated before its inputs existed) and TERMINAL (a real refusal). Mirrors
 * gate.mjs pendingBlockReasons(): a `check_not_green:*=` reason is transient only
 * for a NON-TERMINAL check verdict; every other code — `attestation_missing_for_head`
 * included, deliberately — is terminal. Pure.
 */
export function splitGateReasons(reasons: readonly string[]): { pending: string[]; terminal: string[] } {
  const pending: string[] = [];
  const terminal: string[] = [];
  for (const reason of reasons) {
    const s = String(reason ?? '');
    if (!s) continue;
    if (s.startsWith('check_not_green:')) {
      const verdict = s.slice(s.lastIndexOf('=') + 1);
      (NON_TERMINAL_CHECK_VERDICTS.has(verdict) ? pending : terminal).push(s);
    } else {
      terminal.push(s);
    }
  }
  return { pending, terminal };
}

export interface HeadCiCheckRun {
  name?: unknown;
  status?: unknown;
  conclusion?: unknown;
  html_url?: unknown;
  started_at?: unknown;
  completed_at?: unknown;
  output?: { title?: unknown; summary?: unknown } | null;
}

export interface HeadCiInput {
  /** Check runs on the exact PR head (`/commits/<sha>/check-runs`). */
  checkRuns?: ReadonlyArray<HeadCiCheckRun | null | undefined> | null;
  /**
   * `/commits/<sha>/status` → `.statuses.length`. ZERO means the legacy endpoint's
   * `state: "pending"` is an artifact of having no statuses, NOT a running check.
   * Omit when the caller did not read the legacy endpoint (the intent's cheap
   * pre-check) — no legacy status is then allowed to decide anything.
   */
  statusCount?: number | null;
  /** `/commits/<sha>/status` → `.state`. Ignored unless `statusCount > 0`. */
  combinedStatus?: string | null;
  /** `policy.json → self_check_name` override (defaults to GATE_SELF_CHECK_NAME_DEFAULT). */
  gateCheckName?: string | null;
}

export type HeadCiVerdict =
  | { verdict: 'green'; cause: null; detail: string[] }
  | { verdict: 'waiting'; cause: string; detail: string[] }
  | { verdict: 'red'; cause: string; kind: 'ci' | 'gate'; detail: string[] };

/**
 * Classify a PR head's CI. Pure — no I/O, no env beyond the defaults, no imports
 * (so the tool's mocks and the cron's tests load it as-is).
 *
 * Order of decision (each step is a stronger objection than the next):
 *   1. a COMPLETED real CI check with a non-OK conclusion, or a non-empty legacy
 *      status set in `failure`/`error` ⇒ `red` kind 'ci' ("CI is RED");
 *   2. a real CI check still running, or a non-empty legacy status set still
 *      `pending` ⇒ `waiting` ("CI still running");
 *   3. the gate's own published verdict, read as REASONS: all-transient ⇒
 *      `waiting`; any terminal ⇒ `red` kind 'gate' naming the reason(s);
 *   4. otherwise `green`.
 */
export function classifyHeadCi(input: HeadCiInput): HeadCiVerdict {
  const ok = new Set<string>(CI_OK_CONCLUSIONS);
  const runs = Array.isArray(input.checkRuns) ? input.checkRuns.filter((r): r is HeadCiCheckRun => !!r) : [];
  const selfName = String(input.gateCheckName || GATE_SELF_CHECK_NAME_DEFAULT);

  const gateVerdict = pickNewestVerdictRun(runs, selfName);
  // The gate's JOB check run carries the transport result, not the verdict: gate-run
  // exits 0 for any RECORDED verdict and 1 only when it could not record one. So the
  // job is gate-owned ONLY when a verdict check run is present and completed —
  // otherwise its red is the only signal that the verdict never landed (fail closed,
  // and reported as a GATE block: "the gate could not record a verdict" is not a
  // statement about the code — reviewer P2/3, 2026-11-13).
  const verdictRecorded = !!gateVerdict && String(gateVerdict.status ?? '') === 'completed';
  const isGateOwned = (r: HeadCiCheckRun): boolean => {
    const name = String(r?.name ?? '');
    if (!name) return false;
    if (isGateVerdictRunName(name, selfName)) return true;
    return verdictRecorded && name === GATE_JOB_CHECK_NAME;
  };

  const redCi: string[] = [];
  const running: string[] = [];
  // A red `gate` JOB check run with NO recorded verdict is a gate CRASH, not a CI
  // failure: `gateExitCode()` exits non-zero exactly when the verdict could not be
  // published. It must still refuse (fail closed) but must never be told to the
  // lane as "CI is RED on the head sha" (reviewer P2/P3, 2026-11-13).
  const gateCrashed: string[] = [];
  for (const r of runs) {
    const name = String(r?.name ?? 'check');
    if (isGateOwned(r)) continue;
    if (!verdictRecorded && name === GATE_JOB_CHECK_NAME) {
      const crashConclusion = String(r?.conclusion ?? '');
      if (String(r?.status ?? '') === 'completed' && !ok.has(crashConclusion)) {
        gateCrashed.push(`${name}: completed/${crashConclusion || '-'}`);
        continue;
      }
    }
    if (String(r?.status ?? '') !== 'completed') { running.push(name); continue; }
    const conclusion = String(r?.conclusion ?? '');
    if (!ok.has(conclusion)) {
      redCi.push(`${name}: completed/${conclusion || '-'}${r?.html_url ? ` ${String(r.html_url)}` : ''}`);
    }
  }

  // (a) Legacy commit statuses decide NOTHING unless a status actually exists.
  //     `/status` answers `state: "pending", statuses: []` for every commit in a
  //     repo that writes none — treating that as "pending" is what made every head
  //     read as running and burned the whole WAIT-ONCE budget (ticket 9fd8e492).
  //     When statuses DO exist, anything that is not an explicit pass is a block:
  //     an unreadable/absent combined state must never default to green (reviewer
  //     P6, 2026-11-13 — the old `combined !== 'success'` rule was right here).
  const statusCount = Math.max(0, Math.trunc(Number(input.statusCount ?? 0)) || 0);
  const combined = String(input.combinedStatus ?? '');
  const legacyRed = statusCount > 0 && combined !== 'success' && combined !== 'pending';
  const legacyPending = statusCount > 0 && combined === 'pending';

  if (redCi.length || legacyRed) {
    return {
      verdict: 'red', kind: 'ci', cause: 'CI is RED on the head sha',
      detail: [...redCi, ...(legacyRed ? [`combined status: ${combined}`] : [])],
    };
  }
  if (running.length || legacyPending) {
    return {
      verdict: 'waiting',
      cause: `CI still running on the head (${running.length || statusCount} check(s))`,
      detail: [...running, ...(legacyPending ? [`combined status: ${combined}`] : [])],
    };
  }

  // (b) No CI objection — now read the GATE's opinion as reasons, never its conclusion.
  // A gate that could not publish a verdict at all is still a BLOCK (fail closed),
  // reported as the gate's own failure rather than as a CI verdict on the code.
  if (gateCrashed.length) {
    return {
      verdict: 'red', kind: 'gate',
      cause: 'gate BLOCKED — the gate could not record a verdict on this head (no published reasons)',
      detail: gateCrashed,
    };
  }
  const reasons = gateReasonCodes(gateVerdict);
  if (reasons.length) {
    const { pending, terminal } = splitGateReasons(reasons);
    if (terminal.length) {
      return {
        verdict: 'red', kind: 'gate',
        cause: `gate BLOCKED — ${terminal.join(', ')}`,
        detail: [...pending, ...terminal],
      };
    }
    return { verdict: 'waiting', cause: `gate WAITING — ${pending.join(', ')}`, detail: pending };
  }
  // A completed non-OK verdict whose reasons could not be parsed is still a block
  // (fail closed) — it just cannot be attributed, and must never be called CI red.
  if (verdictRecorded && !ok.has(String(gateVerdict?.conclusion ?? ''))) {
    return {
      verdict: 'red', kind: 'gate',
      cause: `gate BLOCKED — verdict ${String(gateVerdict?.conclusion ?? '-')} (reasons not published)`,
      detail: [],
    };
  }
  return { verdict: 'green', cause: null, detail: [] };
}

/**
 * Would a merge be allowed to proceed on this verdict? NEVER for `waiting` or
 * `red` — only a fully green head. Exported so both call sites share the rule
 * (and so a future refactor cannot accidentally read `waiting` as mergeable).
 */
export function headVerdictIsMergeable(v: HeadCiVerdict): boolean {
  return v.verdict === 'green';
}