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
 * counts DISTINCT TARGETS per source and writes ONE telemetry row when a source
 * crosses the cap; nothing is dropped, delayed or rewritten. A later phase may
 * enforce, but only against a measured false-positive rate.
 *
 * WHY A TRUE SLIDING WINDOW AND NOT FIXED BUCKETS. Bucketing the key by
 * `floor(now / window)` looks equivalent and is not: a sweep that straddles a
 * bucket edge is SPLIT across two counters and under-counted, so detection
 * depends on where the clock happened to be. Measured against the incident's own
 * shape, fixed buckets missed a 9-chat/12-minute sweep in 600/600 clock
 * alignments and the reported 12-chat/12-minute incident in 55% of them — the
 * detector silently produced NO row for the very event it was built for. The
 * window here is a score-trimmed sorted set (`ZREMRANGEBYSCORE` drops members
 * older than `now - window`), so the count is always "distinct targets in the
 * trailing window" at the instant of the send: deterministic, with no alignment
 * to be lucky or unlucky about.
 *
 * SENSITIVITY, stated honestly: the cap trips at MORE THAN `cap` distinct targets
 * inside any trailing window. At the default 600s/8 that catches the reported
 * incident (12 chats in 12 minutes peaks at 10 in a 600s window) and any sweep
 * denser than ~8 chats per 10 minutes. A SLOWER walk — e.g. 9 chats spread over
 * 12 minutes peaks at 7 — deliberately does not trip: that is a project supervisor
 * working a roster, and the row would be a false positive in exactly the
 * measurement an enforcement phase would be gated on.
 *
 * WHY DISTINCT TARGETS, NOT MESSAGE COUNT. Ten follow-ups to one busy lane is a
 * normal working conversation. The sweep signature is one message to each of MANY
 * chats — so the counter is a member SET keyed by target id, and re-sending to a
 * chat already in the window leaves the count where it was.
 *
 * ATTRIBUTION. The channel does not always know its sender. The in-loop
 * `send_chat_message` tool passes `ctx.sessionId` (platform-tools.ts), but the
 * REST route for `dgt_` agent tokens passes `{ kind: 'agent' }` with NO source
 * chat (platform.routes.ts) — there is no sending chat to name, so the recipient
 * header honestly renders "from another Digby agent chat (id unknown)". Those
 * sends are still measured (keyed on the acting user) and the row records
 * `attributed: false` / `pooled: true`, so the split between "a known lane swept
 * its siblings" and "something unidentifiable did" is a number we can read. The
 * row also carries `userId`, so an unattributed sweep is still attributable to an
 * account rather than being an orphan signal.
 *
 * Pure leaf: no imports, total functions, unit-testable without the platform
 * import graph (the agent-send-header.ts discipline).
 */

/** Trailing window the distinct-target count is measured over (10 minutes). */
export const AGENT_SEND_FANOUT_WINDOW_SEC = 600;

/**
 * Distinct sibling targets one source may message inside the window before a row
 * is written. The cap TRIPS at more than this, i.e. at 9 — chosen so the ordinary
 * 8-lane ticket-dispatch batch (feedback/ticket-dispatch.service.ts BATCH_SIZE) is
 * not reported, while the incident's density is.
 */
export const AGENT_SEND_FANOUT_DEFAULT_MAX_TARGETS = 8;

/** Redis key of the per-source distinct-target sorted set (score = last send ms). */
export function agentFanoutWindowKey(sourceKey: string): string {
  return `agentfan:win:${sourceKey}`;
}

/**
 * Redis key of the trip marker — NX-with-TTL so one window writes ONE row for the
 * source instead of one per message past the cap (a 20-chat sweep would otherwise
 * emit 12 near-identical rows and drown the very signal it reports).
 */
export function agentFanoutTripKey(sourceKey: string): string {
  return `agentfan:trip:${sourceKey}`;
}

/**
 * The score cutoff for the trailing window: members scoring BELOW this are
 * outside it and get trimmed. `nowMs - windowSec*1000`. Total on junk input.
 *
 * CLOCK SKEW (known, bounded): the score is the SENDING box's local `Date.now()`.
 * If backend and worker clocks disagree, the same source can count slightly
 * differently per box — a member lands a few seconds early or late relative to
 * the cutoff. The effect is a boundary shift of that skew on a 600s window, which
 * can only ever change the count by the sends that fall inside the skew, so it
 * cannot manufacture a 9-target crossing from ordinary traffic nor hide a dense
 * sweep. Accepted rather than fixed: taking the time from Redis (TIME) would add
 * a round-trip to every agent send to correct a sub-second boundary effect.
 */
export function agentFanoutCutoffScore(
  nowMs: number,
  windowSec: number = AGENT_SEND_FANOUT_WINDOW_SEC,
): number {
  const w = Number.isFinite(windowSec) && windowSec > 0 ? windowSec : AGENT_SEND_FANOUT_WINDOW_SEC;
  const t = Number.isFinite(nowMs) ? nowMs : Date.now();
  return t - w * 1000;
}

/**
 * The identity a window is counted against: the SENDING chat when the channel
 * knows it, else the acting user (an unattributed agent send is still that user's
 * agent traffic — see the ATTRIBUTION note). Total: a blank id degrades to the
 * `unknown` bucket rather than throwing.
 */
export function agentFanoutSourceKey(input: { sourceChatId?: string | null; userId?: string | null }): string {
  const chat = typeof input.sourceChatId === 'string' ? input.sourceChatId.trim() : '';
  if (chat) return `chat:${chat}`;
  const user = typeof input.userId === 'string' ? input.userId.trim() : '';
  return user ? `user:${user}` : 'unknown';
}

/**
 * True when the window is POOLED — i.e. the send named no source chat, so every
 * unattributed agent send by this user shares one counter. Recorded on the row
 * because pooled counts mix unrelated senders and must be read differently from
 * a named-lane count when judging the false-positive rate.
 */
export function agentFanoutSourcePooled(sourceChatId?: string | null): boolean {
  const chat = typeof sourceChatId === 'string' ? sourceChatId.trim() : '';
  return chat === '';
}

/**
 * The cap for the current window, floored at 2 so a misconfigured `1` cannot turn
 * every two-target send into an alarm, and falling back to the default on
 * anything non-numeric. Read at CALL time (never captured at import) so a
 * long-lived worker honours a box-env change without a restart — which is only
 * true because the var is forwarded into the container (docker-compose.app.yml).
 * `env` is injectable for tests; production passes nothing.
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
