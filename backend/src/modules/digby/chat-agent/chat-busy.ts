/**
 * Cross-process chat busy state — THE shared source of truth for "is a run
 * answering in this chat right now?".
 *
 * The live-run registry (coding/live-runs.ts) is process-local by design, but
 * prod runs several processes over one DB (blue/green web instances + the
 * worker; the ALB has no stickiness). A detached chat run executing on
 * instance A was invisible to instance B, so every liveness surface B served
 * reported idle — and worse, B's enqueue-vs-start gate could start a SECOND
 * concurrent run on the same chat (the server-side root of the #185/#183/#211
 * "chat looks dead while busy" symptom class).
 *
 * Three layers, cheapest first:
 *   1. the in-process registry (both run-key forms) — the local fast path;
 *   2. a Redis liveness key per chat (cm:liverun:<chatId>): SET NX by
 *      startDetachedChatRun's claim (the ATOMIC cross-process start gate),
 *      TTL-refreshed by the run's heartbeat, DELed by its finally. A hard
 *      crash simply lets it expire (LIVE_RUN_TTL_SEC);
 *   3. the durable agent_runs table (a queued row past its not-before gate,
 *      or a running row whose lease is still in the future) — coding runs
 *      execute in the WORKER process and never touch a web registry (the same
 *      union digby.service.listChats already does).
 *
 * Cross-process STOP rides a Redis request flag (requestChatRunStop): the
 * OWNING process's run heartbeat polls it and applies the local cancelRun.
 *
 * Best-effort discipline (mirrors coding/session-run-lock.ts): a Redis/DB
 * hiccup degrades a READ to "not busy", and the claim FAILS OPEN (the local
 * registry still closes the same-process race) — blocking every chat run on a
 * cache hiccup is worse than briefly losing the cross-process guarantee.
 *
 * Deliberately dependency-light (live-runs + config only, NO import of
 * chat-agent.service) so every consumer — controller, platform.service,
 * fleet.service, digby.service, chat-agent.service — can use it without
 * cycles.
 */

import { randomBytes } from 'crypto';
import prisma from '../../../config/database';
import redisClient from '../../../config/redis';
import logger from '../../../utils/logger';
import { isRunActive, chatRunKeys } from '../coding/live-runs';

const LIVE_KEY = (chatId: string) => `cm:liverun:${chatId}`;
const STOP_KEY = (chatId: string) => `cm:liverun:stop:${chatId}`;

/**
 * Guard against node-redis offline queueing during reconnect windows: when
 * isReady === false (or isOpen === false), issuing a command queues in memory
 * and hangs instead of tripping catch/fail-open/fail-closed immediately.
 * Mock-safe: test mocks that omit isReady/isOpen leave both undefined -> available.
 */
const isRedisUnavailable = (): boolean => {
  const c = redisClient as unknown as { isReady?: boolean; isOpen?: boolean };
  return c.isReady === false || c.isOpen === false;
};

/**
 * Machine-origin marker on the liveness value (owner incident 2026-09-04,
 * supervisor chat c0e22e36): a user-typed message must be able to PREEMPT a
 * replayable machine run, which requires every busy surface to know WHO
 * triggered the active run — cross-process. The claim value carries that AND
 * the claim's own start time (ticket 1b00fbc5): `<pid>:<claimedAtMs>` for
 * user-triggered runs, `<pid>:<claimedAtMs>:machine` for machine-triggered
 * ones (machineWake / schedule / hook / agent / webhook origins). Readers that
 * only test existence (hasRemoteChatRun, getBusyChatIds) or `.endsWith(':machine')`
 * are unaffected — the value stays a non-empty string either way. `claimedAtMs`
 * is what the attention-watchdog zombie sweep anchors its silence clock on — a
 * fresh run that starts after a long idle gap must never be judged by the
 * PRIOR run's note/journal timestamp (ticket 1b00fbc5).
 */
const MACHINE_MARKER = ':machine';
const liveValue = (machineTriggered: boolean) => `${process.pid}:${randomBytes(8).toString('hex')}:${Date.now()}${machineTriggered ? MACHINE_MARKER : ''}`;

