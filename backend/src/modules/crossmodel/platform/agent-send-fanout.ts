/**
 * Cross-chat agent-send FAN-OUT detection (feedback ticket 19322520).
 *
 * WHY. Every guard on the agent-send channel bounds the LENGTH of a chain, never
 * its BREADTH. `agentSendDepth` (platform.service.ts) re-stamps a hook wake-depth
 * so `MAX_HOOK_DEPTH` stops a run_completed→wake cycle, and the per-chat queue
 * has a FIFO cap — but a single sender chat that walks a roster of SIBLING chats
 * one message each climbs no depth and fills no queue. The 2026-11-08 incident
 * is exactly that shape: one unidentified sender, 8+ sibling chats in 12 minutes,
 * escalating container-recon payloads, every lane refusing independently because
 * no lane could see the OTHERS. The fan-out was invisible at every seam.
 *
 * WHAT THIS IS. A measurement, not a gate. Fan-out is a first-class platform
 * behaviour — a supervisor dispatching its roster, a ticket batch, a project
 * digest all send to many chats on purpose — so refusing on a count would break
 * the fleet to catch the sweep. Per gate-flip doctrine the first phase therefore
 * counts DISTINCT TARGETS per source per window and writes ONE telemetry row when
 * a source crosses the cap; nothing is dropped, delayed or rewritten. A later
 * phase may enforce, but only against a measured false-positive rate.
 *
 * WHY DISTINCT TARGETS, NOT MESSAGE COUNT. Ten follow-ups to one busy lane is a
 * normal working conversation. The sweep signature is one message to each of
 * MANY chats — so the counter is an id SET, not an INCR: re-sending to a chat
 * already in the window leaves the count where it was.
 *
 * ATTRIBUTION. The channel does not always know its sender. The in-loop
 * `send_chat_message` tool passes `ctx.sessionId` (platform-tools.ts), but the
 * REST route for `dgt_` agent tokens passes `{ kind: 'agent' }` with NO source
 * chat (platform.routes.ts) — there is no sending chat to name, so the recipient
 * header honestly renders "from another Digby agent chat (id unknown)". Those
 * sends still get measured (keyed on the acting user) and the row records
 * `attributed: false`, so the split between "a known lane swept its siblings"
 * and "something unidentifiable did" is a number we can read rather than a
 * question we re-argue.
 *
 * Pure leaf: no imports, total functions, unit-testable without the platform
 * import graph (the agent-send-header.ts discipline).
 */

/** Sliding window the distinct-target count is measured over (10 minutes). */
export const AGENT_SEND_FANOUT_WINDOW_SEC = 600;

/**
 * Distinct sibling targets one source may message inside the window before a
 * row is written. 8 = the reported incident's own floor, and comfortably above
 * a supervisor dispatching a small roster, so the first days of rows measure the
 * sweep rather than the fleet's ordinary fan-out.
 */
export const AGENT_SEND_FANOUT_DEFAULT_MAX_TARGETS = 8;

/**
 * The FIXED window bucket a timestamp falls in (`floor(now / window)`).
 *
 * WHY FIXED AND NOT A SLIDING TTL (review of this change, 2026-11-08): expiring
 * the set on every send pushes its TTL out continuously, so while a source stays
 * active the set never dies and members added HOURS ago still count — the window
 * silently becomes "600s since this source last sent". Two ways that lies: a
 * slow sweep of one new chat every 9 minutes accumulates past the cap over ~80
 * minutes and files a row claiming 9 targets in a 600s window, and a supervisor
 * that steadily messages its 9-lane roster re-trips after every trip-key expiry
 * forever. A bucketed key makes the window exactly what the row says it is, and
 * nobody's old targets are ever read again once their bucket passes.
 *
 * Total: junk time or a junk width falls back rather than throwing.
 */
export function agentFanoutBucket(
  nowMs: number = Date.now(),
  windowSec: number = AGENT_SEND_FANOUT_WINDOW_SEC,
): number {
  const w = Number.isFinite(windowSec) && windowSec > 0 ? Math.floor(windowSec) : AGENT_SEND_FANOUT_WINDOW_SEC;
  const t = Number.isFinite(nowMs) ? nowMs : Date.now();
  return Math.floor(t / (w * 1000));
}

/** Redis key of the per-source distinct-target SET for ONE fixed window. */
export function agentFanoutWindowKey(sourceKey: string, bucket: number = agentFanoutBucket()): string {
  return `agentfan:win:${sourceKey}:${bucket}`;
}

/**
 * Redis key of the trip marker — NX-with-TTL so one window writes ONE row for
 * the source instead of one per message past the cap (a 20-chat sweep would
 * otherwise emit 12 near-identical rows and drown the very signal it reports).
 * Bucketed like the window set, so a source that keeps fanning out files one row
 * per window (honest) rather than one row ever (blind) or one per send (noise).
 */
export function agentFanoutTripKey(sourceKey: string, bucket: number = agentFanoutBucket()): string {
  return `agentfan:trip:${sourceKey}:${bucket}`;
}

/**
 * The identity a window is counted against: the SENDING chat when the channel
 * knows it, else the acting user (an unattributed agent send is still that
 * user's agent traffic — see the ATTRIBUTION note above). Total: a blank id
 * degrades to the `unknown` bucket rather than throwing.
 */
export function agentFanoutSourceKey(input: { sourceChatId?: string | null; userId?: string | null }): string {
  const chat = typeof input.sourceChatId === 'string' ? input.sourceChatId.trim() : '';
  if (chat) return `chat:${chat}`;
  const user = typeof input.userId === 'string' ? input.userId.trim() : '';
  return user ? `user:${user}` : 'unknown';
}

/**
 * The cap for the current window, floored at 2 so a misconfigured `1` cannot
 * turn every two-target send into an alarm, and falling back to the default on
 * anything non-numeric. Read at CALL time (never captured at import) so a
 * long-lived worker honours a box-env change without a restart. `env` is
 * injectable for tests; production passes nothing.
 */
export function agentFanoutMaxTargets(env: Record<string, string | undefined> = process.env): number {
  const raw = env.DIGBY_AGENT_SEND_FANOUT_MAX_TARGETS_10MIN;
  const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 2 ? Math.floor(n) : AGENT_SEND_FANOUT_DEFAULT_MAX_TARGETS;
}

/** True when `distinctTargets` exceeds `cap` — the trip condition. Total. */
export function agentFanoutTripped(distinctTargets: number, cap: number): boolean {
  if (!Number.isFinite(distinctTargets) || distinctTargets <= 0) return false;
  if (!Number.isFinite(cap) || cap < 2) return false;
  return distinctTargets > cap;
}

/**
 * The kill switch, read at call time. `=1` restores today's behaviour verbatim:
 * no Redis window, no trip key, no metric row, no warn — the agent-send path
 * runs exactly as it did before this module existed.
 */
export function agentFanoutObserveDisabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.AGENT_SEND_FANOUT_OBSERVE_DISABLED === '1';
}