/**
 * MCP OAuth 2.1 + PKCE (S256) + Dynamic Client Registration (RFC 7591)
 * + Protected Resource Metadata Discovery (RFC 9728 → RFC 8414).
 *
 * Security invariants:
 *  - Every discovered metadata, authorization, token, and registration URL MUST
 *    pass `assertSafeMcpOAuthUrl` (strict HTTPS-only; rejects credentials in URL,
 *    cloud metadata IPs/hosts, loopback, RFC 1918 private, link-local, CGNAT,
 *    multicast, and local/internal/single-label hostnames). Default network
 *    transport also checks DNS answers at connect time (DNS-rebinding safe)
 *    and refuses HTTP redirects.
 *  - Dynamic Client Registration pins `redirect_uris` strictly to Digby's own
 *    OAuth callback URL (`mcpOAuthCallbackUrl()`).
 *  - PKCE `S256` (`code_verifier` stored server-side only, never exposed in
 *    `state` or browser redirects).
 *  - `state` is HMAC-SHA256 signed (timing-safe verification before JSON parse)
 *    and backed by an atomic single-use nonce store (Redis in production across
 *    Box A/B; bounded in-memory Map in keyless Jest tests). Replayed states
 *    fail closed.
 *  - Stored access tokens, refresh tokens, and dynamic client secrets are
 *    AES-256-GCM encrypted via Digby's shared OAuth crypto helper
 *    (`google/crypto.ts`).
 *  - Import-light leaf: never statically imports `config/database`,
 *    `config/redis`, or `config/env` so keyless Jest tests work cleanly.
 */

import { createCipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';
import dns from 'dns';
import https from 'https';
import { EXTERNAL_API_PREFIX } from '../../../api-prefixes';
import { AppError } from '../../../middleware/app-error';
import { encrypt, decrypt } from '../google/crypto';
import { publicBaseUrl } from '../../digby/platform/instance-identity';
import {
  isBlockedMcpAddress,
  isBlockedMcpHostname,
  isCloudMetadataAddress,
  isCloudMetadataHostname,
} from './url-guard';
import type { StoredMcpServer } from './user-mcp.store';

// ── Constants ────────────────────────────────────────────────────────────────

export const MCP_OAUTH_STATE_PREFIX = 'mcpoa.';
export const MCP_OAUTH_BINDING_COOKIE = 'digby_mcp_oauth_bind';
export const MCP_OAUTH_STATE_TTL_SEC = 600; // 10 minutes
const STATE_CLOCK_SKEW_SEC = 30;
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const MAX_OAUTH_RESPONSE_BYTES = 512 * 1024; // 512 KB cap on OAuth JSON payloads
const DEFAULT_REFRESH_BUFFER_MS = 5 * 60 * 1000; // 5 minutes before expiry
const REDIS_STATE_KEY_PREFIX = 'mcp_oauth_state:';

// ── Error type ───────────────────────────────────────────────────────────────

export class McpOAuthError extends AppError {
  constructor(
    statusCode: number,
    message: string,
    public readonly code: string = 'mcp_oauth_error',
  ) {
    super(statusCode, message, true);
    this.name = 'McpOAuthError';
    Object.setPrototypeOf(this, McpOAuthError.prototype);
  }
}

// ── Types ────────────────────────────────────────────────────────────────────

export interface McpOAuthFetchResponse {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null } | Record<string, string | undefined>;
  text(): Promise<string>;
  json?(): Promise<unknown>;
}

export type McpOAuthFetch = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    redirect?: 'error' | 'manual';
  },
) => Promise<McpOAuthFetchResponse>;

export interface McpOAuthMetadata {
  resource: string;
  authorizationServer: string;
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  scopesSupported: string[];
  codeChallengeMethodsSupported: string[];
  tokenEndpointAuthMethodsSupported: string[];
  protectedResourceMetadata?: Record<string, unknown>;
}

export interface McpDynamicClientRegistration {
  clientId: string;
  clientSecret?: string;
  clientIdIssuedAt?: number;
  clientSecretExpiresAt?: number;
  registrationEndpoint: string;
  redirectUri: string;
  tokenEndpointAuthMethod?: string;
}

export interface StoredMcpOAuthState {
  issuer: string | null;
  resource: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string | null;
  clientId: string;
  clientSecretEnc: string | null;
  scopes: string[];
  accessTokenEnc: string;
  refreshTokenEnc: string | null;
  tokenType: string;
  expiresAt: string | null;
  connectedAt: string;
  updatedAt: string;
}

export interface McpOAuthPendingFlow {
  userId: string;
  serverId: string;
  serverUrl: string;
  resource: string;
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  codeVerifier: string;
  /** SHA-256 hex digest of the initiating browser's HttpOnly session-binding cookie. */
  bindingHash?: string;
  scopes: string[];
  createdAtMs: number;
  expiresAtMs: number;
}

export interface McpOAuthStateStore {
  set(nonce: string, flow: McpOAuthPendingFlow, ttlSec: number): Promise<void>;
  consume(nonce: string): Promise<McpOAuthPendingFlow | null>;
}

export interface McpOAuthServerPersistence {
  getServer(userId: string, serverId: string): Promise<StoredMcpServer | null>;
  putServer(server: StoredMcpServer): Promise<void>;
}

export interface StartMcpOAuthFlowInput {
  userId: string;
  serverId: string;
  serverUrl: string;
  clientId?: string;
  clientSecret?: string;
  scopes?: string[];
  redirectUri?: string;
  fetchFn?: McpOAuthFetch;
  stateStore?: McpOAuthStateStore;
  nowSec?: number;
  env?: NodeJS.ProcessEnv;
}

export interface StartMcpOAuthFlowResult {
  authorizeUrl: string;
  state: string;
  /** Opaque secret placed in an HttpOnly SameSite=Lax cookie to bind callback to the initiating browser session. */
  bindingCookieToken: string;
  clientId: string;
  metadata: McpOAuthMetadata;
}

export interface CompleteMcpOAuthCallbackInput {
  code: string;
  state: string;
  /** Value of `MCP_OAUTH_BINDING_COOKIE` presented by the browser hitting the callback. */
  bindingCookie?: string;
  fetchFn?: McpOAuthFetch;
  stateStore?: McpOAuthStateStore;
  serverStore?: McpOAuthServerPersistence;
  nowSec?: number;
  env?: NodeJS.ProcessEnv;
}

