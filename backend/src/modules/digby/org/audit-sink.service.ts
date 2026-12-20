/**
 * AUDIT SIEM / WEBHOOK SINK (Phase 3 Enterprise audit-log export, todo 39002154).
 *
 * ── DELIVERY CONTRACT ───────────────────────────────────────────────────────
 * A configured sink receives one HTTPS POST per audit event, with:
 *
 *   POST <sink url>
 *   Content-Type: application/json
 *   X-Digby-Event:      <action>            (e.g. "member.role.changed")
 *   X-Digby-Delivery:   <delivery id>       (stable across retries — a receiver
 *                                            dedupes on THIS, not on the body)
 *   X-Digby-Timestamp:  <unix seconds>
 *   X-Digby-Signature:  t=<unix seconds>,v1=<hex hmac-sha256>
 *
 * The signature is HMAC-SHA256 over the string `${t}.${rawBody}` — the timestamp
 * is INSIDE the signed material, which is what lets a receiver reject a replayed
 * body whose `t` is outside its tolerance window. Signing only the body (the
 * obvious construction) makes every captured request infinitely replayable.
 *
 * ── INERT WITHOUT CONFIG ────────────────────────────────────────────────────
 * No sink configured ⇒ `recordAuditEvent` enqueues nothing and this module never
 * opens a socket. That is not an optimisation, it is the safety property: a
 * self-host instance that never asked for SIEM export must not acquire an
 * outbound network dependency, a retry queue or a failure mode. The dispatcher
 * still starts (a timer that finds no work), but it performs zero I/O.
 *
 * Two ways a sink can exist:
 *   1. `source='org'` — an OWNER configured it through the console. Editable.
 *   2. `source='env'` — materialized per tenant from AUDIT_SINK_URL +
 *      AUDIT_SINK_SECRET on an instance with no console sink. READ-ONLY through
 *      the API: the env is its source of truth, and letting a route edit it would
 *      silently desync config from what the operator actually deployed.
 *
 * ── RETRY / BACKOFF / GIVE-UP ───────────────────────────────────────────────
 * Exponential with a cap (see backoffSeconds). A delivery is marked `failed`
 * after MAX_ATTEMPTS — TERMINAL, because an unbounded queue against a dead
 * receiver is how one tenant's broken endpoint becomes an instance-wide problem.
 * Per-sink `disabledUntil` additionally pauses the whole channel after repeated
 * failures (circuit breaker) so a dead endpoint costs one attempt per window
 * rather than one per event.
 *
 * ── SSRF ────────────────────────────────────────────────────────────────────
 * A tenant-supplied URL is an outbound request we make from inside the
 * deployment. Left unchecked that is a server-side request forgery primitive
 * aimed at the cloud metadata endpoint (169.254.169.254), internal admin
 * services, or loopback. So: https required, and private/loopback/link-local
 * targets refused — re-checked AT SEND TIME, not only at config time, because DNS
 * can change between the two. A self-host operator pointing at an internal
 * collector opts in explicitly with AUDIT_SINK_ALLOW_PRIVATE=true.
 */
import { createHmac, randomBytes } from 'crypto';
import dns from 'dns/promises';
import net from 'net';
import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { encryptWith, decryptWith } from '../google/crypto';
import { recordAuditEvent } from './audit-log';

/** Env var names — never values. */
export const AUDIT_SINK_URL_ENV = 'AUDIT_SINK_URL';
export const AUDIT_SINK_SECRET_ENV = 'AUDIT_SINK_SECRET';
export const AUDIT_SINK_KEY_ENV = 'AUDIT_SINK_SECRET_KEY';
export const AUDIT_SINK_ALLOW_PRIVATE_ENV = 'AUDIT_SINK_ALLOW_PRIVATE';
/** Master switch: '0'/'false' stops the dispatcher from sending at all. */
export const AUDIT_SINK_ENABLED_ENV = 'AUDIT_SINK_ENABLED';
/** Kill switch for the durable-cron dispatch pass ('1' = skip the pass entirely). */
export const AUDIT_SINK_DISPATCH_DISABLED_ENV = 'AUDIT_SINK_DISPATCH_DISABLED';

/**
 * Attempt schedule, in seconds. 6 attempts ≈ 8 hours of trying, which covers a
 * receiver outage without holding a backlog for days.
 */
