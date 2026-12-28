/**
 * AGT-4 — the browser-agent RUN CONTROL channel: the shared state a live
 * browser run and the HTTP endpoints the user's browser calls agree on.
 *
 * A browser run executes wherever its chat run lives (a web instance for chats,
 * the worker tier for coding sessions), while the user's clicks land on any web
 * instance behind the load balancer. So everything the two sides share lives in
 * Redis (the same store the ask_user cross-instance mailbox uses), with a
 * process-memory fallback for a Redis-less instance and for tests:
 *
 *   bagent:run:<runId>        the run record — owner, chat, driver, whether the
 *                             live view can be taken over. Written when the run
 *                             first needs it (a credential request, or a driver
 *                             that supports takeover), refreshed per step,
 *                             deleted when the run ends.
 *   bagent:cred:<requestId>   one private credential request: owner, run,
 *                             origin, the fields asked for, and the SHA-256 of a
 *                             one-time token. Expires with the request. Redeemed
 *                             with GETDEL, so a token works exactly once.
 *   bagent:inbox:<runId>      messages for the run (submitted credentials,
 *                             encrypted with the stored-API-key helper; a cancel).
 *   bagent:takeover:<runId>   the live takeover state (requested → active →
 *                             handed_back), the owner, and the last input time.
 *
 * Nothing here ever holds a credential in plain text: the inbox payload is
 * encrypted by the HTTP handler before it is pushed and decrypted only by the
 * run that asked for it, and it expires in minutes.
 *
 * Jest-safe: config/redis is imported lazily (it validates env at import).
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'crypto';

// ── Store ────────────────────────────────────────────────────────────────────

export interface ControlStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSec: number): Promise<void>;
  /** Read and delete in one step (Redis GETDEL) — the single-use primitive. */
  getDel(key: string): Promise<string | null>;
  del(key: string): Promise<void>;
  rPush(key: string, value: string, ttlSec: number): Promise<void>;
  lPop(key: string): Promise<string | null>;
}

/** A process-local store with TTLs (no timers: expiry is checked on read). */
export function memoryControlStore(now: () => number = Date.now): ControlStore {
  const kv = new Map<string, { v: string; exp: number }>();
  const lists = new Map<string, { items: string[]; exp: number }>();
  const live = <T extends { exp: number }>(m: Map<string, T>, k: string): T | undefined => {
    const e = m.get(k);
    if (e && e.exp <= now()) { m.delete(k); return undefined; }
    return e;
  };
  return {
    async get(k) { return live(kv, k)?.v ?? null; },
    async set(k, v, ttl) { kv.set(k, { v, exp: now() + Math.max(1, ttl) * 1000 }); },
    async getDel(k) { const e = live(kv, k); kv.delete(k); return e?.v ?? null; },
    async del(k) { kv.delete(k); lists.delete(k); },
    async rPush(k, v, ttl) {
      const e = live(lists, k) ?? { items: [], exp: 0 };
      e.items.push(v);
      e.exp = now() + Math.max(1, ttl) * 1000;
      lists.set(k, e);
    },
    async lPop(k) {
      const e = live(lists, k);
      if (!e || !e.items.length) return null;
      const v = e.items.shift()!;
      if (!e.items.length) lists.delete(k);
      return v;
    },
  };
}

function redisControlStore(redis: any): ControlStore {
  return {
    async get(k) { return (await redis.get(k)) ?? null; },
    async set(k, v, ttl) { await redis.set(k, v, { EX: Math.max(1, Math.ceil(ttl)) }); },
    async getDel(k) {
      // node-redis v4 camelCase (Redis 6.2+); MULTI GET+DEL as the fallback.
      if (typeof redis.getDel === 'function') return (await redis.getDel(k)) ?? null;
      const [v] = await redis.multi().get(k).del(k).exec();
      return (v as string | null) ?? null;
    },
    async del(k) { await redis.del(k); },
    async rPush(k, v, ttl) { await redis.rPush(k, v); await redis.expire(k, Math.max(1, Math.ceil(ttl))); },
    async lPop(k) { return (await redis.lPop(k)) ?? null; },
  };
}

const processStore = memoryControlStore();
let storeOverride: ControlStore | null = null;

/** Test hook: route every read/write through this store (null restores the default). */
export function __setControlStoreForTests(s: ControlStore | null): void {
  storeOverride = s;
}