export interface CompleteMcpOAuthCallbackResult {
  userId: string;
  serverId: string;
  tokenType: string;
  scopes: string[];
  expiresAt: string | null;
  hasRefreshToken: boolean;
}

export interface RefreshMcpOAuthTokenInput {
  userId: string;
  serverId: string;
  refreshBufferMs?: number;
  force?: boolean;
  fetchFn?: McpOAuthFetch;
  serverStore?: McpOAuthServerPersistence;
  nowMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface RefreshMcpOAuthTokenResult {
  accessToken: string;
  tokenType: string;
  expiresAt: string | null;
  refreshed: boolean;
}

interface SignedStatePayload {
  v: 1;
  nonce: string;
  userId: string;
  serverId: string;
  iat: number;
  exp: number;
}

// ── Token crypto (Digby shared AES-256-GCM helper) ───────────────────────────

/** Encrypt an MCP OAuth token using Digby's shared AES-256-GCM crypto helper (`google/crypto.ts`). */
export function encryptToken(plaintext: string): string {
  return encrypt(plaintext);
}

/** Decrypt an MCP OAuth token encrypted via `encryptToken`. */
export function decryptToken(ciphertext: string): string {
  return decrypt(ciphertext);
}

function tokenPreview(token: string): string {
  const bare = String(token || '').trim();
  return bare.length >= 8 ? `••••${bare.slice(-4)}` : bare ? '••••' : '••••';
}

// ── URL / SSRF guard (strict HTTPS + public host only) ───────────────────────

/**
 * Digby's canonical external OAuth callback URL for MCP OAuth 2.1.
 * Uses `EXTERNAL_API_PREFIX` so third-party registrations stay stable across
 * the leg (b) prefix migration.
 */
export function mcpOAuthCallbackUrl(env: NodeJS.ProcessEnv = process.env): string {
  return `${publicBaseUrl(env)}${EXTERNAL_API_PREFIX}/user-mcp/oauth/callback`;
}

/**
 * Strict SSRF & HTTPS URL validation for every OAuth metadata, authorization,
 * token, and dynamic registration URL.
 *
 * Unlike `assertUserMcpUrl` (which has opt-in self-host LAN relaxations),
 * discovered OAuth URLs ALWAYS require:
 *  - `https:` scheme only (never `http:`, `file:`, `javascript:`, etc.)
 *  - no embedded authority credentials (`user:pass@host`)
 *  - non-cloud-metadata, non-loopback, non-private, non-link-local, non-CGNAT,
 *    non-multicast IP literals
 *  - public FQDN hostnames (no `localhost`, `*.local`, `*.internal`, single-label)
 */
export function assertSafeMcpOAuthUrl(raw: string, fieldName = 'URL'): URL {
  const s = String(raw ?? '').trim();
  if (!s) throw new McpOAuthError(400, `${fieldName} is required.`, 'invalid_url');
  if (s.length > 2048) throw new McpOAuthError(400, `${fieldName} is too long (max 2,048 characters).`, 'invalid_url');

  let url: URL;
  try {
    url = new URL(s);
  } catch {
    throw new McpOAuthError(400, `${fieldName} is not a valid URL.`, 'invalid_url');
  }

  if (url.protocol !== 'https:') {
    throw new McpOAuthError(400, `${fieldName} must use https:// — insecure scheme "${url.protocol}" is refused.`, 'insecure_url');
  }
  if (url.username || url.password) {
    throw new McpOAuthError(400, `${fieldName} must not embed credentials (user:pass@host is refused).`, 'invalid_url');
  }

  const bare = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!bare) {
    throw new McpOAuthError(400, `${fieldName} is missing a hostname.`, 'invalid_url');
  }
  if (isCloudMetadataAddress(bare) || isCloudMetadataHostname(bare)) {
    throw new McpOAuthError(400, `${fieldName} points to a blocked cloud metadata address (${bare}).`, 'ssrf_blocked');
  }

  const isIpLiteral = /^\d{1,3}(\.\d{1,3}){3}$/.test(bare) || bare.includes(':');
  if (isIpLiteral) {
    if (isBlockedMcpAddress(bare)) {
      throw new McpOAuthError(400, `${fieldName} points to a private, loopback, or link-local address (${bare}).`, 'ssrf_blocked');
    }
    return url;
  }

  if (isBlockedMcpHostname(bare)) {
    throw new McpOAuthError(400, `${fieldName} points to a local or internal hostname (${bare}).`, 'ssrf_blocked');
  }

  return url;
}

/**
 * Pin a dynamic client registration / authorize redirect URI strictly to
 * Digby's own MCP OAuth callback URL (prevents open-redirect / redirect URI
 * hijacking in RFC 7591 registration and authorization requests).
 */
export function assertPinnedMcpRedirectUri(
  redirectUri: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const s = String(redirectUri ?? '').trim();
  if (!s) throw new McpOAuthError(400, 'Redirect URI is required.', 'invalid_redirect_uri');
  let parsed: URL;
  try {
    parsed = new URL(s);
  } catch {
    throw new McpOAuthError(400, 'Redirect URI is not a valid URL.', 'invalid_redirect_uri');
  }
  if (parsed.protocol !== 'https:') {
    throw new McpOAuthError(400, 'Redirect URI must use https://.', 'invalid_redirect_uri');
  }
  if (parsed.username || parsed.password || parsed.hash || parsed.search) {
    throw new McpOAuthError(400, 'Redirect URI must not contain credentials, query params, or fragments.', 'invalid_redirect_uri');
  }

  const expected = new URL(mcpOAuthCallbackUrl(env));
  if (parsed.origin !== expected.origin || parsed.pathname !== expected.pathname) {
    throw new McpOAuthError(
      400,
      `Redirect URI must be pinned to Digby's callback URL (${expected.toString()}).`,
      'invalid_redirect_uri',
    );
  }
  return expected.toString();
}

// ── DNS-rebinding-safe default HTTPS fetch ───────────────────────────────────

type LookupCallback = (err: NodeJS.ErrnoException | null, address?: string | dns.LookupAddress[], family?: number) => void;

