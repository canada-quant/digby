/**
 * EpisodeLogGate — one log row per failure EPISODE, re-armed on success.
 *
 * The log-signal retry-storm doctrine (2026-11-27, family d8364dbb): node-redis
 * retries a lost connection forever (its reconnect strategy ramps to ~0.5-2 s
 * between attempts), and the client/subscriber 'error' event fires on EVERY
 * failed attempt. During a deliberate Redis stop — the 2026-11-26 EBS window 3
 * during a Redis restart window — that produced 470 "Redis Client Error"
 * error rows, 159 "chat-events: bridge subscriber error" warns, 151+20
 * "worktree remote-read: request subscriber error" warns in 24 h: one row per
 * reconnect attempt, ~500 ms apart, a pure retry storm with zero information
 * per extra row. The sweep's RULE 1 correctly filed it.
 *
 * This gate collapses the storm to ONE row per distinct message per episode:
 *   - the FIRST sighting of a key emits (the announcement — an unreachable
 *     Redis IS worth a row);
 *   - every later sighting of the SAME key stays silent for the episode —
 *     node-redis keeps retrying on its own schedule, and the row would only
 *     repeat the announcement;
 *   - a DIFFERENT key still emits (a new failure class must always announce
 *     itself — ECONNREFUSED during the stop, LOADING after it, never conflated);
 *   - `rearm()` on a successful connection clears the episode, so a FRESH
 *     outage always announces itself again (the 5e25a0e1 doctrine, applied to
 *     connection-event handlers: that fix latched per-request fail-open warns
 *     on ttl(); this one latches the connection event stream itself).
 *
 * Deliberately NO time floor: a 30-minute maintenance window logs exactly one
 * row per process per message, not one per minute — the announcement plus the
 * recovery (the 'connect' log) is the honest signal, and the fleet's
 * rule1-boots detector (>=3 silence-separated clusters) must not be fed
 * minutes of 1/min rows that mimic recurring boot episodes.
 *
 * (RSW-1 tranche 9b retired REDIS_EPISODE_LOG_DISABLED 2026-12-25: the gate
 * always latches — one row per distinct message per episode.)
 *
 * Design note (F4, review): the client 'error' channel can also carry
 * NON-connection errors (per-command ReplyErrors re-emitted by the client,
 * AUTH/LOADING states). Those ride the SAME latch: a repeat of an
 * already-announced message stays silent until a successful connection
 * ('ready') re-arms the gate. The filed class — connection-level storms — is
 * bounded by construction; the non-connection subclass trades per-occurrence
 * visibility for storm immunity, accepted deliberately (one row per distinct
 * message per episode is still the honest signal).
 */

export class EpisodeLogGate {
  private announced = new Set<string>();

  constructor(private readonly maxKeys = 512) {}

  /** true when this key's row should EMIT: first sighting since the last re-arm. */
  shouldEmit(key: string): boolean {
    if (this.announced.has(key)) return false;
    this.announced.add(key);
    // Bounded memory — the reaper's reap-skip-warn cap idiom (reapSkipWarnedAt,
    // windowed aff9a1ee): a pathological cardinality (512+ distinct messages
    // in one episode) resets rather than grows without limit; re-announcing is
    // harmless, an unbounded Set is not.
    if (this.announced.size > this.maxKeys) this.announced.clear();
    return true;
  }

  /** A successful connection re-arms every key — a fresh outage always announces itself. */
  rearm(): void {
    this.announced.clear();
  }
}
