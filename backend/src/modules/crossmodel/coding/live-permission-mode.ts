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
 *     commits, so a change made inside this process (the side-panel REST
 *     route, `set_session_permission_mode`, a supervisor) governs the very next
 *     tool call;
 *   - `refreshPermissionMode` re-reads the column; the run executor's existing
 *     2 s poll calls it, so a change made in ANOTHER process (the web process
 *     writing while a worker process executes) lands within one poll tick;
 *   - `primePermissionMode` records the session row the executor just loaded
 *     at run start, so an older in-process write can never outrank it before
 *     the first poll tick.
 *
 * Both directions are honoured: a narrowing (auto → plan / ask) and a widening
 * (plan / ask → auto) each take effect at the next tool call. WHO may widen is
 * decided where the column is written (the session tool refuses an
 * unattended run widening another lane; the REST route is owner-only) — this
 * cache only ever hands the agent the value the session column holds. One
 * exception: a run on the user's LOCAL checkout (the Digby CLI) starts only in
 * the mode the user approved in the CLI, so a live change may narrow that run
 * but never widen it past the approval.
 *
 * Fail-open, always: `cachedPermissionMode` returns null when it knows
 * nothing, and the caller then keeps the run's snapshot. A failed read never
 * changes what a tool is allowed to do.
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
 * no read needed, so the change is visible to the very next tool call).
 * Ignores junk values.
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
  if (existing && existing.at > readStartedAt) return;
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
    // than what the read returned — keep it.
    const existing = cache.get(sessionId);
    if (existing && existing.source === 'write' && existing.at > startedAt) return existing.mode;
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

/** Authority order: plan (no changes) < ask (changes need a click) < auto. */
const MODE_RANK: Record<PermissionMode, number> = { plan: 0, ask: 1, auto: 2 };

/** The narrower of two modes. */
export function narrowerPermissionMode(a: PermissionMode, b: PermissionMode): PermissionMode {
  return MODE_RANK[a] <= MODE_RANK[b] ? a : b;
}

/**
 * Resolve a mode: the live cache when it has one, else the caller's snapshot.
 * `ceiling`, when given, caps the result — a live change may narrow below it
 * but never widen past it (a local-checkout run is bound to the mode the user
 * approved in the CLI).
 */
export function resolveLivePermissionMode(
  sessionId: string,
  fallback: PermissionMode,
  ceiling?: PermissionMode | null,
): PermissionMode {
  const mode = cachedPermissionMode(sessionId) ?? fallback;
  return ceiling && isLivePermissionMode(ceiling) ? narrowerPermissionMode(mode, ceiling) : mode;
}

/** Test seam — drop every cached entry. */
export function clearPermissionModeCache(): void {
  cache.clear();
}