function strictOAuthLookup(hostname: string, options: any, callback: LookupCallback): void {
  const opts = typeof options === 'object' && options ? options : {};
  dns.lookup(hostname, { ...opts, all: true }, (err, addresses) => {
    if (err) { callback(err); return; }
    const list = (Array.isArray(addresses) ? addresses : []) as dns.LookupAddress[];
    if (!list.length) {
      callback(Object.assign(new Error(`${hostname} did not resolve`), { code: 'ENOTFOUND' }));
      return;
    }
    if (list.some((a) => isCloudMetadataAddress(a.address) || isBlockedMcpAddress(a.address))) {
      callback(Object.assign(new Error(`${hostname} resolves to a blocked private/internal/metadata address`), { code: 'EMCPBLOCKED' }));
      return;
    }
    if (opts.all) { callback(null, list); return; }
    callback(null, list[0].address, list[0].family);
  });
}

function defaultHttpsFetch(
  urlStr: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<McpOAuthFetchResponse> {
  const parsed = assertSafeMcpOAuthUrl(urlStr, 'OAuth request URL');
  return new Promise((resolve, reject) => {
    const method = (init.method || 'GET').toUpperCase();
    const headers: Record<string, string> = {
      'user-agent': 'Digby-MCP-OAuth/1.0 (+https://digby.ai)',
      accept: 'application/json',
      ...(init.headers ?? {}),
    };
    if (init.body !== undefined) {
      headers['content-length'] = String(Buffer.byteLength(init.body, 'utf8'));
    }

    let settled = false;
    const req = https.request(
      parsed,
      {
        method,
        headers,
        lookup: strictOAuthLookup as any,
        agent: false,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.destroy();
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(new McpOAuthError(502, `OAuth endpoint attempted an unsupported HTTP redirect (${status}).`, 'redirect_refused'));
          }
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_OAUTH_RESPONSE_BYTES) {
            res.destroy();
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              reject(new McpOAuthError(502, 'OAuth endpoint response exceeded size limit.', 'response_too_large'));
            }
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const rawBody = Buffer.concat(chunks).toString('utf8');
          const respHeaders = res.headers;
          resolve({
            ok: status >= 200 && status < 300,
            status,
            headers: {
              get(name: string): string | null {
                const v = respHeaders[name.toLowerCase()];
                return Array.isArray(v) ? (v[0] ?? null) : (typeof v === 'string' ? v : null);
              },
            },
            text: async () => rawBody,
            json: async () => JSON.parse(rawBody),
          });
        });
        res.on('error', (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(new McpOAuthError(502, `OAuth network error: ${err.message}`, 'network_error'));
        });
      },
    );

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(new McpOAuthError(504, 'OAuth endpoint timed out.', 'timeout'));
    }, DEFAULT_HTTP_TIMEOUT_MS);
    (timer as any).unref?.();

    req.on('error', (err: any) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err?.code === 'EMCPBLOCKED') {
        reject(new McpOAuthError(400, err.message, 'ssrf_blocked'));
        return;
      }
      reject(new McpOAuthError(502, `OAuth request failed: ${err?.message ?? err}`, 'network_error'));
    });

    if (init.body !== undefined) req.write(init.body, 'utf8');
    req.end();
  });
}

async function safeFetchJson(
  urlStr: string,
  fieldName: string,
  init: { method?: string; headers?: Record<string, string>; body?: string },
  fetchFn?: McpOAuthFetch,
): Promise<{ status: number; ok: boolean; json: Record<string, unknown> | null; rawText: string }> {
  const safeUrl = assertSafeMcpOAuthUrl(urlStr, fieldName).toString();
  const res = fetchFn
    ? await fetchFn(safeUrl, { ...init, redirect: 'error' })
    : await defaultHttpsFetch(safeUrl, init);

  if (res.status >= 300 && res.status < 400) {
    throw new McpOAuthError(502, `${fieldName} attempted an unsupported HTTP redirect (${res.status}).`, 'redirect_refused');
  }

  const rawText = await res.text();
  if (Buffer.byteLength(rawText, 'utf8') > MAX_OAUTH_RESPONSE_BYTES) {
    throw new McpOAuthError(502, `${fieldName} response exceeded maximum size.`, 'response_too_large');
  }

  let parsed: Record<string, unknown> | null = null;
  if (rawText.trim()) {
    try {
      const val = JSON.parse(rawText);
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        parsed = val as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }
  }
  return { status: res.status, ok: res.ok, json: parsed, rawText };
}

// ── PKCE (RFC 7636 S256) ─────────────────────────────────────────────────────

/** Generate a high-entropy PKCE `code_verifier` (64 base64url chars, RFC 7636 compliant). */
export function generatePkceVerifier(): string {
  return randomBytes(48).toString('base64url');
}

/** Derive the RFC 7636 `S256` `code_challenge` from a `code_verifier`. */
export function computePkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'utf8').digest('base64url');
}

// ── Signed single-use OAuth state store ──────────────────────────────────────

function deriveStateSigningKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  const secret = (env.JWT_SECRET || env.GOOGLE_TOKEN_ENCRYPTION_KEY || '').trim();
  if (!secret) {
    throw new McpOAuthError(503, 'Cannot sign MCP OAuth state: server signing secret is not configured.', 'signing_secret_missing');
  }
  return createHash('sha256')
    .update(`digby-mcp-oauth-state:v1:${secret}`)
    .digest();
}

function signPayloadB64(payloadB64: string, key: Buffer): string {
  return createHmac('sha256', key).update(payloadB64, 'utf8').digest('base64url');
}

const memoryPendingFlows = new Map<string, { flow: McpOAuthPendingFlow; expiresAtMs: number }>();

function pruneMemoryFlows(nowMs: number): void {
  if (memoryPendingFlows.size < 256) return;
  for (const [k, v] of memoryPendingFlows) {
    if (v.expiresAtMs <= nowMs) memoryPendingFlows.delete(k);
  }
}

export const memoryMcpOAuthStateStore: McpOAuthStateStore = {
  async set(nonce: string, flow: McpOAuthPendingFlow, ttlSec: number): Promise<void> {
    const nowMs = Date.now();
    pruneMemoryFlows(nowMs);
    memoryPendingFlows.set(nonce, { flow, expiresAtMs: nowMs + ttlSec * 1000 });
  },
  async consume(nonce: string): Promise<McpOAuthPendingFlow | null> {
    const entry = memoryPendingFlows.get(nonce);
    if (!entry) return null;
    memoryPendingFlows.delete(nonce);
    if (entry.expiresAtMs <= Date.now()) return null;
    return entry.flow;
  },
};

