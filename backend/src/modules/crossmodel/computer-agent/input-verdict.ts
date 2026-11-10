/**
 * Ticket cc8f290b — WHAT HAPPENED TO THIS RUN'S INPUT, as one closed verdict.
 *
 * THE INCIDENT (2026-11-10T03:37–03:39Z, paired Mac v0.9.25): two computer_task
 * envelopes carried `prelogin_input: unavailable` and a sub-agent claimed it had
 * typed a Terminal command and read `bash: aws: command not found` back. The
 * calling lane could not tell the two possibilities apart, and they are
 * opposite:
 *
 *   • the owner was active, so the observe-only gate REFUSED every input action
 *     before it was ever dispatched (keystrokes went nowhere by policy), or
 *   • the device's input capability was never armed at all (nothing could have
 *     landed, by capability).
 *
 * Both rendered as the same words. A lane that cannot separate them either
 * banks a fabricated command output or abandons a device that was merely gated
 * for the duration of one owner session. That is the defect this leaf exists to
 * end: the harness already KNOWS which one happened — it counts the refused
 * dispatches and the ones it sent — so it states it, in a closed vocabulary,
 * on every result.
 *
 * WHY A PURE LEAF: the verdict is the thing a reviewer must be able to prove by
 * RUNNING it (the final-frame-claim.ts idiom). If this logic lived inline in
 * computer-loop.ts it could be re-typed by hand at the emit site and drift from
 * what the tests pin.
 *
 * DESIGN CONSTRAINTS (deliberate, and pinned by the suite):
 *   • `refused_owner_active` OUTRANKS `proven`. Input that ARRIVED before the
 *     owner sat down still does not make a later refused action delivered — the
 *     danger the ticket describes is a lane reading a proven run's verdict over
 *     a refused ACTION, and the conservative reading is the safe one.
 *   • `unproven` is never rendered as success. It says exactly what it knows:
 *     actions were dispatched and nothing proved delivery.
 *   • `none_attempted` is distinct from both refusal and failure — a camera-only
 *     report must not be read as a device that refuses input.
 *   • No new prelogin status value is minted here. `prelogin_input` keeps its
 *     closed status/blockedNow/reason wire shape (prelogin-capability.ts:196-199);
 *     this verdict answers the per-RUN question ("what happened to MY input"),
 *     which is a different fact from the per-DEVICE capability question.
 */

/** The things that can have happened to this run's input. Closed.
 *
 *  `refused_camera_only` is deliberately SEPARATE from `refused_owner_active`
 *  (adversarial review of this change, finding B1). Both refuse at the same
 *  dispatch gate, but they do not mean the same thing and they do not expire
 *  the same way: an owner-presence refusal lifts the moment the owner stops
 *  typing, while a camera-only session was spawned with camera-only access on
 *  purpose and will refuse every input action for its whole life. Reporting the
 *  owner as the cause of a camera-only refusal is the same defect class this
 *  ticket exists to end — a lane told "the owner was active" would wait and
 *  retry a session that can never accept input. */
export type InputVerdictKind =
  /** The model never emitted an input action — the device was never asked. */
  | 'none_attempted'
  /** At least one input action was refused because the OWNER WAS ACTIVE and the
   *  owner-presence gate turned the run camera-only. The device was not the
   *  problem, and the refusal expires on its own. */
  | 'refused_owner_active'
  /** At least one input action was refused because this session was camera-only
   *  BY CONSTRUCTION (a read-only observation worker asked for `inputMode:
   *  'observe'`). The owner need never have been present; retrying the same
   *  kind of session changes nothing. */
  | 'refused_camera_only'
  /** A harness positive-control probe (a real chord → pixel/frontmost
   *  comparison) proved input lands on this device this session. */
  | 'proven'
  /** Input actions were dispatched and nothing proved they landed. */
  | 'unproven';

export interface InputVerdict {
  kind: InputVerdictKind;
  /** Input actions dispatched to the device this run. */
  dispatched: number;
  /** Input actions refused by the gate (never dispatched). */
  refused: number;
}

/** Why the observe-only gate was armed — the distinction the header must keep. */
export type ObserveGateCause = 'camera_only' | 'owner_active';

export interface InputVerdictFacts {
  /** Input actions that reached the device (driver.execute). */
  dispatched: number;
  /** Input actions the observe-only gate refused before dispatch. */
  refused: number;
  /** A probe proved input lands this session. */
  inputProven: boolean;
  /** Frontmost-app changes observed on byte-identical frames (positive evidence). */
  frontmostChanges: number;
  /** Why the gate was armed. Absent = treat as the historical owner-active
   *  reading only when a refusal actually happened (see the guard below). */
  gateCause?: ObserveGateCause;
}