/**
 * Parse the claim's own start time (epoch ms) out of a live-run lock value.
 * Format: `<pid>:<claimedAtMs>[:machine]` (also tolerates the nonce-carrying
 * `<pid>:<nonce>:<claimedAtMs>[:machine]` form). Legacy values written before
 * ticket 1b00fbc5 (`<pid>` / `<pid>:machine` / `<pid>:<nonce>[:machine]`) carry
 * no timestamp → undefined (callers fall back to their prior evidence). Pure.
 */
export function parseLiveRunClaimedAtMs(value: string | null | undefined): number | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  const parts = value.split(':');
  if (parts[parts.length - 1] === 'machine') parts.pop();
  if (parts.length !== 2 && parts.length !== 3) return undefined;
  if (!/^\d{13}$/.test(parts[parts.length - 1])) return undefined;
  const ms = Number(parts[parts.length - 1]);
  return Number.isFinite(ms) ? ms : undefined;
}

interface OwnedClaimState {
  token: string;
  degradedLocalOnly: boolean;
  released: boolean;
  inFlightRefresh: Promise<void> | null;
}

const OWNED_CLAIMS_MAX = 4096;
const ownedClaims = new Map<string, OwnedClaimState>();
function rememberClaim(chatId: string, token: string, degradedLocalOnly: boolean): void {
  if (ownedClaims.has(chatId)) ownedClaims.delete(chatId);
  ownedClaims.set(chatId, { token, degradedLocalOnly, released: false, inFlightRefresh: null });
  while (ownedClaims.size > OWNED_CLAIMS_MAX) {
    const oldest = ownedClaims.keys().next().value;
    if (oldest === undefined) break;
    ownedClaims.delete(oldest);
  }
}

/** Current live-run claim token held by THIS process for `chatId`, if active. */
export function getOwnedChatLiveRunToken(chatId: string): string | null {
  const state = ownedClaims.get(chatId);
  return state && !state.released ? state.token : null;
}

/** Read the current cross-process live-run claim token from Redis (or null). */
export async function getChatLiveRunToken(chatId: string): Promise<string | null> {
  if (isRedisUnavailable()) return null;
  try {
    const v = await redisClient.get(LIVE_KEY(chatId));
    return typeof v === 'string' && v.length > 0 ? v : null;
  } catch {
    return null;
  }
}

/**
 * Fail-closed REFUSAL marker: distinguishes a refused claim (Redis unavailable
 * or errored under failClosed) from an ordinary NX loss (another process owns
 * the chat). Set ONLY in fail-closed arms, cleared on a WON claim, consumed by
 * startDetachedChatRun after a lost claim.
 */
const refusedClaims = new Map<string, number>();
export function consumeChatClaimRefusal(chatId: string): boolean {
  return refusedClaims.delete(chatId);
}
/** Test seam: clear refusal markers between test cases. */
export function resetChatClaimRefusalMarkers(): void {
  refusedClaims.clear();
}
function rememberRefusedClaim(chatId: string): void {
  if (refusedClaims.has(chatId)) refusedClaims.delete(chatId);
  refusedClaims.set(chatId, Date.now());
  while (refusedClaims.size > OWNED_CLAIMS_MAX) {
    const oldest = refusedClaims.keys().next().value;
    if (oldest === undefined) break;
    refusedClaims.delete(oldest);
  }
}

// ARGV[1] = owner value, ARGV[2] = '1' (NX re-acquire when active unreleased owner finds key absent) | '0' (strict), ARGV[3] = ttlSec.
// Returns 1 on owner TTL refresh, 2 on NX re-acquire after eviction/restart/degraded start, 0 on mismatch or denied create.
// Never overwrites a different owner's value.
export const REFRESH_IF_OWNER_LUA =
  "local v = redis.call('get', KEYS[1]); if v == ARGV[1] then redis.call('set', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[3])); return 1 elseif not v and ARGV[2] == '1' then if redis.call('set', KEYS[1], ARGV[1], 'NX', 'EX', tonumber(ARGV[3])) then return 2 end end; return 0";
const RELEASE_IF_OWNER_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";
const GET_DEL_LUA =
  "local v = redis.call('get', KEYS[1]); if v then redis.call('del', KEYS[1]) end; return v";
// Atomic token-fenced stop consume: only consume STOP_KEY when it targets THIS run's token (or legacy/wildcard '1'/'*').
export const TAKE_STOP_IF_MATCH_LUA =
  "local v = redis.call('get', KEYS[1]); if not v then return 0 end; if v == ARGV[1] or v == '*' or v == '1' or ARGV[1] == '' then redis.call('del', KEYS[1]); return 1 else return 0 end";