export const MAX_ATTEMPTS = 6;
const BACKOFF_SECONDS = [30, 120, 480, 1800, 7200];

/** A dead receiver pauses its channel this long after repeated failures. */
const SINK_BREAKER_SECONDS = 900;

/** Per-request timeout. A slow receiver must not stall the dispatcher. */
const DELIVERY_TIMEOUT_MS = 10_000;

/** The backoff delay for attempt N (1-based). Never shorter than 30s. */
export function backoffSeconds(attempts: number): number {
  const idx = Math.max(0, Math.min(attempts - 1, BACKOFF_SECONDS.length - 1));
  return BACKOFF_SECONDS[idx];
}

// ── URL safety (SSRF) ───────────────────────────────────────────────────────

/** Loopback / private / link-local / CGNAT ranges we refuse to call. */
function isPrivateAddress(address: string): boolean {
  if (net.isIPv4(address)) {
    const p = address.split('.').map(Number);
    if (p[0] === 10) return true;
    if (p[0] === 127) return true;
    if (p[0] === 0) return true;
    if (p[0] === 169 && p[1] === 254) return true; // link-local + cloud metadata
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true; // CGNAT
    return false;
  }
  if (net.isIPv6(address)) {
    const a = address.toLowerCase();
    if (a === '::1' || a === '::') return true;
    if (a.startsWith('fe80')) return true; // link-local
    if (a.startsWith('fc') || a.startsWith('fd')) return true; // unique-local
    // IPv4-mapped (::ffff:10.0.0.1) — unwrap and re-check.
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
    if (mapped) return isPrivateAddress(mapped[1]);
    return false;
  }
  return false;
}

function allowPrivateTargets(env: NodeJS.ProcessEnv): boolean {
  const raw = (env[AUDIT_SINK_ALLOW_PRIVATE_ENV] ?? '').toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes';
}

/**
 * Refuse a URL that is not a safe outbound target.
 *
 * Returns nothing on success and THROWS with a reason a human can act on. Called
 * at CONFIG time (fail early, tell the owner) and again at SEND time (DNS can be
 * repointed at a private address after the fact — the classic TOCTOU bypass).
 */
export async function assertSinkUrlAllowed(rawUrl: string, env: NodeJS.ProcessEnv = process.env): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('Sink URL is not a valid absolute URL');
  }
  const allowPrivate = allowPrivateTargets(env);

  if (url.protocol !== 'https:' && !(allowPrivate && url.protocol === 'http:')) {
    throw new Error('Sink URL must use https (set AUDIT_SINK_ALLOW_PRIVATE=true on a self-host instance to allow http)');
  }

  const host = url.hostname.replace(/^\[|\]$/g, '');

  // A literal private IP is refused without any DNS work.
  if (isPrivateAddress(host)) {
    if (!allowPrivate) throw new Error('Sink URL resolves to a private or loopback address, which is refused');
    return url;
  }

  // Resolve and check every answer: a hostname with one public and one private
  // A-record is exactly how this check gets bypassed.
  let addresses: string[] = [];
  if (net.isIP(host)) {
    addresses = [host];
  } else {
    try {
      const results = await dns.lookup(host, { all: true, verbatim: true });
      addresses = results.map((r) => r.address);
    } catch {
      // Unresolvable now: not a security failure, and config-time DNS may be
      // temporarily down. Let it through and let SEND-time re-checking catch it.
      return url;
    }
  }
  for (const address of addresses) {
    if (isPrivateAddress(address) && !allowPrivate) {
      throw new Error('Sink URL resolves to a private or loopback address, which is refused');
    }
  }
  return url;
}

// ── Secret handling ─────────────────────────────────────────────────────────

/**
 * A generated 32-byte hex secret. Shown ONCE at configuration, like a SCIM token:
 * the receiver must hold it, and nobody should be able to read it back out of the
 * database later.
 */
export function generateSinkSecret(): string {
  return randomBytes(32).toString('hex');
}

/** Seal a sink secret at rest (AES-256-GCM via AUDIT_SINK_SECRET_KEY). */
export function sealSinkSecret(secret: string): string {
  return encryptWith(secret, AUDIT_SINK_KEY_ENV);
}

/** Open a sealed sink secret. Throws EncryptionKeyError when the key is absent. */
export function openSinkSecret(ciphertext: string): string {
  return decryptWith(ciphertext, AUDIT_SINK_KEY_ENV);
}

