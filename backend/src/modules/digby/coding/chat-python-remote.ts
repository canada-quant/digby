/**
 * CHAT-10 (public b0e2d93 / #106, ported 2026-11-20) — the chat code
 * interpreter's ROUTE TO DOCKER in production.
 *
 * WHY: chat turns run on the web boxes (A/B). Those boxes have had NO Docker
 * since the 2026-09-24 security fix (CLAUDE.md "DOCKER_HOST": no box publishes
 * the docker-proxy port, so a coding sandbox on C could never `docker exec`
 * into A/B). The only Docker in the fleet is box C's coding worker. The public
 * tree ran run_python's sandbox from the web process; here the web process
 * never touches Docker — it ASKS over Redis and box C's worker answers, the
 * same request/reply shape as worktree-remote-read.ts (op 'devc') and
 * dev-container-remote.ts.
 *
 * Protocol (one request → one ack → one result):
 *   web  → PUBLISH digby:pyexec:req          {id, replyTo, op:'run', userId, chatId, args}
 *   host → SET NX  digby:pyexec:claim:<id>   (a deploy's old + new worker never BOTH run it)
 *   host → PUBLISH <replyTo>                 {id, ack:true}                      (claimed — the code WILL run)
 *   host → PUBLISH <replyTo>                 {id, done:true, text, ghost, images[]}
 *   web  → PUBLISH digby:pyexec:req          {id, replyTo, op:'remove', chatId} (chat delete / ghost turn end)
 * A PUBLISH that reaches zero subscribers resolves at once (no host — the code
 * was NOT run). No ack within PYEXEC_ACK_TIMEOUT_MS = nobody claimed it (NOT
 * run). An ack without a result inside the run budget is reported as "may have
 * run" — never a silent retry that could run the program twice.
 *
 * NO BLOBS ON THE WIRE: the host resolves the input files itself (it has the
 * database and the shared Redis the staging uploads live in) under the SAME
 * access rules as the web path, and stores the outputs as generated files
 * itself (the tool executor's quota + owner-FK seam, storeRunPythonOutput).
 * The result carries text and file ids only; the web box reads an inline
 * image's bytes back from generated_files, scoped to the caller.
 *
 * TRUST: a Redis message is not a user session. The host re-applies every
 * gate runPythonTool applies (the admin switch, guest, Digby Kids, argument
 * validation, chat read access per input file) before anything runs. Only the
 * web handler's authenticated run supplies userId / chatId.
 *
 * WHO ANSWERS: only a process whose Docker answers AND whose image passed the
 * capability probe (probeChatPythonImage — every promised library imports
 * inside the lockdown) subscribes and refreshes the heartbeat key the web
 * boxes read to decide whether the tool is offered at all. Box A's 0-slot
 * cron worker skips the Docker probe by design and never answers.
 *
 * Kill switch: CHAT_CODE_INTERPRETER_DISABLED=1 (ops, the public tree's) —
 * on the host it stops the responder from starting; on a web box the tool is
 * neither offered nor run.
 */

import { randomUUID } from 'crypto';
import logger from '../../../utils/logger';
import type { PubSubClient } from './worktree-remote-read';

export const PYEXEC_REQUEST_CHANNEL = 'digby:pyexec:req';
export const PYEXEC_REPLY_PREFIX = 'digby:pyexec:reply:';
/** Refreshed by a ready host every PYEXEC_HEARTBEAT_REFRESH_MS; its absence means "not offered". */
export const PYEXEC_HEARTBEAT_KEY = 'digby:pyexec:host';
export const PYEXEC_HEARTBEAT_TTL_SEC = 60;
export const PYEXEC_HEARTBEAT_REFRESH_MS = 20_000;
/** A claimed request's key (SET NX) — long enough to outlive the longest run. */
const CLAIM_TTL_SEC = 900;
export const PYEXEC_ACK_TIMEOUT_MS = 8_000;
/** Runs one host serves at once; past it the request is answered with the capacity sentence. */
export const PYEXEC_MAX_INFLIGHT = 6;
/** How long the web box caches the heartbeat read (the offer check runs once per chat run). */
const HOST_CACHE_MS = 15_000;
/** Size cap of a request on the wire (the program is ≤ 100k chars; files are ids). */
const MAX_REQUEST_CHARS = 256 * 1024;
const ID_RE = /^[A-Za-z0-9-]{8,80}$/;
const CHAT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{5,79}$/;

