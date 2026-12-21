/**
 * digby-mcp — per-caller and per-peer rate limiting for `POST /mcp`.
 *
 * WHY THIS EXISTS (Self-Hosted release audit L4, todo 3c01f38c)
 *   `/mcp` was the only MCP listener with no ceiling at all: every connector's
 *   gateway carries a limiter, but this server answered an unbounded stream of
 *   `tools/call`s. Each one costs an upstream platform REST round-trip — and
 *   `start_coding_session` costs a whole coding run — so a client stuck in a
 *   retry loop (or a shared token posted somewhere public) could fan out
 *   without bound. digby-mcp is deliberately keyless at the socket, so there is
 *   no shared secret to fence; the honest control is a request cap.
 *
 * TWO TIERS, AND WHY ONE WAS NOT ENOUGH (review finding, 2026-11-12)
 *   The first version of this module keyed ONE bucket on the credential. That
 *   is defeatable in exactly the way this server invites: the listener accepts
 *   ANY non-empty `Bearer` (per-user pass-through, by design), so a caller can
 *   rotate the token on every request and get a fresh bucket each time —
 *   measured on the shipped module: 500 rotating-Bearer requests from one peer
 *   produced **0 refusals**. A limiter an attacker steps around by editing one
 *   header is not a control.
 *
 *   So there are two independent windows and a request must pass BOTH:
 *
 *     • CALLER tier — keyed on sha256(credential), default 120/min. This is the
 *       FAIRNESS window: one user's runaway agent cannot spend another user's
 *       budget, and a legitimate client keeps an order of magnitude of headroom
 *       over its real burst shape (handshake 2-3 requests, then one per call).
 *     • PEER tier — keyed on the peer ADDRESS, default 600/min, and completely
 *       independent of the credential. This is the SECURITY window: it is what
 *       actually bounds an attacker, because it cannot be reset by presenting a
 *       different token.
 *
 *   KNOWN LIMIT: every compose file publishes this listener on `127.0.0.1`
 *   through docker-proxy, so all host-side clients arrive from the bridge
 *   gateway address and share ONE peer bucket. The peer tier is therefore a
 *   coarse, install-wide ceiling here rather than a per-machine one. That is
 *   why its default is generous (600/min = 10 req/s) and why the caller tier
 *   remains the per-user control — a tight peer tier behind a NAT/proxy would
 *   be the "one exhausted bucket denies everybody" outage this module's tests
 *   exist to prevent.
 *
 * KEYING — never on the raw credential
 *   The caller key is `sha256(authorization)` truncated to 128 bits, so per-user
 *   isolation holds without this module ever holding, returning or logging a
 *   token. A request with no credential is keyed by its peer address in the
 *   caller tier too (it still gets a caller-shaped budget, which is stricter
 *   than the peer tier), and a request with neither lands in `anon`.
 *
 * WHAT THIS IS NOT
 *   Not authorization. A 429 here means "too many requests", never "your token
 *   is bad" — the body is identical for every caller and carries no echo of the
 *   credential, so it cannot be used as a token oracle. Fail-closed auth (401
 *   with no Bearer, exit 1 in stdio mode) is untouched: the limiter runs BEFORE
 *   the header check and never substitutes for it.
 */

import { createHash } from 'node:crypto';

export interface RateLimitConfig {
  /** Window length in milliseconds (shared by both tiers). */
  windowMs: number;
  /** Max requests per window per CALLER (credential hash). */
  max: number;
  /** Max requests per window per PEER (address) — credential-independent, so
   *  rotating tokens does not mint fresh budget. */
  peerMax: number;
}

/**
 * 120 requests / minute per caller, 600 per minute per peer.
 *
 * The caller ceiling is sized from real call shapes: an MCP handshake is
 * `initialize` + `tools/list` (2-3 requests), then one per `tools/call`, and a
 * chatty agent bursts ~10-30 between human turns — 120/min leaves an order of
 * magnitude of headroom while capping a runaway retry loop at 2 req/s. The peer
 * ceiling is 5x that because, behind docker-proxy, it is shared by every client
 * on the box (see the module header); it bounds total throughput at 10 req/s
 * without becoming the shared-bucket outage a tighter value would cause.
 */
export const DEFAULT_RATE_LIMIT: RateLimitConfig = { windowMs: 60_000, max: 120, peerMax: 600 };

/** Hard ceiling on tracked buckets PER TIER, so a flood of distinct bad tokens
 *  cannot turn either map into a memory leak (the failure mode a limiter must
 *  never introduce). Expired buckets are swept first; if a map is still over the
 *  cap the soonest-resetting buckets are dropped — forgetting a counter can only
 *  ever make the limiter MORE permissive for one window, never deny a legitimate
 *  caller, and the alternative (unbounded growth) is a DoS against the server. */