export async function getControlStore(): Promise<ControlStore> {
  if (storeOverride) return storeOverride;
  try {
    const redis = (await import('../../../config/redis')).default as any;
    if (redis?.isOpen) return redisControlStore(redis);
  } catch { /* no Redis here — single-instance fallback below */ }
  return processStore;
}

const store = getControlStore;

// ── Keys, timings ────────────────────────────────────────────────────────────

const RUN_KEY = (id: string) => `bagent:run:${id}`;
const CRED_KEY = (id: string) => `bagent:cred:${id}`;
const INBOX_KEY = (id: string) => `bagent:inbox:${id}`;
const TAKEOVER_KEY = (id: string) => `bagent:takeover:${id}`;
const TAKEOVER_CMD_KEY = (id: string) => `bagent:takeover:cmd:${id}`;
const TAKEOVER_RES_KEY = (id: string, cmdId: string) => `bagent:takeover:res:${id}:${cmdId}`;
const TAKEOVER_FRAME_KEY = (id: string) => `bagent:takeover:frame:${id}`;

/** Stable identity of this backend/worker process — lets takeover routes detect
 *  when an active browser run lives on a DIFFERENT box (e.g. Box C worker vs
 *  Box A/B web tier behind ALB) and relay input/frames through Redis. */
export const PROCESS_INSTANCE_ID = `proc_${randomUUID()}`;

/** A run record outlives a quiet step by a wide margin; it is deleted at run end. */
export const RUN_TTL_SEC = 30 * 60;
/** How long the private credential form stays answerable. */
export const CREDENTIAL_REQUEST_TTL_MS = 5 * 60_000;
/** Submitted (encrypted) credentials wait at most this long for the run. */
const INBOX_TTL_SEC = 5 * 60;
/** A takeover with no input for this long hands control back automatically. */
export const TAKEOVER_IDLE_MS = 2 * 60_000;
/** Hard ceiling on one takeover. */
export const TAKEOVER_MAX_MS = 15 * 60_000;
/** How long an offered/requested takeover waits for the run to pause. */
export const TAKEOVER_REQUEST_TTL_MS = 3 * 60_000;

// ── Run records ──────────────────────────────────────────────────────────────

export type BrowserDriverKind = 'cloud' | 'local' | 'hosted' | 'desktop';

export interface BrowserRunRecord {
  runId: string;
  userId: string;
  /** The chat the run belongs to (from its `chat:<id>` session key), or null. */
  chatId: string | null;
  /** The hosted browser's context key, when the driver is hosted. */
  sessionKey: string | null;
  /** Ticket c8c54edb — the stable id of the run's OWN tab in that (shared)
   *  context, once claimed: takeover input, frames and the live stream target
   *  it instead of whichever page is active. Null/absent before the claim or
   *  on a service without stable tab ids. */
  tabId?: string | null;
  driver: BrowserDriverKind;
  /** True when the live view can be taken over (a browser Digby controls). */
  takeoverCapable: boolean;
  startedAt: number;
  /** Process/box identity owning the live browser run (cross-box takeover relay). */
  ownerInstanceId?: string;
}

export function newRunId(): string {
  return `br_${randomUUID()}`;
}

/** `chat:<id>` → `<id>`; anything else → null. */
export function chatIdFromSessionKey(sessionKey: string | null | undefined): string | null {
  const m = /^chat:(.+)$/.exec(String(sessionKey ?? ''));
  return m ? m[1] : null;
}

export async function putBrowserRun(rec: BrowserRunRecord): Promise<void> {
  await (await store()).set(RUN_KEY(rec.runId), JSON.stringify(rec), RUN_TTL_SEC);
}

export async function getBrowserRun(runId: string): Promise<BrowserRunRecord | null> {
  if (!runId) return null;
  const raw = await (await store()).get(RUN_KEY(runId));
  if (!raw) return null;
  try { return JSON.parse(raw) as BrowserRunRecord; } catch { return null; }
}

/** Run end: the record, any takeover, relay state and any unread inbox go with it. */
export async function endBrowserRun(runId: string): Promise<void> {
  const s = await store();
  await Promise.all([
    s.del(RUN_KEY(runId)),
    s.del(TAKEOVER_KEY(runId)),
    s.del(TAKEOVER_CMD_KEY(runId)),
    s.del(TAKEOVER_FRAME_KEY(runId)),
    s.del(INBOX_KEY(runId)),
  ]);
}

// ── One-time credential requests ─────────────────────────────────────────────