export interface RemoteRunArgs { code: string; files: string[]; timeoutSec: number }

export type PyexecRequest =
  | { id: string; replyTo: string; op: 'run'; userId: string; chatId: string; args: RemoteRunArgs; /** eefc1c60: the originating run's delete_document executability (RunPythonDeps). */ deleteDocumentExecutable?: boolean }
  | { id: string; replyTo: string; op: 'remove'; chatId: string };

/** An inline image the host saved: the web box reads its bytes back from generated_files. */
export interface RemoteRunImage { mediaType: string; name: string; fileId: string }

export interface RemoteRunResult { text: string; ghost: boolean; images: RemoteRunImage[] }

export type PyexecReply =
  | { id: string; ack: true }
  | ({ id: string; done: true } & RemoteRunResult)
  | { id: string; removed: boolean };

/** The web side's view of one remote run. */
export type RemoteRunOutcome =
  | { kind: 'done'; result: RemoteRunResult }
  /** Nobody claimed it — the code was NOT run (no host, host overloaded, Redis down). */
  | { kind: 'unavailable' }
  /** Claimed, but no result inside the budget — the program may have run. */
  | { kind: 'lost' };

async function appRedis(): Promise<PubSubClient & { get: (k: string) => Promise<string | null>; set: (k: string, v: string, o?: any) => Promise<unknown> }> {
  const mod = await import('../../../config/redis');
  return mod.default as any;
}

/** Shape check for a request off the wire. Pure. */
export function parsePyexecRequest(raw: string): PyexecRequest | null {
  if (typeof raw !== 'string' || raw.length > MAX_REQUEST_CHARS) return null;
  let v: any;
  try { v = JSON.parse(raw); } catch { return null; }
  if (!v || typeof v !== 'object' || typeof v.id !== 'string' || !ID_RE.test(v.id)) return null;
  if (typeof v.replyTo !== 'string' || v.replyTo !== `${PYEXEC_REPLY_PREFIX}${v.id}`) return null;
  if (typeof v.chatId !== 'string' || !CHAT_ID_RE.test(v.chatId)) return null;
  if (v.op === 'remove') return { id: v.id, replyTo: v.replyTo, op: 'remove', chatId: v.chatId };
  if (v.op !== 'run') return null;
  if (typeof v.userId !== 'string' || !CHAT_ID_RE.test(v.userId)) return null;
  const a = v.args;
  if (!a || typeof a !== 'object' || typeof a.code !== 'string' || !Array.isArray(a.files)) return null;
  if (!a.files.every((f: unknown) => typeof f === 'string' && f.length <= 300) || a.files.length > 20) return null;
  if (typeof a.timeoutSec !== 'number' || !Number.isFinite(a.timeoutSec)) return null;
  // eefc1c60: optional boolean — the originating run's remedy flag for the
  // host's store-time quota refusal. Absent or non-boolean (an old web box)
  // degrades to undefined: the historical message, never a forged flag.
  const deleteDocumentExecutable = typeof v.deleteDocumentExecutable === 'boolean' ? v.deleteDocumentExecutable : undefined;
  return { id: v.id, replyTo: v.replyTo, op: 'run', userId: v.userId, chatId: v.chatId, args: { code: a.code, files: a.files, timeoutSec: a.timeoutSec }, ...(deleteDocumentExecutable === undefined ? {} : { deleteDocumentExecutable }) };
}

// ── Requester (web boxes) ─────────────────────────────────────────────────────

export interface PyexecRequester {
  run(userId: string, chatId: string, args: RemoteRunArgs, budgetMs: number, opts?: { deleteDocumentExecutable?: boolean }): Promise<RemoteRunOutcome>;
  remove(chatId: string, timeoutMs?: number): Promise<boolean | null>;
  close(): Promise<void>;
}

