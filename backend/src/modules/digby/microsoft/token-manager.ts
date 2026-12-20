/**
 * Microsoft 365 token manager (AGT-3).
 *
 * Loads the user's connection, decrypts (google/crypto.ts — the same AES-256-GCM
 * helper and GOOGLE_TOKEN_ENCRYPTION_KEY that Google, Xero and Plaid use),
 * refreshes when the access token is within 5 minutes of expiry, and stores
 * the rotated refresh token Microsoft returns on every refresh (unlike Google,
 * the identity platform ROTATES refresh tokens — keeping the old one works for
 * a while and then silently stops).
 *
 * One connection per user in this version (the row is unique on userId).
 *
 * Refresh failures:
 *  - invalid_grant (revoked consent, expired / reused refresh token, password
 *    reset): the grant is dead — the row is DELETED (the Google rule) and the
 *    user reconnects.
 *  - invalid_client / unauthorized_client: the APP is misconfigured or its
 *    secret expired. Says nothing about the user's grant, so the row is KEPT;
 *    refreshes are latched off process-wide for MS_REFRESH_LATCH_MS (6 h) with
 *    ONE error line, so an expired client secret does not flood the logs on
 *    every tool call (the google/token-manager.ts disabled_client lesson).
 *  - anything else (network, 5xx, interaction_required): null this time, row kept.
 * Concurrent refreshes of the same row share one request (single-flight).
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { encrypt, decrypt } from '../google/crypto';
import {
  microsoftClientId, microsoftClientSecret, microsoftGraphConfigured, microsoftTenant, microsoftTokenUrl,
} from './microsoft-config';
import { parseMicrosoftScopeString, normalizeMicrosoftScope, MICROSOFT_ALL_SCOPES } from './microsoft-scopes';

const REFRESH_BUFFER_MS = 5 * 60 * 1000;
const REFRESH_TIMEOUT_MS = 15_000;
const CLIENT_LATCH_DEFAULT_MS = 6 * 60 * 60 * 1000;

export interface MicrosoftTokenRow {
  id: string;
  userId: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
  scopes: string[];
  email: string | null;
  displayName: string | null;
  disabledFeatures: string[];
  createdAt: Date;
  updatedAt?: Date;
}

export type MicrosoftTokenResolution =
  | { ok: true; token: string; row: MicrosoftTokenRow }
  | { ok: false; reason: 'not_configured' | 'not_connected' | 'refresh_failed'; message: string };

let clientLatchUntil = 0;
export function microsoftClientLatched(at: number = Date.now()): boolean { return at < clientLatchUntil; }
export function __resetMicrosoftTokenStateForTests(): void { clientLatchUntil = 0; inflight.clear(); }
function clientLatchMs(): number {
  const raw = Number(process.env.MS_REFRESH_LATCH_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : CLIENT_LATCH_DEFAULT_MS;
}

const inflight = new Map<string, Promise<string | null>>();

/** The user's connection row (encrypted), or null. Never throws. */
export async function getMicrosoftConnection(userId: string): Promise<MicrosoftTokenRow | null> {
  try {
    return (await prisma.microsoftOAuthToken.findUnique({ where: { userId } })) as MicrosoftTokenRow | null;
  } catch (err: any) {
    logger.warn(`Microsoft: connection lookup failed for userId=${userId}: ${err?.message || err}`);
    return null;
  }
}

export async function hasMicrosoftConnected(userId: string): Promise<boolean> {
  return (await getMicrosoftConnection(userId)) !== null;
}

/** A live access token for the user's connection, distinguishing WHY there is none. */
export async function getValidMicrosoftToken(userId: string): Promise<MicrosoftTokenResolution> {
  if (!microsoftGraphConfigured()) {
    return { ok: false, reason: 'not_configured', message: 'Microsoft 365 is not set up on this Digby instance (an admin sets MS_GRAPH_CLIENT_ID) — reconnecting will not help.' };
  }
  const row = await getMicrosoftConnection(userId);
  if (!row) {
    return { ok: false, reason: 'not_connected', message: 'Microsoft 365 is not connected — the user connects it in Account → Integrations → Microsoft 365.' };
  }
  try {
    if (row.expiresAt.getTime() - Date.now() > REFRESH_BUFFER_MS) {
      return { ok: true, token: decrypt(row.accessToken), row };
    }
    const refreshed = await refreshMicrosoftToken(row);
    if (refreshed) return { ok: true, token: refreshed, row };
  } catch (err: any) {
    logger.error(`Microsoft: token read failed for userId=${userId}: ${err?.message || err}`);
  }
  return { ok: false, reason: 'refresh_failed', message: 'Microsoft 365 is connected but its access token could not be refreshed — the user reconnects it in Account → Integrations → Microsoft 365.' };
}

