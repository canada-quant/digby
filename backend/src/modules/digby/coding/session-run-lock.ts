/**
 * Digby Code — CROSS-INSTANCE session run lock (blue-green safe).
 *
 * live-runs.ts is process-local: instance A's active run is invisible to instance
 * B, so B's HTTP /run or schedule sweeper could start a SECOND agent on the same
 * git worktree. This Redis lock is the cross-instance mutex: exactly one instance
 * anywhere holds a session's run at a time.
 *
 * It doubles as a LIVENESS signal for safe orphan-recovery: a session row left
 * status='running' by a crashed/redeployed instance has NO lock (it expired or the
 * holder died), so any instance can safely reset it to 'ready'. A genuinely-live
 * cross-instance run still holds the lock, so we must NOT false-orphan it.
 *
 * The holder REFRESHES the lock periodically (executeRun), so a long or ask_user-
 * blocked run keeps it; a crash lets it expire after LOCK_TTL_SEC.
 */

import * as os from 'os';
import redisClient from '../../../config/redis';

/**
 * Lazy logger (audit #8): utils/logger transitively loads config/env, and this
 * module is imported by leaf-ish modules (question/approval registries) whose
 * tests mock only redis — a top-level logger import would process.exit their
 * keyless jest workers at env validation. Awaited so callers observe the warn
 * deterministically; a logging failure never breaks the lock.
 */
async function warnLock(message: string): Promise<void> {
  try {
    const m = await import('../../../utils/logger');
    m.default.warn(message);
  } catch { /* logging must never break the lock */ }
}

const KEY = (sessionId: string) => `coding:session:run:${sessionId}`;
// Comfortably longer than the refresh interval (see executeRun, ~2.5 min) but
// short enough that a HARD crash (SIGKILL on deploy — no finally) only locks the
// session out briefly before the lock auto-expires and the run is recoverable.
export const LOCK_TTL_SEC = 6 * 60;

/**
 * Fencing owner token (audit #8): worker identity + the run it executes. The
 * worker segment mirrors worker.ts's `worker-<hostname>-<pid>`; the runId ties
 * the lock to ONE claimed row, so a zombie attempt of the same session (stale
 * lease, re-claimed elsewhere) can no longer refresh/release the new owner's
 * lock out from under it.
 */
export function runLockOwnerToken(runId: string): string {
  return `worker-${os.hostname()}-${process.pid}:${runId}`;
}

/** Legacy per-process token — callers that pass no ownerToken keep the old value. */
const defaultOwnerToken = () => String(process.pid);

/** Acquire the run lock for a session. Returns false if another instance holds it.
 *  The stored VALUE is the owner token — refresh/release are fenced against it. */
export async function acquireSessionRunLock(sessionId: string, ownerToken?: string): Promise<boolean> {
  const r = await redisClient.set(KEY(sessionId), ownerToken ?? defaultOwnerToken(), { NX: true, EX: LOCK_TTL_SEC }).catch(() => null);
  return r === 'OK';
}

const REFRESH_LOCK_LUA =
  "local cur = redis.call('GET', KEYS[1]); if not cur then redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[2])); return {'reacquired'} end; if cur == ARGV[1] then redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2])); return {'refreshed'} end; return {'mismatch', cur}";

const RELEASE_LOCK_LUA =
  "local cur = redis.call('GET', KEYS[1]); if not cur then return {'missing'} end; if cur == ARGV[1] then redis.call('DEL', KEYS[1]); return {'released'} end; return {'mismatch', cur}";

const TAKE_CANCEL_LUA =
  "local v = redis.call('GET', KEYS[1]); if not v then return nil end; if (not ARGV[1]) or ARGV[1] == '' or v == ARGV[1] or v == '1' or v == '*' then redis.call('DEL', KEYS[1]); return v end; return nil";

/** Extract `<runId>` from a fenced owner token (`worker-<host>-<pid>:<runId>`), or null for legacy pid-only tokens. */
function extractRunIdFromOwnerToken(ownerToken: string | undefined): string | null {
  if (typeof ownerToken !== 'string') return null;
  const idx = ownerToken.lastIndexOf(':');
  if (idx < 0) return null;
  const rid = ownerToken.slice(idx + 1).trim();
  return rid.length > 0 ? rid : null;
}