/** One reply subscription (pattern) shared by every in-flight request of this process. */
export function createPyexecRequester(client: PubSubClient, opts: { ackTimeoutMs?: number } = {}): PyexecRequester {
  const ackTimeoutMs = opts.ackTimeoutMs ?? PYEXEC_ACK_TIMEOUT_MS;
  const listeners = new Map<string, (r: any) => void>();
  let subscriber: PubSubClient | null = null;
  let ready: Promise<void> | null = null;
  let gen = 0;
  const ensure = (): Promise<void> => {
    if (ready) return ready;
    const myGen = gen;
    ready = (async () => {
      const sub = client.duplicate();
      sub.on?.('error', (err: any) => logger.warn(`chat python remote: reply subscriber error — ${err?.message ?? err}`));
      sub.on?.('end', () => {
        if (subscriber === sub) { subscriber = null; ready = null; }
      });
      try {
        await sub.connect();
        if (gen !== myGen) {
          try { await sub.quit?.(); } catch { /* closing */ }
          throw new Error('chat python remote: requester closed during connect');
        }
        await sub.pSubscribe(`${PYEXEC_REPLY_PREFIX}*`, (message: string) => {
          let parsed: any;
          try { parsed = JSON.parse(message); } catch { return; }
          const fn = parsed && typeof parsed.id === 'string' ? listeners.get(parsed.id) : undefined;
          if (fn) fn(parsed);
        });
        if (gen !== myGen) {
          try { await sub.pUnsubscribe?.(`${PYEXEC_REPLY_PREFIX}*`); } catch { /* closing */ }
          try { await sub.quit?.(); } catch { /* closing */ }
          throw new Error('chat python remote: requester closed during subscribe');
        }
        subscriber = sub;
      } catch (err) {
        try { await sub.quit?.(); } catch { /* cleanup leaked subscriber */ }
        throw err;
      }
    })();
    ready.catch(() => { if (gen === myGen) { ready = null; subscriber = null; } });
    return ready;
  };

  const publish = async (req: PyexecRequest): Promise<number | null> => {
    try { return await client.publish(PYEXEC_REQUEST_CHANNEL, JSON.stringify(req)); } catch (err: any) {
      logger.warn(`chat python remote: publish failed — ${err?.message ?? err}`);
      return null;
    }
  };

  return {
    async run(userId, chatId, args, budgetMs, opts) {
      try { await ensure(); } catch (err: any) {
        logger.warn(`chat python remote: reply subscription unavailable — ${err?.message ?? err}`);
        return { kind: 'unavailable' };
      }
      const id = randomUUID();
      const req: PyexecRequest = { id, replyTo: `${PYEXEC_REPLY_PREFIX}${id}`, op: 'run', userId, chatId, args, ...(opts?.deleteDocumentExecutable === undefined ? {} : { deleteDocumentExecutable: opts.deleteDocumentExecutable }) };
      return new Promise<RemoteRunOutcome>((resolve) => {
        let settled = false;
        let acked = false;
        const finish = (o: RemoteRunOutcome) => {
          if (settled) return;
          settled = true;
          clearTimeout(ackTimer);
          clearTimeout(budgetTimer);
          listeners.delete(id);
          resolve(o);
        };
        const ackTimer = setTimeout(() => { if (!acked) finish({ kind: 'unavailable' }); }, ackTimeoutMs);
        ackTimer.unref?.();
        const budgetTimer = setTimeout(() => finish(acked ? { kind: 'lost' } : { kind: 'unavailable' }), Math.max(budgetMs, ackTimeoutMs + 1));
        budgetTimer.unref?.();
        listeners.set(id, (r: any) => {
          if (r.aborted === true) { finish(acked ? { kind: 'lost' } : { kind: 'unavailable' }); return; }
          if (r.ack === true) { acked = true; clearTimeout(ackTimer); return; }
          if (r.done === true && typeof r.text === 'string') {
            const images = Array.isArray(r.images)
              ? r.images.filter((i: any) => i && typeof i.fileId === 'string' && typeof i.mediaType === 'string').map((i: any) => ({ mediaType: String(i.mediaType), name: String(i.name ?? 'image'), fileId: String(i.fileId) }))
              : [];
            finish({ kind: 'done', result: { text: r.text, ghost: r.ghost === true, images } });
          }
        });
        void publish(req).then((receivers) => { if (!receivers) finish({ kind: 'unavailable' }); });
      });
    },
    async remove(chatId, timeoutMs = 15_000) {
      try { await ensure(); } catch { return null; }
      const id = randomUUID();
      const req: PyexecRequest = { id, replyTo: `${PYEXEC_REPLY_PREFIX}${id}`, op: 'remove', chatId };
      return new Promise<boolean | null>((resolve) => {
        let settled = false;
        const finish = (v: boolean | null) => { if (settled) return; settled = true; clearTimeout(t); listeners.delete(id); resolve(v); };
        const t = setTimeout(() => finish(null), timeoutMs);
        t.unref?.();
        listeners.set(id, (r: any) => {
          if (r.aborted === true) { finish(null); return; }
          if (typeof r.removed === 'boolean') finish(r.removed);
        });
        void publish(req).then((receivers) => { if (!receivers) finish(null); });
      });
    },
    async close() {
      gen += 1;
      const sub = subscriber;
      subscriber = null;
      ready = null;
      const pending = [...listeners.values()];
      listeners.clear();
      for (const fn of pending) fn({ aborted: true });
      if (!sub) return;
      try { await sub.pUnsubscribe?.(`${PYEXEC_REPLY_PREFIX}*`); } catch { /* closing */ }
      try { await sub.quit?.(); } catch { /* closing */ }
    },
  };
}

