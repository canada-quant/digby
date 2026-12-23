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

import prisma from '../../../config/database';
import redisClient from '../../../config/redis';
import logger from '../../../utils/logger';
import { isRunActive, chatRunKeys } from '../coding/live-runs';

const LIVE_KEY = (chatId: string) => `cm:liverun:${chatId}`;
const STOP_KEY = (chatId: string) => `cm:liverun:stop:${chatId}`;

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
const liveValue = (machineTriggered: boolean) => `${process.pid}:${Date.now()}${machineTriggered ? MACHINE_MARKER : ''}`;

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

/** This process's claimed lock values (bounded), so a heartbeat refresh reuses
 *  the ORIGINAL claim value — preserving the claim's own start time (ticket
 *  1b00fbc5) instead of re-stamping it on every refresh. */
const OWNED_VALUES_MAX = 4096;
const ownedLiveValues = new Map<string, string>();
function rememberOwnedValue(chatId: string, value: string): void {
  if (ownedLiveValues.has(chatId)) ownedLiveValues.delete(chatId);
  ownedLiveValues.set(chatId, value);
  while (ownedLiveValues.size > OWNED_VALUES_MAX) {
    const oldest = ownedLiveValues.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    ownedLiveValues.delete(oldest);
  }
}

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
export async function claimChatLiveRun(chatId: string, opts?: { machineTriggered?: boolean }): Promise<boolean> {
  try {
    const token = liveValue(opts?.machineTriggered === true);
    const r = await redisClient.set(LIVE_KEY(chatId), token, { NX: true, EX: LIVE_RUN_TTL_SEC });
    if (r !== 'OK') return false;
    rememberOwnedValue(chatId, token);
    await redisClient.del(STOP_KEY(chatId)).catch(() => {});
    return true;
  } catch (err: any) {
    logger.warn(`chat-busy: claim degraded to local-only for ${chatId} (Redis unavailable): ${err?.message ?? err}`);
    return true;
  }
}

/** Extend the liveness key (owner-only; called on the run's heartbeat).
 *  `machineTriggered` must match the claim's — the refresh rewrites the value. */
export async function refreshChatLiveRun(chatId: string, machineTriggered = false): Promise<void> {
  try {
    // Reuse THIS process's original claim value when it holds one — the value
    // embeds the claim's own start time (ticket 1b00fbc5), which a refresh must
    // keep so the attention-watchdog's silence clock stays anchored on the
    // run's start, not on its latest heartbeat.
    const token = ownedLiveValues.get(chatId);
    await redisClient.set(LIVE_KEY(chatId), token ?? liveValue(machineTriggered), { EX: LIVE_RUN_TTL_SEC });
  } catch { /* best-effort — the TTL simply keeps its previous window */ }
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
 *  drain's fresh start can re-claim it). */
export async function releaseChatLiveRun(chatId: string): Promise<void> {
  ownedLiveValues.delete(chatId);
  try {
    await redisClient.del(LIVE_KEY(chatId));
  } catch { /* best-effort — the key expires on its own within the TTL */ }
}

/** True when SOME process holds this chat's Redis liveness key. */
export async function hasRemoteChatRun(chatId: string): Promise<boolean> {
  try {
    const n = await redisClient.exists(LIVE_KEY(chatId));
    return Number(n) > 0;
  } catch {
    return false;
  }
}

/** Ask whichever process owns this chat's run to stop it (its heartbeat polls).
 *  Returns whether the flag actually landed: callers that arm follow-up state
 *  on the stop being requested (the attention-watchdog's zombie-stop dedupe)
 *  must release that state on a false — otherwise a Redis blip would burn the
 *  one stop the dedupe window allows on a flag that never existed. */
export async function requestChatRunStop(chatId: string): Promise<boolean> {
  try {
    await redisClient.set(STOP_KEY(chatId), '1', { EX: STOP_TTL_SEC });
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
  try {
    await redisClient.del(STOP_KEY(chatId));
  } catch { /* best-effort — claimChatLiveRun clears stale requests too */ }
}

/** Owner-side stop poll: true once per request (GET then DEL). */
export async function takeChatRunStopRequest(chatId: string): Promise<boolean> {
  try {
    const v = await redisClient.get(STOP_KEY(chatId));
    if (v == null) return false;
    await redisClient.del(STOP_KEY(chatId)).catch(() => {});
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
