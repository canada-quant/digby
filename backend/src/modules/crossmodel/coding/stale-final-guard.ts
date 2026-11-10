/**
 * STALE-FINAL GUARD (ticket a6fb3bbc) — a run's durable final answer must never
 * regress to an EARLIER pending next-step that the run itself then completed.
 *
 * The incident: chat 5733cf5f run 3809dda0 finished `completed`, but its
 * persisted assistant row held exactly one early line — "Open the fix PR for
 * <sha> …, then merge it and confirm the final origin/main SHA" — while later
 * receipts in the SAME run opened PR #376 (10a04e0e), merged it (6a0d6a56,
 * mergeSha cbf26ac7) and closed the goal (bcccdcde). The durable final therefore
 * read as a pending next-step, misled the parent supervisor, and forced receipt
 * reconstruction to learn what the run had actually done.
 *
 * Mechanism: `finalText` is only ever written from MODEL prose on a turn with no
 * tool calls (agent.ts — the tools-off answer turn). Its assignment is
 * `cleanText || finalText`, deliberately retaining the previous value so a final
 * turn that returns empty still leaves an honest partial instead of nothing.
 * That retention is right for a run that did nothing after the earlier text; it
 * is WRONG once consequential tool work landed afterwards — a lane that opened
 * and merged the PR keeps a "next: open the PR" line as its answer.
 *
 * The guard keeps the honest-partial purpose and removes the regression: when
 * the final turn yields no fresh prose AND this run's own receipts show
 * consequential outcomes that landed AFTER the retained line was authored, the
 * persisted final LEADS with a harness-written list of those outcomes and marks
 * the retained line as superseded. Numbers/ids come only from receipts — the
 * harness never invents a result.
 *
 * This module is a DEPENDENCY-FREE LEAF (no prisma, no config/env) so the loop
 * and its tests can use it without dragging the env-validating import chain.
 */

/** The receipt shape the guard reads (structurally a subset of ToolReceipt). */
export interface OutcomeReceiptLike {
  tool: string;
  ok: boolean;
  ids?: Record<string, unknown> | null;
}

/**
 * Tools whose SUCCESSFUL execution is a completed OUTCOME the durable final must
 * reflect. Deliberately the world-changing / record-writing class only: a
 * run_command or a read proves work happened but names no artifact, and a
 * failed call is not an outcome. Keep this set NAME-only (no ids needed) so a
 * receipt whose ids the platform envelope did not carry still counts.
 */
export const STALE_FINAL_OUTCOME_TOOLS: ReadonlySet<string> = new Set([
  'open_pull_request', 'merge_pull_request', 'git_push', 'git_commit',
  'goal_update', 'goal_create', 'goal_premise_set', 'todo_update', 'todo_create',
  'file_feedback', 'update_feedback', 'dispatch_platform_task', 'start_coding_session',
  'send_chat_message', 'schedule_message', 'update_schedule', 'cancel_schedule',
  'store_secret', 'sync_workspace', 'import_repo', 'configure_workspace',
]);

/** How many outcome lines the harness note names (bounded — it rides the final). */
export const STALE_FINAL_MAX_LINES = 8;

/** One receipt rendered as a short, id-bearing outcome line. Never throws. */
export function outcomeLine(r: OutcomeReceiptLike): string {
  const ids = (r.ids ?? {}) as Record<string, unknown>;
  const str = (k: string): string => {
    const v = ids[k];
    return typeof v === 'string' || typeof v === 'number' ? String(v) : '';
  };
  const pr = str('prNumber');
  const sha = str('mergeSha') || str('sha');
  const shortSha = sha ? sha.slice(0, 8) : '';
  const url = str('url');
  const bits: string[] = [];
  if (pr) bits.push(`PR #${pr}${r.tool === 'open_pull_request' ? ' opened' : r.tool === 'merge_pull_request' ? ' merged' : ''}`);
  if (shortSha) bits.push(`sha ${shortSha}`);
  if (url && !pr) bits.push(url.slice(0, 80));
  for (const k of ['goalId', 'todoId', 'ticketId', 'scheduleId', 'sessionId', 'branch', 'envKey']) {
    if (bits.length >= 3) break;
    const v = str(k);
    if (v) bits.push(`${k} ${v.slice(0, 8)}`);
  }
  return `- ${r.tool}${bits.length ? ` → ${bits.join(', ')}` : ''}`;
}

/**
 * The consequential, SUCCESSFUL receipts recorded after `sinceIndex` — i.e. the
 * work this run completed after the retained final text was authored.
 * Pure; never throws.
 */
export function supersedingOutcomes(
  receipts: readonly OutcomeReceiptLike[] | null | undefined,
  sinceIndex: number,
): OutcomeReceiptLike[] {
  if (!Array.isArray(receipts) || receipts.length === 0) return [];
  const from = Number.isFinite(sinceIndex) ? Math.max(0, Math.floor(sinceIndex)) : 0;
  const out: OutcomeReceiptLike[] = [];
  for (let i = from; i < receipts.length; i += 1) {
    const r = receipts[i];
    if (!r || r.ok !== true) continue;
    if (!STALE_FINAL_OUTCOME_TOOLS.has(String(r.tool || ''))) continue;
    out.push(r);
  }
  return out;
}

/**
 * The harness note that LEADS the persisted final when a stale next-step was
 * superseded by the run's own later outcomes. Empty string when nothing to say.
 */