/** Comfortably above the heartbeat so a live run never flickers idle; short
 *  enough that a hard-crashed run (SIGKILL — no finally) unblocks its chat in
 *  under a minute. */
export const LIVE_RUN_TTL_SEC = 60;
/** Heartbeat cadence — refreshes the TTL and polls the stop flag. */
export const LIVE_RUN_HEARTBEAT_MS = 15_000;
/** Stop-request lifetime — outlives several heartbeats, dies fast enough that
 *  an unclaimed stale request can't linger for the next run (claims also
 *  clear it explicitly). */
const STOP_TTL_SEC = 120;

/** Local fast path: an active run in THIS process under either key form
 *  (chat-agent runs key `chat:${id}`, coding runs the bare id). */
export function isChatBusyLocally(chatId: string): boolean {
  return chatRunKeys(chatId).some((k) => isRunActive(k));
}

/**
 * ATOMIC cross-process claim of a chat's run slot (SET NX) — the data-
 * integrity half: two instances can never both start a run on one chat.
 * Callers reserve the LOCAL registry slot first (tryStartLiveRun — closes the
 * same-process TOCTOU synchronously), then claim here; losing either → busy.
 * A successful claim clears any stale stop-request left by a Stop that raced
 * the previous run's end — it must not cancel the run it never targeted.
 * FAILS OPEN on a Redis outage (see module doc).
 */
export async function claimChatLiveRun(chatId: string, opts?: { machineTriggered?: boolean; failClosed?: boolean }): Promise<boolean> {
  const token = liveValue(opts?.machineTriggered === true);
  if (isRedisUnavailable()) {
    if (opts?.failClosed) {
      rememberRefusedClaim(chatId);
      logger.warn(`chat-busy: claim refused (fail-closed) for ${chatId} (Redis unavailable) — parkable start parks and retries`);
      return false;
    }
    rememberClaim(chatId, token, true);
    logger.warn(`chat-busy: claim degraded to local-only for ${chatId} (Redis unavailable)`);
    return true;
  }
  try {
    const r = await redisClient.set(LIVE_KEY(chatId), token, { NX: true, EX: LIVE_RUN_TTL_SEC });
    if (r !== 'OK') return false;
    rememberClaim(chatId, token, false);
    refusedClaims.delete(chatId);
    await redisClient.del(STOP_KEY(chatId)).catch(() => {});
    return true;
  } catch (err: any) {
    if (opts?.failClosed) {
      rememberRefusedClaim(chatId);
      logger.warn(`chat-busy: claim refused (fail-closed) for ${chatId} (Redis error: ${err?.message ?? err}) — parkable start parks and retries`);
      return false;
    }
    rememberClaim(chatId, token, true);
    logger.warn(`chat-busy: claim degraded to local-only for ${chatId} (Redis unavailable): ${err?.message ?? err}`);
    return true;
  }
}

/** Extend the liveness key (owner-only; called on the run's heartbeat).
 *  Fenced by the per-claim state so a released claim never refreshes and an
 *  in-flight refresh is awaited before release deletes the key. While the
 *  owner's claim is active and unreleased, an absent key (LRU eviction, Redis
 *  restart/flush, or degraded local-only start) is atomically re-acquired with
 *  NX (`ARGV[2] = '1'`) — NEVER overwriting a successor's claim. Once released,
 *  heartbeats no-op immediately and never re-create the key. */