export type CredentialFieldKind = 'username' | 'email' | 'password' | 'otp';
export const CREDENTIAL_FIELD_KINDS: readonly CredentialFieldKind[] = ['username', 'email', 'password', 'otp'];

export interface CredentialRequestRecord {
  requestId: string;
  runId: string;
  userId: string;
  chatId: string | null;
  /** The page origin the values will be typed into (the driver's real URL). */
  origin: string;
  fields: CredentialFieldKind[];
  /** False in a ghost chat or a chat-less run — the form offers no "Save this login". */
  allowSave: boolean;
  expiresAt: number;
  tokenHash: string;
}

/** The request as the client sees it (no token hash). */
export type PublicCredentialRequest = Omit<CredentialRequestRecord, 'tokenHash' | 'userId'>;

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export async function mintCredentialRequest(input: {
  runId: string;
  userId: string;
  chatId: string | null;
  origin: string;
  fields: CredentialFieldKind[];
  allowSave: boolean;
  ttlMs?: number;
}): Promise<{ request: PublicCredentialRequest; token: string }> {
  const token = randomBytes(32).toString('base64url');
  const ttlMs = input.ttlMs ?? CREDENTIAL_REQUEST_TTL_MS;
  const rec: CredentialRequestRecord = {
    requestId: `cr_${randomUUID()}`,
    runId: input.runId,
    userId: input.userId,
    chatId: input.chatId,
    origin: input.origin,
    fields: [...input.fields],
    allowSave: input.allowSave,
    expiresAt: Date.now() + ttlMs,
    tokenHash: sha256(token),
  };
  await (await store()).set(CRED_KEY(rec.requestId), JSON.stringify(rec), Math.ceil(ttlMs / 1000));
  const { tokenHash: _h, userId: _u, ...pub } = rec;
  return { request: pub, token };
}

export type RedeemFailure = 'not_found' | 'expired' | 'wrong_user' | 'wrong_run' | 'bad_token' | 'replayed';

/**
 * Check a submission against its request and, only if EVERYTHING matches,
 * consume it (one use). A wrong user, a wrong run or a bad token never burns
 * the request — the rightful owner can still answer it. `peek: true` checks
 * without consuming (the cancel path uses the same proof).
 */
export async function redeemCredentialRequest(input: {
  requestId: string;
  token: string;
  userId: string;
  runId: string;
  peek?: boolean;
}): Promise<{ ok: true; request: CredentialRequestRecord } | { ok: false; reason: RedeemFailure }> {
  const s = await store();
  const raw = typeof input.requestId === 'string' && input.requestId ? await s.get(CRED_KEY(input.requestId)) : null;
  if (!raw) return { ok: false, reason: 'not_found' };
  let rec: CredentialRequestRecord;
  try { rec = JSON.parse(raw) as CredentialRequestRecord; } catch { return { ok: false, reason: 'not_found' }; }
  if (rec.expiresAt <= Date.now()) { await s.del(CRED_KEY(rec.requestId)); return { ok: false, reason: 'expired' }; }
  if (rec.userId !== input.userId) return { ok: false, reason: 'wrong_user' };
  if (rec.runId !== input.runId) return { ok: false, reason: 'wrong_run' };
  const a = Buffer.from(rec.tokenHash, 'hex');
  const b = Buffer.from(sha256(String(input.token ?? '')), 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: 'bad_token' };
  if (input.peek) return { ok: true, request: rec };
  const won = await s.getDel(CRED_KEY(rec.requestId));
  if (!won) return { ok: false, reason: 'replayed' };
  return { ok: true, request: rec };
}

/** The run withdraws its own request (answered, timed out, or the run ended). */
export async function dropCredentialRequest(requestId: string): Promise<void> {
  await (await store()).del(CRED_KEY(requestId));
}

// ── Inbox ────────────────────────────────────────────────────────────────────

export type RunControlMessage =
  /** payloadEnc = encryptValue(JSON.stringify({ values })) — never plain text. */
  | { kind: 'credentials'; requestId: string; payloadEnc: string; save: boolean }
  | { kind: 'credentials_cancel'; requestId: string };

export async function postRunControl(runId: string, msg: RunControlMessage): Promise<void> {
  await (await store()).rPush(INBOX_KEY(runId), JSON.stringify(msg), INBOX_TTL_SEC);
}

