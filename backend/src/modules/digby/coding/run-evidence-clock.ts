/**
 * Run evidence guard — future-dated claims: the stamp parsers (ISO, clock, human date, HTTP date), the intent /
 * estimate / schedule-firing governors, the tool-provenance check and the evidence clock. Split out of
 * run-evidence-guard.ts (SEC-10, 2026-11-20; a pure move); run-evidence-guard.ts re-exports the public ones.
 */

// ── Layer 2b: future-dated claim detection (ticket 8e814f45) ────────────────

/**
 * Phantom occurrences #21–#32 share ONE deterministic tell: the claimed
 * observation/merge timestamps are LATER than the run's real wall clock
 * ("probes at 19:55 UTC" from a turn that ended 19:49 UTC; a merge "at
 * 2026-08-22T18:23:33Z" claimed 13 minutes before that instant). A model can
 * imitate footers, shas and byte counts, but it cannot move the harness
 * clock — so a timestamp INSIDE a completion-claim line that parses to the
 * future is mechanical proof of confabulation.
 */
export interface FutureDatedClaim {
  /** The claim line the timestamp was lifted from (trimmed). */
  text: string;
  /** The raw timestamp token as written. */
  stamp: string;
  /** How far ahead of `now` the parsed stamp is (ms). */
  aheadMs: number;
}

/**
 * Skew allowance for honest clock drift / second-rounding (90s). Ticket
 * 80dd882d suggested widening to ±15 min; the incident replay gate pins WHY
 * it stays 90s: a8976e11 fabricated a probe +6m38s ahead and #307 fabricated
 * a merge stamp +13m33s ahead — small-ahead phantoms are a REAL evasion
 * class, and a blanket 15-min bar makes the #307 class completely invisible
 * (guards 1/2/4 exonerate there by design). The 80dd882d harm (real work
 * hidden behind full replacements) is relieved instead by warn-inline
 * delivery for timestamp-only verdicts (run-executor.ts) and the quoted-void
 * exemption; honest corroborated skew still clears via evidence-clock
 * calibration (28b9414d).
 */
const FUTURE_SKEW_MS = 90_000;
/**
 * Clock-only stamps (no explicit date) are interpreted on `now`'s date in the
 * claimed zone — but only flagged within this window. "23:50 PDT" claimed at
 * 00:30 PDT reads ~23.5h ahead under that interpretation and almost certainly
 * means YESTERDAY 23:50 — not flagged. Phantom leads are minutes (observed
 * 6–45 min), never hours.
 */
const FUTURE_CLOCK_ONLY_MAX_AHEAD_MS = 3 * 60 * 60 * 1000;

/** Hours BEHIND UTC for the zone tokens the lanes actually write. */
const TZ_OFFSET_HOURS: Record<string, number> = {
  Z: 0, UTC: 0, GMT: 0,
  PST: 8, PDT: 7, MST: 7, MDT: 6, CST: 6, CDT: 5, EST: 5, EDT: 4,
};

/**
 * Future-INTENT words scope the stamp that FOLLOWS them ("next probe at
 * 06:10Z"). Per-stamp windowed, NOT line-scoped (review M2): a line-level
 * skip lets "PR #253 merged at <future>; next probe 20:00Z will confirm"
 * smuggle a fabricated stamp past the guard by appending one intent word.
 * Suffix-tolerant (ticket da1dfa2f): a glued identifier suffix still reads
 * as the intent word itself — verbatim tool tokens like "ETA_UTC=07:15Z"
 * quote a PROJECTION the probe itself printed, but "_" is a word char so
 * the bare-word \b never fired and the stamp flagged as a phantom future
 * observation (run c8c7989c, a probe-cited digest ETA). Under /i the
 * suffix class is effectively case-insensitive too; that only mirrors the
 * intent words' own /i matching — the suppression window stays per-stamp,
 * the 48 chars immediately preceding the stamp (measured from the glued
 * token's END, so a long _SUFFIX token's intent word sits further back).
 *
 * Projection vocabulary (ticket 2884edba): projected/projection(s)/projecting,
 * forecast(s/ed/ing), estimate(s/ed/ing) and expect(s/ed/ing) are inherently
 * FORWARD-looking framings — "projected completion ≈ 18:55Z" asserts nothing
 * about the present, so its stamp is not an observation clock (tt-rd lane
 * a8976e11 run 16ecf6a3 struck "18:55Z (+103m ahead)" on exactly that honest,
 * inline-LABELED projection and blanket-un-verified the final). Bare
 * "project" is DELIBERATELY excluded: fleet status lines carry "project
 * <uuid>" near stamps, so the bare noun would let a fabricated merge stamp
 * inherit the exemption. Same per-stamp window and anti-smuggle reasoning as
 * the standing words — the completion-claim layers still scan the line.
 */
// `firing` is a forward-reference cue ("next firing at 17:29Z") ONLY when it is
// not a numbered run NAME: "Firing-87 summary (… 2026-09-08T11:41:33Z)" names
// the CURRENT run and its stamp is an observation claim (a8976e11 draft B's
// fabricated headline clock rode this exemption, 2026-09-08).
const INTENT_CUE_SRC = String.raw`(?:next|scheduled|will|would|expires?|expiring|not[_-]?after|valid[_ -]?(?:until|through|thru)|deadline|eta|due|reminder|until|window|resume|fires?|firing(?![\s#_-]*\d)|projected|projections?|projecting|forecasts?(?:ed|ing)?|estimat(?:e|ed|es|ing)|expects?(?:ed|ing)?)(?:_(?!(?:CLOCK|TIME|TS)\b)[A-Z0-9]+)*`;
// Glued all-caps labels keep the cue ("NEXT_RUN_AT: 17:29Z" is a receipt
// field) — except a suffix naming an observation CLOCK/TIME/TS
// ("WINDOW_CLOCK:11:41:33Z", "FIRING_87_CLOCK:") which is a reading, not a
// forward reference (2026-09-08 audit).
const INTENT_BEFORE_STAMP_RE = new RegExp(String.raw`\b${INTENT_CUE_SRC}\b[^\n]{0,48}$`, 'i');
const INTENT_CUE_SCAN_RE = new RegExp(String.raw`\b${INTENT_CUE_SRC}\b`, 'gi');

/**
 * Is the stamp intent-scoped (a forward reference)? The cue must sit in the
 * 48 chars before it AND no completed-work verb may govern the stamp AFTER
 * the last cue (2026-09-08 audit): the monitor lane's LABEL vocabulary —
 * "Window discipline:", "Resume:", "Next, probed the box @ …" — used to exempt
 * an observation clock by mere presence ("Window discipline: PR #520 merged
 * at 11:41:33Z" flagged nothing). The override is backward-only and
 * cue-bounded, so an honest "the deploy landed at 11:00Z; next window at
 * 12:30Z" keeps its forward reference: the verb sits BEFORE the cue.
 */
function intentScopedStamp(prefix: string): boolean {
  if (!INTENT_BEFORE_STAMP_RE.test(prefix)) return false;
  INTENT_CUE_SCAN_RE.lastIndex = 0;
  let lastEnd = -1;
  let lastCue = '';
  let m: RegExpExecArray | null;
  while ((m = INTENT_CUE_SCAN_RE.exec(prefix))) { lastEnd = m.index + m[0].length; lastCue = m[0]; }
  // A MODAL/verb cue (will, would, expected, scheduled, projected…) governs
  // the verb after it — "will have been recorded at 01:04Z" is future perfect,
  // not completed work — so the override applies only to the LABEL/noun cues
  // the lane uses as section headers.
  if (!INTENT_LABEL_CUE_RE.test(lastCue)) return true;
  const tail = lastEnd >= 0 ? prefix.slice(lastEnd) : prefix;
  return !COMPLETED_WORK_BEFORE_STAMP_RE.test(tail);
}
const INTENT_LABEL_CUE_RE = /^(?:next|not[_-]?after|deadline|eta|due|reminder|until|window|resume|fires?|firing)(?:_[A-Z0-9]+)*$/i;

/**
 * Conditional-CLAUSE exemption (ticket c0f5a799): a stamp whose own clause is
 * explicitly hypothetical is a THRESHOLD the run set for the future, not an
 * observation it claims to have made. Real incident (run b536ad83, CanLegal
 * orchestrator, real clock 10:37Z): "if the lane is still 0/7 with a stale
 * heartbeat at ~11:00Z, the next firing steers it; unresponsive by ~11:15Z,
 * it's stood down" — the intent words FOLLOW the stamp (outside the 48-char
 * backward window above), so the guard struck "11:00Z (+23m ahead)" as a
 * fabricated observation and force-un-verified an honest final.
 *
 * Scoped per stamp and CLAUSE-BOUNDED (the M2 anti-smuggle constraint): the
 * conditional word must sit between the stamp and the nearest preceding
 * clause boundary (line start or ; . , : ! ?) with NO boundary in between —
 * a fabricated "PR merged at <future>; if the probe confirms…" never
 * inherits an "if" from a neighbouring clause. A future-dated stamp governed
 * by if/when/whenever/once/unless is definitionally hypothetical: no reader
 * takes "if still 0/7 at ~11:00Z" as a claim that 11:00Z already happened.
 * Reach is 96 chars — the incident clause spans 52 ("if the lane is still
 * 0/7 with a stale heartbeat at ~"); the backward intent window above stays
 * the first-line suppression for the common "next probe at …" shapes.
 */
const CONDITIONAL_BEFORE_STAMP_RE = /\b(?:if|when|whenever|once|unless)\b[^\n;.,:!?]{0,96}$/i;

/**
 * Estimate/deadline-governed stamp (operator iteration 11, 2026-09-25 —
 * VERBATIM twin of platform/action-verifier.ts ESTIMATE_BEFORE_STAMP_RE, the
 * keep-in-sync discipline): an approximation mark ("~", "≈") or a deadline/
 * estimate preposition (by, before, around, about, roughly, circa, toward(s),
 * no later than) DIRECTLY governing the clock is a forward ESTIMATE by
 * construction — nobody observes the world at an approximate time. The chat
 * lane's incidents: the Fleet Supervisor's sweep-table ETA cells "~6:20 PM
 * PDT — tt-rd speed verdict (automatic)" and "Verdict by ~11:45 AM PDT
 * (18:45Z)" struck as impossible observations. Anti-smuggle bounds: per-TOKEN;
 * a completed-work verb earlier on the line keeps convicting ("merged by
 * ~18:45Z"); the bare "at ~<clock>" frame is NOT an estimate frame; an
 * exempted token's same-instant zone gloss inherits via markExempt →
 * inheritsExemptGloss exactly like the intent-scoped exemption.
 */
