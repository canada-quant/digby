/**
 * SUP-3 — Bot Framework "connector → bot" authentication for the Teams
 * activity endpoint.
 *
 * Every activity Teams (the Bot Connector) POSTs carries
 * `Authorization: Bearer <JWT>`. Per the Bot Framework authentication spec the
 * token is valid when ALL of these hold:
 *
 *   1. it is a three-part JWS whose header says alg RS256 and names a `kid`;
 *   2. the `kid` is one of the signing keys published at the OpenID metadata's
 *      `jwks_uri` (https://login.botframework.com/v1/.well-known/openidconfiguration);
 *   3. the RS256 signature verifies with that key;
 *   4. iss = https://api.botframework.com;
 *   5. aud = this bot's Microsoft App ID (TEAMS_BOT_APP_ID);
 *   6. it is inside its nbf / exp window (5 minutes of clock skew allowed);
 *   7. when the key lists `endorsements`, the activity's channelId ("msteams")
 *      is one of them;
 *   8. its `serviceUrl` claim equals the activity's serviceUrl (so a replayed
 *      token cannot point our replies — and our bearer token — elsewhere).
 *
 * verifyBotFrameworkJwt is PURE (node:crypto only; keys and the clock are
 * passed in) and answers one reason on failure; the controller turns every
 * failure into the same 401. BotFrameworkKeyCache fetches and CACHES the keys:
 * a fresh set is reused for 24 hours, an unknown `kid` triggers at most one
 * refetch per 5 minutes (a flood of bad tokens cannot make us hammer the
 * metadata endpoint), and concurrent refreshes share one request.
 *
 * NOT supported (documented): Bot Framework Emulator tokens and tokens issued
 * by an Entra tenant authority (iss https://sts.windows.net/<tenant>/) —
 * channel traffic from Teams uses the Bot Connector issuer above.
 */

import crypto from 'crypto';

export const BOT_FRAMEWORK_ISSUER = 'https://api.botframework.com';
export const BOT_FRAMEWORK_OPENID_URL = 'https://login.botframework.com/v1/.well-known/openidconfiguration';
export const CLOCK_SKEW_SEC = 300;

export interface BotFrameworkJwk {
  kty: string;
  kid: string;
  n: string;
  e: string;
  use?: string;
  alg?: string;
  endorsements?: string[];
}

export type JwtFailure =
  | 'malformed'
  | 'alg'
  | 'unknown_kid'
  | 'signature'
  | 'issuer'
  | 'audience'
  | 'expired'
  | 'not_yet_valid'
  | 'endorsement'
  | 'service_url';

export type JwtCheck = { ok: true; claims: Record<string, unknown> } | { ok: false; reason: JwtFailure };