/**
 * Extend the lock — HOLDER-ONLY (audit #8 + Wave 9B atomic Lua):
 * Uses an atomic Lua compare-and-expire / compare-and-reacquire script on real
 * Redis so there is zero TOCTOU window between GET and SET/EXPIRE (falling back
 * to the plain-command sequence only on minimal mocks lacking `eval`).
 */
export async function refreshSessionRunLock(sessionId: string, ownerToken?: string): Promise<void> {
  const token = ownerToken ?? defaultOwnerToken();
  const key = KEY(sessionId);
  const evalFn = (redisClient as any).eval;
  if (typeof evalFn === 'function') {
    const res = await evalFn.call(redisClient, REFRESH_LOCK_LUA, {
      keys: [key],
      arguments: [token, String(LOCK_TTL_SEC)],
    }).catch(() => undefined);
    if (!Array.isArray(res)) return;
    const outcome = res[0];
    if (outcome === 'refreshed') return;
    if (outcome === 'reacquired') {
      await warnLock(`session-run-lock: lock for session ${sessionId} was MISSING (evicted or Redis restarted) — re-acquired by its live owner ${token}`);
      void import('../platform/loop-metrics.service')
        .then((m) => m.recordLoopMetric({ kind: m.LOOP_METRIC_KINDS.RUN_LOCK_REACQUIRED, sessionId, meta: { owner: token.slice(0, 60) } }))
        .catch(() => {});
      return;
    }
    if (outcome === 'mismatch') {
      await warnLock(`session-run-lock: refresh refused for session ${sessionId} — held by another owner (${String(res[1] ?? '')}); caller ${token} no-ops`);
    }
    return;
  }
  const holder = await redisClient.get(key).catch(() => undefined);
  if (holder === undefined) return;
  if (holder === null) {
    const r = await redisClient.set(key, token, { NX: true, EX: LOCK_TTL_SEC }).catch(() => null);
    if (r === 'OK') {
      await warnLock(`session-run-lock: lock for session ${sessionId} was MISSING (evicted or Redis restarted) — re-acquired by its live owner ${token}`);
      void import('../platform/loop-metrics.service')
        .then((m) => m.recordLoopMetric({ kind: m.LOOP_METRIC_KINDS.RUN_LOCK_REACQUIRED, sessionId, meta: { owner: token.slice(0, 60) } }))
        .catch(() => {});
      return;
    }
    await warnLock(`session-run-lock: refresh refused for session ${sessionId} — lock not held and re-acquire lost the race; caller ${token} no-ops`);
    return;
  }
  if (holder !== token) {
    await warnLock(`session-run-lock: refresh refused for session ${sessionId} — held by another owner (${holder}); caller ${token} no-ops`);
    return;
  }
  await redisClient.set(key, token, { EX: LOCK_TTL_SEC }).catch(() => {});
}

/**
 * Release the lock when the run ends — HOLDER-ONLY (audit #8 + Wave 9B atomic Lua):
 * Atomically checks owner token and DELs in one Lua script so a stale worker can
 * never delete a new owner's lock between GET and DEL (mock-safe fallback when
 * Redis lacks `eval`). Also clears matching run-scoped and legacy session cancel
 * keys when the owner releases the lock so a newly started Run 2 is never killed
 * by an unconsumed Run 1 cancel key.
 */
export async function releaseSessionRunLock(sessionId: string, ownerToken?: string): Promise<void> {
  const token = ownerToken ?? defaultOwnerToken();
  const key = KEY(sessionId);
  const evalFn = (redisClient as any).eval;
  let released = false;
  if (typeof evalFn === 'function') {
    const res = await evalFn.call(redisClient, RELEASE_LOCK_LUA, {
      keys: [key],
      arguments: [token],
    }).catch(() => undefined);
    if (!Array.isArray(res)) return;
    if (res[0] === 'mismatch') {
      await warnLock(`session-run-lock: release refused for session ${sessionId} — held by another owner (${String(res[1] ?? '')}); caller ${token} no-ops`);
      return;
    }
    released = res[0] === 'released';
  } else {
    const holder = await redisClient.get(key).catch(() => undefined);
    if (holder === undefined || holder === null) return;
    if (holder !== token) {
      await warnLock(`session-run-lock: release refused for session ${sessionId} — held by another owner (${holder}); caller ${token} no-ops`);
      return;
    }
    await redisClient.del(key).catch(() => {});
    released = true;
  }
  if (released) {
    const rid = extractRunIdFromOwnerToken(ownerToken);
    if (rid) {
      await clearRunCancel(sessionId, rid);
    } else {
      await takeCancelKey(CANCEL_KEY(sessionId), '1').catch(() => {});
    }
  }
}