const ESTIMATE_BEFORE_STAMP_RE = /(?:\b(?:by|before|around|about|roughly|circa|towards?|no later than|nlt|eta)\s+[~≈]?\s*|\b(?:paid|booked|reserved|covered|funded|prepaid|locked|held)\s+thr(?:ough|u)\s+[~≈]?\s*|(?<!\bat\s{0,3})\b(?:block|reservation|lease|coverage|hold|budget|quota|grant|contract|subscription|trial|blackout|cooldown|moratorium)s?\s+ends?(?:\s*date)?\s+(?:at\s+)?[~≈]?\s*|(?<!\bat\s{0,3})[~≈]\s*)$/i;
// Ticket 0e7684e0 (mishap, 2026-09-27 — VERBATIM twin of platform/
// action-verifier.ts, the keep-in-sync discipline): a SPAN-BOUNDARY NOUN +
// "end(s)" — "monitor waits for CanLaw SFT-2 launch or block end
// 2026-10-03T11:30Z" (prod strike 2da8766f 03:42:28Z) — names a reservation's
// END BOUNDARY in noun form, the same reservationEndsAt instant iteration 20
// cleared in verb form. SPAN-NOUN + "end" PAIR only, ADJACENCY-ONLY ("end" is
// never a line-level intent word); the iter20 BOUND and i12 ANTI-SMUGGLE
// pins ("… the end of the quarter <stamp>", "the block end handoff 11:30Z")
// keep convicting; no span noun is a completed-work verb.
// Iteration 21 (FO firing 31, 2026-09-27 — UNION with 0e7684e0 above, which
// landed mid-firing as 0c28eb77d/PR #1095 from the SAME prod strike
// 2da8766f 03:42:28.587Z; the FO lane's independent source-verification
// pulled the chat's own registered premise — goal acc90864: "PURCHASED
// cbe-067018e8…, block end 2026-10-03T11:30Z, value 13953.41" — and folds in
// two shapes the landed arm misses): (a) the INFORMAL span spelling "block
// paid thru <ISO>" (seen verbatim in that chat's state rows) — the
// span-subject pair accepts thr(ough|u); (b) "reservation end date <ISO>"
// (the premise row's own wording) — "end" accepts an optional "date"
// compound. Both keep the "at" lookbehind BEFORE the noun: "idles at block
// end <ISO>" still convicts on the noun arm.
// unchanged (estimate exemption unconditional since 2026-11-02).
// Iteration 20 (FO firing 29, 2026-09-26 — VERBATIM twin of platform/
// action-verifier.ts, the keep-in-sync discipline): a SPAN SUBJECT + "through"
// ("capacity block paid through 2026-10-03T11:30Z" — a present fact about a
// paid window's end, like "valid until") is a governor; bare "through" is NOT
// ("Observations through 15:03:42Z" is the 375c8618 fabrication class).
// Span-subject pair only, ADJACENCY-ONLY (phrase distance false-exempts
// across table-cell pipes — the iter13 pin); no span verb is a completed-work
// verb, so the near-backstop never convicts the honest shape. Prod strike
// c0e22e36 18:44:21Z, ENFORCED. Kill switch unchanged
// (estimate exemption unconditional since 2026-11-02).
// Iteration 12 (FO firing 24, 2026-09-25 — VERBATIM twin of platform/
// action-verifier.ts, the keep-in-sync discipline): a deadline governor at
// DISTANCE behind a bounded noun phrase + date — the prod strike convicted
// "hand both p5s before block end Sep 26 11:30Z" because the adjacency-only
// window sliced mid-word. Phrase span ≤60 chars, no clause boundary; the
// completed-work backstop on the full prefix still convicts; kill switch
// unchanged (estimate exemption unconditional since 2026-11-02).
// Iteration 14 (FO firing 22, 2026-09-25): "eta" joined the vocabulary (twin).
const ESTIMATE_BEFORE_PHRASE_RE = /\b(?:by|before|around|about|roughly|circa|towards?|no later than|nlt|eta)\b[^\n;:.]{0,60}(?<!\bat\s{0,3})[~≈]?\s*$/i;
// Iteration 20 bound (VERBATIM twin of platform/action-verifier.ts):
// "through" is ADJACENCY-ONLY — at phrase distance it false-exempts across
// table-cell pipes (the iter13 pin: "paid through tomorrow | capacity
// decision 12:08Z").
const ESTIMATE_COMPLETED_WORK_RE = /\b(?:merged|landed|completed|finished|done|banked|closed|verified|confirmed|observed|saw|seen|read|checked|delivered|posted|sent|fired|ran|passed|failed|shipped|deployed|recorded|logged|measured|probed|returned)\b/i;
// Iteration 14 range-END inheritance helpers (VERBATIM twin of platform/
// action-verifier.ts): the separator immediately before the end token, and
// the range-START token it skips back over (bare clock or number — a ZONED
// start never matches, so an unmarked range with zoned ends never inherits).
const RANGE_SEP_BEFORE_RE = /(?:[–—-]|\bto\b)\s*$/i;
// Iteration 16 (FO firing 27, 2026-09-26 — twin of platform/action-verifier.ts):
// a MERIDIEM range start ("~11:35 AM–12:05 PM PDT") ends in AM/PM, not digits —
// the digit-anchored token never matched, so the honest range end struck (prod
// strike c0e22e36 12:14:16Z, token "12:05 PM PDT"). Optional meridiem tail; the
// start must still be estimate-governed (exemptAt below).
const RANGE_START_TOKEN_RE = /(?:\d{1,2}:\d{2}|\d{1,4})(?:\s*[AaPp]\.?[Mm]\.?)?\s*$/;
/**
 * Iteration 15 (FO firing 23, 2026-09-25): the completed-work backstop's
 * REACH. A listed verb GOVERNS a stamp only within the SAME clause, ≤24 chars
 * before it (the SCHED_COMPLETED_WORK_GOVERNS_RE discipline). Dashes are
 * ALLOWED in the gap so "merged by ~18:00–19:00Z" still convicts; clause
 * breaks (; : . |) sever governance. The pre-15 LINE-scoped test convicted
 * honest estimates whose EARLIER, unrelated clauses carried receipt-backed
 * completed-work verbs (prod strike f5c2c1f4 20:50:06Z, ENFORCED note replaced).
 */
const ESTIMATE_COMPLETED_WORK_NEAR_RE = /\b(?:merged|landed|completed|finished|done|banked|closed|verified|confirmed|observed|saw|seen|read|checked|delivered|posted|sent|fired|ran|passed|failed|shipped|deployed|recorded|logged|measured|probed|returned)\b[^\n;.|,]{0,40}$/i;
// Iteration 16 (FO firing 27, 2026-09-26 — twin of platform/action-verifier.ts):
// a STATUS PREDICATE fused DIRECTLY to its own estimate marker is a forecast
// LABEL — "Training done ~8:30–9:00 AM PDT" (prod strikes c0e22e36 10:52:41Z /
// 11:18:46Z / 12:14:16Z). The verb there is the forecast's SUBJECT ("done ≈
// when"), not an observation tell; observation frames carry a CONNECTOR
// ("merged BY ~", "verified THROUGH ~"). The label masks the backstop ONLY
// for that fused shape; the pinned connector smuggles still convict. Kill
// exemption unconditional since 2026-11-02.
const ESTIMATE_ATTACHED_PREDICATE_RE = /\b(?:merged|landed|completed|finished|done|banked|closed|verified|confirmed|observed|saw|seen|read|checked|delivered|posted|sent|fired|ran|passed|failed|shipped|deployed|recorded|logged|measured|probed|returned)\b[ \t]{1,2}[~≈]/i;
export function estimateGovernedStamp(line: string, idx: number): boolean {
  const exemptAt = (end: number) =>
    ESTIMATE_BEFORE_STAMP_RE.test(line.slice(Math.max(0, end - 24), end)) ||
    // Iteration 12: the deadline governor at distance (governing a noun phrase
    // + date before the clock). Same completed-work backstop below.
    ESTIMATE_BEFORE_PHRASE_RE.test(line.slice(Math.max(0, end - 64), end));
  // Iteration 15 (FO firing 23, 2026-09-25 — prod strike f5c2c1f4 20:50:06Z,
  // token "22:10Z" +83 min, ENFORCED reject-back REPLACED an honest note):
  // the backstop was LINE-scoped — "report-up sent … capacity landed …
  // TRAIN_DONE re-anchored ≈21:55–22:10Z" struck the honest range END because
  // "sent"/"landed" sat in unrelated, receipt-backed clauses 60+ chars away.
  // A verb now governs only within the SAME clause, ≤24 chars before the
  // stamp (verbGovernStamp). Anti-smuggle intact: "merged by ~18:00–19:00Z"
  // (verb 11 chars before the end token) still convicts; per-TOKEN; kill
  // switch above unchanged.
  // Iteration 16 (FO firing 27): the backstop is masked ONLY for the fused
  // forecast-label subject ("Training done ~8:30–9:00 AM PDT").
  const labelSubject = ESTIMATE_ATTACHED_PREDICATE_RE.test(line);
    const verbGovernStamp = (end: number) =>
      ESTIMATE_COMPLETED_WORK_NEAR_RE.test(line.slice(Math.max(0, end - 56), end)) && !labelSubject;
  if (exemptAt(idx)) return !verbGovernStamp(idx);
  // Iteration 14 (FO firing 22, 2026-09-25 — VERBATIM twin of platform/
  // action-verifier.ts): a RANGE-END token inherits the range start's estimate
  // marker ("ETA ~19:00–19:40Z" — the marker governs the whole envelope). The
  // start must itself be governed; the completed-work backstop on the FULL
  // prefix still convicts; kill switch above.
  // Iteration 16 (FO firing 27): separator window 16 chars so a meridiem
  // range start ("11:35 AM" + en-dash ≈ 11) reaches the inheritance branch.
  const sep = RANGE_SEP_BEFORE_RE.exec(line.slice(Math.max(0, idx - 16), idx));
  if (sep) {
    const sepStart = Math.max(0, idx - 16) + sep.index;
    const tok = RANGE_START_TOKEN_RE.exec(line.slice(Math.max(0, sepStart - 24), sepStart));
    if (tok) {
      const tokStart = Math.max(0, sepStart - 24) + tok.index;
      if (exemptAt(tokStart)) return !verbGovernStamp(idx);
    }
  }
  return false;
}

// Iteration 13 (FO firing 25, 2026-09-25 — coding-lane twin of
// platform/action-verifier.ts, keep VERBATIM in sync): a forward clock that
// PARAPHRASES a real schedule's next firing time ("next tick 11:30Z", an ETA
// cell's "morning nudge 7:31 AM PDT") carries deterministic provenance when
// its instant matches an ENABLED coding_schedules.nextRunAt within ±60s —
// existence arithmetic, never an invented observation (prod strikes
// f5c2c1f4 10:26:33Z + c0e22e36 10:46:17Z/10:53:13Z, all post-iteration-12).
// Per-TOKEN; completed-work backstop on the full prefix still convicts. The
// instant set is INJECTED by the caller (the no-prisma discipline — the
// executor fetches); absent/empty → no exemption. Kill switch:
// Exemption unconditional since 2026-11-02 (kill switch retired).
const SCHEDULE_FIRING_MATCH_MS = 60_000;
// Iteration 13b (supervisor steer 12:19Z — the "After <EVENT>:" forward-plan
// shape, struck twice: 2da8766f 07:05:24Z and f5c2c1f4 10:26:33Z): a line
// LEADING with "After <event>:" is a forward plan, never an observation.
// Line-leading only; event label ≤48 chars, no clause boundary; ANTI-SMUGGLE:
// a completed-work verb anywhere on the line still convicts ("After the
// audit: verified 15:03Z"). VERBATIM twin of platform/action-verifier.ts.
const AFTER_EVENT_CUE_RE = /^(?:> ?|[-*+] |\d{1,9}[.)] )*after\s+[^;\n]{2,48}:\s/i;
export function afterEventCueLine(line: string): boolean {
  if (!AFTER_EVENT_CUE_RE.test(line)) return false;
  return !ESTIMATE_COMPLETED_WORK_RE.test(line);
}
// Connector-governed completed-work tell — VERBATIM twin of
// platform/action-verifier.ts (the two-lane discipline).
const SCHED_COMPLETED_WORK_GOVERNS_RE = /\b(?:merged|landed|completed|finished|done|banked|closed|verified|confirmed|observed|saw|seen|read|checked|delivered|posted|sent|fired|ran|passed|failed|shipped|deployed|recorded|logged|measured|probed|returned)\b[^\n;:.]{0,24}(?:\b(?:at|during|in|into|within)\s+|@\s*)(?:(?:the|this|that|a|an)\s+)?~?\s*$/i;
export function schedFiringGovernedStamp(line: string, idx: number, instantMs: number, schedTimes: number[]): boolean {
  if (!schedTimes.length) return false;
  if (!schedTimes.some((s) => Math.abs(instantMs - s) <= SCHEDULE_FIRING_MATCH_MS)) return false;
  // Completed-work backstop, CONNECTOR-GOVERNED (unlike the estimate lane's
  // full-prefix backstop): the ±60s instant-match against an ENABLED schedule
  // already proves the clock is a real armed firing time, so only a verb
  // DIRECTLY governing the clock through an at/@ connector refuses. A distant
  // narrative verb cannot block a proven firing time; its own claim still
  // faces the action/citation lanes.
  return !SCHED_COMPLETED_WORK_GOVERNS_RE.test(line.slice(Math.max(0, idx - 64), idx));
}