/**
 * A non-secret fingerprint so both sides can confirm they hold the same secret.
 * First 8 hex chars of sha256 — enough to distinguish two secrets, useless for
 * deriving one.
 */
export function sinkSecretHint(secret: string): string {
  return createHmac('sha256', 'digby-audit-sink-hint').update(secret).digest('hex').slice(0, 8);
}

/**
 * The signature a receiver verifies. Exported so the contract test signs with the
 * SAME function the sender uses — a test that re-implements the scheme proves only
 * that the test agrees with itself.
 */
export function signAuditPayload(secret: string, timestampSec: number, rawBody: string): string {
  return createHmac('sha256', secret).update(`${timestampSec}.${rawBody}`).digest('hex');
}

/** The header value, exactly as a receiver will see it. */
export function signatureHeader(secret: string, timestampSec: number, rawBody: string): string {
  return `t=${timestampSec},v1=${signAuditPayload(secret, timestampSec, rawBody)}`;
}

// ── Sink resolution ─────────────────────────────────────────────────────────

export interface ResolvedSink {
  id: string;
  url: string;
  secretCiphertext: string;
  source: string;
}

/** Is the instance-wide env sink configured? */
export function envSinkConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean((env[AUDIT_SINK_URL_ENV] ?? '').trim() && (env[AUDIT_SINK_SECRET_ENV] ?? '').trim());
}

/**
 * The sink for one tenant, materializing the env-configured one on first use.
 *
 * WHY MATERIALIZE A ROW RATHER THAN PASS THE ENV AROUND: deliveries carry a
 * sinkId foreign key, `lastSuccessAt`/`consecutiveFailures` are per-channel state,
 * and the console should be able to SHOW an operator that an env sink is active.
 * A virtual sink would need all of that duplicated outside the schema.
 */
export async function resolveSink(organizationId: string, env: NodeJS.ProcessEnv = process.env): Promise<ResolvedSink | null> {
  const existing = await prisma.auditSink.findUnique({
    where: { organizationId },
    select: { id: true, url: true, secretCiphertext: true, source: true, enabled: true },
  });
  if (existing) {
    if (!existing.enabled) return null;
    return { id: existing.id, url: existing.url, secretCiphertext: existing.secretCiphertext, source: existing.source };
  }

  if (!envSinkConfigured(env)) return null;
  const url = (env[AUDIT_SINK_URL_ENV] ?? '').trim();
  const secret = (env[AUDIT_SINK_SECRET_ENV] ?? '').trim();
  // Sealing can throw when the encryption key is absent. That must NOT fail the
  // caller's action (this is reached from every event write on a self-host box),
  // so it degrades to "no sink" with a loud log — the same posture as
  // recordAuditEvent itself.
  try {
    const created = await prisma.auditSink.create({
      data: {
        organizationId,
        url,
        secretCiphertext: sealSinkSecret(secret),
        secretHint: sinkSecretHint(secret),
        source: 'env',
      },
      select: { id: true, url: true, secretCiphertext: true, source: true },
    });
    logger.info('audit: materialized env-configured sink', { source: 'audit', organizationId, sinkId: created.id });
    return created;
  } catch (err) {
    // A concurrent event for the same org won the create — re-read the winner.
    const raced = await prisma.auditSink.findUnique({
      where: { organizationId },
      select: { id: true, url: true, secretCiphertext: true, source: true, enabled: true },
    });
    if (raced?.enabled) {
      return { id: raced.id, url: raced.url, secretCiphertext: raced.secretCiphertext, source: raced.source };
    }
    logger.warn('audit: could not materialize env sink', {
      source: 'audit',
      organizationId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

// ── Delivery ────────────────────────────────────────────────────────────────

export interface DeliveryOutcome {
  ok: boolean;
  status?: number;
  error?: string;
  /** True when the failure is permanent (4xx) and retrying cannot help. */
  terminal?: boolean;
}

/**
 * POST one delivery's snapshotted payload to its sink.
 *
 * The payload is taken from `audit_deliveries.payload` — the EXACT body that was
 * committed alongside the event — so a retry replays what the ledger says
 * happened. Re-rendering from the event row would risk a different serialization
 * (key order, a re-sanitized field) and make the receiver's copy disagree with
 * the ledger it is supposed to mirror.
 */
export async function deliverOnce(input: {
  deliveryId: string;
  url: string;
  secret: string;
  payload: unknown;
  action: string;
  env?: NodeJS.ProcessEnv;
}): Promise<DeliveryOutcome> {
  const env = input.env ?? process.env;
  const rawBody = JSON.stringify(input.payload);
  const timestampSec = Math.floor(Date.now() / 1000);

  // SEND-TIME re-check (DNS may have been repointed since configuration).
  try {
    await assertSinkUrlAllowed(input.url, env);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), terminal: true };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DELIVERY_TIMEOUT_MS);
  try {
    const res = await fetch(input.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Digby-AuditSink/1',
        'X-Digby-Event': input.action,
        'X-Digby-Delivery': input.deliveryId,
        'X-Digby-Timestamp': String(timestampSec),
        'X-Digby-Signature': signatureHeader(input.secret, timestampSec, rawBody),
      },
      body: rawBody,
      signal: controller.signal,
    });
    if (res.ok) return { ok: true, status: res.status };
    // 4xx (except 408/429) is the receiver saying "do not send this again" — a
    // malformed or rejected payload will fail identically on every retry, so
    // retrying it is pure noise against a customer's endpoint.
    const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
    return { ok: false, status: res.status, error: `HTTP ${res.status}`, terminal: !retryable };
  } catch (err) {
    const message = err instanceof Error ? (err.name === 'AbortError' ? 'timeout' : err.message) : String(err);
    return { ok: false, error: message };
  } finally {
    clearTimeout(timer);
  }
}

