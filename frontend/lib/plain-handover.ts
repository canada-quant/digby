/**
 * Plain-chat Turn 1 -> Turn 2 handover, zombie EventSource detection, and
 * burst FIFO serialization primitives (Wave 9C — Bugs 1.2, 2.3, 5.1).
 *
 * Pure, DOM-free helpers so every concurrency & reconnect decision is
 * exhaustively unit-tested under node Vitest without mounting CodeSessionView.
 */

export const HANDOVER_POLL_DELAYS_MS = [250, 500, 1000, 1500, 2500, 4000] as const;

/** If an EventSource has delivered zero message OR `event: heartbeat` frames
 *  for >45s (>2 missed 20s server heartbeats, matching `@digby/api`'s 45s
 *  read-idle watchdog), treat it as a half-open zombie socket. */
export const ZOMBIE_EVENT_SOURCE_STALE_MS = 45_000;

/** Grace window protecting an OPEN EventSource that actively received an SSE
 *  data message moments ago from a transient cross-box `running === false`
 *  resync blip (e.g. brief Redis restart before heartbeat re-acquires lock). */
export const ACTIVE_STREAM_GRACE_MS = 15_000;

/** Count server-persisted user messages (excludes local `tmp-*`/`steer-*` echoes and `pending-*` queue rows). */
export function countPersistedUserMessages(
  messages: ReadonlyArray<{ id: string; role?: string }>,
): number {
  let count = 0;
  for (const m of messages) {
    if (m.role !== 'user') continue;
    if (m.id.startsWith('tmp-') || m.id.startsWith('steer-') || m.id.startsWith('pending-')) continue;
    count += 1;
  }
  return count;
}

export interface HandoverPollInput {
  /** Tri-state liveness from GET /chats/:id (running) or fetchPlainRunActive. */
  active: true | false | 'gone' | null;
  /** Whether an earlier poll in this handover already observed `active === false`. */
  sawInactive: boolean;
  /** Raw DB pendingId we promoted (or head pending item) before stopping Turn 1. */
  targetPendingId: string | null;
  /** Raw DB pendingIds still sitting in `pending_chat_messages` right now. */
  currentPendingRawIds: ReadonlySet<string>;
  /** Persisted user message count captured before stopping Turn 1. */
  prePersistedUserCount: number;
  /** Current persisted user message count from reloadPlain. */
  currentPersistedUserCount: number;
  /** Whether the latest message in the reloaded transcript is an assistant row. */
  latestIsAssistant?: boolean;
  /** True when more escalating poll attempts remain after this one. */
  hasMoreAttempts: boolean;
}

export type HandoverPollVerdict = 'attach' | 'continue' | 'settled' | 'gone';

/**
 * Decide the next action during a Turn 1 -> Turn 2 stop/promote handover poll.
 *
 * Prevents re-attaching to a STILL-DYING Turn 1: while `active === true`, we
 * only attach once Turn 2 is evidenced (the target pendingId was claimed from
 * `pending_chat_messages`, OR persisted user count increased, OR an earlier
 * poll saw Turn 1 go inactive). On the final attempt while still `active === true`,
 * fail open to `'attach'` so the user sees live server truth instead of stalling.
 */
export function decideHandoverPollStep(input: HandoverPollInput): HandoverPollVerdict {
  if (input.active === 'gone') return 'gone';

  const userCountAdvanced = input.currentPersistedUserCount > input.prePersistedUserCount;
  const targetClaimed =
    input.targetPendingId !== null
      ? !input.currentPendingRawIds.has(input.targetPendingId)
      : userCountAdvanced;
  const turn2Evidenced = targetClaimed || userCountAdvanced || input.sawInactive;

  if (input.active === true) {
    if (turn2Evidenced) return 'attach';
    return input.hasMoreAttempts ? 'continue' : 'attach';
  }

  if (input.active === false) {
    // Turn 2 may have drained AND completed between two polls — settle right away.
    if (
      userCountAdvanced &&
      input.currentPendingRawIds.size === 0 &&
      input.latestIsAssistant
    ) {
      return 'settled';
    }
    return input.hasMoreAttempts ? 'continue' : 'settled';
  }

  // `null` = transient probe error — keep trying while attempts remain.
  return input.hasMoreAttempts ? 'continue' : 'settled';
}