/** Refresh one row (single-flight per row id). Resolves the new access token or null. */
export function refreshMicrosoftToken(row: MicrosoftTokenRow): Promise<string | null> {
  const existing = inflight.get(row.id);
  if (existing) return existing;
  const p = doRefresh(row).finally(() => inflight.delete(row.id));
  inflight.set(row.id, p);
  return p;
}

/** The scope list sent with a refresh: what the row holds, limited to scopes this integration requests. */
function refreshScope(row: MicrosoftTokenRow): string {
  const known = new Map(MICROSOFT_ALL_SCOPES.map((s) => [normalizeMicrosoftScope(s), s] as const));
  const out = new Set<string>(['offline_access']);
  for (const s of row.scopes ?? []) {
    const canon = known.get(normalizeMicrosoftScope(s));
    if (canon) out.add(canon);
  }
  return [...out].join(' ');
}

async function doRefresh(row: MicrosoftTokenRow): Promise<string | null> {
  if (microsoftClientLatched()) return null;
  const tenant = microsoftTenant();
  const clientId = microsoftClientId();
  if (!clientId || !tenant) return null;

  let refreshToken: string;
  try {
    refreshToken = decrypt(row.refreshToken);
  } catch (err: any) {
    logger.error(`Microsoft: refresh token for userId=${row.userId} could not be decrypted: ${err?.message || err}`);
    return null;
  }

  const form = new URLSearchParams({
    client_id: clientId,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    scope: refreshScope(row),
  });
  const secret = microsoftClientSecret();
  if (secret) form.set('client_secret', secret);

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REFRESH_TIMEOUT_MS);
  if (typeof (timer as any).unref === 'function') (timer as any).unref();
  let res: Response;
  try {
    res = await globalThis.fetch(microsoftTokenUrl(tenant), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: form.toString(),
      signal: ctrl.signal,
    });
  } catch (err: any) {
    logger.warn(`Microsoft: token refresh for userId=${row.userId} did not reach the identity platform: ${err?.message || err}`);
    return null;
  } finally {
    clearTimeout(timer);
  }

  let body: any = {};
  try { body = await res.json(); } catch { body = {}; }

  if (!res.ok || !body?.access_token) {
    const code = String(body?.error || `http_${res.status}`);
    if (code === 'invalid_client' || code === 'unauthorized_client') {
      const ms = clientLatchMs();
      if (ms > 0 && !microsoftClientLatched()) {
        clientLatchUntil = Date.now() + ms;
        logger.error(`Microsoft: token refresh failed (${code}) — the app registration's client id/secret is rejected (an expired MS_GRAPH_CLIENT_SECRET?). Refreshes paused for ${ms} ms; user grants are kept.`);
      }
      return null;
    }
    if (code === 'invalid_grant') {
      logger.warn(`Microsoft: refresh grant is no longer valid for userId=${row.userId} — removing the connection (the user must reconnect).`);
      try {
        await prisma.microsoftOAuthToken.delete({ where: { id: row.id } });
        const { invalidateIntegrationStatusCache } = await import('../langgraph/integration-status-cache');
        await invalidateIntegrationStatusCache(row.userId);
      } catch { /* already gone */ }
      return null;
    }
    logger.warn(`Microsoft: token refresh failed for userId=${row.userId}: ${code}`);
    return null;
  }

  const accessToken = String(body.access_token);
  const expiresIn = Number(body.expires_in) > 0 ? Number(body.expires_in) : 3600;
  const data: Record<string, unknown> = {
    accessToken: encrypt(accessToken),
    expiresAt: new Date(Date.now() + expiresIn * 1000),
  };
  if (typeof body.refresh_token === 'string' && body.refresh_token) data.refreshToken = encrypt(body.refresh_token);
  const scopes = parseMicrosoftScopeString(body.scope);
  if (scopes.length) data.scopes = scopes;
  try {
    await prisma.microsoftOAuthToken.update({ where: { id: row.id }, data });
  } catch (err: any) {
    // The token is still good for this call; the next call refreshes again.
    logger.warn(`Microsoft: refreshed token for userId=${row.userId} could not be stored: ${err?.message || err}`);
  }
  return accessToken;
}