export interface DispatchResult {
  scanned: number;
  delivered: number;
  failed: number;
  skipped: number;
}

/**
 * One dispatcher pass: send every due pending delivery, update its state.
 *
 * Bounded by `limit` so one pass cannot run for minutes on a large backlog; the
 * timer runs it again. Returns counts so a probe can assert the pass actually
 * did something rather than trusting a boolean.
 */
export async function dispatchAuditDeliveries(options?: {
  limit?: number;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}): Promise<DispatchResult> {
  const env = options?.env ?? process.env;
  const now = options?.now ?? new Date();
  const limit = options?.limit ?? 50;

  if ((env[AUDIT_SINK_ENABLED_ENV] ?? '').toLowerCase() === '0' || (env[AUDIT_SINK_ENABLED_ENV] ?? '').toLowerCase() === 'false') {
    return { scanned: 0, delivered: 0, failed: 0, skipped: 0 };
  }

  const due = await prisma.auditDelivery.findMany({
    where: { status: 'pending', nextAttemptAt: { lte: now } },
    orderBy: { nextAttemptAt: 'asc' },
    take: limit,
    include: { sink: { select: { id: true, url: true, secretCiphertext: true, enabled: true, disabledUntil: true, consecutiveFailures: true } } },
  });

  let delivered = 0;
  let failed = 0;
  let skipped = 0;

  for (const row of due) {
    const sink = row.sink;
    // Circuit breaker: a paused or disabled channel keeps its backlog.
    if (!sink?.enabled || (sink.disabledUntil && sink.disabledUntil > now)) {
      skipped += 1;
      continue;
    }

    let secret: string;
    try {
      secret = openSinkSecret(sink.secretCiphertext);
    } catch (err) {
      // The encryption key is absent — an INSTANCE problem, not a delivery
      // problem. Back the row off rather than burning its attempts.
      await prisma.auditDelivery.update({
        where: { id: row.id },
        data: {
          lastError: `sink secret unavailable: ${err instanceof Error ? err.message : String(err)}`,
          nextAttemptAt: new Date(now.getTime() + backoffSeconds(1) * 1000),
        },
      });
      skipped += 1;
      continue;
    }

    const outcome = await deliverOnce({
      deliveryId: row.id,
      url: sink.url,
      secret,
      payload: row.payload,
      action: ((row.payload ?? {}) as { action?: string }).action ?? 'unknown',
      env,
    });

    const attempts = row.attempts + 1;

    if (outcome.ok) {
      await prisma.auditDelivery.update({
        where: { id: row.id },
        data: { status: 'delivered', attempts, deliveredAt: now, lastError: null },
      });
      await prisma.auditSink.update({
        where: { id: sink.id },
        data: { consecutiveFailures: 0, disabledUntil: null, lastSuccessAt: now, lastError: null },
      });
      // A channel coming back from a failure streak is worth recording: it is
      // the moment the customer's SIEM stopped being blind.
      if (sink.consecutiveFailures > 0) {
        await recordAuditEvent({
          organizationId: row.organizationId,
          action: 'sink.delivery.recovered',
          category: 'sink',
          target: { type: 'audit_sink', id: sink.id },
          detail: { afterFailures: sink.consecutiveFailures },
        });
      }
      delivered += 1;
      continue;
    }

    const giveUp = outcome.terminal === true || attempts >= MAX_ATTEMPTS;
    const failures = sink.consecutiveFailures + 1;
    await prisma.auditDelivery.update({
      where: { id: row.id },
      data: {
        status: giveUp ? 'failed' : 'pending',
        attempts,
        lastError: (outcome.error ?? 'unknown error').slice(0, 500),
        nextAttemptAt: new Date(now.getTime() + backoffSeconds(attempts) * 1000),
      },
    });
    await prisma.auditSink.update({
      where: { id: sink.id },
      data: {
        consecutiveFailures: failures,
        lastFailureAt: now,
        lastError: (outcome.error ?? 'unknown error').slice(0, 500),
        // Open the breaker after 3 consecutive failures: one attempt per window
        // instead of one per event against an endpoint that is clearly down.
        ...(failures >= 3 ? { disabledUntil: new Date(now.getTime() + SINK_BREAKER_SECONDS * 1000) } : {}),
      },
    });
    if (giveUp) {
      await recordAuditEvent({
        organizationId: row.organizationId,
        action: 'sink.delivery.failed',
        category: 'sink',
        target: { type: 'audit_delivery', id: row.id },
        detail: { attempts, terminal: outcome.terminal === true, error: (outcome.error ?? '').slice(0, 200) },
      });
    }
    failed += 1;
  }

  return { scanned: due.length, delivered, failed, skipped };
}