/** True if SOME instance currently holds this session's run lock (liveness check). */
export async function isSessionRunLocked(sessionId: string): Promise<boolean> {
  const n = await redisClient.exists(KEY(sessionId)).catch(() => 0);
  return Number(n) > 0;
}

/**
 * STRICT liveness check for the orphan sweep (Phase-3 review H1): Redis errors
 * PROPAGATE instead of catching to 0, so a Redis hiccup can't make an
 * actively-executing session look unlocked (the sweep fails CLOSED — it aborts
 * the whole pass rather than flipping live sessions to 'ready'). The fail-open
 * isSessionRunLocked above stays for its other call sites (SSE attach /
 * stopRun), where a hiccup degrades to a harmless honest close.
 */
export async function isSessionRunLockedStrict(sessionId: string): Promise<boolean> {
  const n = await redisClient.exists(KEY(sessionId));
  return Number(n) > 0;
}

/* ====================================================================
 * Phase 2 (worker tier) — CROSS-PROCESS cancel + steer channels.
 * The run executor lives in a WORKER process, so the web process can no
 * longer flip an in-memory flag / push into an in-memory queue: cancel and
 * steer ride Redis instead. Best-effort like the lock above (Redis hiccup
 * degrades to "cancel/steer missed this beat", never a thrown 500).
 * ==================================================================== */

import { ChatImage, MAX_IMAGES, MAX_TOTAL_BYTES } from './chat-images';
import { SessionFilePayload, MAX_FILES } from './chat-files';
import { CANCEL_ACTOR_KEY, CANCEL_ACTOR_TTL_SEC, hookAlarmCauseAwareDisabled } from '../platform/alarm-cause';

const CANCEL_KEY = (sessionId: string) => `coding:session:cancel:${sessionId}`;
const RUN_CANCEL_KEY = (runId: string) => `coding:run:cancel:${runId}`;
const STEER_KEY = (sessionId: string) => `coding:session:steer:${sessionId}`;
/** Matches the in-memory steer bound in live-runs.ts. */
const STEER_CAP = 20;

/**
 * Ask the worker to cancel this session's active run (worker polls the key).
 *
 * Wave 9B Class 2.2 + rolling-deploy cross-version compatibility:
 * when `runId` is known, write BOTH:
 *   - `coding:run:cancel:<runId>` = `'1'` (new workers consume run-scoped directly), AND
 *   - `coding:session:cancel:<sessionId>` = `runId` (old pre-PR workers poll only
 *     the session key and cancel on any non-null value, while new workers compare
 *     the stored runId so a stale Stop for Run 1 can NEVER kill Run 2).
 * Callers without a runId write legacy `'1'` to the session key.
 */
export async function requestRunCancel(
  sessionId: string,
  optsOrRunId?: { runId?: string | null; actorChatId?: string | null } | string,
): Promise<void> {
  const opts = typeof optsOrRunId === 'string' ? { runId: optsOrRunId } : optsOrRunId;
  const runId = typeof opts?.runId === 'string' ? opts.runId.trim() : '';
  const actor = typeof opts?.actorChatId === 'string' ? opts.actorChatId.trim() : '';
  if (runId) {
    await Promise.all([
      redisClient.set(RUN_CANCEL_KEY(runId), '1', { EX: 600 }).catch(() => {}),
      redisClient.set(CANCEL_KEY(sessionId), runId, { EX: 600 }).catch(() => {}),
    ]);
  } else {
    await redisClient.set(CANCEL_KEY(sessionId), '1', { EX: 600 }).catch(() => {});
  }
  if (runId && actor && !hookAlarmCauseAwareDisabled()) {
    await redisClient.set(CANCEL_ACTOR_KEY(runId), actor, { EX: CANCEL_ACTOR_TTL_SEC }).catch(() => {});
  }
}

