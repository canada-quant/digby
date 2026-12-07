/**
 * Sign in with Google — zero-console-edit callback reuse.
 *
 * Production's Google Cloud OAuth client already registers
 * `https://digby.ai/api/crossmodel/google/callback` as its Authorized Redirect
 * URI. Sign in with Google reuses that EXACT callback URI by encoding a short-
 * lived, HMAC-SHA256-signed, single-use OAuth `state` token prefixed with
 * `gsi.` carrying `{ flow: 'signin', nonce, redirect, iat, exp }`.
 *
 * Security invariants:
 *  - Minimal scopes ONLY: `openid email profile` (never Gmail/Drive/Calendar).
 *  - State authenticity verified via timing-safe HMAC-SHA256 before parsing.
 *  - Single-use nonce consumed atomically from Redis (shared across Box A/B),
 *    with a bounded in-memory fallback strictly for keyless Jest tests.
 *  - Open-redirect protection: `redirect` is validated on BOTH start and
 *    callback via `safeSigninRedirect` (path-absolute single-slash only).
 *  - Import-light leaf: never statically imports `config/database`,
 *    `config/redis`, or `config/env` so unit tests stay keyless.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { EXTERNAL_API_PREFIX } from '../../api-prefixes';
import { publicBaseUrl } from '../crossmodel/platform/instance-identity';

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_OIDC_USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';
export const GOOGLE_SIGNIN_SCOPES = 'openid email profile';
export const GOOGLE_SIGNIN_STATE_PREFIX = 'gsi.';
export const GOOGLE_SIGNIN_STATE_TTL_SEC = 300; // 5 minutes
const CLOCK_SKEW_SEC = 30;
const NONCE_KEY_PREFIX = 'google_signin_nonce:';
const MAX_REDIRECT_LENGTH = 512;

export interface GoogleSigninConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  frontendUrl: string;
}

export interface GoogleSigninStatePayload {
  flow: 'signin';
  nonce: string;
  redirect: string;
  iat: number;
  exp: number;
  desktop?: boolean;
}

export interface GoogleSigninNonceStore {
  set(nonce: string, ttlSec: number): Promise<void>;
  consume(nonce: string): Promise<boolean>;
}

/**
 * Resolve Google OAuth client credentials.
 * Accepts production's existing `GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET`
 * first, falling back to `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` for setups
 * that provide the shorter names.
 */
export function googleSigninConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  const clientId = (env.GOOGLE_OAUTH_CLIENT_ID || env.GOOGLE_CLIENT_ID || '').trim();
  const clientSecret = (env.GOOGLE_OAUTH_CLIENT_SECRET || env.GOOGLE_CLIENT_SECRET || '').trim();
  return Boolean(clientId && clientSecret);
}

export function getGoogleSigninConfig(env: NodeJS.ProcessEnv = process.env): GoogleSigninConfig {
  const clientId = (env.GOOGLE_OAUTH_CLIENT_ID || env.GOOGLE_CLIENT_ID || '').trim();
  const clientSecret = (env.GOOGLE_OAUTH_CLIENT_SECRET || env.GOOGLE_CLIENT_SECRET || '').trim();
  if (!clientId || !clientSecret) {
    throw new Error('Google Sign-In requires GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET');
  }
  const frontendUrl = publicBaseUrl();
  const redirectUri = (env.GOOGLE_OAUTH_REDIRECT_URI || '').trim() ||
    `${frontendUrl}${EXTERNAL_API_PREFIX}/google/callback`;
  return { clientId, clientSecret, redirectUri, frontendUrl };
}

/**
 * Same-origin path-absolute redirect guard.
 * Admits ONLY single-slash relative paths (`/digby`, `/account?tab=integrations`).
 * Rejects protocol-relative (`//evil.com`), absolute URLs (`https://...`),
 * backslashes (`/\evil.com`), schemes (`javascript:...`), and control chars.
 */
export function safeSigninRedirect(raw: unknown, fallback = '/digby'): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_REDIRECT_LENGTH) return fallback;
  if (!trimmed.startsWith('/')) return fallback;
  if (trimmed.startsWith('//')) return fallback;
  if (/[\\\u0000-\u001f\u007f]/.test(trimmed)) return fallback;
  return trimmed;
}