// ── Dispatcher loop ─────────────────────────────────────────────────────────

/**
 * The DURABLE-CRON entry point for audit SIEM delivery (todo 63514e72).
 *
 * `worker.ts` registers this as cron job `audit-sink-dispatch`; it lives HERE so
 * the behaviour a deployed worker actually performs is unit-testable without
 * importing the whole worker process (whose module tree needs ~30 mocks). The
 * 2026-11-10 prod-path bug was precisely a wiring gap — the job existed in
 * worker.ts, the compose file started no worker, and every event enqueued
 * undelivered — so the delivery arm is proven against a real loopback receiver
 * in audit-sink-prod-path.63514e72.test.ts.
 *
 * Returns the ≤200-char cron_jobs.lastStatus summary (undefined when idle): an
 * unconfigured instance must not write a status line every 30 s forever.
 */
export async function runAuditSinkDispatchOnce(env: NodeJS.ProcessEnv = process.env): Promise<void | string> {
  if ((env[AUDIT_SINK_DISPATCH_DISABLED_ENV] ?? '') === '1') return; // kill-switch
  const result = await dispatchAuditDeliveries({ env });
  if (result.scanned === 0) return;
  return `scanned=${result.scanned} delivered=${result.delivered} failed=${result.failed}`;
}

let dispatcherTimer: NodeJS.Timeout | null = null;
const DISPATCH_INTERVAL_MS = 30_000;

/**
 * Start the background dispatcher. Idempotent; a no-op when there is nothing to
 * do (it still ticks, but with no pending rows it performs no I/O and no writes).
 */
export function startAuditSinkDispatcher(): void {
  if (dispatcherTimer) return;
  dispatcherTimer = setInterval(() => {
    dispatchAuditDeliveries().catch((err) => {
      logger.warn('audit: dispatcher pass failed', {
        source: 'audit',
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }, DISPATCH_INTERVAL_MS);
  // Never hold the process open on this timer alone.
  if (typeof dispatcherTimer.unref === 'function') dispatcherTimer.unref();
  logger.info('audit: sink dispatcher started', { source: 'audit', intervalMs: DISPATCH_INTERVAL_MS });
}

/** Test hook / graceful shutdown. */
export function stopAuditSinkDispatcher(): void {
  if (dispatcherTimer) {
    clearInterval(dispatcherTimer);
    dispatcherTimer = null;
  }
}