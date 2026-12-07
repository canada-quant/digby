/**
 * GHOST-RUN UNDESIGNATED-WARN LATCH (log-signal 45e808e0, 2026-11-27, family
 * lead ec54e4e0): "chat-agent: ghost run without a designation (unset) —
 * normal lineup (chat guest)" fired 27 rows in 24 h (43 across the week) —
 * EVERY ghost-armed run on an instance whose admin has designated no ghost
 * endpoint. The fallback itself is correct fail-safe design (a ghost run
 * never bricks the chat; the user is told per run by the progress notice in
 * chat-agent.service.ts), but the warn re-announced the SAME standing
 * instance-config state on EVERY run.
 *
 * The warn row is now latched: ONE row per reason per 24 h, fleet-wide. The
 * claim rides the shared spawn-claim-store seam (config/redis registers the
 * Redis-backed store; this module must never import config/redis itself — the
 * hard-won spawn-claim-store rule) so the latch survives process rotation —
 * exactly what a per-process-only latch gets wrong (log-signal 99efc019,
 * e9ea614bb3: each rotated worker re-announced the same standing condition and
 * the sweep's RULE 1 correctly filed it).
 *
 *   KEYED BY REASON ('unset' | 'disabled' | 'switch' | 'unresolvable') — a
 *   change to a NEW reason announces under its own key (a flap back to a
 *   prior reason inside its own 24 h window stays quiet: this is
 *   standing-state observability, not transition logging).
 *
 *   The local half is a WINDOW, not a lifetime Set (adversarial review F2,
 *   2026-11-27): once a process has claimed a reason it re-claims after the
 *   24 h window lapses, so a STABLE process (a selfhost box that rotates
 *   rarely) keeps the fleet cadence — one row per day — instead of going
 *   permanently silent after its first claim.
 *
 *   The claim is RACED against a short unref'd timeout (adversarial review
 *   F1, 2026-11-27): node-redis QUEUES commands while reconnecting, so a
 *   store that cannot answer neither resolves nor rejects — the promise just
 *   hangs for the whole outage, and this site sits on the per-RUN path. A
 *   hung claim is treated exactly like a store error (fail-open: this
 *   process warns once and remembers). The orphaned SET, if Redis later
 *   flushes it, is harmless — it is the same NX key, so it can only bound a
 *   FUTURE warn.
 *
 *   The MESSAGE TEXT is byte-identical to the pre-fix line (same template,
 *   same { source: 'chat-agent' }), so the sweep's fingerprint and the
 *   ticket's own acceptance metric keep measuring the real class — the fix
 *   bounds the FREQUENCY, it never blanks the signal (the 1385 vacuous-pass
 *   trap: a log-signal fix that changes the emitted text or its source makes
 *   the metric pass while measuring nothing).
 *
 *   No store registered (hermetic suites, bare CLI) → the per-process window
 *   only. Release switch GHOST_UNDESIGNATED_WARN_LATCH_DISABLED=1 restores
 *   the pre-fix per-run contract — every undesignated ghost run warns again —
 *   for the emergency where the per-run volume is the signal an operator
 *   wants.
 */
import logger from '../../../utils/logger';
import { activeSpawnClaimStore } from '../platform/spawn-claim-store';

const GHOST_UNDESIGNATED_WARN_WINDOW_SEC = 24 * 60 * 60;
const GHOST_UNDESIGNATED_WARN_CLAIM_TIMEOUT_MS = 500;

/** reason → epoch ms of this process's last local decision (claim won, lost, timed out or no store). */
const ghostUndesignatedWarnedAt = new Map<string, number>();

/** Kill switch: =1 restores the pre-fix per-run warn (this site had NO latch before 45e808e0, so the escape hatch is the full restore). */
export function ghostUndesignatedWarnLatchDisabled(): boolean {
  return process.env.GHOST_UNDESIGNATED_WARN_LATCH_DISABLED === '1';
}

/** Test isolation only — forget the per-process half of the latch. */
export function __resetGhostUndesignatedWarnLatchForTests(): void {
  ghostUndesignatedWarnedAt.clear();
}

/**
 * A rejection that arrives after `ms` — `cancel()` stops it. The timer is
 * unref'd, so a store that never answers cannot hold the process open.
 */
function timeoutRejection(ms: number, what: string): { promise: Promise<never>; cancel: () => void } {
  let t: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<never>((_, reject) => {
    t = setTimeout(() => reject(new Error(what)), ms);
    t.unref?.();
  });
  return { promise, cancel: () => { if (t) clearTimeout(t); } };
}

/**
 * The undesignated-ghost-run warn, latched to one row per reason per 24 h
 * fleet-wide (the per-process window when no shared store is registered).
 * The caller's per-run progress notice to the user is NOT latched — it stays
 * in chat-agent.service.ts.
 */
export async function warnGhostUndesignatedOnce(reason: string, chatId: string | null): Promise<void> {
  const line = `chat-agent: ghost run without a designation (${reason}) — normal lineup (chat ${chatId ?? 'guest'})`;
  if (ghostUndesignatedWarnLatchDisabled()) {
    logger.warn(line, { source: 'chat-agent' });
    return;
  }
  const last = ghostUndesignatedWarnedAt.get(reason);
  if (last !== undefined && Date.now() - last < GHOST_UNDESIGNATED_WARN_WINDOW_SEC * 1000) return;
  try {
    const store = activeSpawnClaimStore();
    if (store) {
      const race = timeoutRejection(GHOST_UNDESIGNATED_WARN_CLAIM_TIMEOUT_MS, 'ghost undesignated-warn claim timed out');
      let won: boolean;
      try {
        won = await Promise.race([
          store.claim(
            `digby:ghost:undesignated-warn:${reason}`,
            new Date().toISOString(),
            GHOST_UNDESIGNATED_WARN_WINDOW_SEC,
          ),
          race.promise,
        ]);
      } finally { race.cancel(); }
      if (!won) {
        // Another process already announced this reason inside the 24 h
        // window — remember locally too, so later runs in THIS process skip
        // the claim round-trip entirely (until the window lapses).
        ghostUndesignatedWarnedAt.set(reason, Date.now());
        return;
      }
    }
  } catch { /* fail-open — store error OR hung claim: the per-process window below still bounds this process */ }
  ghostUndesignatedWarnedAt.set(reason, Date.now());
  logger.warn(line, { source: 'chat-agent' });
}