interface EncryptedRedisPendingFlow extends Omit<McpOAuthPendingFlow, 'codeVerifier' | 'clientSecret'> {
  codeVerifierEnc: string;
  clientSecretEnc?: string;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(a) || !/^[0-9a-f]{64}$/i.test(b)) return false;
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function createRedisMcpOAuthStateStore(redis: {
  setEx: (key: string, seconds: number, value: string) => Promise<unknown>;
  getDel?: (key: string) => Promise<string | null>;
  get: (key: string) => Promise<string | null>;
  del: (key: string) => Promise<number | unknown>;
}): McpOAuthStateStore {
  return {
    async set(nonce: string, flow: McpOAuthPendingFlow, ttlSec: number): Promise<void> {
      const { codeVerifier, clientSecret, ...rest } = flow;
      const encryptedPayload: EncryptedRedisPendingFlow = {
        ...rest,
        codeVerifierEnc: encryptToken(codeVerifier),
        ...(clientSecret ? { clientSecretEnc: encryptToken(clientSecret) } : {}),
      };
      await redis.setEx(`${REDIS_STATE_KEY_PREFIX}${nonce}`, ttlSec, JSON.stringify(encryptedPayload));
    },
    async consume(nonce: string): Promise<McpOAuthPendingFlow | null> {
      const key = `${REDIS_STATE_KEY_PREFIX}${nonce}`;
      let raw: string | null = null;
      if (typeof redis.getDel === 'function') {
        raw = await redis.getDel(key);
      } else {
        raw = await redis.get(key);
        if (raw !== null) {
          const deleted = await redis.del(key);
          if (typeof deleted === 'number' && deleted <= 0) return null;
        }
      }
      if (!raw) return null;
      try {
        const stored = JSON.parse(raw) as Partial<EncryptedRedisPendingFlow & McpOAuthPendingFlow>;
        if (!stored || typeof stored !== 'object' || typeof stored.codeVerifierEnc !== 'string') {
          return null;
        }
        const codeVerifier = decryptToken(stored.codeVerifierEnc);
        const clientSecret = typeof stored.clientSecretEnc === 'string'
          ? decryptToken(stored.clientSecretEnc)
          : undefined;
        const { codeVerifierEnc: _cv, clientSecretEnc: _cs, ...rest } = stored;
        return {
          ...(rest as Omit<McpOAuthPendingFlow, 'codeVerifier' | 'clientSecret'>),
          codeVerifier,
          ...(clientSecret ? { clientSecret } : {}),
        };
      } catch {
        return null;
      }
    },
  };
}

let configuredStateStore: McpOAuthStateStore | null = null;

/** Wire the shared Redis state store at app boot (mirrors google-signin.ts). */
export function configureMcpOAuthStateStore(store: McpOAuthStateStore | null): void {
  configuredStateStore = store;
}

/** Test seam: clear keyless in-memory state + single-flight refresh map. */
export function __resetMcpOAuthStateForTests(): void {
  memoryPendingFlows.clear();
  inflightRefreshes.clear();
}

async function resolveStateStore(override?: McpOAuthStateStore): Promise<McpOAuthStateStore> {
  if (override) return override;
  if (configuredStateStore) return configuredStateStore;
  if (process.env.JEST_WORKER_ID && !process.env.REDIS_URL) {
    return memoryMcpOAuthStateStore;
  }
  const { default: redisClient } = await import('../../../config/redis');
  return createRedisMcpOAuthStateStore(redisClient as any);
}

async function resolveServerStore(override?: McpOAuthServerPersistence): Promise<McpOAuthServerPersistence> {
  if (override) return override;
  const store = await import('./user-mcp.store');
  return {
    getServer: store.getServer,
    putServer: store.putServer,
  };
}

async function mintSignedState(
  flow: McpOAuthPendingFlow,
  opts: { stateStore?: McpOAuthStateStore; nowSec?: number; ttlSec?: number; env?: NodeJS.ProcessEnv },
): Promise<string> {
  const key = deriveStateSigningKey(opts.env);
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const ttlSec = opts.ttlSec ?? MCP_OAUTH_STATE_TTL_SEC;
  const nonce = randomBytes(16).toString('hex');
  const payload: SignedStatePayload = {
    v: 1,
    nonce,
    userId: flow.userId,
    serverId: flow.serverId,
    iat: nowSec,
    exp: nowSec + ttlSec,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sigB64 = signPayloadB64(payloadB64, key);

  const store = await resolveStateStore(opts.stateStore);
  await store.set(nonce, flow, ttlSec);
  return `${MCP_OAUTH_STATE_PREFIX}${payloadB64}.${sigB64}`;
}

async function verifyAndConsumeSignedState(
  state: unknown,
  opts: { stateStore?: McpOAuthStateStore; nowSec?: number; env?: NodeJS.ProcessEnv },
): Promise<McpOAuthPendingFlow | null> {
  if (typeof state !== 'string' || !state.startsWith(MCP_OAUTH_STATE_PREFIX)) return null;

  let key: Buffer;
  try {
    key = deriveStateSigningKey(opts.env);
  } catch {
    return null;
  }

  const rest = state.slice(MCP_OAUTH_STATE_PREFIX.length);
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
  if (p.v !== 1) return null;
  if (typeof p.nonce !== 'string' || !/^[0-9a-f]{32}$/.test(p.nonce)) return null;
  if (typeof p.userId !== 'string' || !p.userId) return null;
  if (typeof p.serverId !== 'string' || !p.serverId) return null;
  if (typeof p.iat !== 'number' || typeof p.exp !== 'number') return null;
  if (!Number.isFinite(p.iat) || !Number.isFinite(p.exp)) return null;

  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  if (nowSec > p.exp) return null;
  if (p.iat > nowSec + STATE_CLOCK_SKEW_SEC) return null;

  const store = await resolveStateStore(opts.stateStore);
  const flow = await store.consume(p.nonce);
  if (!flow) return null;
  if (flow.userId !== p.userId || flow.serverId !== p.serverId) return null;
  if (nowSec * 1000 > flow.expiresAtMs) return null;

  return flow;
}

// ── 1. RFC 9728 + RFC 8414 Metadata Discovery ────────────────────────────────

function stringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim());
}