/** Fast structural check to route `gsi.*` callbacks into the Sign-In flow. */
export function isGoogleSigninState(state: unknown): state is string {
  return typeof state === 'string' && state.startsWith(GOOGLE_SIGNIN_STATE_PREFIX);
}

function deriveSigningKey(env: NodeJS.ProcessEnv = process.env): Buffer | null {
  const secret = (
    env.JWT_SECRET ||
    env.GOOGLE_OAUTH_CLIENT_SECRET ||
    env.GOOGLE_CLIENT_SECRET ||
    ''
  ).trim();
  if (!secret) return null;
  return createHash('sha256')
    .update(`digby-google-signin-state:v1:${secret}`)
    .digest();
}

function signPayloadB64(payloadB64: string, key: Buffer): string {
  return createHmac('sha256', key).update(payloadB64).digest('base64url');
}

// ── Nonce storage (Redis in production, bounded Map in keyless Jest tests) ────

const memoryNonces = new Map<string, number>();

function pruneMemoryNonces(nowMs: number): void {
  if (memoryNonces.size < 256) return;
  for (const [k, expMs] of memoryNonces) {
    if (expMs <= nowMs) memoryNonces.delete(k);
  }
}

export const memoryNonceStore: GoogleSigninNonceStore = {
  async set(nonce: string, ttlSec: number): Promise<void> {
    const nowMs = Date.now();
    pruneMemoryNonces(nowMs);
    memoryNonces.set(nonce, nowMs + ttlSec * 1000);
  },
  async consume(nonce: string): Promise<boolean> {
    const expMs = memoryNonces.get(nonce);
    if (expMs === undefined) return false;
    memoryNonces.delete(nonce);
    return expMs > Date.now();
  },
};

export function createRedisNonceStore(redis: {
  setEx: (key: string, seconds: number, value: string) => Promise<unknown>;
  del: (key: string) => Promise<number | unknown>;
  get?: (key: string) => Promise<string | null>;
}): GoogleSigninNonceStore {
  return {
    async set(nonce: string, ttlSec: number): Promise<void> {
      await redis.setEx(`${NONCE_KEY_PREFIX}${nonce}`, ttlSec, '1');
    },
    async consume(nonce: string): Promise<boolean> {
      const key = `${NONCE_KEY_PREFIX}${nonce}`;
      // `DEL` is atomic in Redis and returns the integer count of deleted keys
      // (1 = existed & consumed; 0 = missing/expired/already replayed).
      const deleted = await redis.del(key);
      return typeof deleted === 'number' && deleted > 0;
    },
  };
}

let configuredNonceStore: GoogleSigninNonceStore | null = null;

/** Inject a shared Redis nonce store at boot (or a test double in unit tests). */
export function configureGoogleSigninNonceStore(store: GoogleSigninNonceStore | null): void {
  configuredNonceStore = store;
}

/** Test seam: clear the keyless in-memory nonce map. */
export function __resetGoogleSigninMemoryNoncesForTest(): void {
  memoryNonces.clear();
}

async function resolveNonceStore(): Promise<GoogleSigninNonceStore> {
  if (configuredNonceStore) return configuredNonceStore;
  if (process.env.JEST_WORKER_ID && !process.env.REDIS_URL) {
    return memoryNonceStore;
  }
  const { default: redisClient } = await import('../../config/redis');
  return createRedisNonceStore(redisClient as any);
}

/**
 * Create a signed, short-lived, single-use OAuth `state` token for Sign in
 * with Google and persist its nonce for single-use verification on callback.
 */
