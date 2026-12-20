/**
 * The "your run finished" wake signal — ONE predicate read by the chat run
 * finish (chat-agent.service.ts) and scheduled coding run finish
 * (coding/run-executor.ts) for BOTH the mobile push (M1, roadmap §3.2 item 3)
 * and the browser push (AGT-1, ported 2026-11-20 from public 1fa7650 / #88).
 *
 * Fires for:
 *   - a queued or recovered USER turn (messageOrigin 'user' — a message the
 *     person sent while a run was busy, drained later, or an orphan-recovery
 *     re-run). The live FRONTEND turn leaves messageOrigin unset: the person
 *     is watching the stream, so no push.
 *   - a finished turn continuation (the "task" the person left the tab for)
 *     that did not re-arm another round and was not stopped or superseded
 *     (review fixes 5 + 6).
 *   - G05 (2026-12-02): a completed scheduled / watch run ONLY when:
 *       (a) the target chat is NOT a supervisor / framework chat, AND
 *       (b) it was owner-subscribed (`scheduleOwnerArmed` / `ownerSubscribed`)
 *           OR surfaced a proactive watch finding (`proactiveFinding: true`), AND
 *       (c) the final assistant text is substantive (non-empty, not a quiet
 *           "Nothing new." / no-op status, and not an error-only reply).
 * Background supervisor, fleet, framework, and non-owner-subscribed machine
 * wakes remain 100% silent (zero spam).
 *
 * Pure and dependency-free (imports pure leaf helpers only) so it is
 * unit-testable without the agent graph.
 */

import { isHarnessErrorNote } from '../coding/harness-error-notes';
import { isNoopOnlyReply } from '../../crossmodel/fleet/supervisor-reply-row';

/**
 * Quiet / no-op standalone replies from watches or scheduled checks that should
 * NOT wake the user with a push notification (only matched when the entire
 * reply is a brief no-op acknowledgement, never a real multi-sentence briefing).
 */
const QUIET_STATUS_MAX_CHARS = 120;
const QUIET_STATUS_RE = /^(?:nothing new|no new (?:updates?|items?|alerts?|findings?|messages?|emails?|activity|changes?)|no (?:updates?|changes?|action needed|action required|issues? found)|nothing to report|all clear|no[- ]?op|skipped|\(stopped\.?\)|stopped)$/i;

/**
 * Error-only reply banners (provider rate limits, billing outage, engine crash)
 * that should NOT trigger a "your scheduled digest is ready" push.
 */
const ERROR_ONLY_BANNER_RE = /^(?:⚠︎\s*rate-limited:|PROVIDER BILLING OUTAGE\b|The agent engine hit an error\b|Model error:|Request failed with status code \d+)/i;
const SHORT_ERROR_ONLY_RE = /^(?:error|failed)\s*:/i;

/**
 * True when a scheduled / watch run's final assistant text contains substantive
 * content worth notifying the user about (not empty, not "Nothing new." /
 * no-op status, and not an error-only envelope). Pure.
 */
export function isSubstantiveScheduledReply(
  finalText: string | null | undefined,
  opts?: { modelErrored?: boolean },
): boolean {
  if (opts?.modelErrored === true) return false;
  const raw = String(finalText ?? '').trim();
  if (!raw) return false;
  if (isHarnessErrorNote(raw)) return false;
  if (isNoopOnlyReply(raw)) return false;
  if (ERROR_ONLY_BANNER_RE.test(raw)) return false;
  if (raw.length <= 240 && !raw.includes('\n') && SHORT_ERROR_ONLY_RE.test(raw)) return false;

  if (raw.length <= QUIET_STATUS_MAX_CHARS) {
    // Strip light markdown emphasis / blockquote chrome and trailing punctuation
    // so e.g. "*Nothing new.*" or "Nothing new!" is still recognized as quiet.
    const normalized = raw
      .replace(/^[\s*_`>#-]+/, '')
      .replace(/[\s*_`.!—-]+$/, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!normalized || QUIET_STATUS_RE.test(normalized)) return false;
  }

  return true;
}

export interface ShouldPushRunFinishedArgs {
  messageOrigin?: string;
  continuation: boolean;
  /** The NEXT continuation round this turn armed (truthy = not finished yet). */
  continuationArmed: unknown;
  continuationStop: string | null | undefined;
  /** G05: true when a scheduled run was owner-subscribed (persisted scheduleOwnerArmed). */
  scheduleOwnerArmed?: boolean;
  /** G05: alias for scheduleOwnerArmed when caller holds the schedule row's ownerSubscribed flag. */
  ownerSubscribed?: boolean;
  /** G05: true when a watch/proactive run surfaced a substantive finding for the owner. */
  proactiveFinding?: boolean;
  /** G05: true when the target chat is a Fleet / project supervisor chat — machine wakes stay 100% silent. */
  isSupervisorChat?: boolean;
  /** G05: final assistant text — evaluated by isSubstantiveScheduledReply on scheduled/watch pushes. */
  finalText?: string | null;
  /** G05: true when the run ended in a model/provider error — never push error-only noise. */
  modelErrored?: boolean;
}

export function shouldPushRunFinished(args: ShouldPushRunFinishedArgs): boolean {
  if (args.messageOrigin === 'user') return true;
  if (
    args.continuation
    && !args.continuationArmed
    && args.continuationStop !== 'stopped'
    && args.continuationStop !== 'superseded'
  ) {
    return true;
  }

  // G05: background supervisor / framework / fleet machine runs stay 100% silent.
  if (args.isSupervisorChat === true) return false;

  const ownerSubscribedSchedule =
    args.messageOrigin === 'schedule'
    && (args.scheduleOwnerArmed === true || args.ownerSubscribed === true);
  const substantiveWatchFinding =
    args.proactiveFinding === true
    && typeof args.messageOrigin === 'string'
    && args.messageOrigin.length > 0;

  if (!ownerSubscribedSchedule && !substantiveWatchFinding) return false;
  return isSubstantiveScheduledReply(args.finalText, { modelErrored: args.modelErrored });
}