export async function refreshChatLiveRun(chatId: string, _machineTriggered = false): Promise<void> {
  const state = ownedClaims.get(chatId);
  if (!state || state.released || isRedisUnavailable()) return;
  if (state.inFlightRefresh) return state.inFlightRefresh;
  const run = (async () => {
    try {
      const key = LIVE_KEY(chatId);
      const allowCreate = !state.released;
      const wasDegraded = state.degradedLocalOnly;
      const evalFn = (redisClient as any).eval;
      if (typeof evalFn === 'function') {
        const res = Number(await evalFn.call(redisClient, REFRESH_IF_OWNER_LUA, {
          keys: [key],
          arguments: [state.token, allowCreate ? '1' : '0', String(LIVE_RUN_TTL_SEC)],
        }));
        if (res === 1 || res === 2) {
          if (wasDegraded) state.degradedLocalOnly = false;
          else if (res === 2) {
            logger.warn(`chat-busy: liveness key for ${chatId} was missing (evicted or Redis restarted) — re-acquired via NX by active owner`);
          }
        }
        return;
      }
      if (typeof (redisClient as any).get === 'function') {
        const cur = await redisClient.get(key);
        if (cur == null) {
          if (!allowCreate) return;
          const reacquired = await redisClient.set(key, state.token, { NX: true, EX: LIVE_RUN_TTL_SEC });
          if (reacquired === 'OK') {
            if (wasDegraded) state.degradedLocalOnly = false;
            else logger.warn(`chat-busy: liveness key for ${chatId} was missing (evicted or Redis restarted) — re-acquired via NX by active owner`);
          }
          return;
        }
        if (cur !== state.token) return;
      }
      await redisClient.set(key, state.token, { EX: LIVE_RUN_TTL_SEC });
      if (wasDegraded) state.degradedLocalOnly = false;
    } catch { /* best-effort — the TTL simply keeps its previous window */ }
  })();
  state.inFlightRefresh = run;
  try {
    await run;
  } finally {
    if (state.inFlightRefresh === run) state.inFlightRefresh = null;
  }
}

/**
 * True when the chat's ACTIVE run is MACHINE-triggered (the claim carries the
 * `:machine` marker) — the F1 preemption gate. FAIL-SAFE: absent key, a
 * user-triggered claim, a Redis hiccup, or a coding run (which never claims
 * this key — its busy truth is agent_runs) all answer false, so a user-typed
 * run or a coding run can NEVER be selected for preemption by a degraded read.
 */
export async function isChatRunMachineTriggered(chatId: string): Promise<boolean> {
  try {
    const v = await redisClient.get(LIVE_KEY(chatId));
    return typeof v === 'string' && v.endsWith(MACHINE_MARKER);
  } catch {
    return false;
  }
}

export interface MachineLockedRun {
  chatId: string;
  /** The CURRENT lock's claim time (epoch ms) — undefined for legacy values. */
  claimedAtMs?: number;
}

/**
 * Batched machine-lock read WITH each lock's own claim time (ticket 1b00fbc5) —
 * the attention-watchdog zombie sweep needs the CURRENT run's start so a fresh
 * machine run that begins after a long idle gap is never measured against the
 * PRIOR run's note/journal timestamp. ONE MGET, never per-chat. FAIL-SAFE like
 * isChatRunMachineTriggered: an absent key, a user-triggered claim, or a Redis
 * hiccup all keep a chat OUT of the result — a degraded read can never
 * nominate a chat (least of all a user's own run) for a stop.
 */
export async function getMachineLockedRuns(chatIds: string[]): Promise<Map<string, MachineLockedRun>> {
  const out = new Map<string, MachineLockedRun>();
  if (chatIds.length === 0) return out;
  try {
    const values = await redisClient.mGet(chatIds.map((id) => LIVE_KEY(id)));
    if (Array.isArray(values)) {
      values.forEach((v, i) => {
        if (typeof v === 'string' && v.endsWith(MACHINE_MARKER) && chatIds[i]) {
          out.set(chatIds[i], { chatId: chatIds[i], claimedAtMs: parseLiveRunClaimedAtMs(v) });
        }
      });
    }
  } catch { /* fail-safe — see doc */ }
  return out;
}

/**
 * Batched machine-lock read (attention-watchdog zombie-run stop, live incident
 * 2026-09-10): which of `chatIds` hold a live-run lock whose claim value
 * carries the machine marker. ONE MGET, never per-chat. FAIL-SAFE like
 * isChatRunMachineTriggered: an absent key, a user-triggered claim, or a Redis
 * hiccup all keep a chat OUT of the result — a degraded read can never
 * nominate a chat (least of all a user's own run) for a stop.
 */
export async function getMachineLockedChatIds(chatIds: string[]): Promise<Set<string>> {
  return new Set((await getMachineLockedRuns(chatIds)).keys());
}

/** Release the liveness key when the run ends (BEFORE the queue drain, so the
 *  drain's fresh start can re-claim it). Marks the claim released and awaits
 *  any in-flight refresh BEFORE deleting so a racing heartbeat can never
 *  resurrect the key after release. Fenced by the claim token when held. */
