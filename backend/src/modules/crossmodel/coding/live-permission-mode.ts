/**
 * Live permission mode for an IN-FLIGHT coding run.
 *
 * The hole this closes: `permissionMode` was a RUN-START SNAPSHOT. The run
 * executor loaded the session once and stamped `session.permissionMode` onto
 * `AgentRunInput`; the agent loop copied it into the `ToolContext`; and every
 * gate (`tools.ts checkPermission`, `agent.ts externalChangeGate`, the
 * platform tools' mode-authority checks) read `ctx.permissionMode`. Nothing
 * re-read it while the run executed, so `set_session_permission_mode` /
 * PUT /coding/sessions/:id wrote the column and answered "applies from its
 * next tool call" — a promise the run could not keep. Switching a running
 * session from auto to plan or ask did not stop its writes until the run
 * ended.
 *
 * The fix is a small process-local cache the agent loop consults once per
 * tool call, before the snapshot:
 *   - `notePermissionMode` is called by the one choke point that writes the
 *     column (`coding-data.service.updateSessionState`), right after the write
 *     commits, so a narrowing made inside this process (the side-panel REST
 *     route, `set_session_permission_mode`, a supervisor) governs the very next
 *     tool call;
 *   - `refreshPermissionMode` re-reads the column; the run executor's existing
 *     2 s poll calls it, so a narrowing made in ANOTHER process (the web
 *     process writing while a worker process executes) lands within one poll
 *     tick;
 *   - `primePermissionMode` records the session row the executor just loaded
 *     at run start, so an older in-process write can never outrank it before
 *     the first poll tick.
 *
 * NARROW-ONLY mid-run. Authority order: plan (read only — no changes, no
 * project commands) < ask (project commands run; every change waits for a
 * click) < auto. The mode that governs a tool call is the STRICTER of the
 * run's start mode and the live value (`resolveLivePermissionMode`): a
 * narrowing (auto → ask / plan, ask → plan) takes effect at the very next tool
 * call; a widening (plan → ask, plan / ask → auto) is written to the column and
 * governs from the session's NEXT run — exactly what every mode change did
 * before this cache existed. Narrowing back toward the start mode (auto → plan
 * → auto) restores the start mode, never more.
 *
 * Why widening is deliberately NOT applied live (a design that applies both
 * directions live is possible and simpler): a mode write can come from a run
 * itself (`set_session_permission_mode` on its own session, approved in ask
 * mode or issued by another run of the same owner), and a run's model can be
 * steered by content it reads. If a widening took effect mid-run, a run that
 * was talked into widening its own session could act on the wider mode in the
 * same run, before anyone reviewed the change. Keeping the run-start mode as a
 * ceiling means no in-flight run ever holds more authority than it started
 * with, while a person (or a supervisor) can still stop a run at once.
 *
 * A run on the user's LOCAL checkout (the Digby CLI) additionally starts only
 * in the mode the user approved in the CLI, so that approval is a second
 * ceiling the live value can never exceed.
 *
 * Fail-safe, always: `cachedPermissionMode` returns null when it knows
 * nothing, and the caller then keeps the run's start mode. A stale or failed
 * read can at worst DELAY a narrowing (the run keeps its start mode until the
 * next poll); it can never make a tool call more permissive than the run's
 * start mode.
 *
 * Plain chats are out of scope: only a coding-surface run consults this cache
 * (agent.ts `syncEffectivePermissionMode`). A chat run gates on its user-turn
 * anchor with a fixed 'auto' mode, and a chat whose stray coding satellite was
 * stripped could otherwise inherit a never-expiring entry keyed by its id.
 */

import type { PermissionMode } from './tools';

export const LIVE_PERMISSION_MODES: readonly PermissionMode[] = ['auto', 'plan', 'ask'];

export function isLivePermissionMode(value: unknown): value is PermissionMode {
  return typeof value === 'string' && (LIVE_PERMISSION_MODES as readonly string[]).includes(value);
}

interface Entry {
  mode: PermissionMode;
  /** When this value became known (write commit time, or when the DB read started). */
  at: number;
  /**
   * 'write' — this process wrote the column; authoritative until a newer
   * value replaces it (it IS what the column says). 'read' — a DB read; it
   * goes stale after LIVE_PERMISSION_MODE_TTL_MS and the caller falls back to
   * its snapshot until the next poll re-reads it.
   */
  source: 'write' | 'read';
}

const cache = new Map<string, Entry>();

/** How long a DB read stays authoritative before the poll should re-read it. */
export const LIVE_PERMISSION_MODE_TTL_MS = 5_000;

/** Cap the cache so a long-lived worker cannot accumulate dead sessions. */
const MAX_ENTRIES = 5_000;

function put(sessionId: string, entry: Entry): void {
  // Re-insert so the Map's insertion order tracks recency for the trim below.
  cache.delete(sessionId);
  cache.set(sessionId, entry);
  if (cache.size <= MAX_ENTRIES) return;
  const drop = Math.floor(MAX_ENTRIES / 4);
  let i = 0;
  for (const key of cache.keys()) {
    cache.delete(key);
    if (++i >= drop) break;
  }
}