/**
 * Discover OAuth 2.1 metadata for a remote MCP server:
 *  1. RFC 9728 Protected Resource Metadata (`/.well-known/oauth-protected-resource`)
 *  2. RFC 8414 Authorization Server Metadata (`/.well-known/oauth-authorization-server`,
 *     falling back to `/.well-known/openid-configuration` when 404).
 *
 * Every discovered URL is validated via `assertSafeMcpOAuthUrl` before any
 * follow-up request or return.
 */
export async function discoverMcpOAuthMetadata(
  serverUrl: string,
  fetchFn?: McpOAuthFetch,
): Promise<McpOAuthMetadata> {
  const parsedServer = assertSafeMcpOAuthUrl(serverUrl, 'MCP server URL');
  const trimmedPath = parsedServer.pathname.replace(/\/+$/, '');

  // Step 1: RFC 9728 Protected Resource Metadata candidates
  const prmCandidates: string[] = [];
  if (trimmedPath && trimmedPath !== '/') {
    prmCandidates.push(`${parsedServer.origin}/.well-known/oauth-protected-resource${trimmedPath}`);
  }
  prmCandidates.push(`${parsedServer.origin}/.well-known/oauth-protected-resource`);

  let prm: Record<string, unknown> | null = null;
  for (const prmUrl of prmCandidates) {
    const res = await safeFetchJson(prmUrl, 'OAuth protected resource metadata URL', { method: 'GET' }, fetchFn);
    if (res.ok && res.json) {
      prm = res.json;
      break;
    }
    if (res.status !== 404) {
      throw new McpOAuthError(
        502,
        `Protected resource metadata lookup failed with HTTP ${res.status}.`,
        'prm_discovery_failed',
      );
    }
  }

  let authServerOriginUrl: URL = new URL(parsedServer.origin);
  let resource = parsedServer.toString();
  const prmScopes = prm ? stringArray(prm.scopes_supported) : [];

  if (prm) {
    if (typeof prm.resource === 'string' && prm.resource.trim()) {
      resource = assertSafeMcpOAuthUrl(prm.resource, 'Protected resource identifier').toString();
    }
    const authServers = stringArray(prm.authorization_servers);
    if (authServers.length > 0) {
      authServerOriginUrl = assertSafeMcpOAuthUrl(authServers[0], 'Discovered authorization server URL');
    }
  }

  // Step 2: RFC 8414 Authorization Server Metadata candidates
  const asPath = authServerOriginUrl.pathname.replace(/\/+$/, '');
  const asCandidates: string[] = [];
  if (asPath && asPath !== '/') {
    asCandidates.push(`${authServerOriginUrl.origin}/.well-known/oauth-authorization-server${asPath}`);
    asCandidates.push(`${authServerOriginUrl.origin}/.well-known/openid-configuration${asPath}`);
  }
  asCandidates.push(`${authServerOriginUrl.origin}/.well-known/oauth-authorization-server`);
  asCandidates.push(`${authServerOriginUrl.origin}/.well-known/openid-configuration`);

  let asMeta: Record<string, unknown> | null = null;
  let lastStatus = 404;
  for (const asUrl of asCandidates) {
    const res = await safeFetchJson(asUrl, 'OAuth authorization server metadata URL', { method: 'GET' }, fetchFn);
    lastStatus = res.status;
    if (res.ok && res.json) {
      asMeta = res.json;
      break;
    }
    if (res.status !== 404) {
      throw new McpOAuthError(
        502,
        `Authorization server metadata lookup failed with HTTP ${res.status}.`,
        'as_discovery_failed',
      );
    }
  }

  if (!asMeta) {
    throw new McpOAuthError(
      502,
      `Could not discover OAuth authorization server metadata (last HTTP ${lastStatus}).`,
      'as_discovery_not_found',
    );
  }

  if (typeof asMeta.authorization_endpoint !== 'string' || !asMeta.authorization_endpoint.trim()) {
    throw new McpOAuthError(502, 'Authorization server metadata is missing authorization_endpoint.', 'invalid_metadata');
  }
  if (typeof asMeta.token_endpoint !== 'string' || !asMeta.token_endpoint.trim()) {
    throw new McpOAuthError(502, 'Authorization server metadata is missing token_endpoint.', 'invalid_metadata');
  }

  const authorizationEndpoint = assertSafeMcpOAuthUrl(asMeta.authorization_endpoint, 'authorization_endpoint').toString();
  const tokenEndpoint = assertSafeMcpOAuthUrl(asMeta.token_endpoint, 'token_endpoint').toString();
  const registrationEndpoint =
    typeof asMeta.registration_endpoint === 'string' && asMeta.registration_endpoint.trim()
      ? assertSafeMcpOAuthUrl(asMeta.registration_endpoint, 'registration_endpoint').toString()
      : undefined;

  const issuerRaw =
    typeof asMeta.issuer === 'string' && asMeta.issuer.trim()
      ? assertSafeMcpOAuthUrl(asMeta.issuer, 'issuer').toString()
      : authServerOriginUrl.toString();
  const issuer = issuerRaw.replace(/\/+$/, '');

  const codeChallengeMethodsSupported = stringArray(asMeta.code_challenge_methods_supported);
  if (codeChallengeMethodsSupported.length > 0 && !codeChallengeMethodsSupported.includes('S256')) {
    throw new McpOAuthError(
      400,
      'Authorization server does not support PKCE S256 (required by MCP OAuth 2.1).',
      'pkce_s256_unsupported',
    );
  }

  const asScopes = stringArray(asMeta.scopes_supported);
  const scopesSupported = prmScopes.length > 0 ? prmScopes : asScopes;
  const tokenEndpointAuthMethodsSupported = stringArray(asMeta.token_endpoint_auth_methods_supported);

  return {
    resource,
    authorizationServer: authServerOriginUrl.toString(),
    issuer,
    authorizationEndpoint,
    tokenEndpoint,
    ...(registrationEndpoint ? { registrationEndpoint } : {}),
    scopesSupported,
    codeChallengeMethodsSupported,
    tokenEndpointAuthMethodsSupported,
    ...(prm ? { protectedResourceMetadata: prm } : {}),
  };
}