export const MAX_TRACKED_BUCKETS = 4096;

const POSITIVE_INT = /^[1-9]\d*$/;

function positiveInt(value: string | undefined): number | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (!POSITIVE_INT.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Read the knobs, falling back to the defaults on anything unusable.
 *
 * A misconfigured limiter must never silently mean "unlimited": a garbage or
 * zero value falls back to the DEFAULT ceiling rather than 0 or Infinity.
 * (`express-rate-limit` validates and throws; a standalone binary that refuses
 * to boot because someone typo'd an env var would take a required component
 * offline for a cosmetic reason.)
 */
export function rateLimitConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): RateLimitConfig {
  return {
    windowMs: positiveInt(env.MCP_RATE_LIMIT_WINDOW_MS) ?? DEFAULT_RATE_LIMIT.windowMs,
    max: positiveInt(env.MCP_RATE_LIMIT_MAX) ?? DEFAULT_RATE_LIMIT.max,
    peerMax: positiveInt(env.MCP_RATE_LIMIT_PEER_MAX) ?? DEFAULT_RATE_LIMIT.peerMax,
  };
}

/**
 * Caller-tier bucket key. NEVER returns (or derives a key from) the raw
 * credential: the token is hashed and truncated inside this call, so the key is
 * one-way and the raw text never reaches a Map, a header, a log line or a test
 * failure message.
 */
export function callerKey(
  authorization?: string | string[] | null,
  ip?: string | null,
): string {
  const raw = Array.isArray(authorization) ? authorization[0] : authorization;
  const token = typeof raw === 'string' ? raw.trim() : '';
  if (token !== '') {
    return `tok:${createHash('sha256').update(token).digest('hex').slice(0, 32)}`;
  }
  const addr = peerKey(ip);
  return addr === PEER_UNKNOWN ? 'anon' : addr;
}

export const PEER_UNKNOWN = 'peer:unknown';

/** Peer-tier bucket key. Deliberately independent of every credential. */
export function peerKey(ip?: string | null): string {
  const addr = typeof ip === 'string' ? ip.trim() : '';
  return addr === '' ? PEER_UNKNOWN : `peer:${addr}`;
}

export interface RateLimitDecision {
  allowed: boolean;
  /** The ceiling that binds this decision, for `RateLimit-Limit`. */
  limit: number;
  /** Requests left in the binding tier's window (never negative). */
  remaining: number;
  /** Whole seconds until the binding tier's window resets (>= 1). */
  retryAfterSec: number;
  /** Milliseconds until the binding tier's window resets. */
  resetMs: number;
  /** Which tier produced the verdict — surfaced so a refusal is diagnosable
   *  (a peer-tier refusal means "this ADDRESS", not "this user"). */
  tier: 'caller' | 'peer';
}

interface Bucket {
  count: number;
  resetAt: number;
}

/**
 * One fixed window over string keys. `now` is injectable so window behaviour is
 * tested against a synthetic clock instead of `sleep()`.
 */
class FixedWindow {
  private readonly buckets = new Map<string, Bucket>();
  private readonly windowMs: number;
  private readonly max: number;

  constructor(windowMs: number, max: number) {
    this.windowMs = positiveInt(String(windowMs)) ?? DEFAULT_RATE_LIMIT.windowMs;
    this.max = positiveInt(String(max)) ?? DEFAULT_RATE_LIMIT.max;
  }

  get limit(): number {
    return this.max;
  }

  get size(): number {
    return this.buckets.size;
  }

  /** Count the request and report the verdict for THIS window. */
  hit(key: string, now: number): { allowed: boolean; limit: number; remaining: number; resetMs: number } {
    let bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + this.windowMs };
      this.buckets.set(key, bucket);
    }
    // Count the request even when it is refused: the counter is demand, and
    // freezing it would let a caller hold a bucket at exactly `max` forever.
    bucket.count += 1;

    const resetMs = Math.max(0, bucket.resetAt - now);
    const allowed = bucket.count <= this.max;
    const decision = { allowed, limit: this.max, remaining: Math.max(0, this.max - bucket.count), resetMs };

    if (this.buckets.size > MAX_TRACKED_BUCKETS) this.sweep(now);
    return decision;
  }

  /** Drop every expired bucket, then — only if still over the cap — the
   *  soonest-resetting ones, so the map can never grow without bound. */
  sweep(now: number): void {
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(key);
    }
    if (this.buckets.size <= MAX_TRACKED_BUCKETS) return;
    const overflow = this.buckets.size - MAX_TRACKED_BUCKETS;
    const soonest = [...this.buckets.entries()]
      .sort((a, b) => a[1].resetAt - b[1].resetAt)
      .slice(0, overflow);
    for (const [key] of soonest) this.buckets.delete(key);
  }
}