let defaultRequester: PyexecRequester | null = null;
async function requester(): Promise<PyexecRequester | null> {
  if (defaultRequester) return defaultRequester;
  try {
    defaultRequester = createPyexecRequester(await appRedis());
    return defaultRequester;
  } catch (err: any) {
    logger.warn(`chat python remote: Redis client unavailable — ${err?.message ?? err}`);
    return null;
  }
}

/** Run one run_python call on the Docker host. */
export async function requestRemotePythonRun(userId: string, chatId: string, args: RemoteRunArgs, budgetMs: number, opts?: { deleteDocumentExecutable?: boolean }): Promise<RemoteRunOutcome> {
  const r = await requester();
  if (!r) return { kind: 'unavailable' };
  return r.run(userId, chatId, args, budgetMs, opts);
}

/** Remove a chat's sandbox on the Docker host (chat delete, ghost turn end). null = nobody answered. */
export async function requestRemotePythonRemove(chatId: string): Promise<boolean | null> {
  const r = await requester();
  if (!r) return null;
  return r.remove(chatId);
}

let hostCache: { at: number; ok: boolean } | null = null;
/**
 * Is a ready Docker host advertising itself right now? (the heartbeat key a
 * host refreshes only after its capability probe passed). Cached briefly.
 * Never throws: a Redis error reads as "no host" — the tool is then not offered.
 */
export async function remotePythonHostAvailable(now = Date.now(), getter?: (k: string) => Promise<string | null>): Promise<boolean> {
  if (!getter && hostCache && now - hostCache.at < HOST_CACHE_MS) return hostCache.ok;
  let ok = false;
  try {
    const get = getter ?? (async (k: string) => (await appRedis()).get(k));
    ok = !!(await get(PYEXEC_HEARTBEAT_KEY));
  } catch {
    ok = false;
  }
  if (!getter) hostCache = { at: now, ok };
  return ok;
}

/** Test seam. */
export function __resetChatPythonRemoteForTest(): void {
  hostCache = null;
  defaultRequester = null;
}

// ── Responder (the box that has Docker) ──────────────────────────────────────

export interface PyexecResponderDeps {
  client: PubSubClient & { set: (k: string, v: string, o?: any) => Promise<unknown> };
  /** Executes one run on THIS host (code-interpreter.serveRemotePythonRun). */
  run: (req: Extract<PyexecRequest, { op: 'run' }>) => Promise<RemoteRunResult>;
  /** Removes a chat's sandbox on THIS host. */
  remove: (chatId: string) => Promise<boolean>;
  /** The capacity sentence (RUN_PYTHON_MSG.capacity). */
  capacityText: string;
  heartbeatRefreshMs?: number;
}

export interface PyexecResponder { stop(): Promise<void> }

/**
 * Subscribe and answer. Call only on a process whose Docker answered AND
 * whose image passed the probe (startChatPythonResponder does both checks).
 */