export async function releaseChatLiveRun(chatId: string): Promise<void> {
  const state = ownedClaims.get(chatId);
  if (state) {
    state.released = true;
    await state.inFlightRefresh?.catch(() => {});
    if (ownedClaims.get(chatId) === state) ownedClaims.delete(chatId);
  }
  const token = state?.token;
  if (isRedisUnavailable()) return;
  try {
    const key = LIVE_KEY(chatId);
    const evalFn = (redisClient as any).eval;
    if (token && typeof evalFn === 'function') {
      await evalFn.call(redisClient, RELEASE_IF_OWNER_LUA, { keys: [key], arguments: [token] });
      return;
    }
    if (token && typeof (redisClient as any).get === 'function') {
      const cur = await redisClient.get(key);
      if (cur != null && cur !== token) return;
    }
    await redisClient.del(key);
  } catch { /* best-effort — the key expires on its own within the TTL */ }
}

/** True when SOME process holds this chat's Redis liveness key. */
export async function hasRemoteChatRun(chatId: string): Promise<boolean> {
  if (isRedisUnavailable()) return false;
  try {
    const n = await redisClient.exists(LIVE_KEY(chatId));
    return Number(n) > 0;
  } catch {
    return false;
  }
}

/** Ask whichever process owns this chat's run to stop it (its heartbeat polls).
 *  Stamps the active LIVE_KEY token (or explicit `targetToken`, falling back to
 *  '1' when no live token exists for blue-green compatibility) into STOP_KEY so
 *  a delayed cross-box Stop for Turn 1 can never cancel Turn 2. Returns whether
 *  the flag actually landed. */
export async function requestChatRunStop(chatId: string, targetToken?: string): Promise<boolean> {
  if (isRedisUnavailable()) return false;
  try {
    let stopValue = typeof targetToken === 'string' && targetToken.length > 0 ? targetToken : '';
    if (!stopValue && typeof (redisClient as any).get === 'function') {
      const current = await redisClient.get(LIVE_KEY(chatId)).catch(() => null);
      if (typeof current === 'string' && current.length > 0) stopValue = current;
    }
    if (!stopValue) stopValue = '1';
    await redisClient.set(STOP_KEY(chatId), stopValue, { EX: STOP_TTL_SEC });
    return true;
  } catch {
    return false; // best-effort — the caller decides whether the miss matters
  }
}

/**
 * Withdraw an unclaimed stop request (F1 preemption): when the machine run a
 * preemption targeted ends between the marker read and the stop write, the
 * flag would otherwise linger and could cancel the NEXT run — which may be the
 * user's own. Best-effort like everything here (a claim also clears it).
 */
export async function clearChatRunStopRequest(chatId: string): Promise<void> {
  if (isRedisUnavailable()) return;
  try {
    await redisClient.del(STOP_KEY(chatId));
  } catch { /* best-effort — claimChatLiveRun clears stale requests too */ }
}

/** Owner-side stop poll: true once per matching request (atomic compare-and-del
 *  when `expectedToken` is given so a delayed stop for Turn 1 never kills Turn 2). */
export async function takeChatRunStopRequest(chatId: string, expectedToken?: string): Promise<boolean> {
  if (isRedisUnavailable()) return false;
  try {
    const key = STOP_KEY(chatId);
    const token = typeof expectedToken === 'string' && expectedToken.length > 0 ? expectedToken : '';
    const evalFn = (redisClient as any).eval;
    if (token) {
      if (typeof evalFn === 'function') {
        const matched = await evalFn.call(redisClient, TAKE_STOP_IF_MATCH_LUA, {
          keys: [key],
          arguments: [token],
        });
        return Number(matched) === 1;
      }
      const v = await redisClient.get(key);
      if (v == null) return false;
      if (v !== token && v !== '*' && v !== '1') return false;
      await redisClient.del(key).catch(() => {});
      return true;
    }
    const getDelFn = (redisClient as any).getDel;
    if (typeof getDelFn === 'function') {
      const v = await getDelFn.call(redisClient, key);
      return v != null;
    }
    if (typeof evalFn === 'function') {
      const v = await evalFn.call(redisClient, GET_DEL_LUA, { keys: [key], arguments: [] });
      return v != null;
    }
    const v = await redisClient.get(key);
    if (v == null) return false;
    await redisClient.del(key).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

/**
 * The durable-leg predicate: which agent_runs rows prove a LIVE coding run.
 *
 * A bare `status IN ('queued','running')` read reported busy for a lane whose
 * only 'running' row was an orphan — its executor gone, its lease lapsed, a
 * successor queued behind it that nothing could claim. A row proves liveness
 * only while (a) it is 'running' with a lease in the future (a live executor
 * re-stamps it every 2.5 min, so a lapsed lease cannot belong to one), or (b)
 * it is 'queued' and its not-before gate has passed (it is genuinely
 * claimable). A 'running' row with a past lease is wedged, not busy — the
 * reaper's head-of-line rule (coding/run-reaper.ts) ends it.
 */
function liveAgentRunWhere(now: Date = new Date()) {
  return {
    OR: [
      { status: 'running', leaseExpiresAt: { gt: now } },
      { status: 'queued', OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: now } }] },
    ],
  };
}