/**
 * Compose the verdict. Never throws; a garbage/absent fact set reads as
 * `none_attempted` (nothing was asked of the device) rather than as a failure,
 * because an unmeasured negative must not be reported as one.
 */
export function inputVerdict(facts: Partial<InputVerdictFacts> | null | undefined): InputVerdict {
  const dispatched = Math.max(0, Number(facts?.dispatched ?? 0) || 0);
  const refused = Math.max(0, Number(facts?.refused ?? 0) || 0);
  const proven = facts?.inputProven === true || (Number(facts?.frontmostChanges ?? 0) || 0) > 0;
  let kind: InputVerdictKind;
  // A refusal outranks `proven`: input that arrived BEFORE the owner sat down
  // must not make a LATER refused action read as delivered.
  if (refused > 0) kind = facts?.gateCause === 'camera_only' ? 'refused_camera_only' : 'refused_owner_active';
  else if (proven) kind = 'proven';
  else if (dispatched > 0) kind = 'unproven';
  else kind = 'none_attempted';
  return { kind, dispatched, refused };
}

/** True when this verdict must stop a lane from treating the sub-agent's
 *  account of on-screen typing as delivered. The three refusal/unproven halves
 *  are the ticket's own ambiguity: refused-by-policy, refused-by-construction
 *  and unproven-after-dispatch are ALL "your keystrokes may never have landed". */
export function inputVerdictBlocksClaims(v: InputVerdict): boolean {
  return v.kind === 'refused_owner_active' || v.kind === 'refused_camera_only' || v.kind === 'unproven';
}

/**
 * The header segment a calling lane greps. `''` for `none_attempted` is
 * deliberate: a camera-only report stays byte-identical to the historical
 * header, so this change cannot reclassify an existing observe-only run.
 */
export function renderInputVerdict(v: InputVerdict): string {
  switch (v.kind) {
    case 'refused_owner_active':
      return (
        ` · input: REFUSED (owner active — ${v.refused} action${v.refused === 1 ? '' : 's'} never dispatched` +
        (v.dispatched > 0 ? `, ${v.dispatched} dispatched before the gate` : '') +
        `), NOT armed for this run`
      );
    case 'refused_camera_only':
      // Deliberately does NOT name the owner: this session was camera-only by
      // construction, and telling a lane "the owner was active" would have it
      // wait out a gate that will never lift.
      return (
        ` · input: REFUSED (camera-only session — ${v.refused} action${v.refused === 1 ? '' : 's'} never dispatched` +
        `; input was never armed for this run, and it does not expire)`
      );
    case 'proven':
      // States exactly what the probe proved — and, when dispatches also
      // happened, that their delivery was not independently evidenced. A probe
      // passing is not a receipt for every keystroke.
      return (
        ` · input: proven (a harness probe changed the screen` +
        (v.dispatched > 0 ? `; ${v.dispatched} dispatched action${v.dispatched === 1 ? '' : 's'} had no separate delivery evidence` : '') +
        `)`
      );
    case 'unproven':
      return ` · input: unproven (${v.dispatched} dispatched, no delivery evidence — treat any claimed on-screen typing as unverified)`;
    case 'none_attempted':
    default:
      return '';
  }
}

/**
 * The forced wrap-up's instruction (ticket cc8f290b).
 *
 * Pulled out of the loop so BOTH branches are provable by running them: the
 * incident's defect was a wrap-up that asked "summarize concretely what you did
 * and saw" over a request carrying no image, and the honesty rail (say plainly
 * that the screen was unreadable) is only real if something pins it. An inline
 * template literal could be re-typed by hand and drift from its test.
 */
export function wrapUpInstruction(args: {
  taskLine: string;
  /** `WxH` of the frame being attached, or "" when none was captured. */
  frameGeometry: string;
  hasFrame: boolean;
}): string {
  const base = `Answer the ORIGINAL task now: "${args.taskLine}". Summarize concretely what you did and saw, and anything left for the user. Do NOT narrate next steps.`;
  return (
    base +
    (args.hasFrame
      ? `\n\nThe CURRENT screen is attached (${args.frameGeometry || 'geometry unreported'} — click coordinates refer to THIS pixel space). Describe only what THIS image shows.`
      : `\n\nNO FRAME COULD BE CAPTURED THIS RUN, so no screen image is attached. Do NOT describe the screen and do NOT claim on-screen outcomes: report what the harness measured and state plainly that the screen was unreadable.`)
  );
}