function b64urlJson(part: string): any {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

/** The JWS header (alg, kid), or null when the token is not a three-part JWS. Pure. */
export function decodeJwtHeader(token: string): { alg?: string; kid?: string } | null {
  const parts = String(token ?? '').split('.');
  if (parts.length !== 3 || parts.some((p) => !p || !/^[A-Za-z0-9_-]+$/.test(p))) return null;
  try {
    const h = b64urlJson(parts[0]);
    return h && typeof h === 'object' ? h : null;
  } catch {
    return null;
  }
}

const normUrl = (u: unknown) => String(u ?? '').trim().replace(/\/+$/, '').toLowerCase();

export interface VerifyInput {
  token: string;
  keys: readonly BotFrameworkJwk[];
  /** This bot's Microsoft App ID — the required audience. */
  appId: string;
  nowSec: number;
  /** The activity's channelId ("msteams") — checked against the key's endorsements. */
  channelId?: string | null;
  /** The activity's serviceUrl — must equal the token's serviceUrl claim. */
  serviceUrl?: string | null;
  issuer?: string;
}

/** Verify one Bot Framework token. Pure (no I/O; keys and clock are inputs). */
export function verifyBotFrameworkJwt(input: VerifyInput): JwtCheck {
  const parts = String(input.token ?? '').split('.');
  const header = decodeJwtHeader(input.token);
  if (!header || parts.length !== 3) return { ok: false, reason: 'malformed' };
  if (header.alg !== 'RS256') return { ok: false, reason: 'alg' };
  const kid = typeof header.kid === 'string' ? header.kid : '';
  const jwk = kid ? input.keys.find((k) => k.kid === kid) : undefined;
  if (!jwk) return { ok: false, reason: 'unknown_kid' };
  let claims: Record<string, unknown>;
  try {
    claims = b64urlJson(parts[1]);
    if (!claims || typeof claims !== 'object') return { ok: false, reason: 'malformed' };
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  try {
    const key = crypto.createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' });
    const ok = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8'), key, Buffer.from(parts[2], 'base64url'));
    if (!ok) return { ok: false, reason: 'signature' };
  } catch {
    return { ok: false, reason: 'signature' };
  }
  if (claims.iss !== (input.issuer ?? BOT_FRAMEWORK_ISSUER)) return { ok: false, reason: 'issuer' };
  const aud = claims.aud;
  const audOk = typeof aud === 'string' ? aud === input.appId : Array.isArray(aud) && aud.includes(input.appId);
  if (!input.appId || !audOk) return { ok: false, reason: 'audience' };
  const exp = Number(claims.exp);
  if (!Number.isFinite(exp) || input.nowSec > exp + CLOCK_SKEW_SEC) return { ok: false, reason: 'expired' };
  const nbf = claims.nbf === undefined ? null : Number(claims.nbf);
  if (nbf !== null && (!Number.isFinite(nbf) || input.nowSec + CLOCK_SKEW_SEC < nbf)) return { ok: false, reason: 'not_yet_valid' };
  if (Array.isArray(jwk.endorsements) && jwk.endorsements.length && input.channelId) {
    if (!jwk.endorsements.includes(input.channelId)) return { ok: false, reason: 'endorsement' };
  }
  if (input.serviceUrl !== undefined && input.serviceUrl !== null) {
    const claimUrl = claims.serviceurl ?? claims.serviceUrl;
    if (!claimUrl || normUrl(claimUrl) !== normUrl(input.serviceUrl)) return { ok: false, reason: 'service_url' };
  }
  return { ok: true, claims };
}

/** The bearer token of an Authorization header, or ''. Pure. */
export function bearerToken(header: unknown): string {
  const h = Array.isArray(header) ? String(header[0] ?? '') : typeof header === 'string' ? header : '';
  const m = /^Bearer\s+([A-Za-z0-9_.-]+)$/i.exec(h.trim());
  return m ? m[1] : '';
}

// ── Key cache ────────────────────────────────────────────────────────────────

export type FetchJson = (url: string) => Promise<any>;

async function defaultFetchJson(url: string): Promise<any> {
  const res = await globalThis.fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** The JWKS host must be Bot Framework's own, over https. Pure. */
export function isTrustedJwksUri(uri: unknown): boolean {
  try {
    const u = new URL(String(uri ?? ''));
    return u.protocol === 'https:' && (u.hostname === 'login.botframework.com' || u.hostname.endsWith('.botframework.com'));
  } catch {
    return false;
  }
}

export class BotFrameworkKeyCache {
  private keys: BotFrameworkJwk[] = [];
  private fetchedAt = Number.NEGATIVE_INFINITY;
  private lastAttempt = Number.NEGATIVE_INFINITY;
  private inflight: Promise<void> | null = null;
  private readonly fetchJson: FetchJson;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly refetchMinMs: number;
  private readonly openIdUrl: string;

  constructor(opts: { fetchJson?: FetchJson; now?: () => number; ttlMs?: number; refetchMinMs?: number; openIdUrl?: string } = {}) {
    this.fetchJson = opts.fetchJson ?? defaultFetchJson;
    this.now = opts.now ?? Date.now;
    this.ttlMs = opts.ttlMs ?? 24 * 3600_000;
    this.refetchMinMs = opts.refetchMinMs ?? 5 * 60_000;
    this.openIdUrl = opts.openIdUrl ?? BOT_FRAMEWORK_OPENID_URL;
  }

  private async refresh(): Promise<void> {
    if (this.inflight) return this.inflight;
    this.lastAttempt = this.now();
    this.inflight = (async () => {
      try {
        const meta = await this.fetchJson(this.openIdUrl);
        const uri = meta?.jwks_uri;
        if (!isTrustedJwksUri(uri)) throw new Error('untrusted jwks_uri');
        const jwks = await this.fetchJson(String(uri));
        const keys = Array.isArray(jwks?.keys)
          ? jwks.keys.filter((k: any) => k && k.kty === 'RSA' && typeof k.kid === 'string' && typeof k.n === 'string' && typeof k.e === 'string')
          : [];
        if (keys.length) {
          this.keys = keys;
          this.fetchedAt = this.now();
        }
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }

  /** The current key set, refreshed when stale or when `kid` is unknown (rate-limited). Never throws. */
  async keysFor(kid: string): Promise<BotFrameworkJwk[]> {
    // A refresh already under way (another request's) is shared, never duplicated.
    if (this.inflight) await this.inflight.catch(() => undefined);
    const stale = this.now() - this.fetchedAt > this.ttlMs;
    const known = this.keys.some((k) => k.kid === kid);
    if ((stale || !known) && this.now() - this.lastAttempt >= this.refetchMinMs) {
      await this.refresh().catch(() => undefined);
    }
    return this.keys;
  }

  /** Tests only. */
  snapshot(): { keyCount: number; fetchedAt: number } {
    return { keyCount: this.keys.length, fetchedAt: this.fetchedAt };
  }
}

let sharedCache: BotFrameworkKeyCache | null = null;
export function botFrameworkKeyCache(): BotFrameworkKeyCache {
  if (!sharedCache) sharedCache = new BotFrameworkKeyCache();
  return sharedCache;
}
/** Tests only: replace (or reset with null) the process-wide cache. */
export function __setBotFrameworkKeyCacheForTests(cache: BotFrameworkKeyCache | null): void {
  sharedCache = cache;
}

/** Authenticate one activity request: bearer → keys (cached) → verify. */
export async function authenticateBotFrameworkRequest(input: {
  authorization: unknown;
  activity: { channelId?: unknown; serviceUrl?: unknown };
  appId: string;
  cache?: BotFrameworkKeyCache;
  nowSec?: number;
}): Promise<JwtCheck> {
  const token = bearerToken(input.authorization);
  const header = token ? decodeJwtHeader(token) : null;
  if (!header) return { ok: false, reason: 'malformed' };
  const keys = await (input.cache ?? botFrameworkKeyCache()).keysFor(String(header.kid ?? ''));
  return verifyBotFrameworkJwt({
    token,
    keys,
    appId: input.appId,
    nowSec: input.nowSec ?? Math.floor(Date.now() / 1000),
    channelId: typeof input.activity.channelId === 'string' ? input.activity.channelId : null,
    serviceUrl: typeof input.activity.serviceUrl === 'string' ? input.activity.serviceUrl : '',
  });
}