/** Durable coding-run check (worker tier): a live agent_runs row (see liveAgentRunWhere). */
async function hasActiveAgentRun(chatId: string): Promise<boolean> {
  try {
    const row = await (prisma as any).agentRun.findFirst({
      where: { sessionId: chatId, ...liveAgentRunWhere() },
      select: { id: true },
    });
    return !!row;
  } catch {
    return false;
  }
}

/**
 * THE one busy check: local registry → Redis liveness key → durable
 * agent_runs. Every "is this chat busy?" surface goes through here (or the
 * batched getBusyChatIds below) — never through the local registry alone.
 */
export async function isChatBusy(chatId: string): Promise<boolean> {
  if (isChatBusyLocally(chatId)) return true;
  if (await hasRemoteChatRun(chatId)) return true;
  return hasActiveAgentRun(chatId);
}

/**
 * STRICT busy check for recovery sweepers (ticket 68bc5aec): the SAME three
 * layers as isChatBusy, but Redis/DB errors PROPAGATE instead of degrading to
 * "not busy" — the caller (the plain-chat orphan sweeper) fails CLOSED and
 * aborts its whole pass rather than re-firing or draining into a chat whose
 * live run a cache hiccup hid (mirror of coding/session-run-lock.ts
 * isSessionRunLockedStrict). The fail-open isChatBusy above stays for its
 * interactive call sites, where a hiccup degrades to a harmless honest close.
 */
export async function isChatBusyStrict(chatId: string): Promise<boolean> {
  if (isChatBusyLocally(chatId)) return true;
  const n = await redisClient.exists(LIVE_KEY(chatId));
  if (Number(n) > 0) return true;
  const row = await (prisma as any).agentRun.findFirst({
    where: { sessionId: chatId, ...liveAgentRunWhere() },
    select: { id: true },
  });
  return !!row;
}

/**
 * Batched busy check for list surfaces (fleet overview, chat lists): local
 * checks are in-memory, then ONE Redis MGET for every remaining chat and ONE
 * agent_runs query for whatever is still unresolved — never a serial
 * per-chat await chain.
 */
export async function getBusyChatIds(chatIds: string[]): Promise<Set<string>> {
  const busy = new Set<string>();
  const remaining: string[] = [];
  for (const id of chatIds) {
    if (isChatBusyLocally(id)) busy.add(id);
    else remaining.push(id);
  }
  if (remaining.length === 0) return busy;

  try {
    const values = await redisClient.mGet(remaining.map((id) => LIVE_KEY(id)));
    if (Array.isArray(values)) {
      values.forEach((v, i) => {
        if (typeof v === 'string' && v && remaining[i]) busy.add(remaining[i]);
      });
    }
  } catch { /* best-effort — fall through to the durable check */ }

  const unresolved = remaining.filter((id) => !busy.has(id));
  if (unresolved.length > 0) {
    try {
      const rows: Array<{ sessionId: string }> = await (prisma as any).agentRun.findMany({
        where: { sessionId: { in: unresolved }, ...liveAgentRunWhere() },
        select: { sessionId: true },
      });
      for (const r of rows) busy.add(r.sessionId);
    } catch { /* best-effort — degrade to what the cheaper layers found */ }
  }
  return busy;
}
