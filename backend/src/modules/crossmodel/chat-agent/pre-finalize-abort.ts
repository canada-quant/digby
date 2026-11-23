/**
 * PRE-FINALIZE ABORT PERSISTENCE.
 *
 * The gap this closes: `startDetachedChatRun`'s catch (chat-agent.service.ts)
 * pushes an 'error' event to the live stream and fires the run_failed hook, but
 * persisted NOTHING. A run that throws before its finalize therefore left a
 * transcript with the user's message and no reply at all — on reload, after a
 * reconnect, or read by a later machine wake, the turn was indistinguishable
 * from one that was never answered: the wait ended with no record that
 * anything happened.
 *
 * Contract:
 *   - EXACTLY ONE row. The guard is "did this run already persist an assistant
 *     row?", answered by counting assistant rows created at/after the run's
 *     start instant. A throw from a post-finalize step (the dominant real case
 *     once finalize has written) is therefore silent — never a duplicate — and
 *     a throw before it writes the single honest row.
 *   - The content is a harness envelope (`runAbortedNote`), so it shape-matches
 *     `isHarnessErrorNote` and machine readers (the fleet watchdog's stuck-note
 *     backstop first) never score it as lane-authored text.
 *   - `detail` is only ever text ALREADY shown to the user on the live stream
 *     (a SeatUnservableError message) — never a raw internal error string, so
 *     an abort row can never become a leak surface (no stack trace, no ids).
 *   - Best-effort: a failed read or write must never break the finishing run,
 *     so every failure path answers 'skipped-error' rather than throwing. The
 *     caller logs the ORIGINAL error before calling this; nothing here masks it.
 *   - A run the deploy SIGTERM ritual already requeued (shutdown-interrupt.ts
 *     marks it shutdown-interrupted on the live-run registry) stands down:
 *     the process is going away under it, so a throw in that window is the
 *     shutdown, not the turn failing — the requeued turn will answer on the
 *     incoming colour, and an abort row would sit in the transcript above a
 *     real answer ('skipped-requeued').
 *   - An unknown run start (the registry entry is gone) guards against a
 *     BOUNDED look-back of one turn wall-clock budget, not "now": "now" counts
 *     zero rows by construction and would write a duplicate after a throw from
 *     a post-finalize step.
 *
 * Dependency-injected so the duplicate guard is pinnable without a database.
 */
import { runAbortedNote } from '../coding/harness-error-notes';
import { CHAT_TURN_WALL_CLOCK_MS } from './turn-wall-clock';

export type PreFinalizeAbortOutcome = 'written' | 'skipped-existing' | 'skipped-requeued' | 'skipped-error';

/** Look-back for the duplicate guard when the run start is unknown: one turn's
 *  wall-clock budget — the longest an ordinary chat turn's rows can be spread. */
export const PRE_FINALIZE_ABORT_LOOKBACK_MS = CHAT_TURN_WALL_CLOCK_MS;

/** The origins a persisted chat row carries (the same values the turn's own
 *  user / answer rows take from ChatAgentRunArgs.messageOrigin). */
export type PreFinalizeAbortOrigin = 'user' | 'schedule' | 'hook' | 'agent' | 'webhook';

export interface PreFinalizeAbortDeps {
  /** How many ASSISTANT rows this chat has created at/after `since`. */
  countAssistantRowsSince(chatId: string, since: Date): Promise<number>;
  /** Create the abort row. Resolves to the new row id (or null when unknown). */
  createAbortRow(args: { chatId: string; content: string; metadata: Record<string, unknown> }): Promise<{ id?: string | null } | null>;
  /** Chat-level touch (updatedAt) — optional, best-effort. */
  touchChat?(chatId: string, at: Date): Promise<void>;
}

export interface PreFinalizeAbortInput {
  chatId: string;
  /** Epoch ms the run started (live-runs runStartedAt); unknown ⇒ a bounded
   *  look-back of PRE_FINALIZE_ABORT_LOOKBACK_MS. */
  startedAtMs?: number | null;
  /** User-facing text already streamed to the client (e.g. a seat-config error). */
  detail?: string | null;
  /** The run's message origin (ChatAgentRunArgs.messageOrigin) — stamped exactly like the turn's answer row. */
  origin?: PreFinalizeAbortOrigin | null;
  /** True for a turn-continuation round: that path persists its OWN failure row, so this must stand down. */
  continuation?: boolean;
  /** True when the deploy SIGTERM ritual requeued this run's turn (live-runs isRunShutdownInterrupted). */
  requeued?: boolean;
}

/**
 * Persist the single honest pre-finalize abort row, or explain why not.
 * Never throws.
 */
export async function persistPreFinalizeAbortRow(
  input: PreFinalizeAbortInput,
  deps: PreFinalizeAbortDeps,
): Promise<PreFinalizeAbortOutcome> {
  const chatId = typeof input.chatId === 'string' ? input.chatId.trim() : '';
  if (!chatId) return 'skipped-error';
  // A continuation round's failure row is written by its own path (with the
  // task card + continuation metadata). Two writers would double-report one
  // failure, and the continuation row carries strictly more context.
  if (input.continuation) return 'skipped-existing';
  // The deploy ritual requeued this turn: the incoming colour answers it.
  if (input.requeued) return 'skipped-requeued';

  const startedAtMs = typeof input.startedAtMs === 'number' && Number.isFinite(input.startedAtMs) && input.startedAtMs > 0
    ? input.startedAtMs
    : Date.now() - PRE_FINALIZE_ABORT_LOOKBACK_MS;
  const since = new Date(startedAtMs);
  try {
    // THE DUPLICATE GUARD. Any assistant row inside this run's window means
    // finalize (or an intermediate persist) already wrote the reply — the
    // throw came from a later step, and the transcript is NOT empty.
    const existing = await deps.countAssistantRowsSince(chatId, since);
    if (Number(existing) > 0) return 'skipped-existing';

    const content = runAbortedNote(input.detail ?? null);
    const metadata: Record<string, unknown> = {
      // Deterministic marker for machine readers: this row is the harness's
      // own abort record, not lane output. The content also shape-matches
      // isHarnessErrorNote, so consumers that predate the marker are covered.
      harnessNote: 'run_aborted',
      runAbortedAt: new Date().toISOString(),
      ...(input.origin ? { origin: String(input.origin) } : {}),
    };
    const row = await deps.createAbortRow({ chatId, content, metadata });
    if (deps.touchChat) {
      await deps.touchChat(chatId, new Date()).catch(() => {});
    }
    return row ? 'written' : 'skipped-error';
  } catch {
    return 'skipped-error';
  }
}