// ── 2. RFC 7591 Dynamic Client Registration (DCR) ────────────────────────────

/**
 * Register Digby dynamically as an OAuth 2.1 client with an MCP authorization
 * server (RFC 7591). Redirect URI is strictly pinned to Digby's callback URL.
 */
export async function registerDynamicOAuthClient(
  registrationEndpoint: string,
  redirectUri: string,
  fetchFn?: McpOAuthFetch,
  env: NodeJS.ProcessEnv = process.env,
): Promise<McpDynamicClientRegistration> {
  const safeEndpoint = assertSafeMcpOAuthUrl(registrationEndpoint, 'registration_endpoint').toString();
  const pinnedRedirectUri = assertPinnedMcpRedirectUri(redirectUri, env);

  const payload = {
    client_name: 'Digby AI',
    client_uri: publicBaseUrl(env),
    redirect_uris: [pinnedRedirectUri],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };

  const res = await safeFetchJson(
    safeEndpoint,
    'registration_endpoint',
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(payload),
    },
    fetchFn,
  );

  if (!res.ok || !res.json) {
    const errDetail =
      typeof res.json?.error_description === 'string'
        ? res.json.error_description
        : typeof res.json?.error === 'string'
          ? res.json.error
          : `HTTP ${res.status}`;
    throw new McpOAuthError(502, `Dynamic client registration failed: ${errDetail.slice(0, 200)}`, 'dcr_failed');
  }

  const clientId = typeof res.json.client_id === 'string' ? res.json.client_id.trim() : '';
  if (!clientId) {
    throw new McpOAuthError(502, 'Dynamic client registration response did not include client_id.', 'dcr_invalid_response');
  }

  const returnedRedirects = stringArray(res.json.redirect_uris);
  if (returnedRedirects.length > 0 && !returnedRedirects.includes(pinnedRedirectUri)) {
    throw new McpOAuthError(
      502,
      'Dynamic client registration returned redirect_uris that do not match Digby callback URL.',
      'dcr_redirect_mismatch',
    );
  }

  const clientSecret =
    typeof res.json.client_secret === 'string' && res.json.client_secret.trim()
      ? res.json.client_secret.trim()
      : undefined;

  return {
    clientId,
    ...(clientSecret ? { clientSecret } : {}),
    ...(typeof res.json.client_id_issued_at === 'number' ? { clientIdIssuedAt: res.json.client_id_issued_at } : {}),
    ...(typeof res.json.client_secret_expires_at === 'number' ? { clientSecretExpiresAt: res.json.client_secret_expires_at } : {}),
    registrationEndpoint: safeEndpoint,
    redirectUri: pinnedRedirectUri,
    ...(typeof res.json.token_endpoint_auth_method === 'string'
      ? { tokenEndpointAuthMethod: res.json.token_endpoint_auth_method }
      : {}),
  };
}

// ── 3. Start OAuth 2.1 + PKCE Flow ───────────────────────────────────────────

/**
 * Start an MCP OAuth 2.1 authorization code + PKCE (S256) flow:
 *  - Discovers RFC 9728 / RFC 8414 metadata (with strict SSRF checks).
 *  - Performs RFC 7591 Dynamic Client Registration when `clientId` is omitted.
 *  - Generates PKCE S256 (`code_verifier` stored server-side only).
 *  - Mints a signed single-use HMAC-SHA256 `state` token.
 *  - Returns `{ authorizeUrl, state, clientId, metadata }`.
 */
export async function startMcpOAuthFlow(
  input: StartMcpOAuthFlowInput,
): Promise<StartMcpOAuthFlowResult> {
  const userId = String(input.userId || '').trim();
  const serverId = String(input.serverId || '').trim();
  if (!userId || !serverId) {
    throw new McpOAuthError(400, 'userId and serverId are required to start MCP OAuth.', 'invalid_input');
  }

  const env = input.env ?? process.env;
  const safeServerUrl = assertSafeMcpOAuthUrl(input.serverUrl, 'MCP server URL').toString();
  const redirectUri = input.redirectUri
    ? assertPinnedMcpRedirectUri(input.redirectUri, env)
    : mcpOAuthCallbackUrl(env);

  const metadata = await discoverMcpOAuthMetadata(safeServerUrl, input.fetchFn);

  let clientId = (input.clientId || '').trim();
  let clientSecret = input.clientSecret?.trim() || undefined;
  if (!clientId) {
    if (!metadata.registrationEndpoint) {
      throw new McpOAuthError(
        400,
        'MCP server does not advertise a dynamic client registration endpoint — provide a clientId.',
        'dcr_unavailable',
      );
    }
    const dcr = await registerDynamicOAuthClient(metadata.registrationEndpoint, redirectUri, input.fetchFn, env);
    clientId = dcr.clientId;
    clientSecret = dcr.clientSecret;
  }

  const codeVerifier = generatePkceVerifier();
  const codeChallenge = computePkceChallenge(codeVerifier);
  const bindingCookieToken = randomBytes(32).toString('hex');
  const bindingHash = sha256Hex(bindingCookieToken);
  const scopes = (input.scopes && input.scopes.length > 0 ? input.scopes : metadata.scopesSupported)
    .map((s) => s.trim())
    .filter(Boolean);

  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  const nowMs = nowSec * 1000;
  const pendingFlow: McpOAuthPendingFlow = {
    userId,
    serverId,
    serverUrl: safeServerUrl,
    resource: metadata.resource,
    issuer: metadata.issuer,
    authorizationEndpoint: metadata.authorizationEndpoint,
    tokenEndpoint: metadata.tokenEndpoint,
    ...(metadata.registrationEndpoint ? { registrationEndpoint: metadata.registrationEndpoint } : {}),
    clientId,
    ...(clientSecret ? { clientSecret } : {}),
    redirectUri,
    codeVerifier,
    bindingHash,
    scopes,
    createdAtMs: nowMs,
    expiresAtMs: nowMs + MCP_OAUTH_STATE_TTL_SEC * 1000,
  };

  const state = await mintSignedState(pendingFlow, {
    stateStore: input.stateStore,
    nowSec,
    env,
  });

  const authUrl = new URL(metadata.authorizationEndpoint);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', clientId);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('resource', metadata.resource);
  if (scopes.length > 0) {
    authUrl.searchParams.set('scope', scopes.join(' '));
  }

  return {
    authorizeUrl: authUrl.toString(),
    state,
    bindingCookieToken,
    clientId,
    metadata,
  };
}