export async function createGoogleSigninState(opts?: {
  redirect?: unknown;
  desktop?: boolean;
  nowSec?: number;
  ttlSec?: number;
  nonceStore?: GoogleSigninNonceStore;
  env?: NodeJS.ProcessEnv;
}): Promise<{ state: string; payload: GoogleSigninStatePayload }> {
  const env = opts?.env ?? process.env;
  const key = deriveSigningKey(env);
  if (!key) {
    throw new Error('Cannot sign Google Sign-In state: signing secret unavailable');
  }
  const nowSec = opts?.nowSec ?? Math.floor(Date.now() / 1000);
  const ttlSec = opts?.ttlSec ?? GOOGLE_SIGNIN_STATE_TTL_SEC;
  const payload: GoogleSigninStatePayload = {
    flow: 'signin',
    nonce: randomBytes(16).toString('hex'),
    redirect: safeSigninRedirect(opts?.redirect, '/digby'),
    iat: nowSec,
    exp: nowSec + ttlSec,
    ...(opts?.desktop ? { desktop: true } : {}),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sigB64 = signPayloadB64(payloadB64, key);
  const store = opts?.nonceStore ?? (await resolveNonceStore());
  await store.set(payload.nonce, ttlSec);
  return {
    state: `${GOOGLE_SIGNIN_STATE_PREFIX}${payloadB64}.${sigB64}`,
    payload,
  };
}

/**
 * Verify a Google Sign-In OAuth `state` token's timing-safe HMAC, shape, and TTL
 * WITHOUT consuming its single-use nonce. Used strictly to inspect signed flags
 * (such as `desktop: true` for native macOS ASWebAuthenticationSession handoff).
 */
export function peekVerifiedGoogleSigninState(
  state: unknown,
  opts?: {
    nowSec?: number;
    env?: NodeJS.ProcessEnv;
  },
): GoogleSigninStatePayload | null {
  if (!isGoogleSigninState(state)) return null;
  const env = opts?.env ?? process.env;
  const key = deriveSigningKey(env);
  if (!key) return null;

  const rest = state.slice(GOOGLE_SIGNIN_STATE_PREFIX.length);
  const dot = rest.indexOf('.');
  if (dot <= 0 || dot !== rest.lastIndexOf('.')) return null;

  const payloadB64 = rest.slice(0, dot);
  const sigB64 = rest.slice(dot + 1);
  if (!payloadB64 || !sigB64) return null;

  const expectedSigB64 = signPayloadB64(payloadB64, key);
  const providedBuf = Buffer.from(sigB64, 'utf8');
  const expectedBuf = Buffer.from(expectedSigB64, 'utf8');
  if (providedBuf.length !== expectedBuf.length) return null;
  if (!timingSafeEqual(providedBuf, expectedBuf)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const p = parsed as Record<string, unknown>;
  if (p.flow !== 'signin') return null;
  if (typeof p.nonce !== 'string' || !/^[0-9a-f]{32}$/.test(p.nonce)) return null;
  if (typeof p.iat !== 'number' || typeof p.exp !== 'number') return null;
  if (!Number.isFinite(p.iat) || !Number.isFinite(p.exp)) return null;

  const nowSec = opts?.nowSec ?? Math.floor(Date.now() / 1000);
  if (nowSec > p.exp) return null;
  if (p.iat > nowSec + CLOCK_SKEW_SEC) return null;

  return {
    flow: 'signin',
    nonce: p.nonce,
    redirect: safeSigninRedirect(p.redirect, '/digby'),
    iat: p.iat,
    exp: p.exp,
    ...(p.desktop === true ? { desktop: true } : {}),
  };
}

/**
 * Verify a Google Sign-In OAuth `state` token (timing-safe HMAC + TTL + shape)
 * and atomically consume its single-use nonce. Returns null on ANY failure.
 */
export async function verifyAndConsumeGoogleSigninState(
  state: unknown,
  opts?: {
    nowSec?: number;
    nonceStore?: GoogleSigninNonceStore;
    env?: NodeJS.ProcessEnv;
  },
): Promise<GoogleSigninStatePayload | null> {
  const verified = peekVerifiedGoogleSigninState(state, opts);
  if (!verified) return null;

  const store = opts?.nonceStore ?? (await resolveNonceStore());
  let consumed = false;
  try {
    consumed = await store.consume(verified.nonce);
  } catch {
    return null;
  }
  if (!consumed) return null;

  return verified;
}

/** Build the Google OAuth authorization URL for Sign in with Google (`openid email profile` only). */
export function buildGoogleSigninAuthUrl(opts: {
  clientId: string;
  redirectUri: string;
  state: string;
}): string {
  const params = new URLSearchParams({
    client_id: opts.clientId,
    redirect_uri: opts.redirectUri,
    response_type: 'code',
    scope: GOOGLE_SIGNIN_SCOPES,
    prompt: 'select_account',
    state: opts.state,
  });
  return `${GOOGLE_AUTH_URL}?${params.toString()}`;
}