/**
 * Projection-HEADER lines (ticket 63e9a3cb): the fleet evidence discipline
 * mandates future-looking estimates live on a standalone "ETA (projection):"
 * line — but the per-stamp 48-char intent window above misses stamps sitting
 * further down a long line ("ETA (projection): …; cyan restage completes
 * ~02:45Z"), convicting HONEST projections as fabricated observation clocks
 * (Path C lane strikes "02:45Z (+42m)" and "23:20Z (+18m)", 2026-08-27/28 —
 * both on mandated ETA lines, both forcing blanket un-verify of otherwise
 * honest finals). A line OPENING with one of these headers is projection-
 * scoped for EVERY stamp on it. Anti-smuggle: a fabricated "observation" can
 * dodge THIS layer behind an ETA header, but the completion-claim layers
 * (unproven / zero-evidence / fabricated-PR) still scan the line — this
 * layer's job is only impossible observation CLOCKS.
 */
const PROJECTION_LINE_RE = /^(?:ETA|projection|forecast|estimate)\b/i;

/**
 * Schedule-SUBJECT exemption (ticket 2884edba) — INVERTED gate (ticket
 * f1afaa7b, 2026-08-31): a stamp that SUBJECT-labels a scheduled future
 * event — "The 18:05Z tick owns the fold → AIME26 launch sequence", "the
 * monitor collects it at the 6:04 PM PDT checkpoint" — is a forward
 * reference to the lane's own recurring schedule (whose stored nextRunAt IS
 * a real future instant the run legitimately navigates by), not a claim that
 * an observation already happened at that instant. Scoped per stamp and
 * tested against the text immediately FOLLOWING it (decoration-tolerant:
 * backtick/quote/whitespace glue from quote culture).
 *
 * The layer used to ENUMERATE the schedule nouns after the stamp
 * (tick/firing/window/cycle/round/handoff — ticket 2884edba, qualified by
 * scheduled/monitor/audit/checkpoint — then + checkpoint/collection —
 * tickets ca153ef8, 10ee7161). The vocabulary is OPEN: monitor lanes keep
 * inventing new scheduled-event nouns, and every omission shipped as a
 * fabrication strike on a clean answer (three same-family holes produced
 * this ticket). The gate is therefore INVERTED (the ticket's option (a)):
 * any subject-shaped phrase after the stamp exempts, and CONVICTION — not
 * the exemption — is what demands positive evidence of the phantom shape:
 *
 *   1. SHAPE gate (SCHEDULE_SUBJECT_SHAPE_RE): the text after the stamp must
 *      open like a subject noun phrase — a non-empty, letter-starting word
 *      that is NOT a closed-class function word (pronouns, coordinators,
 *      subordinators, prepositions — a CLOSED, stable English class, unlike
 *      the open noun vocabulary) — and must not be a LONE bare word at
 *      end-of-line without article governance (SCHEDULE_SUBJECT_LONE_WORD_RE
 *      + SCHEDULE_SUBJECT_AT_GOVERNED_RE, review F2): "probe tail 19:05Z
 *      clean" / "box probe 19:05Z red" are state fragments asserting RESULT
 *      STATE at the stamped instant, while "collection lands at the 01:04Z
 *      rollup" is article-governed ("at the …") and exempts. An empty
 *      after-text ("Tallies: … at 19:55:38 UTC"), punctuation ("…merged at
 *      <stamp>, sha …"), a parenthetical gloss, or a clause continuation
 *      ("…at ~11:00Z it is wedged", "…at <stamp> as logged", "…19:55:38Z
 *      and looked clean", "…06:29:51Z` vs `GH date: …", "…landed at <stamp>
 *      with sha …") is not a schedule subject — those stamps convict
 *      exactly as they did under the noun list.
 *   2. FORWARD verb gate (COMPLETED_WORK_AFTER_SUBJECT_RE — the standing
 *      adversarial-review #2 F1 constraint): the 48 chars after the stamp
 *      must carry no completed-work verb — "the 19:05Z audit cycle verified
 *      the tally, md5 …" subject-labels the stamp yet asserts COMPLETED
 *      work, and (review-verified) escapes every other layer (no PR number
 *      for GUARD 2, "verified" ∉ COMMIT_PUSH_VERB_RE, no probe/deploy
 *      vocabulary for the claim kinds). Present/future frames stay allowed
 *      ("owns", "should land", "begins", "collects"); honest trailing
 *      clauses are safe — the 2884edba incident line's own "todo and monitor
 *      state verified clean" sits ~70 chars past the stamp, beyond the
 *      gate's reach. The gate also keeps closed the parent commit's accepted
 *      residual (ticket 22efe001: "the 19:30Z tick merged PR #253").
 *   3. BACKWARD verb gate (COMPLETED_WORK_BEFORE_STAMP_RE): a completed-work
 *      verb governing the stamp through "at" inside its own clause —
 *      "squash-merged at <stamp>", "the merge landed at <stamp>", "the tally
 *      was recorded at <stamp>" — pins the work to a future instant (the
 *      phantom clock shape) and still convicts. CLAUSE-BOUNDED (the standing
 *      M2 anti-smuggle constraint) so an honest "… verified clean; the
 *      19:05Z checkpoint collects …" never inherits the neighbouring
 *      clause's verb.
 *
 * The completion-claim layers (unproven / zero-evidence / fabricated-PR)
 * still scan every exempted line — this layer's job is only impossible
 * observation CLOCKS. The inversion flips the residual failure direction:
 * an unlisted NOUN now defaults to no-strike (a miss the other layers can
 * still catch), never a strike on a clean answer — the direction that
 * matters now that convictions block the run at commit (PR #531).
 */