// ── 4. Complete OAuth Callback + Encrypt & Persist Tokens ────────────────────

/**
 * Mirror `user-mcp.store.ts` `encryptSecret` with pure `node:crypto` so
 * `mcp-oauth.service.ts` never imports `user-mcp.store.ts` (which pulls
 * `config/database` → `config/env`) when a caller provides `serverStore`.
 */
function tryEncryptLegacyAuthHeader(headerValue: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const secret = (env.JWT_SECRET || '').trim();
  if (!secret) return null;
  try {
    const key = createHash('sha256').update(`digby-user-mcp:${secret}`).digest();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([cipher.update(headerValue, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), enc]).toString('base64');
  } catch {
    return null;
  }
}

/**
 * Complete the MCP OAuth 2.1 callback:
 *  - Verifies timing-safe HMAC-SHA256 `state` and atomically consumes its nonce.
 *  - Exchanges `code` + server-side PKCE `code_verifier` at `tokenEndpoint`.
 *  - Encrypts access/refresh tokens (and dynamic client secret) via `encryptToken`
 *    (`google/crypto.ts`).
 *  - Persists OAuth state onto the user's `StoredMcpServer` record.
 */
export async function completeMcpOAuthCallback(
  input: CompleteMcpOAuthCallbackInput,
): Promise<CompleteMcpOAuthCallbackResult> {
  const code = String(input.code || '').trim();
  const state = String(input.state || '').trim();
  if (!code || !state) {
    throw new McpOAuthError(400, 'Missing authorization code or OAuth state.', 'invalid_callback');
  }
  const bindingCookie = typeof input.bindingCookie === 'string' ? input.bindingCookie.trim() : '';
  if (!bindingCookie) {
    throw new McpOAuthError(
      403,
      'Missing OAuth browser session binding cookie. Start the connection again from this browser.',
      'session_binding_mismatch',
    );
  }

  const env = input.env ?? process.env;
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  const pending = await verifyAndConsumeSignedState(state, {
    stateStore: input.stateStore,
    nowSec,
    env,
  });
  if (!pending) {
    throw new McpOAuthError(400, 'Invalid, expired, or already-used OAuth state.', 'invalid_state');
  }
  if (!pending.bindingHash || !timingSafeHexEqual(sha256Hex(bindingCookie), pending.bindingHash)) {
    throw new McpOAuthError(
      403,
      'OAuth callback browser session does not match the initiating session.',
      'session_binding_mismatch',
    );
  }

  const safeTokenEndpoint = assertSafeMcpOAuthUrl(pending.tokenEndpoint, 'token_endpoint').toString();
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: pending.redirectUri,
    client_id: pending.clientId,
    code_verifier: pending.codeVerifier,
    resource: pending.resource,
  });
  if (pending.clientSecret) {
    form.set('client_secret', pending.clientSecret);
  }

  const tokenRes = await safeFetchJson(
    safeTokenEndpoint,
    'token_endpoint',
    {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: form.toString(),
    },
    input.fetchFn,
  );

  if (!tokenRes.ok || !tokenRes.json) {
    const errDetail =
      typeof tokenRes.json?.error_description === 'string'
        ? tokenRes.json.error_description
        : typeof tokenRes.json?.error === 'string'
          ? tokenRes.json.error
          : `HTTP ${tokenRes.status}`;
    throw new McpOAuthError(502, `OAuth token exchange failed: ${errDetail.slice(0, 200)}`, 'token_exchange_failed');
  }

  const accessToken = typeof tokenRes.json.access_token === 'string' ? tokenRes.json.access_token.trim() : '';
  if (!accessToken) {
    throw new McpOAuthError(502, 'OAuth token response did not include an access_token.', 'invalid_token_response');
  }

  const refreshToken =
    typeof tokenRes.json.refresh_token === 'string' && tokenRes.json.refresh_token.trim()
      ? tokenRes.json.refresh_token.trim()
      : null;
  const tokenTypeRaw = typeof tokenRes.json.token_type === 'string' && tokenRes.json.token_type.trim()
    ? tokenRes.json.token_type.trim()
    : 'Bearer';
  const tokenType = tokenTypeRaw.toLowerCase() === 'bearer' ? 'Bearer' : tokenTypeRaw;

  const expiresIn = Number(tokenRes.json.expires_in);
  const nowMs = nowSec * 1000;
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0
    ? new Date(nowMs + expiresIn * 1000).toISOString()
    : null;

  const grantedScopes =
    typeof tokenRes.json.scope === 'string' && tokenRes.json.scope.trim()
      ? tokenRes.json.scope.trim().split(/\s+/).filter(Boolean)
      : pending.scopes;

  const serverStore = await resolveServerStore(input.serverStore);
  const server = await serverStore.getServer(pending.userId, pending.serverId);
  if (!server) {
    throw new McpOAuthError(404, 'MCP server not found for this user.', 'server_not_found');
  }

  const accessTokenEnc = encryptToken(accessToken);
  const refreshTokenEnc = refreshToken ? encryptToken(refreshToken) : null;
  const clientSecretEnc = pending.clientSecret ? encryptToken(pending.clientSecret) : null;
  const legacyAuthEnc = tryEncryptLegacyAuthHeader(`${tokenType} ${accessToken}`, env);

  const updated: StoredMcpServer = {
    ...server,
    authHeader: 'Authorization',
    authEnc: legacyAuthEnc ?? server.authEnc,
    authPreview: tokenPreview(accessToken),
    oauth: {
      issuer: pending.issuer,
      resource: pending.resource,
      authorizationEndpoint: pending.authorizationEndpoint,
      tokenEndpoint: safeTokenEndpoint,
      registrationEndpoint: pending.registrationEndpoint ?? null,
      clientId: pending.clientId,
      clientSecretEnc,
      scopes: grantedScopes,
      accessTokenEnc,
      refreshTokenEnc,
      tokenType,
      expiresAt,
      connectedAt: nowIso,
      updatedAt: nowIso,
    },
    updatedAt: nowIso,
  };

  await serverStore.putServer(updated);

  return {
    userId: pending.userId,
    serverId: pending.serverId,
    tokenType,
    scopes: grantedScopes,
    expiresAt,
    hasRefreshToken: Boolean(refreshTokenEnc),
  };
}