/** The chat that requested this run's cancel (stop_run), or null (owner Stop button / none / Redis hiccup / switch off). Never throws. */
export async function readRunCancelActor(runId: string): Promise<string | null> {
  if (!runId || hookAlarmCauseAwareDisabled()) return null;
  const v = await redisClient.get(CANCEL_ACTOR_KEY(runId)).catch(() => null);
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

async function takeCancelKey(key: string, expectedRunId?: string): Promise<boolean> {
  const expected = expectedRunId ?? '';
  const evalFn = (redisClient as any).eval;
  if (typeof evalFn === 'function') {
    const v = await evalFn.call(redisClient, TAKE_CANCEL_LUA, { keys: [key], arguments: [expected] }).catch(() => null);
    return v != null;
  }
  const v = await redisClient.get(key).catch(() => null);
  if (v == null) return false;
  if (expected && v !== expected && v !== '1' && v !== '*') return false;
  await redisClient.del(key).catch(() => {});
  return true;
}

/**
 * Worker-side cancel poll: true if a cancel was requested since the last poll.
 * Checks run-scoped `coding:run:cancel:<runId>` first when `runId` is given
 * (and clears any matching session-scoped shadow key so it cannot linger),
 * then falls back to `coding:session:cancel:<sessionId>` matching `runId` or
 * legacy `'1'`/`'*'` markers (so a stale Run 1 cancel never aborts Run 2).
 */
export async function takeRunCancelRequest(sessionId: string, runId?: string | null): Promise<boolean> {
  const rid = typeof runId === 'string' ? runId.trim() : '';
  if (rid) {
    if (await takeCancelKey(RUN_CANCEL_KEY(rid))) {
      await takeCancelKey(CANCEL_KEY(sessionId), rid).catch(() => {});
      return true;
    }
    return takeCancelKey(CANCEL_KEY(sessionId), rid);
  }
  return takeCancelKey(CANCEL_KEY(sessionId));
}

/**
 * Clear any unconsumed cancel keys once a run finalizes so stale stop requests
 * cannot linger in Redis and abort a subsequent run (including on older workers).
 * When `runId` is given, deletes `coding:run:cancel:<runId>` AND atomically
 * clears `coding:session:cancel:<sessionId>` if it holds `runId` or legacy `'1'`/`'*'`
 * (never clobbering a newer run's cancel key).
 */
export async function clearRunCancel(sessionId: string, runId?: string | null): Promise<void> {
  const rid = typeof runId === 'string' ? runId.trim() : '';
  if (rid) {
    await Promise.all([
      redisClient.del(RUN_CANCEL_KEY(rid)).catch(() => {}),
      takeCancelKey(CANCEL_KEY(sessionId), rid).catch(() => {}),
    ]);
    return;
  }
  await redisClient.del(CANCEL_KEY(sessionId)).catch(() => {});
}

export type SteerOrigin = 'user' | 'schedule' | 'hook' | 'agent' | 'webhook';

/** Exact per-entry steer mailbox payload (preserved across drain/restore). */
export interface SteerMailboxEntry {
  text: string;
  images?: ChatImage[];
  files?: SessionFilePayload[];
  messageIds?: string[];
  origin?: SteerOrigin;
  sourceChatId?: string;
  harnessAppended?: string;
}

/** Queue a steer message for the session's active run (newest 20 kept). */
export async function pushSteerMessage(sessionId: string, payload: SteerMailboxEntry): Promise<void> {
  const key = STEER_KEY(sessionId);
  await redisClient.rPush(key, JSON.stringify(payload)).catch(() => {});
  await redisClient.lTrim(key, -STEER_CAP, -1).catch(() => {});
}

/**
 * Restore drained steer entries to the HEAD of the mailbox in exact original
 * FIFO order (LPUSH in reverse order) so restoring on SessionBusyError neither
 * reorders older steers behind newly-arrived ones nor merges/launders mixed
 * sender origins (Wave 9B Class 2.3).
 */
export async function restoreSteerEntries(
  sessionId: string,
  entries: ReadonlyArray<SteerMailboxEntry>,
): Promise<void> {
  if (!entries.length) return;
  const key = STEER_KEY(sessionId);
  const lPushFn = (redisClient as any).lPush;
  if (typeof lPushFn === 'function') {
    for (let i = entries.length - 1; i >= 0; i--) {
      await lPushFn.call(redisClient, key, JSON.stringify(entries[i])).catch(() => {});
    }
    await redisClient.lTrim(key, -STEER_CAP, -1).catch(() => {});
    return;
  }
  for (const entry of entries) {
    await redisClient.rPush(key, JSON.stringify(entry)).catch(() => {});
  }
  await redisClient.lTrim(key, -STEER_CAP, -1).catch(() => {});
}

function steerImageDecodedBytes(img: ChatImage): number {
  const b64 = typeof img?.data === 'string' ? img.data : '';
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
}

/**
 * Worker-side steer drain (called once per top-level step, wired as the run's
 * injectSystem). Bounded LPOP loop (≤ STEER_CAP) with merge semantics: texts
 * join '\n\n'; images concatenate, capped at MAX_IMAGES AND MAX_TOTAL_BYTES
 * decoded with drop notes appended; files concatenate capped at MAX_FILES.
 * Also returns `rawEntries` (the exact unmerged per-entry payloads in FIFO
 * order) so stranded-steer restore preserves per-entry origins and ordering.
 */
export async function drainSteerMessages(sessionId: string): Promise<{
  text: string;
  images: ChatImage[];
  files: SessionFilePayload[];
  messageIds: string[];
  entries: Array<{ text: string; origin?: SteerOrigin; sourceChatId?: string }>;
  rawEntries: SteerMailboxEntry[];
} | null> {
  const key = STEER_KEY(sessionId);
  const batch: Array<{ text?: string; images?: ChatImage[]; files?: SessionFilePayload[]; messageIds?: string[]; origin?: SteerOrigin; sourceChatId?: string; harnessAppended?: string }> = [];
  for (let i = 0; i < STEER_CAP; i++) {
    const raw = await redisClient.lPop(key).catch(() => null);
    if (raw == null) break;
    try {
      batch.push(JSON.parse(raw));
    } catch {
      // skip a malformed entry rather than poisoning the whole drain
    }
  }
  if (!batch.length) return null;
  const rawEntries: SteerMailboxEntry[] = batch.map((b) => ({
    text: typeof b.text === 'string' ? b.text : '',
    ...(Array.isArray(b.images) && b.images.length ? { images: b.images } : {}),
    ...(Array.isArray(b.files) && b.files.length ? { files: b.files } : {}),
    ...(Array.isArray(b.messageIds) && b.messageIds.length ? { messageIds: b.messageIds } : {}),
    ...(isSteerOrigin(b.origin) ? { origin: b.origin } : {}),
    ...(typeof b.sourceChatId === 'string' && b.sourceChatId ? { sourceChatId: b.sourceChatId } : {}),
    ...(typeof b.harnessAppended === 'string' && b.harnessAppended ? { harnessAppended: b.harnessAppended } : {}),
  }));
  const images = batch.flatMap(b => b.images ?? []);
  const files = batch.flatMap(b => b.files ?? []);
  const messageIds = batch.flatMap(b => Array.isArray(b.messageIds) ? b.messageIds : []);
  let text = batch.map(b => b.text ?? '').filter(Boolean).join('\n\n');
  const entries: Array<{ text: string; origin?: SteerOrigin; sourceChatId?: string }> = batch
    .filter(b => typeof b.text === 'string' && b.text)
    .map(b => ({
      text: b.text as string,
      ...(isSteerOrigin(b.origin) ? { origin: b.origin } : {}),
      ...(typeof b.sourceChatId === 'string' && b.sourceChatId ? { sourceChatId: b.sourceChatId } : {}),
    }));
  const capNotes: string[] = [];
  if (images.length > MAX_IMAGES) {
    const dropped = images.length - MAX_IMAGES;
    images.splice(MAX_IMAGES);
    capNotes.push(`[${dropped} attached image(s) dropped — a steer carries at most ${MAX_IMAGES}]`);
    text = `${text}${text ? '\n\n' : ''}[${dropped} attached image(s) dropped — a steer carries at most ${MAX_IMAGES}]`;
  }
  // Wave 9B Class 3.1: enforce MAX_TOTAL_BYTES decoded across merged steer
  // images too (individually valid steers can exceed 12 MB combined).
  let totalImageBytes = 0;
  let keptByBytes = 0;
  for (let i = 0; i < images.length; i++) {
    const b = steerImageDecodedBytes(images[i]);
    if (totalImageBytes + b > MAX_TOTAL_BYTES) break;
    totalImageBytes += b;
    keptByBytes = i + 1;
  }
  if (keptByBytes < images.length) {
    const dropped = images.length - keptByBytes;
    images.splice(keptByBytes);
    const maxMb = Math.round(MAX_TOTAL_BYTES / (1024 * 1024));
    const byteNote = `[${dropped} attached image(s) dropped — combined steer images exceed ${maxMb} MB decoded]`;
    capNotes.push(byteNote);
    text = `${text}${text ? '\n\n' : ''}${byteNote}`;
  }
  if (files.length > MAX_FILES) {
    const dropped = files.length - MAX_FILES;
    files.splice(MAX_FILES);
    capNotes.push(`[${dropped} attached file(s) dropped — a steer carries at most ${MAX_FILES}]`);
    text = `${text}${text ? '\n\n' : ''}[${dropped} attached file(s) dropped — a steer carries at most ${MAX_FILES}]`;
  }
  if (capNotes.length) {
    const note = capNotes.join('\n\n');
    if (entries.length) entries[entries.length - 1] = { ...entries[entries.length - 1], text: `${entries[entries.length - 1].text}\n\n${note}` };
    else entries.push({ text: note });
  }
  return { text, images, files, messageIds, entries, rawEntries };
}

const STEER_ORIGINS: ReadonlySet<string> = new Set(['user', 'schedule', 'hook', 'agent', 'webhook']);
function isSteerOrigin(v: unknown): v is SteerOrigin {
  return typeof v === 'string' && STEER_ORIGINS.has(v);
}

/* ====================================================================
 * Phase 2 LEG 2c — approval/question RESOLUTION transport (web → worker).
 *
 * The awaiting approval/question lives in the WORKER process (agent.ts →
 * awaitApproval/awaitAnswer), but the resolve endpoints run on the WEB
 * process — an in-memory registry there would never see the worker's
 * pendings. Two Redis pieces bridge the gap, mirroring the cancel/steer
 * channels above:
 *
 *   1. PENDING-PRESENCE keys — the worker SETs one when it starts awaiting
 *      and DELs it when the wait ends (resolve OR timeout). The web endpoint
 *      GETs it to learn the OWNING session (preserving the old registry
 *      ownership check + the unknown-id → success:false shape) — it never
 *      resolves anything itself.
 *   2. A per-session RESOLUTION MAILBOX (one list per session, like steer) —
 *      the web endpoint RPUSHes {kind, id, decision|answer}; the worker's
 *      2-s poll drains it and applies each entry to its process-local
 *      registry (unknown/expired ids are no-ops — a late click after the
 *      auto-deny does nothing, exactly as before).
 *
 * Best-effort like everything in this module: a Redis hiccup degrades to
 * "resolution missed this beat" (the client can retry), never a thrown 500.
 * ==================================================================== */

const APPROVAL_PENDING_KEY = (approvalId: string) => `coding:approval:pending:${approvalId}`;
const QUESTION_PENDING_KEY = (questionId: string) => `coding:question:pending:${questionId}`;
const RESOLVE_KEY = (sessionId: string) => `coding:session:resolve:${sessionId}`;
/** Bounded LPOP loop for the drain (same discipline as the steer drain). */
const RESOLVE_CAP = 20;
// Pending-key TTLs sit just ABOVE the registry timeouts (14-min auto-deny /
// 60-min question + 2-min answer grace) so a key never disappears while the
// worker still awaits.
const APPROVAL_PENDING_TTL_SEC = 900;
const QUESTION_PENDING_TTL_SEC = 3960;
/** Mailbox TTL — refreshed on every push; covers a dead-session list. */
const RESOLVE_TTL_SEC = 3600;

/**
 * Fleet supervisor (§3): a run parking on human input is the fleet's
 * 'attention_needed' signal. Emitted HERE, where the pending-presence keys are
 * SET, so every await path (approval or question) notifies exactly once.
 * Dynamic import + swallow: attention emission must never affect the wait.
 */
async function emitAttentionNeeded(sessionId: string, summary: string): Promise<void> {
  try {
    const mod: any = await import('../platform/hooks.service').catch(() => null);
    const clean = String(summary).replace(/\s+/g, ' ').trim().slice(0, 300);
    await mod?.emitHookEventSafe?.(sessionId, 'attention_needed', `Run needs input: ${clean}`);
  } catch {
    /* no-op — attention emission is best-effort */
  }
}

/** Mark an approval as awaiting (worker-side, on awaitApproval). */
export async function publishApprovalPending(approvalId: string, sessionId: string, attentionSummary?: string): Promise<void> {
  await redisClient.set(APPROVAL_PENDING_KEY(approvalId), sessionId, { EX: APPROVAL_PENDING_TTL_SEC }).catch(() => {});
  await emitAttentionNeeded(sessionId, attentionSummary ?? `approval ${approvalId}`);
}

/** The session a pending approval belongs to (web-side ownership check), or null. */
export async function getApprovalPendingSession(approvalId: string): Promise<string | null> {
  return redisClient.get(APPROVAL_PENDING_KEY(approvalId)).catch(() => null);
}

/** Clear the pending marker (worker-side, on resolve AND on timeout). */
export async function unpublishApprovalPending(approvalId: string): Promise<void> {
  await redisClient.del(APPROVAL_PENDING_KEY(approvalId)).catch(() => {});
}

/** Mark a question as awaiting (worker-side, on awaitAnswer). */
export async function publishQuestionPending(questionId: string, sessionId: string, attentionSummary?: string): Promise<void> {
  await redisClient.set(QUESTION_PENDING_KEY(questionId), sessionId, { EX: QUESTION_PENDING_TTL_SEC }).catch(() => {});
  await emitAttentionNeeded(sessionId, attentionSummary ?? `question ${questionId}`);
}

/**
 * Extend a question's pending presence into its answer-grace window (worker-side,
 * at the soft deadline). Value + ownership are unchanged — only the TTL moves so
 * the web resolve endpoint keeps finding the session while grace lasts. No
 * attention re-emit: the grace window is invisible to clients.
 */
export async function refreshQuestionPending(questionId: string, ttlSec: number): Promise<void> {
  await (redisClient as any).expire(QUESTION_PENDING_KEY(questionId), Math.max(1, Math.floor(ttlSec))).catch(() => {});
}

/** The session a pending question belongs to (web-side ownership check), or null. */
export async function getQuestionPendingSession(questionId: string): Promise<string | null> {
  return redisClient.get(QUESTION_PENDING_KEY(questionId)).catch(() => null);
}

/** Clear the pending marker (worker-side, on resolve AND on timeout). */
export async function unpublishQuestionPending(questionId: string): Promise<void> {
  await redisClient.del(QUESTION_PENDING_KEY(questionId)).catch(() => {});
}

/* ====================================================================
 * ATTENTION state (web-side reads) — "which sessions are blocked on a
 * human?" The pending-presence keys above are the live truth: the worker
 * SETs one while it awaits and DELs it on resolve/timeout, so a session
 * with a surviving key IS awaiting input right now. Keys are keyed by
 * approval/question id with the sessionId as the VALUE, so answering by
 * session costs one SCAN per pattern + one batched MGET — fine at this
 * fleet's scale (a handful of pendings at most). Best-effort like the
 * rest of this module: a Redis hiccup degrades to "nothing pending",
 * never a thrown 500 into a list/status endpoint.
 * ==================================================================== */

export interface SessionAttention {
  /** Ids of approvals (permission_requests) currently awaiting a decision. */
  approvals: string[];
  /** Ids of ask_user questions currently awaiting an answer. */
  questions: string[];
}

async function scanKeysMatching(pattern: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor = 0;
  try {
    do {
      const res = await (redisClient as any).scan(cursor, { MATCH: pattern, COUNT: 100 });
      cursor = Number(res?.cursor ?? 0);
      if (Array.isArray(res?.keys)) keys.push(...res.keys);
    } while (cursor !== 0);
  } catch {
    return [];
  }
  return keys;
}

/** Every session with ≥1 pending approval/question, mapped to the pending ids. */
export async function getPendingAttentionMap(): Promise<Map<string, SessionAttention>> {
  const map = new Map<string, SessionAttention>();
  try {
    const [approvalKeys, questionKeys] = await Promise.all([
      scanKeysMatching('coding:approval:pending:*'),
      scanKeysMatching('coding:question:pending:*'),
    ]);
    const fill = async (keys: string[], field: 'approvals' | 'questions') => {
      if (keys.length === 0) return;
      const values = await (redisClient as any).mGet(keys).catch(() => [] as unknown[]);
      keys.forEach((key, i) => {
        const sessionId = Array.isArray(values) ? values[i] : null;
        if (typeof sessionId !== 'string' || !sessionId) return;
        const entry = map.get(sessionId) ?? { approvals: [], questions: [] };
        entry[field].push(key.slice(key.lastIndexOf(':') + 1));
        map.set(sessionId, entry);
      });
    };
    await Promise.all([fill(approvalKeys, 'approvals'), fill(questionKeys, 'questions')]);
  } catch {
    /* best-effort — degrade to "nothing pending" */
  }
  return map;
}

/** Pending approvals/questions for ONE session (getChatStatus detail). */
export async function getSessionAttention(sessionId: string): Promise<SessionAttention> {
  const map = await getPendingAttentionMap();
  return map.get(sessionId) ?? { approvals: [], questions: [] };
}

export type ResolutionEntry =
  | { kind: 'approval'; id: string; decision: string }
  | { kind: 'question'; id: string; answer: string };

/** Queue an approval decision for the session's worker (web-side). */
export async function publishApprovalResolution(
  sessionId: string, approvalId: string, decision: 'allow' | 'always' | 'deny',
): Promise<void> {
  const key = RESOLVE_KEY(sessionId);
  await redisClient.rPush(key, JSON.stringify({ kind: 'approval', id: approvalId, decision })).catch(() => {});
  await redisClient.expire(key, RESOLVE_TTL_SEC).catch(() => {});
}

/** Queue an ask_user answer for the session's worker (web-side). Returns true if enqueued. */
export async function publishQuestionResolution(
  sessionId: string, questionId: string, answer: string,
): Promise<boolean> {
  const key = RESOLVE_KEY(sessionId);
  try {
    await redisClient.rPush(key, JSON.stringify({ kind: 'question', id: questionId, answer }));
    await redisClient.expire(key, RESOLVE_TTL_SEC).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

/**
 * Worker-side resolution drain (the run executor's poll calls this each tick).
 * Bounded LPOP loop (≤ RESOLVE_CAP), FIFO; malformed entries are skipped rather
 * than poisoning the drain. Applying an entry to a registry whose id is
 * unknown/expired is a no-op — a late click after the auto-deny resolves nothing.
 */
export async function drainResolutions(sessionId: string): Promise<ResolutionEntry[]> {
  const key = RESOLVE_KEY(sessionId);
  const out: ResolutionEntry[] = [];
  for (let i = 0; i < RESOLVE_CAP; i++) {
    const raw = await redisClient.lPop(key).catch(() => null);
    if (raw == null) break;
    try {
      const parsed = JSON.parse(raw);
      if ((parsed?.kind === 'approval' && typeof parsed.id === 'string' && typeof parsed.decision === 'string')
        || (parsed?.kind === 'question' && typeof parsed.id === 'string' && typeof parsed.answer === 'string')) {
        out.push(parsed);
      }
      // wrong shape → skipped below like a parse failure
    } catch {
      // skip a malformed entry rather than poisoning the whole drain
    }
  }
  return out;
}