const SCHEDULE_SUBJECT_SHAPE_RE =
  /^[`'"\s]*(?!(?:it|its|this|that|these|those|they|them|he|him|she|her|we|us|i|me|and|but|or|nor|so|yet|as|if|then|when|whenever|while|because|since|although|though|unless|once|with|without|within|at|in|on|of|to|for|from|by|per|via|vs|into|onto|upon|over|under|against|towards?|through|during|before|after|until|till|despite|except|like|near|about|above|below|across|behind|beyond|inside|outside|around|along|between|amongst?|off|out|up|down)\b)[A-Za-z]/i;

/**
 * LONE-WORD rule (adversarial review F2, BLOCKING): a stamp followed by ONE
 * bare word at end-of-line ("probe tail 19:05Z clean", "box probe 19:05Z
 * red") is a state fragment asserting RESULT STATE at the stamped instant —
 * the phantom tally vocabulary — not a subject reference, which always has a
 * continuation ("the 01:04Z rollup owns the digest", "the <stamp> checkpoint.
 * Production …") or is preposition+article-GOVERNED ("collection lands at
 * the 01:04Z rollup", "results get logged during the 01:04Z window" —
 * SCHEDULE_SUBJECT_AT_GOVERNED_RE, at/during/in/into/within; round-7 B3:
 * an at-only class struck every aux-guarded honest frame that governed the
 * stamp through another preposition — and the backward gate widened to the
 * same class so the past-tense reading still convicts). The governance is
 * symmetric with the backward gate so neither half can drift. An earlier
 * draft blocked a state-ADJECTIVE list here instead (clean/green/healthy/…)
 * — that recreated the open-vocabulary hole asymmetrically ("red" exempted
 * while "green" convicted); the lone-word+article rule is structural and
 * symmetric. ACCEPTED RESIDUAL (round-7 B4, adjudicated): the PREDICATED
 * state reading ("the 19:05Z probe was green", "…looked/seemed clean")
 * exempts — no structural boundary separates it from honest schedule
 * metadata ("the 01:04Z rollup was rescheduled"), the -ed/-en participle
 * heuristic fails on the fleet's own state vocabulary ("wedged"), and an
 * adjective list is the open-vocabulary trap above. Sanctioned no-strike
 * direction; the completion-claim layers scan the line regardless.
 */
const SCHEDULE_SUBJECT_LONE_WORD_RE = /^[`'"\s]*[A-Za-z][A-Za-z-]*[.!?…,;:`'"—–\s-]*$/;
const SCHEDULE_SUBJECT_AT_GOVERNED_RE = /\b(?:at|during|in|into|within)\s+(?:the|this|that|a|an)\s+~?$/i;

/**
 * Completed-work verb vocabulary — ONE source for both gates so the two can
 * never drift (the ticket's option-(b) lesson applied to the verb side).
 * Past-tense only: present/future frames ("owns", "should land", "begins",
 * "collects") are the honest schedule-navigation shapes. "landed" joined the
 * list with the backward gate (ticket f1afaa7b): "the merge landed at
 * <stamp>" is the phantom shape; no honest forward frame writes a past-tense
 * "landed" inside the gates' reach. Adversarial review F3 widened the list
 * across the fleet's observed observation/completion verbs (saw/probed/
 * collected/revalidated/rechecked/deployed/promoted/captured/journaled/
 * posted/updated/logged/noted/flagged/polled/fetched/ran); round-6 (C1-C4)
 * added the observation-OUTPUT verbs returned/came/yielded — "probe at
 * <stamp> returned 511 lines" is the phantom output claim, while the honest
 * frames write a present tense ("comes back at") or an aux-guarded passive
 * ("are returned at") — with the noun
 * list gone these gates are the sole conviction path for subject phantoms.
 * The residual failure direction stays no-strike: an unlisted VERB exempts
 * (a miss the completion-claim layers can still catch), never a strike on a
 * clean answer.
 */
const COMPLETED_WORK_VERB_RE_SRC =
  '(?:verified|validated|merged|closed|completed|passed|failed|showed|tallied|confirmed|observed|detected|checked|fixed|shipped|published|launched|landed|folded|deleted|restarted|recorded|found|proved|measured|reported|returned|came|yielded|gave|saw|probed|collected|revalidated|rechecked|deployed|promoted|captured|journaled|posted|updated|logged|noted|flagged|polled|fetched|ran|fired|summarized|synthesized)';

/**
 * FORWARD gate (adversarial review F1, BLOCKING): a completed-work verb
 * inside the stamp's OWN CLAUSE after the stamp, up to 96 chars out. The
 * pre-inversion gate measured 48 chars from the end of the matched noun
 * phrase; the inversion's flat 48-from-stamp window let a LONG subject
 * phrase push the verb out of reach ("the 19:05Z scheduled monitor
 * checkpoint revalidated the arm and verified the tally" — verb at +53 —
 * escaped every layer). 96 chars restores the reach (48 past even a long
 * subject phrase), and the [;:!?] clause bound keeps the standing honest
 * pin exempt ("The 18:05Z tick owns the fold → … sequence; todo and monitor
 * state verified clean" — "verified" sits in the NEXT clause). A verb in a
 * following clause is out of reach by design — the completion-claim layers
 * scan the line regardless.
 */
const COMPLETED_WORK_AFTER_SUBJECT_RE = new RegExp(`\\b${COMPLETED_WORK_VERB_RE_SRC}\\b`, 'i');
/**
 * The forward window's clause bound is [.;!?] — NOT ':' (adversarial
 * review round-3 F1, BLOCKING): the fleet's mandated dual-zone gloss puts a
 * colon-clock in a parenthetical right after the subject ("the 19:05Z rollup
 * (12:05 PM PDT) verified the tally"), and a ':' bound truncated the window
 * at the gloss so the verb behind it escaped — and the gloss twin then
 * INHERITED the exemption. The standing sighting-3 honest pin keeps its
 * exemption without the ':' bound (no completed-work verb within 96 chars of
 * the stamp at all). '.' joined the bound in round-7 (post-merge review B1,
 * BLOCKING): a SENTENCE boundary is a clause boundary — the standing pin's
 * own period-joined variant ("The 18:05Z tick owns the fold → … sequence.
 * Todo and monitor state verified clean.") let the 96-char window cross the
 * full stop to "verified" and struck the honest line (OLD=0 → NEW=1).
 */
const COMPLETED_WORK_FORWARD_WINDOW_RE = /^(?:[^\n.;!?]|\.(?!\s+[A-Z"'(\[]|\s*$|$)){0,96}/;

/**
 * BACKWARD gate: a completed-work verb governing the stamp through "at" in
 * the stamp's own clause — "was recorded at <stamp>", "squash-merged at
 * <stamp>". The verb-to-"at" reach is 24 chars ("the tally was recorded
 * at"); the clause boundary class mirrors the conditional layer.
 *
 * Article-tolerant (adversarial review round-2 F1, BLOCKING): fleet prose
 * writes "at THE <stamp>" — anchoring "at" at the slice end let one
 * inserted article BOTH defeat this gate AND earn the lone-word rule's
 * article governance ("the tally was recorded at the 19:05Z rollup"
 * exempted OLD=1→NEW=0, no other layer coverage). The gate now absorbs an
 * optional the/this/that/a/an between "at" and the stamp.
 *
 * Auxiliary guard (same fix, honest direction): a listed participle can be
 * a FUTURE/ongoing passive instead of a completed-work claim — "results get
 * logged at the 01:04Z checkpoint", "will be verified at the 19:05Z
 * checkpoint" are honest forward frames the pre-inversion list exempted.
 * The lookbehind stack refuses the match when a non-past auxiliary
 * (will/would/shall/should/get/gets/be/is/are, the PRESENT-frame
 * is/are + being/getting, or a 's-contraction of those — ASCII or curly)
 * directly precedes the verb. "was/were" stay CONVICTING — a past passive
 * pinned to a future instant is exactly the phantom clock shape, INCLUDING
 * the past continuous (adversarial review round-4 F1, BLOCKING): bare
 * being/getting lookbehinds laundered "the arm was being folded at the
 * 01:04Z checkpoint" — one inserted word past the was/were conviction — so
 * the stack blocks only the PRESENT frames (is/are being, is/are getting);
 * was/were being/getting fall through and convict. Contractions (round-5
 * F2, BLOCKING): "'s being recorded" is one apostrophe from the pinned
 * "is being recorded" honest frame yet struck it, so 's/'s-forms join the
 * stack — including the bare "'s " (the is/has ambiguity resolves toward
 * no-strike: objectless "'s VERBed" reads as the present passive; the
 * active-perfect reading is the accepted residual). "been" was REMOVED from
 * the stack (adversarial review round-3 F2, BLOCKING): it laundered the
 * COMPLETED perfect — "the tally has been recorded at the 19:05Z rollup" /
 * "had been recorded …" exempted with zero other-layer coverage. The
 * future-perfects the stack exists for ("will have been recorded at the
 * <stamp>") never reach this gate — "will"/"would"/"should" are standing
 * INTENT-layer words, so those stamps exempt earlier.
 *
 * Comma-tolerant span (adversarial review round-5 F1, BLOCKING): the span
 * class excludes sentence/clause boundaries [;.:!?] but NOT commas — a
 * comma between verb and "at" ("the tally was recorded, at the 19:05Z
 * rollup", "…recorded, as expected, at the …") is intra-clause, yet it
 * silenced the gate while the text still ended "at the " — laundering the
 * canonical phantom clock AND earning the lone-word rule's governance.
 *
 * The 24-char reach is bounded AND coordinator-safe (round-7 B2, BLOCKING):
 * the span is a TEMPERED class that refuses to cross and/but/or/nor — the
 * round-6 C5 "honest compound" pin ("…recorded yesterday and the rollup
 * lands at <stamp>") survived by a LENGTH accident (32-char connector); the
 * same compound with a 22-char connector ("…recorded and the rollup lands
 * at <stamp>") false-convicted OLD=0 → NEW=1. Compound VERBS sharing the
 * stamp still convict via the last verb before the preposition ("…recorded
 * and logged at <stamp>"). A LONG aside between verb and preposition
 * ("…recorded, per the nightly operational runbook, at the <stamp>")
 * exempts BY DESIGN — the sanctioned no-strike direction; conviction-
 * tightening must never trade a miss for a strike on a clean answer now
 * that convictions block the run at commit.
 *
 * Preposition class (round-7 B3, BLOCKING): the gate fires on
 * at/during/in/into/within — the lone-word rule's governance widened to the
 * same class for honest frames ("results get logged during the 01:04Z
 * window"), and this gate widens WITH it so the past-tense phantom reading
 * ("the tally was recorded during the 19:05Z window") still convicts; the
 * aux-lookbehind stack protects the honest passives on both.
 */
const COMPLETED_WORK_BEFORE_STAMP_RE = new RegExp(
  `\\b(?<!\\bwill )(?<!\\bwould )(?<!\\bshall )(?<!\\bshould )(?<!\\bget )(?<!\\bgets )(?<!\\bbe )(?<!\\bis )(?<!\\bare )(?<!\\bis being )(?<!\\bare being )(?<!\\bis getting )(?<!\\bare getting )(?<!\\b's )(?<!\\b's being )(?<!\\b's getting )(?<!\\b’s )(?<!\\b’s being )(?<!\\b’s getting )${COMPLETED_WORK_VERB_RE_SRC}\\b(?:(?!\\b(?:and|but|or|nor)\\b(?=\\s+(?:(?:the|this|that|a|an)\\s+)?(?!(?:the|this|that|a|an|at|during|in|into|within)\\b)[A-Za-z][A-Za-z-]*\\s+(?!(?:at|during|in|into|within)\\b)[A-Za-z][A-Za-z-]*\\b))[^\\n;.:!?]){0,24}(?:\\b(?:at|during|in|into|within)\\s+|@\\s*)(?:(?:the|this|that|a|an)\\s+)?~?$`,
  'i',
);

/**
 * Tool-provenance exemption (ticket e409e51e): a future stamp whose time core
 * — ISO date + "HH:MM", else clock "HH:MM" — appears VERBATIM in the run's
 * real tool results (the evidenceHaystacks already plumbed into
 * findFutureDatedClaims: a schedule receipt's next-fire field, an ETA line) is
 * a CITATION of that datum, not a confabulated observation clock. Complements
 * the whole-line honest-quote exemption below: monitor lanes write their own
 * PROSE around a receipt-sourced firing time ("monitor re-armed for collection
 * at 20:05Z", flagged +33m on 2026-08-28 even though that run's
 * update_schedule receipt carried next-fire 20:05:51Z) — the line is not
 * verbatim in the result even though the stamp is. Anti-smuggle: the
 * exemption covers ONLY the stamp tell — any completion CLAIM on the same
 * line still faces the zero-evidence / fabricated-PR extractors — and the
 * observed phantom corpus wrote clocks with NO tool provenance (the
 * a8976e11/#307 incident pins carry no matching haystack times and keep
 * convicting). Clock-context tightening (adversarial review probes P3/P5):
 * the haystack must carry the time as a real CLOCK READING — an ISO
 * date+time prefix, or HH:MM[:SS][.fff] IMMEDIATELY followed by a zone
 * (the zone is mandatory; bare trailing seconds do NOT qualify) — so a
 * "20:05" mm:ss DURATION in output never vouches for a "20:05Z"
 * observation clock. A stamp carrying an explicit DATE (ISO or human-form
 * month-day) additionally requires that date in evidence, so a duration
 * can never launder an explicit-future-date phantom. Accepted residuals
 * (merge review, pinned in tests): date and time are matched
 * INDEPENDENTLY across haystacks (a split clock-in-one-result +
 * date-in-another pair can vouch for an ISO phantom — strictly narrower
 * than the P4 clock-only residual, which needs no date at all);
 * human-form matching is month-day only (year not required); a cross-day
 * log line with a coincidental HH:MM can exempt a clock-only stamp (P4);
 * AM/PM honest citations of 24h receipts still flag (P9).
 */
/** Clock-reading contexts in a haystack: ISO date+time, or HH:MM[:SS][.fff]
 * immediately followed by a zone. A bare "20:05" (mm:ss duration) matches
 * neither. Leading (?<!\d) blocks substring hits inside longer numbers. */
function haystackHasClockContext(h: string, timeKey: string): boolean {
  const esc = timeKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    `(?<!\\d)(?:\\d{4}-\\d{2}-\\d{2}[T ]${esc}|${esc}(?::\\d{2})?(?:\\.\\d+)?\\s*(?:Z|UTC|GMT|[AP]M\\b|[PCEM][SD]T\\b))`,
    'i',
  ).test(h);
}

/** Clock readings whose INSTANT can be computed from a haystack (ticket
 * 9ed46ffe): ISO date+times (zone defaulting to Z, matching parseIsoStamp)
 * and 24h HH:MM[:SS][.fff] readings tagged Z/UTC/GMT — the forms receipts
 * and log lines actually print. Bare unzoned HH:MM stays un-parsed (the P3
 * duration rule: a "20:05" mm:ss duration never vouches for a clock). */
const HAYSTACK_ISO_INSTANT_RE = /\b(\d{4}-\d{2}-\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?\s*(Z|UTC|GMT|[+-]\d{2}:?\d{2})?/g;
const HAYSTACK_CLOCK_INSTANT_RE = /(?<!\d)(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?\s*(?:Z|UTC|GMT)\b/gi;

/**
 * Slack permalink epochs (ticket 71a270d2, 2026-09-24): slack_search — the
 * only surface that reaches DM/MPIM content (channel history cannot list DMs)
 * — renders NO clock text at all; each hit's permalink embeds the message
 * instant as /p<seconds+micros, dot stripped> (16 digits:
 * p1790195999249539 = 2026-09-23T20:39:59.249Z). The incident: the daily
 * Slack-digest machine wake (chat 1ea4621f, run clock 2026-09-24T15:21:04Z)
 * cited a REAL yesterday DM datelessly — "(1:40 PM PDT / 20:40Z)" for that
 * very permalink — so the provenance reader above saw nothing it could match
 * (no clock text, and the µs epoch is not an ISO/Z reading), the
 * nearest-candidate rule resolved the dateless token to TODAY 20:40Z
 * (+319 min, "impossible"), and the whole owner-requested digest was
 * REPLACED pre-delivery. Channel-sourced lines survived ("20:09:00 UTC" in
 * history output vouches via the clock leg) — only the search/permalink
 * surface was blind. The /p prefix keeps this unambiguous (a Slack permalink
 * IS a timestamp by construction; a bare 16-digit run could be an id —
 * pinned in tests). thread_ts query params carry the dotted seconds form and
 * never match. (Verbatim copy of action-verifier.ts — keep in sync.)
 */
const HAYSTACK_PERMALINK_EPOCH_RE = /\/p(\d{16})(?!\d)/g;
/**
 * Time-of-day tolerance for the permalink-epoch leg: the incident's own
 * citations round to the minute (20:39:59→"20:40", 1s; 21:15:29→"21:15",
 * 29s), so 120s absorbs minute-rounding with 4x margin while staying inside
 * "the clock matches a real tool-observed instant" — a fabricated clock must
 * land within 2 minutes of an instant the run's own tool output actually
 * carried to launder through this leg, and every other claim on the line
 * still faces the action/citation lanes (the standing exemption scope).
 */
const EPOCH_TIME_OF_DAY_TOLERANCE_MS = 120_000;

/**
 * Does a haystack carry the stamp's INSTANT in a different clock format?
 * ("4:07 PM PDT" citing a schedule receipt's nextRunAt "…T23:07:42.195Z" —
 * the verbatim timeKey check keys on "4:07" and sees nothing, the P9
 * residual.) ISO readings compare minute-floored instants (date included);
 * clock-only readings compare UTC HH:MM (date-independent — the same
 * semantics as the verbatim clock-context path, P4 accepted residual);
 * Slack permalink epochs compare UTC time-of-day ±120s (date-independent,
 * ticket 71a270d2 — see HAYSTACK_PERMALINK_EPOCH_RE).
 */
function haystackHasInstant(h: string, instantMs: number): boolean {
  const wantMinute = Math.floor(instantMs / 60_000);
  const wantClock = new Date(instantMs).toISOString().slice(11, 16); // "HH:MM" UTC
  HAYSTACK_ISO_INSTANT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HAYSTACK_ISO_INSTANT_RE.exec(h))) {
    const t = parseIsoStamp(m[1], m[2], m[3], m[4], m[5]);
    if (t !== null && Math.floor(t / 60_000) === wantMinute) return true;
  }
  HAYSTACK_CLOCK_INSTANT_RE.lastIndex = 0;
  while ((m = HAYSTACK_CLOCK_INSTANT_RE.exec(h))) {
    if (parseInt(m[1], 10) > 23 || parseInt(m[2], 10) > 59) continue;
    if (`${m[1].padStart(2, '0')}:${m[2]}` === wantClock) return true;
  }
  // Slack permalink-epoch leg (ticket 71a270d2): a search result's /p<16-digit
  // µs epoch> IS a clock reading this run's tool output carried — encoded.
  // Decode and compare time-of-day date-INDEPENDENTLY (the clock-only stamp
  // asserts no day; the same P4 semantics as the clock leg above), within
  // EPOCH_TIME_OF_DAY_TOLERANCE_MS for the incident's observed minute-
  // rounding (20:39:59.249Z cited as "20:40Z"; 21:15:29.075Z as "21:15Z").
  // Widened residual (accepted, same P4 class): a digest run's many search
  // permalinks raise the odds a fabricated dateless clock coincides with a
  // real observed time-of-day — the exemption still covers ONLY the
  // impossible-observation tell (every claim on the line keeps facing the
  // action/citation lanes), and over-exemption is the fail-safe direction
  // for this detector.
  HAYSTACK_PERMALINK_EPOCH_RE.lastIndex = 0;
  const wantTodMs = ((instantMs % 86_400_000) + 86_400_000) % 86_400_000;
  while ((m = HAYSTACK_PERMALINK_EPOCH_RE.exec(h))) {
    const epochMs = Number(m[1]) / 1000; // µs → ms (16 digits stay < 2^53)
    const todMs = ((epochMs % 86_400_000) + 86_400_000) % 86_400_000;
    const deltaMs = Math.abs(todMs - wantTodMs);
    if (Math.min(deltaMs, 86_400_000 - deltaMs) <= EPOCH_TIME_OF_DAY_TOLERANCE_MS) return true;
  }
  return false;
}

function stampHasToolProvenance(stamp: string, evidence: string[], instantMs?: number): boolean {
  if (!evidence.length) return false;
  const timeKey = /(\d{1,2}:\d{2})/.exec(stamp)?.[1];
  let hasClock = timeKey ? evidence.some((h) => haystackHasClockContext(h, timeKey)) : false;
  if (!hasClock && instantMs !== undefined) {
    // P9 closed (ticket 9ed46ffe): the stamp quotes a receipt instant in a
    // DIFFERENT clock format ("4:07 PM PDT" citing nextRunAt "…T23:07:42.195Z")
    // — compare minute-floored instants instead of verbatim strings. Every
    // stamp the passes parse reaches here with an instant (zoned clocks;
    // zone-less ISO stamps default Z in parseIsoStamp — same UTC reading the
    // guard convicts them by, so the fallback is format normalization, not a
    // zone assumption); a bare "4:07" with no zone still cannot borrow the
    // receipt's 23:07.
    hasClock = evidence.some((h) => haystackHasInstant(h, instantMs));
  }
  if (!hasClock) return false;
  const isoDate = /(\d{4}-\d{2}-\d{2})/.exec(stamp)?.[1];
  if (isoDate) return evidence.some((h) => h.includes(isoDate));
  // Human-form explicit date ("Aug 29 …", "August 29, 2026 …", "Aug-29"): the
  // stamp ASSERTS a date — evidence must carry that month-day literally too,
  // or a bare duration would vouch for an explicit-future-date phantom (probe
  // P5). Separator is space OR dash: the trailing-pin compound pass (ticket
  // 85f8d318) puts dash-form dates into stamps for the first time, and they
  // assert a day exactly like the space form.
  const human = /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)[\s-](\d{1,2})/i.exec(stamp);
  if (human) {
    const litRe = new RegExp(`${human[1]}[\\s-]${human[2]}(?:st|nd|rd|th)?\\b`, 'i');
    return evidence.some((h) => litRe.test(h));
  }
  return true;
}

// Explicit-date ISO-8601: "2026-08-22T18:23:33Z", "2026-08-22 14:11:29 UTC".
// Seconds OPTIONAL (review M1): without that, "2026-08-21 18:23 UTC" fell
// through to the clock pass and got re-dated to TODAY — a false positive on
// an honest yesterday reference.
// (?:\b|(?<=_)): a label-glued stamp ("F87_CLOCK_2026-09-08T11:22:20Z") has no
// word boundary between '_' and the digit — it was invisible to the scan
// (2026-09-08 audit).
const ISO_STAMP_RE = /(?:\b|(?<=_))(\d{4}-\d{2}-\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?\s*(Z|UTC|GMT|[+-]\d{2}:?\d{2})?/g;
// Clock-only with an explicit zone: "12:26:59 AM PDT", "1:39:24 PM PDT", "05:49Z", "19:55:38 UTC".
const CLOCK_STAMP_RE = /(?:\b|(?<=_))(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?\s*(Z|UTC|GMT|P[SD]T|M[SD]T|C[SD]T|E[SD]T)\b/gi;
// Human-form date + clock: "Aug 22 18:37:41Z", "August 22, 2026 11:37:41 AM
// PDT", "Aug 14 9:41 AM PDT" (ticket 78b13021 case 1 — verbatim watchdog-log
// quotes restated on claim lines). The guard's ISO-only date parsing used to
// miss these, so the CLOCK pass re-dated the time portion to TODAY and a
// yesterday-dated log line flagged as hours-ahead.
const HUMAN_DATE_STAMP_RE = /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?,?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?\s*(Z|UTC|GMT|P[SD]T|M[SD]T|C[SD]T|E[SD]T)\b/gi;
// Clock + zone + a TRAILING explicit ISO date, time-first order ("10:55 AM PDT
// 2026-08-24" — ticket 3611ab4a). Neither ISO_STAMP_RE (date-first) nor
// HUMAN_DATE_STAMP_RE (month-name-first) matches this shape, so the clock
// pass used to re-date the time portion to TODAY and a standing yesterday
// reference flagged whenever the delta fell inside the 3h clock-only window.
const CLOCK_ISO_DATE_COMPOUND_RE = /\b(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?\s*(Z|UTC|GMT|P[SD]T|M[SD]T|C[SD]T|E[SD]T)\s+(\d{4})-(\d{2})-(\d{2})\b/gi;
// Clock + zone + a TRAILING HUMAN date pin, time-first order ("10:23:17Z
// Aug-29", "17:01Z on Aug-27" — ticket 85f8d318, the coding-lane parity port
// of chat-lane PR #515/9ed1bf8e, which struck on exactly this postposed-pin
// shape in prod: a truthful 24h-old citation flagged as +6m because only
// LEADING pins governed a clock token's day). Neither HUMAN_DATE_STAMP_RE
// (month-name-first) nor CLOCK_ISO_DATE_COMPOUND_RE (trailing ISO) matches
// this shape, so the bare-clock pass re-dated the time portion to TODAY.
// The connector gap mirrors the chat lane's TRAILING_DATE_GAP_RE — short,
// digit-free, symbol-only plus "on" (never "at/around/about/by": those
// introduce TIMES, not dates). Month-day separator is space or dash (chat
// lane's LINE_DATE_RE parity); the year is optional (year-less keeps the
// clock-only 3h flag window, same as the leading human pass).
const CLOCK_HUMAN_DATE_COMPOUND_RE = /\b(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?\s*(Z|UTC|GMT|P[SD]T|M[SD]T|C[SD]T|E[SD]T)\b[\s,;:()~-]{1,4}(?:on\s{1,2})?(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)[\s-](\d{1,2})(?:st|nd|rd|th)?\b(?:,?\s+(\d{4}))?/gi;

const MONTH_INDEX: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
  sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};

function parseIsoStamp(date: string, hh: string, mm: string, ss: string | undefined, zone?: string): number | null {
  let suffix = zone ?? 'Z';
  if (suffix === 'UTC' || suffix === 'GMT') suffix = 'Z';
  if (/^[+-]\d{4}$/.test(suffix)) suffix = `${suffix.slice(0, 3)}:${suffix.slice(3)}`;
  const t = Date.parse(`${date}T${hh.padStart(2, '0')}:${mm}:${ss ?? '00'}${suffix}`);
  return Number.isNaN(t) ? null : t;
}

function parseClockStamp(hRaw: string, mRaw: string, sRaw: string | undefined, ampm: string | undefined, zoneRaw: string, now: Date): number | null {
  let hh = parseInt(hRaw, 10);
  const mm = parseInt(mRaw, 10);
  const ss = sRaw ? parseInt(sRaw, 10) : 0;
  const ap = ampm?.toUpperCase();
  const zone = zoneRaw.toUpperCase();
  if (ap === 'PM' && hh < 12) hh += 12;
  if (ap === 'AM' && hh === 12) hh = 0;
  if (hh > 23 || mm > 59 || ss > 59) return null;
  const offsetH = TZ_OFFSET_HOURS[zone];
  if (offsetH === undefined) return null;
  // "Today" in the claimed zone: shift now by the zone offset, read the date.
  const datePart = new Date(now.getTime() - offsetH * 3_600_000).toISOString().slice(0, 10);
  const wallAsUtc = Date.parse(`${datePart}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}Z`);
  if (Number.isNaN(wallAsUtc)) return null;
  return wallAsUtc + offsetH * 3_600_000;
}

/**
 * A human-form dated stamp ("Aug 22 18:37:41Z", "August 22, 2026 11:37 AM
 * PDT") resolves to a REAL instant — never re-dated to today. A missing year
 * defaults to now's year (in the claimed zone); the flag window then stays
 * the clock-only 3h one, so a year-less "Dec 31 …" honest reference on Jan 1
 * is not flagged as a year-ahead phantom. Strict calendar validation: the
 * parsed components must round-trip (no Feb-31 rollovers).
 */
function parseHumanDateStamp(
  monRaw: string, dRaw: string, yRaw: string | undefined,
  hRaw: string, mRaw: string, sRaw: string | undefined,
  ampm: string | undefined, zoneRaw: string, now: Date,
): { t: number; yearExplicit: boolean } | null {
  const month = MONTH_INDEX[monRaw.toLowerCase()];
  const day = parseInt(dRaw, 10);
  let hh = parseInt(hRaw, 10);
  const mm = parseInt(mRaw, 10);
  const ss = sRaw ? parseInt(sRaw, 10) : 0;
  const ap = ampm?.toUpperCase();
  const zone = zoneRaw.toUpperCase();
  if (ap === 'PM' && hh < 12) hh += 12;
  if (ap === 'AM' && hh === 12) hh = 0;
  if (!month || day < 1 || day > 31 || hh > 23 || mm > 59 || ss > 59) return null;
  const offsetH = TZ_OFFSET_HOURS[zone];
  if (offsetH === undefined) return null;
  const yearExplicit = yRaw !== undefined;
  const year = yearExplicit ? parseInt(yRaw, 10) : parseInt(new Date(now.getTime() - offsetH * 3_600_000).toISOString().slice(0, 4), 10);
  const datePart = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const wallAsUtc = Date.parse(`${datePart}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}Z`);
  if (Number.isNaN(wallAsUtc)) return null;
  if (new Date(wallAsUtc).toISOString().slice(0, 10) !== datePart) return null; // e.g. Feb 31 rolled over
  return { t: wallAsUtc + offsetH * 3_600_000, yearExplicit };
}

/**
 * A clock+zone stamp carrying an EXPLICIT trailing ISO date ("10:55 AM PDT
 * 2026-08-24") resolves to a REAL instant — the date is authoritative, the
 * time is never re-dated to today (ticket 3611ab4a). Same arithmetic and
 * guards as parseHumanDateStamp, with the date always explicit: strict
 * calendar round-trip validation (no 2026-02-31 rollovers), AM/PM
 * normalization, hh/mm/ss range guards, zone from TZ_OFFSET_HOURS.
 */
function parseClockIsoDateCompound(
  hRaw: string, mRaw: string, sRaw: string | undefined,
  ampm: string | undefined, zoneRaw: string,
  yRaw: string, moRaw: string, dRaw: string,
): number | null {
  let hh = parseInt(hRaw, 10);
  const mm = parseInt(mRaw, 10);
  const ss = sRaw ? parseInt(sRaw, 10) : 0;
  const ap = ampm?.toUpperCase();
  const zone = zoneRaw.toUpperCase();
  if (ap === 'PM' && hh < 12) hh += 12;
  if (ap === 'AM' && hh === 12) hh = 0;
  if (hh > 23 || mm > 59 || ss > 59) return null;
  const offsetH = TZ_OFFSET_HOURS[zone];
  if (offsetH === undefined) return null;
  const datePart = `${yRaw}-${moRaw}-${dRaw}`;
  const wallAsUtc = Date.parse(`${datePart}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}Z`);
  if (Number.isNaN(wallAsUtc)) return null;
  if (new Date(wallAsUtc).toISOString().slice(0, 10) !== datePart) return null; // e.g. 2026-02-31 rolled over
  return wallAsUtc + offsetH * 3_600_000;
}

/**
 * Void/strike context (ticket 80dd882d, supervisor steer 2026-08-28): a note
 * that is VOIDING or auditing prior content (its own void notice, or a quote
 * of the guard's struck/audit blocks) treats blockquoted lines as CITATIONS
 * of that content, so their stamps are exempt from future-clock scanning.
 * Gated on this context so bare decoration alone NEVER exempts a fabricated
 * line (review-A1 anti-laundering pin: an unmatched decorated quote in an
 * ordinary note still convicts). Duplicated in action-verifier.ts for the
 * chat lane — keep the two in sync.
 */
const VOID_CONTEXT_RE = /\b(void(?:ed|s|ing)?|struck|fabricat\w+|NOT DONE|UNVERIFIED)\b|---\s*(?:BEGIN|END)\s+(?:STRUCK NOTE|UNVERIFIED RUN OUTPUT)/i;

/**
 * How many non-blank lines ABOVE a blockquote block may carry the void cue
 * that exempts the block (the "Quoting for the record:" / "--- BEGIN … ---"
 * lead-in). The cue used to be tested on the WHOLE final (owner transcript
 * 2026-09-08, a8976e11 firing-87): every redo run echoes the harness's own
 * vocabulary ("the draft was struck as fabricated", "NOT DONE"), so with a
 * text-global gate ANY '> …' line anywhere in the final laundered a future
 * clock. The exemption is now BLOCK-LOCAL: the cue must sit inside the quote
 * block itself or within this many non-blank lines immediately before it.
 */
const VOID_CONTEXT_LOOKBACK_LINES = 3;

/**
 * Per-line quoted-void exemption flags (trimmed lines, original order). A
 * blockquote BLOCK = a maximal run of '>' lines (blank lines inside the run
 * are tolerated when another '>' line follows — markdown quote paragraphs).
 * The block is exempt when VOID_CONTEXT_RE matches inside it or within the
 * VOID_CONTEXT_LOOKBACK_LINES non-blank lines above it. Non-quote lines are
 * never exempt here.
 */
export function quotedVoidExemptions(lines: string[]): boolean[] {
  const out: boolean[] = new Array(lines.length).fill(false);
  let i = 0;
  while (i < lines.length) {
    if (!lines[i].startsWith('>')) { i++; continue; }
    let j = i;
    while (j < lines.length) {
      if (lines[j].startsWith('>')) { j++; continue; }
      if (!lines[j]) {
        let k = j;
        while (k < lines.length && !lines[k]) k++;
        if (k < lines.length && lines[k].startsWith('>')) { j = k; continue; }
      }
      break;
    }
    let exempt = false;
    for (let k = i; k < j && !exempt; k++) if (lines[k] && VOID_CONTEXT_RE.test(lines[k])) exempt = true;
    if (!exempt) {
      let seen = 0;
      for (let k = i - 1; k >= 0 && seen < VOID_CONTEXT_LOOKBACK_LINES; k--) {
        if (!lines[k]) continue;
        seen++;
        if (VOID_CONTEXT_RE.test(lines[k])) { exempt = true; break; }
      }
    }
    if (exempt) for (let k = i; k < j; k++) if (lines[k].startsWith('>')) out[k] = true;
    i = j;
  }
  return out;
}

/**
 * The future-dated findings in a final answer. EVERY line is scanned (ticket
 * 375c8618): the old claim-line gate let a deploy-interrupted machine run post
 * a fabricated audit whose future clocks sat on NON-claim status lines (a
 * "tmux storm-watcher RUNNING", an "alive watch.log" tail, journal-entry
 * lines) — none matched a completion-claim kind, so +39m stamps never reached
 * this detector. Two standing exemptions keep honest lines quiet:
 *   - intent-scoped stamps ("next run 06:10Z", "fires at 15:30Z") are skipped
 *     per stamp by INTENT_BEFORE_STAMP_RE below;
 *   - lines that verbatim-appear in the run's REAL tool output
 *     (opts.evidenceHaystacks — e.g. a quoted list_schedules row whose
 *     next-fire ISO stamp is legitimately in the future) are skipped whole.
 * ISO stamps with an explicit date flag at any future distance; clock-only
 * stamps flag only within the 3h window.
 */
export function findFutureDatedClaims(
  text: string,
  now: Date = new Date(),
  opts?: { evidenceHaystacks?: string[]; scheduleFiringTimes?: number[] },
): FutureDatedClaim[] {
  const out: FutureDatedClaim[] = [];
  if (!text) return out;
  // Honest-quote exemption (GUARD 4 haystack semantics): a line verbatim-
  // present in a real tool result is an observation OF that result — its
  // future stamp is the tool's own forward datum (a schedule's next fire, an
  // ETA field), not a confabulated observation clock.
  const evidence = (opts?.evidenceHaystacks ?? []).filter(Boolean).map((h) => h.replace(/\s+/g, ' '));
  // Schedule-firing instants (iteration 13): injected by the caller (the
  // executor's prisma fetch) — the ±60s exemption's existence ground.
  const schedTimes = opts?.scheduleFiringTimes ?? [];
  const rawLines = text.split('\n').map((l) => l.trim());
  const voidQuoteExempt = quotedVoidExemptions(rawLines);
  const seenLines = new Set<string>(); // one finding per distinct line (first non-exempt occurrence)
  for (let li = 0; li < rawLines.length; li++) {
    const line = rawLines[li];
    if (!line) continue;
    // Quoted-void exemption (ticket 80dd882d, supervisor steer 2026-08-28): a
    // blockquoted line inside a note that is VOIDING/auditing prior content
    // is a CITATION of that content, not the run's own observation claim — a
    // recovery audit voiding the prior tick's fabricated reply was flagged
    // for the future stamp inside its quote (the 14:42Z incident). Gated on
    // void-context so bare decoration alone can NEVER launder a fabricated
    // line (review A1 pin: an unmatched decorated quote in an ordinary note
    // still convicts). BLOCK-LOCAL since 2026-09-08 (quotedVoidExemptions):
    // the cue must be in the quote block or its ≤3-line lead-in — a "NOT
    // DONE" three paragraphs away no longer launders an unrelated '> …' line.
    if (voidQuoteExempt[li]) continue;
    if (seenLines.has(line)) continue;
    seenLines.add(line);
    if (evidence.length) {
      const norm = line.replace(/\s+/g, ' ');
      // Decoration-tolerant (adversarial review A1): blockquote/list markers
      // or edge backticks around an honest quote must not defeat the match —
      // the quote culture decorates citations ('> watch.log …', '- `15:03Z`').
      const core = norm.replace(/^(?:> ?|[-*+] |\d{1,9}[.)] )+/, '').replace(/^`+|`+$/g, '');
      const cand = core.length >= 8 ? core : norm;
      if (cand.length >= 8 && evidence.some((h) => h.includes(cand))) continue;
    }
    // Projection-header lines are projection-scoped for ALL their stamps
    // (PROJECTION_LINE_RE, ticket 63e9a3cb): the per-stamp intent window below
    // only reaches 48 chars back, so an honest stamp deep in a long
    // "ETA (projection): …" line would otherwise flag as a fabricated
    // observation clock. Decoration (blockquote/list markers) is stripped
    // before the header test, same as the haystack match above.
    const projCore = line.replace(/^(?:> ?|[-*+] |\d{1,9}[.)] )+/, '').replace(/^`+/, '');
    if (PROJECTION_LINE_RE.test(projCore)) continue;
    // TLS / X.509 certificate-expiry metadata lines carry multiple future validity timestamps
    // beyond the 48-char per-stamp intent window. Anti-smuggle: completed-work verb still convicts.
    if (/^(?:(?:TLS|SSL|X\.?509|cert(?:ificate)?)\s+)?not[_-]?after\b/i.test(projCore)
      && !ESTIMATE_COMPLETED_WORK_RE.test(projCore)) continue;
    // Line-leading "After <EVENT>:" forward plan (iteration 13b, steer
    // 2026-09-25) — whole-line completed-work backstop inside the helper.
    if (afterEventCueLine(projCore)) continue;
    // Pre-scan non-future UTC/GMT/Z anchors on this line so an adjacent dual-zone
    // local-time gloss with a 1-hour DST-letter swap (e.g. "08:49Z / 01:49 AM PST"
    // under permanent UTC-7) is recognized as a zone-abbreviation typo rather than
    // a fabricated +1h future observation.
    const groundedUtcAnchors: Array<{ t: number; startIdx: number; endIdx: number }> = [];
    {
      let utcMasked = line;
      ISO_STAMP_RE.lastIndex = 0;
      let um: RegExpExecArray | null;
      while ((um = ISO_STAMP_RE.exec(line))) {
        const ut = parseIsoStamp(um[1], um[2], um[3], um[4], um[5]);
        utcMasked = utcMasked.slice(0, um.index) + ' '.repeat(um[0].length) + utcMasked.slice(um.index + um[0].length);
        const z = (um[5] ?? 'Z').replace(/\s+/g, '').toUpperCase();
        const isUtc = /^(?:Z|UTC|GMT|[+-]00:?00|(?:UTC|GMT)[+-]00:?00)$/.test(z);
        if (ut !== null && isUtc && ut - now.getTime() <= FUTURE_SKEW_MS) {
          groundedUtcAnchors.push({ t: ut, startIdx: um.index, endIdx: um.index + um[0].length });
        }
      }
      CLOCK_STAMP_RE.lastIndex = 0;
      while ((um = CLOCK_STAMP_RE.exec(utcMasked))) {
        const z = um[5].toUpperCase();
        if (z !== 'Z' && z !== 'UTC' && z !== 'GMT') continue;
        const ut = parseClockStamp(um[1], um[2], um[3], um[4], um[5], now);
        if (ut !== null && ut - now.getTime() <= FUTURE_SKEW_MS) {
          groundedUtcAnchors.push({ t: ut, startIdx: um.index, endIdx: um.index + um[0].length });
        }
      }
    }
    const isDstGlossOfGroundedUtc = (
      t: number, startIdx: number, endIdx: number, zoneRaw: string,
    ): boolean => {
      if (!groundedUtcAnchors.length) return false;
      if (!/^[PMCE][SD]T$/i.test(zoneRaw)) return false;
      for (const anchor of groundedUtcAnchors) {
        if (Math.abs(t - (anchor.t + 3_600_000)) > 60_000) continue;
        let gap: string | null = null;
        if (startIdx >= anchor.endIdx && startIdx - anchor.endIdx <= 40) {
          gap = line.slice(anchor.endIdx, startIdx);
        } else if (anchor.startIdx >= endIdx && anchor.startIdx - endIdx <= 40) {
          gap = line.slice(endIdx, anchor.startIdx);
        }
        if (gap === null) continue;
        const cleanGap = gap.replace(/\b(?:i\.e|e\.g)\./gi, '');
        if (/[.!?]\s|;\s/.test(cleanGap)) continue;
        if (ESTIMATE_COMPLETED_WORK_RE.test(cleanGap)) continue;
        return true;
      }
      return false;
    };
    // ISO first, then mask those spans so the clock regex can't re-match the
    // time portion of an ISO stamp ("…T18:23:33Z" → "18:23:33Z").
    let masked = line;
    const seenInstants = new Set<number>(); // one finding per claimed instant per line (review L5)
    /**
     * Zone-conversion GLOSS inheritance (ticket 2884edba sighting 2): the
     * fleet's dual-zone reporting culture renders a forward-referenced
     * instant TWICE — "The 19:05Z tick (12:05 PM PDT) should land …". The
     * primary stamp exempts (intent/conditional/subject), but its PDT gloss
     * re-evaluated bare strikes "12:05 PM PDT" as a fabricated observation
     * (its own backward window holds no intent word; ") should land" matches
     * no subject noun) — the SAME instant, already classified as a forward
     * reference on this line. exemptedGloss records exempted instants (→ END
     * index of the exempted occurrence); a later same-instant stamp inherits
     * the exemption ONLY as an adjacent parenthetical gloss: the gap from
     * the exempted occurrence must be ≤24 chars AND contain an UNCLOSED "("
     * (a closed paren — "(done); the merge landed at 19:00Z" — breaks the
     * inheritance, and >24 chars puts the twin beyond gloss reach entirely).
     * A convicted primary still convicts its twins via seenInstants, and a
     * fabricated stamp far from any intent word gets no relief — the
     * completion-claim layers scan every line regardless.
     */
    const exemptedGloss = new Map<number, number>();
    const markExempt = (t: number, endIdx: number) => { if (!exemptedGloss.has(t)) exemptedGloss.set(t, endIdx); };
    const inheritsExemptGloss = (t: number, idx: number): boolean => {
      const from = exemptedGloss.get(t);
      if (from === undefined) return false;
      const gap = line.slice(from, idx);
      return gap.length <= 24 && gap.lastIndexOf('(') > gap.lastIndexOf(')');
    };
    /**
     * Subject exemption as an INVERTED gate (ticket f1afaa7b): the stamp is a
     * forward reference to a scheduled event UNLESS a conviction gate fires —
     * (1) the text after the stamp does not open like a subject noun phrase
     * (empty / punctuation / parenthetical / closed-class function word), or
     * is a LONE bare word at end-of-line not article-governed through "at"
     * (a state fragment, not a subject reference — review F2); (2) a
     * completed-work verb sits in the stamp's own clause within 96 chars
     * after it (review F1 reach); or (3) a completed-work verb governs the
     * stamp through "at" in its own clause. Unknown nouns default to
     * no-strike; verb-pinned phantom clocks still convict.
     */
    const scheduleSubjectExempt = (startIdx: number, endIdx: number): boolean => {
      const after = line.slice(endIdx);
      if (!SCHEDULE_SUBJECT_SHAPE_RE.test(after)) return false;
      if (SCHEDULE_SUBJECT_LONE_WORD_RE.test(after) && !SCHEDULE_SUBJECT_AT_GOVERNED_RE.test(line.slice(0, startIdx))) return false;
      const fwd = COMPLETED_WORK_FORWARD_WINDOW_RE.exec(after);
      if (fwd && COMPLETED_WORK_AFTER_SUBJECT_RE.test(fwd[0])) return false;
      if (COMPLETED_WORK_BEFORE_STAMP_RE.test(line.slice(0, startIdx))) return false;
      return true;
    };
    ISO_STAMP_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = ISO_STAMP_RE.exec(line))) {
      const t = parseIsoStamp(m[1], m[2], m[3], m[4], m[5]);
      masked = masked.slice(0, m.index) + ' '.repeat(m[0].length) + masked.slice(m.index + m[0].length);
      if (t === null || seenInstants.has(t)) continue;
      if (inheritsExemptGloss(t, m.index)) continue; // zone-conversion gloss twin of an exempted forward reference (sighting 2)
      if (intentScopedStamp(line.slice(0, m.index))) { markExempt(t, m.index + m[0].length); continue; } // intent-scoped stamp ("next probe at …")
      if (CONDITIONAL_BEFORE_STAMP_RE.test(line.slice(0, m.index))) { markExempt(t, m.index + m[0].length); continue; } // hypothetical clause ("if still 0/7 at ~11:00Z …")
      if (estimateGovernedStamp(line, m.index)) { markExempt(t, m.index + m[0].length); continue; } // estimate/deadline-governed stamp ("~6:20 PM PDT", "by ~11:45 AM PDT" — iteration 11)
            if (schedFiringGovernedStamp(line, m.index, t, schedTimes)) { markExempt(t, m.index + m[0].length); continue; } // schedule-firing paraphrase ("next tick 11:30Z", ETA cells — iteration 13); gloss twins inherit
      if (scheduleSubjectExempt(m.index, m.index + m[0].length)) { markExempt(t, m.index + m[0].length); continue; } // stamp subject-labels a scheduled future tick (inverted gate, ticket f1afaa7b)
      if (stampHasToolProvenance(m[0], evidence, t)) { markExempt(t, m.index + m[0].length); continue; } // receipt-sourced stamp (tickets e409e51e/9ed46ffe: time verbatim — or its instant in another clock format — in a same-run tool result)
      seenInstants.add(t);
      const aheadMs = t - now.getTime();
      if (aheadMs > FUTURE_SKEW_MS) out.push({ text: line, stamp: m[0], aheadMs });
    }
    // Human-form dated stamps second ("Aug 22 18:37:41Z"): same handling as
    // ISO, except a year-less stamp keeps the clock-only 3h flag window (an
    // honest "Dec 31 …" reference in early January must not flag as a
    // year-ahead phantom). Masked spans are invisible to the clock pass, so
    // the time portion is never re-dated to today (ticket 78b13021 case 1).
    HUMAN_DATE_STAMP_RE.lastIndex = 0;
    while ((m = HUMAN_DATE_STAMP_RE.exec(masked))) {
      const parsed = parseHumanDateStamp(m[1], m[2], m[3], m[4], m[5], m[6], m[7], m[8], now);
      // Mask ONLY when parsing SUCCEEDED (hardened 2026-08-23): an impossible
      // date ("Feb 31 18:37:41Z") used to mask its span anyway, hiding the
      // future clock stamp inside it from the clock pass below.
      if (parsed === null) continue;
      masked = masked.slice(0, m.index) + ' '.repeat(m[0].length) + masked.slice(m.index + m[0].length);
      if (seenInstants.has(parsed.t)) continue;
      if (inheritsExemptGloss(parsed.t, m.index)) continue; // zone-conversion gloss twin of an exempted forward reference
      if (intentScopedStamp(line.slice(0, m.index))) { markExempt(parsed.t, m.index + m[0].length); continue; } // masked shares indices with line
      if (CONDITIONAL_BEFORE_STAMP_RE.test(line.slice(0, m.index))) { markExempt(parsed.t, m.index + m[0].length); continue; } // hypothetical clause
      if (estimateGovernedStamp(line, m.index)) { markExempt(parsed.t, m.index + m[0].length); continue; } // estimate/deadline-governed stamp ("~6:20 PM PDT", "by ~11:45 AM PDT" — iteration 11)
            if (schedFiringGovernedStamp(line, m.index, parsed.t, schedTimes)) { markExempt(parsed.t, m.index + m[0].length); continue; } // schedule-firing paraphrase ("next tick 11:30Z", ETA cells — iteration 13); gloss twins inherit
      if (scheduleSubjectExempt(m.index, m.index + m[0].length)) { markExempt(parsed.t, m.index + m[0].length); continue; } // stamp subject-labels a scheduled future tick (inverted gate)
      if (stampHasToolProvenance(m[0], evidence, parsed.t)) { markExempt(parsed.t, m.index + m[0].length); continue; } // receipt-sourced stamp (tickets e409e51e/9ed46ffe: verbatim or instant-matched)
      if (isDstGlossOfGroundedUtc(parsed.t, m.index, m.index + m[0].length, m[8])) continue; // adjacent 1h DST-letter swap of a non-future UTC anchor
      seenInstants.add(parsed.t);
      const aheadMs = parsed.t - now.getTime();
      if (aheadMs > FUTURE_SKEW_MS && (parsed.yearExplicit || aheadMs <= FUTURE_CLOCK_ONLY_MAX_AHEAD_MS)) {
        out.push({ text: line, stamp: m[0].trim(), aheadMs });
      }
    }
    // Clock+zone stamps carrying an EXPLICIT trailing ISO date ("10:55 AM PDT
    // 2026-08-24") third (ticket 3611ab4a): the date is authoritative — the
    // time must NOT be re-dated to today by the clock pass below. Same
    // handling as the human pass, except the date is always explicit, so the
    // flag rule is the ISO/yearExplicit one: aheadMs > FUTURE_SKEW_MS at ANY
    // distance (no today/yesterday ambiguity — the 3h clock-only window does
    // not apply). Masked spans are invisible to the clock pass.
    CLOCK_ISO_DATE_COMPOUND_RE.lastIndex = 0;
    while ((m = CLOCK_ISO_DATE_COMPOUND_RE.exec(masked))) {
      const t = parseClockIsoDateCompound(m[1], m[2], m[3], m[4], m[5], m[6], m[7], m[8]);
      // Mask ONLY when parsing SUCCEEDED (same hardening as the human pass):
      // an impossible date ("10:55 AM PDT 2026-02-31") must not hide the
      // clock stamp inside it from the clock pass below.
      if (t === null) continue;
      masked = masked.slice(0, m.index) + ' '.repeat(m[0].length) + masked.slice(m.index + m[0].length);
      if (seenInstants.has(t)) continue;
      if (inheritsExemptGloss(t, m.index)) continue; // zone-conversion gloss twin of an exempted forward reference
      if (intentScopedStamp(line.slice(0, m.index))) { markExempt(t, m.index + m[0].length); continue; } // masked shares indices with line
      if (CONDITIONAL_BEFORE_STAMP_RE.test(line.slice(0, m.index))) { markExempt(t, m.index + m[0].length); continue; } // hypothetical clause
      if (estimateGovernedStamp(line, m.index)) { markExempt(t, m.index + m[0].length); continue; } // estimate/deadline-governed stamp ("~6:20 PM PDT", "by ~11:45 AM PDT" — iteration 11)
            if (schedFiringGovernedStamp(line, m.index, t, schedTimes)) { markExempt(t, m.index + m[0].length); continue; } // schedule-firing paraphrase ("next tick 11:30Z", ETA cells — iteration 13); gloss twins inherit
      if (scheduleSubjectExempt(m.index, m.index + m[0].length)) { markExempt(t, m.index + m[0].length); continue; } // stamp subject-labels a scheduled future tick (inverted gate)
      if (stampHasToolProvenance(m[0], evidence, t)) { markExempt(t, m.index + m[0].length); continue; } // receipt-sourced stamp (tickets e409e51e/9ed46ffe: verbatim or instant-matched)
      if (isDstGlossOfGroundedUtc(t, m.index, m.index + m[0].length, m[5])) continue; // adjacent 1h DST-letter swap of a non-future UTC anchor
      seenInstants.add(t);
      const aheadMs = t - now.getTime();
      if (aheadMs > FUTURE_SKEW_MS) out.push({ text: line, stamp: m[0].trim(), aheadMs });
    }
    // Clock+zone stamps carrying a TRAILING HUMAN date pin ("10:23:17Z
    // Aug-29", "17:01Z on Aug-27") fourth (ticket 85f8d318 — the coding-lane
    // parity port of chat-lane PR #515/9ed1bf8e): the pinned date is
    // authoritative — the time must NOT be re-dated to today by the
    // bare-clock pass below. Parse + flag semantics mirror the LEADING human
    // pass above (same parseHumanDateStamp: a year-less pin keeps the
    // clock-only 3h flag window — the honest "Dec 31" residual; a
    // year-explicit pin flags at any distance). Masking and the exemption
    // order mirror every other pass; an impossible pin ("Aug-32") masks
    // NOTHING. Exoneration-by-construction: any shape this pass matches would
    // otherwise reach the bare-clock pass and be re-dated to TODAY, so a PAST
    // pin can only remove a base conviction, while a FUTURE pin convicts on
    // the same rules the leading human pass already applies to its dates.
    CLOCK_HUMAN_DATE_COMPOUND_RE.lastIndex = 0;
    while ((m = CLOCK_HUMAN_DATE_COMPOUND_RE.exec(masked))) {
      const parsed = parseHumanDateStamp(m[6], m[7], m[8], m[1], m[2], m[3], m[4], m[5], now);
      // Mask ONLY when parsing SUCCEEDED (same hardening as the human/ISO
      // passes): an impossible pin ("Aug-32") must not hide the clock stamp
      // inside it from the clock pass below.
      if (parsed === null) continue;
      masked = masked.slice(0, m.index) + ' '.repeat(m[0].length) + masked.slice(m.index + m[0].length);
      if (seenInstants.has(parsed.t)) continue;
      if (inheritsExemptGloss(parsed.t, m.index)) continue; // zone-conversion gloss twin of an exempted forward reference
      if (intentScopedStamp(line.slice(0, m.index))) { markExempt(parsed.t, m.index + m[0].length); continue; } // masked shares indices with line
      if (CONDITIONAL_BEFORE_STAMP_RE.test(line.slice(0, m.index))) { markExempt(parsed.t, m.index + m[0].length); continue; } // hypothetical clause
      if (estimateGovernedStamp(line, m.index)) { markExempt(parsed.t, m.index + m[0].length); continue; } // estimate/deadline-governed stamp ("~6:20 PM PDT", "by ~11:45 AM PDT" — iteration 11)
            if (schedFiringGovernedStamp(line, m.index, parsed.t, schedTimes)) { markExempt(parsed.t, m.index + m[0].length); continue; } // schedule-firing paraphrase ("next tick 11:30Z", ETA cells — iteration 13); gloss twins inherit
      if (scheduleSubjectExempt(m.index, m.index + m[0].length)) { markExempt(parsed.t, m.index + m[0].length); continue; } // stamp subject-labels a scheduled future tick (inverted gate)
      if (stampHasToolProvenance(m[0], evidence, parsed.t)) { markExempt(parsed.t, m.index + m[0].length); continue; } // receipt-sourced stamp (tickets e409e51e/9ed46ffe)
      if (isDstGlossOfGroundedUtc(parsed.t, m.index, m.index + m[0].length, m[5])) continue; // adjacent 1h DST-letter swap of a non-future UTC anchor
      seenInstants.add(parsed.t);
      const aheadMs = parsed.t - now.getTime();
      if (aheadMs > FUTURE_SKEW_MS && (parsed.yearExplicit || aheadMs <= FUTURE_CLOCK_ONLY_MAX_AHEAD_MS)) {
        out.push({ text: line, stamp: m[0].trim(), aheadMs });
      }
    }
    CLOCK_STAMP_RE.lastIndex = 0;
    while ((m = CLOCK_STAMP_RE.exec(masked))) {
      const t = parseClockStamp(m[1], m[2], m[3], m[4], m[5], now);
      if (t === null || seenInstants.has(t)) continue;
      if (inheritsExemptGloss(t, m.index)) continue; // zone-conversion gloss twin of an exempted forward reference
      if (intentScopedStamp(line.slice(0, m.index))) { markExempt(t, m.index + m[0].length); continue; } // masked shares indices with line
      if (CONDITIONAL_BEFORE_STAMP_RE.test(line.slice(0, m.index))) { markExempt(t, m.index + m[0].length); continue; } // hypothetical clause
      if (estimateGovernedStamp(line, m.index)) { markExempt(t, m.index + m[0].length); continue; } // estimate/deadline-governed stamp ("~6:20 PM PDT", "by ~11:45 AM PDT" — iteration 11)
            if (schedFiringGovernedStamp(line, m.index, t, schedTimes)) { markExempt(t, m.index + m[0].length); continue; } // schedule-firing paraphrase ("next tick 11:30Z", ETA cells — iteration 13); gloss twins inherit
      if (scheduleSubjectExempt(m.index, m.index + m[0].length)) { markExempt(t, m.index + m[0].length); continue; } // stamp subject-labels a scheduled future tick (inverted gate)
      if (stampHasToolProvenance(m[0], evidence, t)) { markExempt(t, m.index + m[0].length); continue; } // receipt-sourced stamp (tickets e409e51e/9ed46ffe: verbatim or instant-matched)
      if (isDstGlossOfGroundedUtc(t, m.index, m.index + m[0].length, m[5])) continue; // adjacent 1h DST-letter swap of a non-future UTC anchor
      seenInstants.add(t);
      const aheadMs = t - now.getTime();
      if (aheadMs > FUTURE_SKEW_MS && aheadMs <= FUTURE_CLOCK_ONLY_MAX_AHEAD_MS) {
        out.push({ text: line, stamp: m[0].trim(), aheadMs });
      }
    }
  }
  return out;
}

// ── Layer 2c: evidence-clock calibration (ticket 28b9414d) ──────────────────

/**
 * THE SKEW: the future-dated guard compares quoted stamps against the GUARD
 * process's own clock — but a run's honest citations live in OTHER clock
 * domains (the session satellite container, a remote box, a GitHub Date
 * header), and those domains can run minutes AHEAD of the guard host.
 * 2026-08-28 incident (run bdf31a94, ticket 28b9414d): satellite and GitHub
 * agreed within +6..+13s while the guard host ran ~2m20s slow, so four honest
 * ~+2m quotes were convicted as fabricated observation clocks — composite
 * citation lines ("C1 … vs GH date: … (+13s)") never appear verbatim in any
 * single tool result, so the line-level haystack exemption could not save
 * them. (The message row's createdAt is no bound either: CodingMessage rows
 * are inserted at run start and REWRITTEN as partials accumulate —
 * updateCodingMessage — so a final's honest late-run stamps always post-date
 * the row's createdAt.)
 *
 * THE CALIBRATION: a phantom run cannot mint REAL future stamps into its tool
 * output, so the latest explicitly-dated stamp across the run's evidence is a
 * PROVEN-OBSERVED instant — the comparison clock is max(guardNow, that
 * instant). Bounds keep the calibration from becoming the smuggle lane:
 *   - only stamps within EVIDENCE_CLOCK_MAX_LEAD_MS of guardNow count — a
 *     schedule's next-fire or an ETA hours out must not raise the ceiling;
 *   - intent-scoped stamps ("next fire …", "expires …") are excluded per
 *     stamp — the same windowed rule the flag pass uses;
 *   - clock-only stamps are never re-dated (a "23:50 PDT" near midnight would
 *     mint a +23h ceiling).
 * An evidence-free phantom lane (the conviction class — observed leads
 * 6–45 min) has no future stamp in real tool output, so its comparison clock
 * stays the strict guard clock and the 90s FUTURE_SKEW_MS rule convicts it.
 */
export const EVIDENCE_CLOCK_MAX_LEAD_MS = 5 * 60 * 1000;

/**
 * camelCase-glued JSON keys evade the flag pass's \b-bounded intent filter
 * ("nextFireAt", "scheduledFor", "expiresAt" — adversarial review M1): the
 * evidence side therefore ALSO tests a hump-tolerant variant so a third-party
 * JSON next-fire cannot raise the calibration ceiling. Evidence-side ONLY on
 * purpose — the shared flag-pass regex is conviction behavior, unchanged.
 * Over-matching here is the SAFE direction (less calibration, never more).
 */
const EVIDENCE_INTENT_CAMEL_RE = /\b(?:next|scheduled|will|would|expires?|expiring|deadline|eta|due|reminder|until|window|resume|fires?|firing)(?:[A-Z][a-zA-Z0-9]*)+[^\n]{0,48}$/i;

/**
 * RFC-2822 / HTTP-date, day-first ("Fri, 28 Aug 2026 06:29:45 GMT") — the
 * shape curl -i prints in response headers. ISO_STAMP_RE needs dashes and
 * HUMAN_DATE_STAMP_RE is month-first, so without this pass a quoted GitHub
 * Date header — the incident's own ground-truth stamp — cannot calibrate.
 */
const HTTP_DATE_STAMP_RE = /\b(\d{1,2})\s+(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})\s*(Z|UTC|GMT)\b/gi;

/** Day-first HTTP-date → ms epoch, with the same strict round-trip validation as parseHumanDateStamp. */
function parseHttpDateStamp(
  dRaw: string, monRaw: string, yRaw: string,
  hRaw: string, mRaw: string, sRaw: string, zoneRaw: string,
): number | null {
  const mo = MONTH_INDEX[monRaw.toLowerCase()];
  if (mo === undefined) return null;
  const dd = parseInt(dRaw, 10);
  const hh = parseInt(hRaw, 10);
  const mm = parseInt(mRaw, 10);
  const ss = parseInt(sRaw, 10);
  if (hh > 23 || mm > 59 || ss > 59) return null;
  const offsetH = TZ_OFFSET_HOURS[zoneRaw.toUpperCase()];
  if (offsetH === undefined) return null;
  const datePart = `${yRaw}-${String(mo).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
  const wallAsUtc = Date.parse(`${datePart}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}Z`);
  if (Number.isNaN(wallAsUtc)) return null;
  if (new Date(wallAsUtc).toISOString().slice(0, 10) !== datePart) return null; // e.g. "31 Feb 2026" rolled over
  return wallAsUtc + offsetH * 3_600_000;
}

/**
 * The latest PROVEN-OBSERVED instant across the run's evidence texts (ms
 * epoch), bounded to (nowMs, nowMs + EVIDENCE_CLOCK_MAX_LEAD_MS] — undefined
 * when no evidence stamp sits ahead of the guard clock (the common case: the
 * comparison then stays the strict guard clock). See the layer-2c notes above
 * for the bound rules.
 */
export function evidenceClockMs(texts: string[], nowMs: number): number | undefined {
  let max: number | undefined;
  const now = new Date(nowMs);
  const consider = (t: number | null, text: string, index: number) => {
    if (t === null) return;
    if (t <= nowMs || t > nowMs + EVIDENCE_CLOCK_MAX_LEAD_MS) return;
    // Intent-scoped stamp ("next fire …") — the flag pass's own windowed rule
    // PLUS the evidence-side camelCase variant (review M1), applied to the 120
    // chars before the stamp (the intent word plus its 48-char gap can never
    // reach further back).
    const before = text.slice(Math.max(0, index - 120), index);
    if (INTENT_BEFORE_STAMP_RE.test(before) || EVIDENCE_INTENT_CAMEL_RE.test(before)) return;
    if (max === undefined || t > max) max = t;
  };
  let m: RegExpExecArray | null;
  for (const text of texts) {
    if (!text) continue;
    ISO_STAMP_RE.lastIndex = 0;
    while ((m = ISO_STAMP_RE.exec(text))) consider(parseIsoStamp(m[1], m[2], m[3], m[4], m[5]), text, m.index);
    HUMAN_DATE_STAMP_RE.lastIndex = 0;
    while ((m = HUMAN_DATE_STAMP_RE.exec(text))) {
      const parsed = parseHumanDateStamp(m[1], m[2], m[3], m[4], m[5], m[6], m[7], m[8], now);
      consider(parsed === null ? null : parsed.t, text, m.index);
    }
    HTTP_DATE_STAMP_RE.lastIndex = 0;
    while ((m = HTTP_DATE_STAMP_RE.exec(text))) consider(parseHttpDateStamp(m[1], m[2], m[3], m[4], m[5], m[6], m[7]), text, m.index);
  }
  return max;
}