export interface ZombieEventSourceInput {
  hasEs: boolean;
  readyState?: number;
  lastEventAtMs: number;
  /** Timestamp of the most recent named `event: heartbeat` SSE frame.
   *  Browser `EventSource` never fires `onmessage` on `: hb` comments, so
   *  named `heartbeat` frames prove socket liveness during silent/parked runs
   *  (e.g. `ask_user`, long tool calls). */
  lastHeartbeatAtMs?: number;
  nowMs: number;
  cameOnline: boolean;
  staleThresholdMs?: number;
  /** Set `false` only for legacy comment-only streams that do not emit
   *  `event: heartbeat` frames. Defaults to `true`. */
  heartbeatSupported?: boolean;
}

/**
 * True when the current EventSource is dead or likely a half-open zombie
 * (missing/CLOSED, network handoff via `online`, or no message AND no named
 * `event: heartbeat` past `staleThresholdMs`) and must be torn down and
 * re-attached when the server reports the run is still active.
 *
 * A healthy `OPEN` stream on a quiet/parked run receives `event: heartbeat`
 * every 20s (updating `lastHeartbeatAtMs` / `lastEventAtMs`), so it is NEVER
 * falsely torn down on focus/resync, while a genuine half-open socket still
 * reconnects cleanly.
 */
export function isZombieEventSource(input: ZombieEventSourceInput): boolean {
  if (!input.hasEs || input.readyState === 2) return true;
  if (input.cameOnline) return true;
  const threshold = input.staleThresholdMs ?? ZOMBIE_EVENT_SOURCE_STALE_MS;
  const lastActivityAtMs = Math.max(input.lastEventAtMs || 0, input.lastHeartbeatAtMs || 0);
  if (input.readyState === 0) {
    return lastActivityAtMs > 0 && input.nowMs - lastActivityAtMs > threshold;
  }
  if (input.heartbeatSupported === false) return false;
  return lastActivityAtMs > 0 && input.nowMs - lastActivityAtMs > threshold;
}

export interface IdleTeardownInput {
  hasEs: boolean;
  readyState?: number;
  /** Timestamp (ms) of the last actual `es.onmessage` data frame (0 if none received yet). */
  lastMessageAtMs: number;
  nowMs: number;
  cameOnline: boolean;
  graceMs?: number;
}

/**
 * Decide whether `resyncActive` should close `esRef.current` when `reloadPlain`
 * reports `running === false`.
 *
 * Protects a healthy `OPEN` stream that JUST received a real SSE data message
 * (within `ACTIVE_STREAM_GRACE_MS`, no network handoff) from being severed by
 * a transient peer-box `running === false` read, while still tearing down dead,
 * post-online, or quiet zombie sockets when the run authoritatively ended.
 */
export function shouldTeardownEventSourceOnIdle(input: IdleTeardownInput): boolean {
  if (!input.hasEs || input.readyState !== 1 || input.cameOnline) return true;
  const grace = input.graceMs ?? ACTIVE_STREAM_GRACE_MS;
  if (input.lastMessageAtMs > 0 && input.nowMs - input.lastMessageAtMs < grace) {
    return false;
  }
  return true;
}

/**
 * Strictly monotonic echo id generator (`tmp-<ms>`, `steer-<ms>`):
 * multiple calls within the same millisecond still produce distinct,
 * chronologically ordered ids that match `/^tmp-\d+$/` / `/^steer-\d+$/`.
 */
export function createMonotonicEchoIdGenerator(
  prefix: string,
  nowFn: () => number = Date.now,
): () => string {
  let lastMs = 0;
  return () => {
    const next = Math.max(nowFn(), lastMs + 1);
    lastMs = next;
    return `${prefix}${next}`;
  };
}

/**
 * Per-mount FIFO async task serializer. Every submitted task runs strictly
 * after the preceding task settles (whether it resolved or rejected), so rapid
 * burst sends Q1 -> Q2 -> Q3 never overtake one another on the wire.
 */
export function createFifoChain(): {
  enqueue<T>(task: () => Promise<T>): Promise<T>;
  reset(): void;
} {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    enqueue<T>(task: () => Promise<T>): Promise<T> {
      const run = tail.then(task, task);
      tail = run.then(() => undefined, () => undefined);
      return run;
    },
    reset(): void {
      tail = Promise.resolve();
    },
  };
}