/**
 * Record a mode this process just WROTE to the session column (the fast path —
 * no read needed, so a narrowing is visible to the very next tool call; a
 * widening is recorded too, and `resolveLivePermissionMode` caps it at the
 * run's start mode). Ignores junk values.
 */
export function notePermissionMode(sessionId: string, mode: unknown): void {
  if (!sessionId || !isLivePermissionMode(mode)) return;
  put(sessionId, { mode, at: Date.now(), source: 'write' });
}

/**
 * Record the mode a run start just loaded from the session row. `readStartedAt`
 * is when that read began: an in-process write that committed after it is
 * newer than the loaded row and is kept.
 */
export function primePermissionMode(sessionId: string, mode: unknown, readStartedAt: number): void {
  if (!sessionId || !isLivePermissionMode(mode)) return;
  const existing = cache.get(sessionId);
  // `>=`: a write noted in the same millisecond the read began may have
  // committed after the read's snapshot — keep it (when it committed before,
  // the read returned that same value, so keeping it changes nothing).
  if (existing && existing.at >= readStartedAt) return;
  put(sessionId, { mode, at: readStartedAt, source: 'read' });
}

/**
 * Re-read the session's permission mode and cache it. Returns the fresh mode,
 * or null when the read failed / the row is gone (callers keep whatever they
 * had — never a change on a hiccup). One indexed read.
 */
export async function refreshPermissionMode(sessionId: string): Promise<PermissionMode | null> {
  if (!sessionId) return null;
  const startedAt = Date.now();
  try {
    const prisma = (await import('../../../config/database')).default;
    const row = await prisma.chatCodingState.findUnique({
      where: { id: sessionId },
      select: { permissionMode: true },
    }).catch(() => null);
    const mode = (row as { permissionMode?: unknown } | null)?.permissionMode;
    if (!isLivePermissionMode(mode)) return null;
    // A write this process committed while the read was in flight is newer
    // than what the read returned — keep it. `>=` covers a write noted in the
    // same millisecond the read began (a strict `>` let that read replace the
    // newer write with the older column value until the next poll tick).
    // Under the narrow-only rule that race could only have delayed a
    // narrowing, never widened a run past its start mode.
    const existing = cache.get(sessionId);
    if (existing && existing.source === 'write' && existing.at >= startedAt) return existing.mode;
    put(sessionId, { mode, at: startedAt, source: 'read' });
    return mode;
  } catch {
    return null; // fail-open — the caller's snapshot stands
  }
}

/**
 * The live mode for a session, or null when this process has no fresh value.
 * A write never expires on its own; a read expires after the TTL.
 */
export function cachedPermissionMode(sessionId: string): PermissionMode | null {
  if (!sessionId) return null;
  const entry = cache.get(sessionId);
  if (!entry) return null;
  if (entry.source === 'read' && Date.now() - entry.at > LIVE_PERMISSION_MODE_TTL_MS) return null;
  return entry.mode;
}

/**
 * Authority order, as the gates treat each mode (tools.ts checkPermission):
 * plan (no changes, no project commands) < ask (project commands such as
 * `verify` run without a click; every change waits for one) < auto.
 */
const MODE_RANK: Record<PermissionMode, number> = { plan: 0, ask: 1, auto: 2 };

/** Rank of a mode; an unknown value ranks below plan (anything is wider than it). */
export function permissionModeRank(mode: unknown): number {
  return isLivePermissionMode(mode) ? MODE_RANK[mode] : -1;
}

/**
 * True when moving a session from `before` to `after` grants MORE authority —
 * plan → ask counts (ask runs project commands plan refuses), as do plan / ask
 * → auto. An unknown `before` is treated as narrower than every valid mode, so
 * a change away from it always takes the widening path.
 */
export function isWideningPermissionChange(before: unknown, after: unknown): boolean {
  return isLivePermissionMode(after) && permissionModeRank(after) > permissionModeRank(before);
}

/** The narrower of two modes. */
export function narrowerPermissionMode(a: PermissionMode, b: PermissionMode): PermissionMode {
  return MODE_RANK[a] <= MODE_RANK[b] ? a : b;
}

/**
 * The mode that governs an in-flight run's next tool call: the STRICTER of
 * the run's start mode and the live value (narrow-only — a live widening is
 * ignored until the next run starts). No live value ⇒ the start mode.
 * `ceiling`, when given, caps the result as well (a local-checkout run is
 * bound to the mode the user approved in the CLI).
 */
export function resolveLivePermissionMode(
  sessionId: string,
  runStartMode: PermissionMode,
  ceiling?: PermissionMode | null,
): PermissionMode {
  const live = cachedPermissionMode(sessionId);
  let mode = live ? narrowerPermissionMode(live, runStartMode) : runStartMode;
  if (ceiling && isLivePermissionMode(ceiling)) mode = narrowerPermissionMode(mode, ceiling);
  return mode;
}

/** Test seam — drop every cached entry. */
export function clearPermissionModeCache(): void {
  cache.clear();
}