// ── 5. Automatic Token Refresh (single-flight per server) ────────────────────

const inflightRefreshes = new Map<string, Promise<RefreshMcpOAuthTokenResult>>();

/**
 * Return a valid decrypted OAuth access token for a user's MCP server,
 * automatically refreshing via `refresh_token` when the stored token is within
 * `refreshBufferMs` (default 5 min) of expiry (or when `force: true`).
 *
 * Single-flight per `(userId, serverId)` so concurrent tool calls do not race
 * a rotating OAuth 2.1 refresh token.
 */
export async function refreshMcpOAuthToken(
  input: RefreshMcpOAuthTokenInput,
): Promise<RefreshMcpOAuthTokenResult> {
  const userId = String(input.userId || '').trim();
  const serverId = String(input.serverId || '').trim();
  const serverStore = await resolveServerStore(input.serverStore);
  const server = await serverStore.getServer(userId, serverId);
  if (!server || !server.oauth) {
    throw new McpOAuthError(404, 'MCP server does not have an OAuth connection.', 'oauth_not_connected');
  }

  const oauth = server.oauth;
  const nowMs = input.nowMs ?? Date.now();
  const bufferMs = input.refreshBufferMs ?? DEFAULT_REFRESH_BUFFER_MS;
  const expMs = oauth.expiresAt ? Date.parse(oauth.expiresAt) : NaN;
  const needsRefresh = input.force === true || (Number.isFinite(expMs) && expMs - nowMs <= bufferMs);

  if (!needsRefresh) {
    return {
      accessToken: decryptToken(oauth.accessTokenEnc),
      tokenType: oauth.tokenType || 'Bearer',
      expiresAt: oauth.expiresAt,
      refreshed: false,
    };
  }

  const flightKey = `${userId}:${serverId}`;
  const existing = inflightRefreshes.get(flightKey);
  if (existing) return existing;

  const promise = doRefreshMcpOAuthToken(server, serverStore, {
    fetchFn: input.fetchFn,
    nowMs,
    env: input.env,
  }).finally(() => {
    inflightRefreshes.delete(flightKey);
  });

  inflightRefreshes.set(flightKey, promise);
  return promise;
}

async function doRefreshMcpOAuthToken(
  server: StoredMcpServer,
  serverStore: McpOAuthServerPersistence,
  opts: { fetchFn?: McpOAuthFetch; nowMs: number; env?: NodeJS.ProcessEnv },
): Promise<RefreshMcpOAuthTokenResult> {
  const oauth = server.oauth!;
  if (!oauth.refreshTokenEnc) {
    throw new McpOAuthError(
      401,
      'MCP OAuth access token expired and no refresh token is stored — reconnect OAuth.',
      'no_refresh_token',
    );
  }

  const safeTokenEndpoint = assertSafeMcpOAuthUrl(oauth.tokenEndpoint, 'token_endpoint').toString();
  const refreshToken = decryptToken(oauth.refreshTokenEnc);
  const clientSecret = oauth.clientSecretEnc ? decryptToken(oauth.clientSecretEnc) : undefined;

  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: oauth.clientId,
  });
  if (oauth.resource) form.set('resource', oauth.resource);
  if (clientSecret) form.set('client_secret', clientSecret);

  const tokenRes = await safeFetchJson(
    safeTokenEndpoint,
    'token_endpoint',
    {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: form.toString(),
    },
    opts.fetchFn,
  );

  if (!tokenRes.ok || !tokenRes.json) {
    const errCode = typeof tokenRes.json?.error === 'string' ? tokenRes.json.error : '';
    const errDetail =
      typeof tokenRes.json?.error_description === 'string'
        ? tokenRes.json.error_description
        : errCode || `HTTP ${tokenRes.status}`;
    const status = errCode === 'invalid_grant' || tokenRes.status === 401 ? 401 : 502;
    throw new McpOAuthError(status, `MCP OAuth token refresh failed: ${errDetail.slice(0, 200)}`, errCode || 'token_refresh_failed');
  }

  const accessToken = typeof tokenRes.json.access_token === 'string' ? tokenRes.json.access_token.trim() : '';
  if (!accessToken) {
    throw new McpOAuthError(502, 'OAuth refresh response did not include an access_token.', 'invalid_token_response');
  }

  const rotatedRefresh =
    typeof tokenRes.json.refresh_token === 'string' && tokenRes.json.refresh_token.trim()
      ? tokenRes.json.refresh_token.trim()
      : null;

  const tokenTypeRaw = typeof tokenRes.json.token_type === 'string' && tokenRes.json.token_type.trim()
    ? tokenRes.json.token_type.trim()
    : oauth.tokenType || 'Bearer';
  const tokenType = tokenTypeRaw.toLowerCase() === 'bearer' ? 'Bearer' : tokenTypeRaw;

  const expiresIn = Number(tokenRes.json.expires_in);
  const nowIso = new Date(opts.nowMs).toISOString();
  const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0
    ? new Date(opts.nowMs + expiresIn * 1000).toISOString()
    : null;

  const scopes =
    typeof tokenRes.json.scope === 'string' && tokenRes.json.scope.trim()
      ? tokenRes.json.scope.trim().split(/\s+/).filter(Boolean)
      : oauth.scopes;

  const accessTokenEnc = encryptToken(accessToken);
  const refreshTokenEnc = rotatedRefresh ? encryptToken(rotatedRefresh) : oauth.refreshTokenEnc;
  const legacyAuthEnc = tryEncryptLegacyAuthHeader(`${tokenType} ${accessToken}`, opts.env);

  const updated: StoredMcpServer = {
    ...server,
    authHeader: 'Authorization',
    authEnc: legacyAuthEnc ?? server.authEnc,
    authPreview: tokenPreview(accessToken),
    oauth: {
      ...oauth,
      scopes,
      accessTokenEnc,
      refreshTokenEnc,
      tokenType,
      expiresAt,
      updatedAt: nowIso,
    },
    updatedAt: nowIso,
  };

  await serverStore.putServer(updated);

  return {
    accessToken,
    tokenType,
    expiresAt,
    refreshed: true,
  };
}