export async function startPyexecResponder(deps: PyexecResponderDeps): Promise<PyexecResponder> {
  const { client } = deps;
  const sub = client.duplicate();
  sub.on?.('error', (err: any) => logger.warn(`chat python remote: request subscriber error — ${err?.message ?? err}`));
  await sub.connect();
  let inflight = 0;
  const reply = (req: PyexecRequest, body: PyexecReply) =>
    client.publish(req.replyTo, JSON.stringify(body)).catch((err: any) => logger.warn(`chat python remote: reply publish failed — ${err?.message ?? err}`));

  const handle = async (req: PyexecRequest) => {
    // Claim first: during a deploy the old and the new worker both listen, and a
    // program must never run twice. The loser stays silent.
    const claimed = await client.set(`digby:pyexec:claim:${req.id}`, '1', { NX: true, EX: CLAIM_TTL_SEC }).catch(() => null);
    if (claimed !== 'OK') return;
    if (req.op === 'remove') {
      const removed = await deps.remove(req.chatId).catch(() => false);
      await reply(req, { id: req.id, removed });
      return;
    }
    await reply(req, { id: req.id, ack: true });
    if (inflight >= PYEXEC_MAX_INFLIGHT) {
      await reply(req, { id: req.id, done: true, text: deps.capacityText, ghost: false, images: [] });
      return;
    }
    inflight++;
    try {
      const result = await deps.run(req);
      await reply(req, { id: req.id, done: true, ...result });
    } catch (err: any) {
      logger.warn(`chat python remote: run failed for chat ${req.chatId} — ${err?.message ?? err}`);
      await reply(req, { id: req.id, done: true, text: 'The code interpreter failed on its host before the program finished (an internal error). Tell the user; do not retry this turn.', ghost: false, images: [] });
    } finally {
      inflight--;
    }
  };

  await sub.subscribe(PYEXEC_REQUEST_CHANNEL, (message: string) => {
    const req = parsePyexecRequest(message);
    if (!req) return;
    void handle(req).catch((err: any) => logger.warn(`chat python remote: responder error — ${err?.message ?? err}`));
  });

  const beat = () => client.set(PYEXEC_HEARTBEAT_KEY, `${process.pid}@${Date.now()}`, { EX: PYEXEC_HEARTBEAT_TTL_SEC }).catch(() => undefined);
  await beat();
  const timer = setInterval(() => { void beat(); }, deps.heartbeatRefreshMs ?? PYEXEC_HEARTBEAT_REFRESH_MS);
  (timer as any).unref?.();
  logger.info('chat python remote: responder listening (this box runs the chat code interpreter for the web boxes)');
  return {
    async stop() {
      clearInterval(timer);
      try { await sub.unsubscribe?.(PYEXEC_REQUEST_CHANNEL); } catch { /* closing */ }
      try { await sub.quit?.(); } catch { /* closing */ }
    },
  };
}

/**
 * Worker boot (worker.ts): start the responder when this process can run the
 * sandbox. Docker probe → image capability probe → subscribe + heartbeat.
 * Returns null (and logs why) when it cannot. Never throws.
 */
export async function startChatPythonResponder(): Promise<PyexecResponder | null> {
  try {
    const ci = await import('../code-interpreter');
    if (ci.codeInterpreterDisabled()) { logger.info('chat python remote: CHAT_CODE_INTERPRETER_DISABLED=1 — responder not started'); return null; }
    const sandbox = await import('./chat-python-sandbox');
    if (!(await sandbox.chatPythonSandboxAvailable())) return null; // no Docker here — another box may host it
    const probe = await sandbox.probeChatPythonImage();
    if (!probe.ok) {
      logger.warn(`chat python remote: the sandbox image (${sandbox.chatPythonImage()}) failed its capability probe — run_python stays unoffered: ${probe.detail}`);
      return null;
    }
    sandbox.startChatPythonReaper();
    const client = await appRedis();
    return await startPyexecResponder({
      client,
      run: (req) => ci.serveRemotePythonRun({ userId: req.userId, chatId: req.chatId, args: req.args, deleteDocumentExecutable: req.deleteDocumentExecutable }),
      remove: (chatId) => sandbox.removeChatPythonSandbox(chatId),
      capacityText: ci.RUN_PYTHON_MSG.capacity,
    });
  } catch (err: any) {
    logger.warn(`chat python remote: responder did not start — ${err?.message ?? err}`);
    return null;
  }
}