/** Next inbox message, or null. Malformed entries are skipped. */
export async function takeRunControl(runId: string): Promise<RunControlMessage | null> {
  const s = await store();
  for (let i = 0; i < 20; i++) {
    const raw = await s.lPop(INBOX_KEY(runId));
    if (raw == null) return null;
    try {
      const m = JSON.parse(raw);
      if (m && typeof m.requestId === 'string' && (m.kind === 'credentials' || m.kind === 'credentials_cancel')) return m;
    } catch { /* skip */ }
  }
  return null;
}

// ── Takeover state ───────────────────────────────────────────────────────────

export type TakeoverState = 'requested' | 'active' | 'handed_back';

export interface TakeoverRecord {
  runId: string;
  userId: string;
  state: TakeoverState;
  requestedAt: number;
  activatedAt?: number;
  lastActivityAt: number;
}

const TAKEOVER_TTL_SEC = Math.ceil((TAKEOVER_MAX_MS + TAKEOVER_REQUEST_TTL_MS) / 1000) + 60;

export async function getTakeover(runId: string): Promise<TakeoverRecord | null> {
  if (!runId) return null;
  const raw = await (await store()).get(TAKEOVER_KEY(runId));
  if (!raw) return null;
  try { return JSON.parse(raw) as TakeoverRecord; } catch { return null; }
}

export async function putTakeover(rec: TakeoverRecord): Promise<void> {
  await (await store()).set(TAKEOVER_KEY(rec.runId), JSON.stringify(rec), TAKEOVER_TTL_SEC);
}

export async function clearTakeover(runId: string): Promise<void> {
  const s = await store();
  await Promise.all([
    s.del(TAKEOVER_KEY(runId)),
    s.del(TAKEOVER_CMD_KEY(runId)),
    s.del(TAKEOVER_FRAME_KEY(runId)),
  ]);
}

// ── Cross-box takeover relay (Box A/B web ↔ Box A/B/C run owner) ─────────────

export type TakeoverRelayCommand =
  | { id: string; kind: 'input'; input: Record<string, unknown> }
  | {
    id: string;
    kind: 'navigate';
    action: 'goto' | 'back' | 'forward' | 'reload' | 'switch_tab' | 'close_tab' | 'viewport';
    url?: string;
    tabIndex?: number;
    width?: number;
    height?: number;
  };

export interface TakeoverRelayResult {
  ok: boolean;
  error?: string;
  url?: string;
  tabs?: Array<{ index: number; url: string; title: string; active: boolean }>;
  frame?: { screenshotBase64: string; mime: string; url?: string; tabs?: Array<{ index: number; url: string; title: string; active: boolean }> } | null;
}

export async function postTakeoverCommand(runId: string, cmd: TakeoverRelayCommand): Promise<void> {
  await (await store()).rPush(TAKEOVER_CMD_KEY(runId), JSON.stringify(cmd), 60);
}

export async function takeTakeoverCommand(runId: string): Promise<TakeoverRelayCommand | null> {
  const raw = await (await store()).lPop(TAKEOVER_CMD_KEY(runId));
  if (!raw) return null;
  try { return JSON.parse(raw) as TakeoverRelayCommand; } catch { return null; }
}

export async function putTakeoverResult(runId: string, cmdId: string, res: TakeoverRelayResult): Promise<void> {
  await (await store()).set(TAKEOVER_RES_KEY(runId, cmdId), JSON.stringify(res), 30);
}

export async function getTakeoverResult(runId: string, cmdId: string): Promise<TakeoverRelayResult | null> {
  const raw = await (await store()).getDel(TAKEOVER_RES_KEY(runId, cmdId));
  if (!raw) return null;
  try { return JSON.parse(raw) as TakeoverRelayResult; } catch { return null; }
}

export interface RelayedFrame {
  screenshotBase64: string;
  mime: string;
  url?: string;
  tabs?: Array<{ index: number; url: string; title: string; active: boolean }>;
  proxyUsed?: boolean;
  ts: number;
}

export async function putTakeoverFrame(runId: string, frame: RelayedFrame): Promise<void> {
  await (await store()).set(TAKEOVER_FRAME_KEY(runId), JSON.stringify(frame), 60);
}

export async function getTakeoverFrame(runId: string): Promise<RelayedFrame | null> {
  const raw = await (await store()).get(TAKEOVER_FRAME_KEY(runId));
  if (!raw) return null;
  try { return JSON.parse(raw) as RelayedFrame; } catch { return null; }
}

/** Test hook: a hashed token, for assertions that the store never holds the raw one. */
export const __sha256ForTests = sha256;