export function staleFinalNotice(outcomes: readonly OutcomeReceiptLike[]): string {
  if (!outcomes.length) return '';
  const lines = outcomes.slice(0, STALE_FINAL_MAX_LINES).map(outcomeLine);
  const more = outcomes.length > STALE_FINAL_MAX_LINES
    ? `\n- …and ${outcomes.length - STALE_FINAL_MAX_LINES} more completed action(s) in this run's receipts.`
    : '';
  return '[HARNESS NOTE — not typed by the user] This run produced no closing message, so the text below is what the model wrote EARLIER — a pending next step this run then CARRIED OUT. What actually happened after that line, from this run\'s own tool receipts:\n'
    + lines.join('\n') + more
    + '\nTreat the list above as this run\'s result; the earlier line is superseded, not a task still to do.';
}

/**
 * The guard's decision for one retention event. `replace` means the retained
 * text must not stand alone; `stale` is false when the retention is honest (no
 * consequential work landed after the line, or the guard is disabled).
 */
export interface StaleFinalVerdict {
  stale: boolean;
  notice: string;
  outcomes: OutcomeReceiptLike[];
}

/**
 * The guard applied ONCE at the seam that decides the durable final (the
 * run-executor's final persist). The complete receipt list and the text about to
 * be stored are both in hand there, so no later round can regress it.
 *
 * SAFETY (independent review 2026-11-10, D1/D2 — both blocking):
 *  · `freshText` is REQUIRED in spirit: when the answer turn produced its own
 *    prose, that prose IS the result and nothing may be prepended to it. Only a
 *    RETAINED earlier text (empty answer turn) can be a stale next-step.
 *  · `authoredAtReceiptIndex` must be a POSITIVE anchor — `undefined` means the
 *    text is not model prose at a known point (a `(Stopped.)` marker, a provider
 *    error note, the unfinished-work backstop, or a `deliveredStreamText()`
 *    fallback) ⇒ DO NOT FIRE. Treating an unknown anchor as 0 would scan the
 *    whole list and stamp harness text as model prose "this run carried out".
 */
export const HARNESS_FINAL_LEADS: readonly string[] = [
  '[HARNESS', '⏳ HARNESS NOTE', '🛑', '⚠︎', '[BREAKER NOTICE]', '(Stopped.)',
];

/** Does this text LEAD with a harness-authored notice (never model prose)? */
export function leadsWithHarnessNotice(text: string): boolean {
  const head = String(text ?? '').trimStart();
  return HARNESS_FINAL_LEADS.some((m) => head.startsWith(m));
}

export function applyStaleFinalGuard(args: {
  /** The text the row is about to persist. */
  finalText: string;
  /** The answer turn's OWN prose this round, if any. Non-empty ⇒ never fire. */
  freshText?: string;
  /** This run's receipts (the shared collector). */
  receipts: readonly OutcomeReceiptLike[] | null | undefined;
  /**
   * Receipt-collector length when MODEL prose became finalText. `undefined` =
   * unknown / not model prose ⇒ the guard must NOT run.
   */
  authoredAtReceiptIndex: number | undefined | null;
  /** The run ended abnormal (cancel / provider error / shutdown) ⇒ never fire. */
  abnormal?: boolean;
  disabled?: boolean;
}): { finalText: string; stale: boolean; outcomes: OutcomeReceiptLike[]; notice: string } {
  const text = String(args.finalText ?? '');
  const untouched = { finalText: text, stale: false, outcomes: [] as OutcomeReceiptLike[], notice: '' };
  if (args.disabled || args.abnormal || !text.trim()) return untouched;
  // A FRESH answer is the result — the guard only ever acts on RETENTION.
  if (String(args.freshText ?? '').trim()) return untouched;
  // POSITIVE anchor only (D2): an unknown anchor never fires.
  const mark = args.authoredAtReceiptIndex;
  if (typeof mark !== 'number' || !Number.isFinite(mark) || mark < 0) return untouched;
  // A harness-authored final is not model prose (D2).
  if (leadsWithHarnessNotice(text)) return untouched;
  const outcomes = supersedingOutcomes(args.receipts, mark);
  if (!outcomes.length) return untouched;
  const notice = staleFinalNotice(outcomes);
  return { finalText: `${notice}\n\n${text}`, stale: true, outcomes, notice };
}

/** Kill switch (registry: STALE_FINAL_GUARD_DISABLED). Read per call. */
export function staleFinalGuardDisabled(): boolean {
  const v = String(process.env.STALE_FINAL_GUARD_DISABLED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}

/**
 * Decide whether a RETAINED final text (the final answer turn produced no fresh
 * prose, so the earlier value stands) is stale. Pure.
 */
export function staleFinalVerdict(args: {
  /** The final answer turn's own prose, already stripped of tool-call markup. */
  freshText: string;
  /** The text that would be retained (the earlier finalText). */
  retainedText: string;
  /** This run's receipts (shared collector). */
  receipts: readonly OutcomeReceiptLike[] | null | undefined;
  /** Receipt-collector length when the retained text was authored. */
  retainedAtReceiptIndex: number;
  disabled?: boolean;
}): StaleFinalVerdict {
  const empty: StaleFinalVerdict = { stale: false, notice: '', outcomes: [] };
  if (args.disabled) return empty;
  if (String(args.freshText ?? '').trim()) return empty;      // a fresh answer wins outright
  if (!String(args.retainedText ?? '').trim()) return empty;  // nothing retained to be stale
  const outcomes = supersedingOutcomes(args.receipts, args.retainedAtReceiptIndex);
  if (!outcomes.length) return empty;                          // honest partial — keep as-is
  return { stale: true, notice: staleFinalNotice(outcomes), outcomes };
}