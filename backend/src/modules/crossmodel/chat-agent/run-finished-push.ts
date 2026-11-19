/**
 * The "your run finished" wake signal — ONE predicate read by the chat run
 * finish (chat-agent.service.ts) for BOTH the mobile push (M1, roadmap §3.2
 * item 3) and the browser push (AGT-1).
 *
 * Fires for:
 *   - a queued or recovered USER turn (messageOrigin 'user' — a message the
 *     person sent while a run was busy, drained later, or an orphan-recovery
 *     re-run). The live FRONTEND turn leaves messageOrigin unset: the person
 *     is watching the stream, so no push.
 *   - a finished turn continuation (the "task" the person left the tab for)
 *     that did not re-arm another round and was not stopped or superseded
 *     (review fixes 5 + 6).
 * Machine wakes (schedule / hook / agent / webhook) never fire it.
 *
 * Pure and dependency-free so it is unit-testable without the agent graph.
 */

export function shouldPushRunFinished(args: {
  messageOrigin?: 'user' | 'schedule' | 'hook' | 'agent' | 'webhook';
  continuation: boolean;
  /** The NEXT continuation round this turn armed (truthy = not finished yet). */
  continuationArmed: unknown;
  continuationStop: string | null;
}): boolean {
  if (args.messageOrigin === 'user') return true;
  return args.continuation && !args.continuationArmed && args.continuationStop !== 'stopped' && args.continuationStop !== 'superseded';
}
