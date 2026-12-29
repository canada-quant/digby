/**
 * FRAMEWORK FACTS — layer 2 of the layered prompt (prompt-layers.ts): what the
 * harness does NOW, composed at prompt time from live values.
 *
 * Contract (pinned by prompt-layers.test.ts + prompt-hygiene.test.ts):
 *   - ≤ FRAMEWORK_FACTS_MAX_CHARS;
 *   - exactly ONE date — the "as of" header — no ticket ids, project names,
 *     model names, agent versions, or ops trivia.
 */

export const FRAMEWORK_FACTS_MAX_CHARS = 4_050;
export const FRAMEWORK_FACTS_HEADING = '## Harness facts as of';

export interface FrameworkFactsOpts {
  /** The "as of" date for the header (default: today, UTC). */
  asOf?: Date;
  /** Who reads it — chat turns get the receipts + depth facts only. */
  audience?: 'supervisor' | 'coding' | 'chat';
}

function dateOnly(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** The composed facts block. Never exceeds FRAMEWORK_FACTS_MAX_CHARS. */
export function frameworkFactsBlock(opts: FrameworkFactsOpts = {}): string {
  const audience = opts.audience ?? 'supervisor';
  const text = composeLines(audience, opts.asOf ?? new Date()).join('\n');
  return text.length <= FRAMEWORK_FACTS_MAX_CHARS ? text : `${text.slice(0, FRAMEWORK_FACTS_MAX_CHARS - 1)}…`;
}

function composeLines(audience: NonNullable<FrameworkFactsOpts['audience']>, asOf: Date): string[] {
  const lines: string[] = [
    `${FRAMEWORK_FACTS_HEADING} ${dateOnly(asOf)} (live values composed at prompt time)`,
    `- RECEIPTS: a confirmation-STAGED call answers ok:false {staged:true, confirmationId} — never evidence; the owner's confirm mints its own row with ids.confirmationId + ids.ownerConfirmed — cite THAT. stage_upload mints a receipt. get_run_receipts always carries chatTurns.`,
    `- DEPTH: every chat, supervisors included, is stored on Auto; a machine wake runs the machine preset (lead max, no checker, no council) — a checker-less wake is the standing rule.`,
  ];
  if (audience !== 'chat') {
    lines.push(
      `- SUPERVISOR SWITCHES: an admin can turn the fleet / project supervisors OFF (Account → Admin → Settings → Supervisors; admin-only, no platform tool). OFF = that tier's wakes are skipped and counted, never replayed; in-flight runs finish; lanes and human turns are untouched. "supervisor: OFF" on your board or in a spawn refusal is the admin's decision — never re-enable, re-arm around it, relay via a peer, or ticket it.`,
      `- COMPUTER USE (paired Mac): '[COMPUTER_TASK — BUSY]' names the holder — never re-dispatch that device. '[FOCUS ON UNCAPTURED DISPLAY]' + the result header's counters (refusedRepeats / noChangeStrikes / degenerateFrames / probe / displays) are ground truth; a sub-agent's narration about capture, input or permissions is unverified — never send the owner to permissions from it. A MACHINE run is camera-only while the owner is active (on the result). A bounded wait action exists; a missing agent capability is named in the result.`,
      `- DEPLOYS: a deploy wave is a bounded clock owned by CI — never poll it; read get_fleet_telemetry view 'deploy' on your next firing. Tuning switches are CI-side, never box env.`,
      `- FRAMEWORK BACKLOG: docs/FRAMEWORK_BACKLOG.md in the platform repository is the framework's living backlog and the Fleet Supervisor OWNS it — every deferred harness item (status, evidence, next step, kill switch) lives there, never in a prompt, a ticket thread or a lane's memory; the Framework Operator lane works it top-down and a closed item is moved to its Closed section with the commit that closed it. Read it before filing a framework ticket; a gap already listed there is a backlog item to advance, not a new ticket.`,
    );
  }
  return lines;
}