/**
 * Two-tier limiter. A request is allowed only when BOTH windows allow it, and
 * the reported limit/remaining always describe the tier that actually binds —
 * so `RateLimit-*` never claims headroom the other tier has already spent.
 */
export class TieredRateLimiter {
  private readonly callers: FixedWindow;
  private readonly peers: FixedWindow;
  private readonly config: RateLimitConfig;

  constructor(config: RateLimitConfig = DEFAULT_RATE_LIMIT) {
    // Defend the class against a caller that built it from unvalidated input.
    this.config = {
      windowMs: positiveInt(String(config.windowMs)) ?? DEFAULT_RATE_LIMIT.windowMs,
      max: positiveInt(String(config.max)) ?? DEFAULT_RATE_LIMIT.max,
      peerMax: positiveInt(String(config.peerMax)) ?? DEFAULT_RATE_LIMIT.peerMax,
    };
    this.callers = new FixedWindow(this.config.windowMs, this.config.max);
    this.peers = new FixedWindow(this.config.windowMs, this.config.peerMax);
  }

  get size(): number {
    return this.callers.size;
  }

  get peerSize(): number {
    return this.peers.size;
  }

  get limits(): RateLimitConfig {
    return { ...this.config };
  }

  check(callerId: string, peerId: string, now: number = Date.now()): RateLimitDecision {
    // BOTH windows are counted on every request, even when the first refuses —
    // otherwise an attacker could alternate tiers to keep one of them empty.
    const caller = this.callers.hit(callerId, now);
    const peer = this.peers.hit(peerId, now);

    // The binding tier: whichever refused, else whichever has less headroom.
    const tier: 'caller' | 'peer' = !peer.allowed ? 'peer' : !caller.allowed ? 'caller' : caller.remaining <= peer.remaining ? 'caller' : 'peer';
    const binding = tier === 'peer' ? peer : caller;

    return {
      allowed: caller.allowed && peer.allowed,
      limit: binding.limit,
      remaining: binding.remaining,
      retryAfterSec: Math.max(1, Math.ceil(binding.resetMs / 1000)),
      resetMs: binding.resetMs,
      tier,
    };
  }

  sweep(now: number = Date.now()): void {
    this.callers.sweep(now);
    this.peers.sweep(now);
  }
}

/** The slice of `req` the limiter reads — keeps this module testable without
 *  express, and makes it obvious that the credential is only ever hashed. */
export interface LimiterRequest {
  headers: Record<string, string | string[] | undefined>;
  ip?: string;
}

/** The slice of `res` the limiter writes. */
export interface LimiterResponse {
  setHeader(name: string, value: string | number): unknown;
  status(code: number): { json(body: unknown): unknown };
}

export type NextFn = (err?: unknown) => void;

/** Body of a 429. Fixed text, no credential echo, no upstream detail — see the
 *  "not a token oracle" note at the top of this file. */
export const TOO_MANY_REQUESTS_BODY = {
  error: 'Too many requests',
  message:
    'digby-mcp rate limit exceeded for this caller. Retry after the number of ' +
    'seconds in the Retry-After header. The ceiling is per caller (MCP_RATE_LIMIT_MAX) ' +
    'and per peer address (MCP_RATE_LIMIT_PEER_MAX); raise the relevant one on the ' +
    'server if this client legitimately needs a higher ceiling.',
} as const;

/**
 * Express-shaped middleware. Mount it on `POST /mcp` BEFORE the JSON body
 * parser and BEFORE the auth header check: the ceiling then counts a request
 * before its body is buffered (so a flood of large bodies cannot make the
 * server pay parse cost first) and the 401 path is bounded too.
 */
export function rateLimitMiddleware(
  limiter: TieredRateLimiter,
  now: () => number = Date.now,
): (req: LimiterRequest, res: LimiterResponse, next: NextFn) => void {
  return (req, res, next) => {
    const decision = limiter.check(
      callerKey(req.headers?.authorization, req.ip),
      peerKey(req.ip),
      now(),
    );

    res.setHeader('RateLimit-Limit', String(decision.limit));
    res.setHeader('RateLimit-Remaining', String(decision.remaining));
    res.setHeader('RateLimit-Reset', String(Math.ceil(decision.resetMs / 1000)));

    if (decision.allowed) {
      next();
      return;
    }

    res.setHeader('Retry-After', String(decision.retryAfterSec));
    res.status(429).json(TOO_MANY_REQUESTS_BODY);
  };
}