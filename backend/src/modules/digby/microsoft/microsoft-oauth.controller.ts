/**
 * Microsoft 365 OAuth controller (AGT-3) — Microsoft identity platform v2.0,
 * authorization code flow with PKCE (S256). No MSAL: plain `fetch`.
 *
 *   GET    /api/digby/microsoft/auth        start (browser redirect; ?token= auth; ?features=mail,calendar,…; ?sync=personal|org adds AGT-8's read-only work-sync scopes)
 *   GET    /api/digby/microsoft/callback    the identity platform's redirect (public)
 *   GET    /api/digby/microsoft/status      configured / connected / account / granted scopes / per-feature state
 *   PATCH  /api/digby/microsoft/features    turn ONE feature group on or off for the caller's connection
 *   DELETE /api/digby/microsoft/disconnect  delete the stored connection
 *
 * State: a random 32-byte `state` keys a Redis entry {userId, codeVerifier,
 * features} for 10 minutes, consumed on first read (single use — a replayed
 * callback finds nothing). The verifier never leaves the server; the browser
 * only ever carries its S256 challenge.
 *
 * Callback errors redirect to Account → Integrations with
 * `microsoft=error&reason=<code>` — a fixed vocabulary, never the identity
 * platform's raw error_description (which can carry trace ids and is not
 * ours to reflect into a URL).
 *
 * Disconnect deletes the row. Microsoft has no per-app delegated token
 * revocation endpoint (revokeSignInSessions signs the user out EVERYWHERE), so
 * the response tells the user where to remove the app's consent themselves.
 */

import { Request, Response, NextFunction } from 'express';
import { randomBytes, createHash } from 'crypto';
import prisma from '../../../config/database';
import redisClient from '../../../config/redis';
import { stashOAuthReturnTo, takeOAuthReturnTo, withConnectedMarker, oauthSuccessRedirect } from '../integrations/oauth-return';
import logger from '../../../utils/logger';
import { encrypt, EncryptionKeyError } from '../google/crypto';
import { invalidateIntegrationStatusCache } from '../langgraph/integration-status-cache';
import {
  microsoftAuthorizeUrl, microsoftClientId, microsoftClientSecret, microsoftConfigProblem, microsoftFrontendUrl,
  microsoftGraphConfigured, microsoftRedirectUri, microsoftTenant, microsoftTokenUrl,
} from './microsoft-config';
import {
  MICROSOFT_FEATURES, MICROSOFT_FEATURE_LABELS, MicrosoftFeature, adminMicrosoftFeatures, featureGranted,
  microsoftFeatureView, parseMicrosoftFeatureList, parseMicrosoftScopeString, scopesForFeatures, canonicalMicrosoftScope,
} from './microsoft-scopes';
import { graphRequest } from './graph-client';
import { microsoftSyncScopesFor } from '../work-sync/work-sync-scopes';

/**
 * AGT-8: `?sync=personal|org` adds work sync's read-only scopes to THIS consent
 * (incremental — requested only when the user turns "Sync my files" on, or an
 * admin connects an org source). The UI passes the features already on, so
 * the consent never narrows or silently widens the connection.
 */
function syncScopesFromQuery(q: unknown): string[] {
  return q === 'personal' || q === 'org' ? microsoftSyncScopesFor(q) : [];
}

const STATE_TTL_S = 600;
const STATE_KEY = (state: string) => `ms_oauth_state:${state}`;
const TOKEN_TIMEOUT_MS = 15_000;

interface OAuthStateData {
  userId: string;
  codeVerifier: string;
  features: MicrosoftFeature[];
  /** AGT-8: allowlisted work-sync scopes added to this consent (work-sync-scopes.ts) — [] otherwise. */
  extraScopes?: string[];
}

export function generateCodeVerifier(): string {
  // RFC 7636: 43–128 unreserved characters. 64 random bytes → 86 base64url chars.
  return randomBytes(64).toString('base64url');
}

export function codeChallengeFromVerifier(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

async function storeState(state: string, data: OAuthStateData): Promise<void> {
  await redisClient.setEx(STATE_KEY(state), STATE_TTL_S, JSON.stringify(data));
}

/** Single use: read and delete in one step where the client supports it. */
async function consumeState(state: string): Promise<OAuthStateData | null> {
  if (!/^[0-9a-f]{64}$/.test(state)) return null;
  const key = STATE_KEY(state);
  let raw: string | null = null;
  const client: any = redisClient;
  if (typeof client.getDel === 'function') {
    raw = await client.getDel(key);
  } else {
    raw = await client.get(key);
    if (raw) await client.del(key);
  }
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as Partial<OAuthStateData>;
    if (!p.userId || !p.codeVerifier) return null;
    const allowed = new Set([...microsoftSyncScopesFor('personal'), ...microsoftSyncScopesFor('org')]);
    const extraScopes = Array.isArray(p.extraScopes) ? p.extraScopes.filter((x): x is string => typeof x === 'string' && allowed.has(x)) : [];
    return { userId: p.userId, codeVerifier: p.codeVerifier, features: parseMicrosoftFeatureList((p.features ?? []).join(',')), extraScopes };
  } catch {
    return null;
  }
}

/** The identity platform's `error` / `error_description` → our fixed reason vocabulary. */
export function callbackErrorReason(error: string, description: string): string {
  const e = String(error ?? '').toLowerCase();
  const d = String(description ?? '');
  if (/AADSTS65001|AADSTS90094|AADSTS90095|admin(istrator)? (consent|approval)/i.test(d)) return 'admin_consent_required';
  if (/AADSTS50020|AADSTS50194|AADSTS700016|AADSTS500200/i.test(d)) return 'tenant_not_allowed';
  if (e === 'access_denied') return 'access_denied';
  if (e === 'consent_required' || e === 'interaction_required') return 'consent_required';
  if (e === 'invalid_scope') return 'invalid_scope';
  if (e === 'unauthorized_client' || e === 'invalid_client' || e === 'invalid_request') return 'app_misconfigured';
  return 'oauth_error';
}

function integrationsUrl(params: string): string {
  return `${microsoftFrontendUrl()}/account?tab=integrations&${params}`;
}

const featureView = microsoftFeatureView;

export class MicrosoftOAuthController {
  /** GET /auth — redirect to the identity platform's consent screen. */
  async startAuth(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required. Please log in to connect Microsoft 365.' });
        return;
      }
      if (!microsoftGraphConfigured()) {
        const problem = microsoftConfigProblem();
        logger.warn(`Microsoft OAuth: not configured (${problem})`);
        res.redirect(integrationsUrl(`microsoft=not_configured${problem === 'tenant' ? '&reason=tenant' : ''}`));
        return;
      }
      const admin = adminMicrosoftFeatures();
      const extraScopes = syncScopesFromQuery(req.query.sync);
      // A work-sync consent with no features listed asks for the base + sync scopes only — never every feature.
      const asked = typeof req.query.features === 'string' ? parseMicrosoftFeatureList(req.query.features) : extraScopes.length ? [] : admin;
      const features = asked.filter((f) => admin.includes(f));

      const state = randomBytes(32).toString('hex');
      const codeVerifier = generateCodeVerifier();
      await storeState(state, { userId: req.user.id, codeVerifier, features, extraScopes });
      await stashOAuthReturnTo('microsoft', state, req.query.returnTo, req.user.id);

      const params = new URLSearchParams({
        client_id: microsoftClientId(),
        response_type: 'code',
        redirect_uri: microsoftRedirectUri(),
        response_mode: 'query',
        scope: [...new Set([...scopesForFeatures(features), ...extraScopes])].join(' '),
        state,
        code_challenge: codeChallengeFromVerifier(codeVerifier),
        code_challenge_method: 'S256',
        prompt: 'select_account',
      });
      logger.info(`Microsoft OAuth: starting flow for userId=${req.user.id} features=${features.join(',') || '(base only)'}${extraScopes.length ? ` +work-sync(${extraScopes.length})` : ''}`);
      res.redirect(`${microsoftAuthorizeUrl(microsoftTenant()!)}?${params}`);
    } catch (error: any) {
      logger.error(`Microsoft OAuth startAuth error: ${error?.message || error}`);
      next(error);
    }
  }

  /** GET /callback — exchange the code (with the PKCE verifier), store encrypted tokens. */
  async handleCallback(req: Request, res: Response, _next: NextFunction) {
    const q = req.query as Record<string, string | undefined>;
    const code = typeof q.code === 'string' ? q.code : '';
    const state = typeof q.state === 'string' ? q.state : '';
    const fail = (reason: string) => res.redirect(integrationsUrl(`microsoft=error&reason=${encodeURIComponent(reason)}`));

    if (!microsoftGraphConfigured()) {
      res.redirect(integrationsUrl('microsoft=not_configured'));
      return;
    }
    try {
      if (q.error) {
        if (state) await consumeState(state).catch(() => null); // burn it either way
        const reason = callbackErrorReason(String(q.error), String(q.error_description ?? ''));
        logger.warn(`Microsoft OAuth callback error: ${String(q.error).slice(0, 60)} → ${reason}`);
        fail(reason);
        return;
      }
      if (!code || !state) { fail('missing_code'); return; }

      const stateData = await consumeState(state);
      if (!stateData) { fail('invalid_state'); return; }
      const { userId, codeVerifier, features } = stateData;
      const extraScopes = stateData.extraScopes ?? [];

      const form = new URLSearchParams({
        client_id: microsoftClientId(),
        grant_type: 'authorization_code',
        code,
        redirect_uri: microsoftRedirectUri(),
        code_verifier: codeVerifier,
        scope: [...new Set([...scopesForFeatures(features), ...extraScopes])].join(' '),
      });
      const secret = microsoftClientSecret();
      if (secret) form.set('client_secret', secret);

      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), TOKEN_TIMEOUT_MS);
      let tokenRes: Awaited<ReturnType<typeof fetch>>;
      try {
        tokenRes = await globalThis.fetch(microsoftTokenUrl(microsoftTenant()!), {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          body: form.toString(),
          signal: ctrl.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      let tok: any = {};
      try { tok = await tokenRes.json(); } catch { tok = {}; }
      if (!tokenRes.ok || !tok?.access_token) {
        const errCode = String(tok?.error || `http_${tokenRes.status}`);
        logger.warn(`Microsoft OAuth: token exchange failed for userId=${userId}: ${errCode}`);
        const mapped = callbackErrorReason(errCode, String(tok?.error_description ?? ''));
        fail(errCode === 'invalid_grant' ? 'code_expired' : mapped === 'oauth_error' ? 'token_exchange_failed' : mapped);
        return;
      }
      if (!tok.refresh_token) {
        // offline_access was not granted — without a refresh token the connection dies in an hour.
        logger.warn(`Microsoft OAuth: no refresh_token for userId=${userId} (offline_access not granted)`);
        fail('no_refresh_token');
        return;
      }

      let email: string | null = null;
      let displayName: string | null = null;
      try {
        const me: any = await graphRequest(String(tok.access_token), '/me', {
          operation: 'profile read', query: { $select: 'id,displayName,mail,userPrincipalName' }, timeoutMs: 8_000, maxRetries: 1,
        });
        email = (me?.mail || me?.userPrincipalName || null) as string | null;
        displayName = (me?.displayName || null) as string | null;
      } catch { /* display only — the connection still works */ }

      const scopes = parseMicrosoftScopeString(tok.scope);
      const expiresIn = Number(tok.expires_in) > 0 ? Number(tok.expires_in) : 3600;
      const existing = await prisma.microsoftOAuthToken.findUnique({ where: { userId }, select: { disabledFeatures: true } });
      // Connecting a feature means the user wants it on: drop those from their own off-list.
      const disabledFeatures = (existing?.disabledFeatures ?? []).filter((f) => !features.includes(f as MicrosoftFeature));
      const data = {
        accessToken: encrypt(String(tok.access_token)),
        refreshToken: encrypt(String(tok.refresh_token)),
        expiresAt: new Date(Date.now() + expiresIn * 1000),
        scopes,
        email,
        displayName,
        disabledFeatures,
      };
      await prisma.microsoftOAuthToken.upsert({ where: { userId }, create: { userId, ...data }, update: data });
      await invalidateIntegrationStatusCache(userId);
      // Auto-enable account-level ambient mail & calendar watch on connect (honors explicit opt-out).
      void import('../proactive/account-watch.service')
        .then((m) => m.ensureAccountWatchAutoEnabled(userId))
        .catch(() => undefined);
      logger.info(`Microsoft OAuth: connected userId=${userId} scopes=${scopes.length}`);
      const chatReturn = await takeOAuthReturnTo('microsoft', state);
      if (chatReturn) {
        res.redirect(oauthSuccessRedirect(microsoftFrontendUrl(), withConnectedMarker(chatReturn, 'microsoft'), ''));
        return;
      }
      res.redirect(integrationsUrl(extraScopes.length ? 'microsoft=connected&workSync=1' : 'microsoft=connected'));
    } catch (error: any) {
      logger.error(`Microsoft OAuth callback error: ${error?.message || error}`);
      if (error instanceof EncryptionKeyError) {
        res.redirect(integrationsUrl('microsoft=not_configured&reason=encryption_key'));
        return;
      }
      fail(error?.name === 'AbortError' ? 'token_timeout' : 'callback_failed');
    }
  }

  /** GET /status — the card's whole state in one read. Never exposes a token. */
  async getStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const configured = microsoftGraphConfigured();
      const row = await prisma.microsoftOAuthToken.findUnique({
        where: { userId },
        select: { email: true, displayName: true, scopes: true, disabledFeatures: true, createdAt: true, expiresAt: true },
      });
      let readHealth: { status: string; lastError: string | null; lastErrorAt: Date | null } | null = null;
      try {
        const { getReadHealth } = await import('../integration-health');
        const h = await getReadHealth('microsoft');
        readHealth = h ? { status: h.status, lastError: h.lastError, lastErrorAt: h.lastErrorAt } : null;
      } catch { readHealth = null; }
      if (!row) {
        res.json({ success: true, data: { configured, connected: false, features: featureView([], []), readHealth } });
        return;
      }
      res.json({
        success: true,
        data: {
          configured,
          connected: true,
          email: row.email || null,
          displayName: row.displayName || null,
          scopes: (row.scopes || []).map(canonicalMicrosoftScope),
          features: featureView(row.scopes || [], row.disabledFeatures || []),
          connectedAt: row.createdAt,
          readHealth,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * PATCH /features — body { feature, enabled }. Off: recorded on the row (tools
   * refuse at once). On: cleared when the scopes are already granted; otherwise
   * answers needsConsent:true and the UI restarts /auth for that feature.
   */
  async updateFeature(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const feature = String((req.body as any)?.feature ?? '').toLowerCase();
      const enabled = (req.body as any)?.enabled;
      if (!(MICROSOFT_FEATURES as readonly string[]).includes(feature) || typeof enabled !== 'boolean') {
        res.status(400).json({ success: false, error: `Body must be { feature: ${MICROSOFT_FEATURES.join(' | ')}, enabled: boolean }` });
        return;
      }
      const f = feature as MicrosoftFeature;
      const row = await prisma.microsoftOAuthToken.findUnique({ where: { userId }, select: { id: true, scopes: true, disabledFeatures: true } });
      if (!row) { res.status(404).json({ success: false, error: 'Microsoft 365 is not connected' }); return; }
      if (enabled && !adminMicrosoftFeatures().includes(f)) {
        res.status(409).json({ success: false, error: `${MICROSOFT_FEATURE_LABELS[f]} is turned off on this instance by the administrator` });
        return;
      }
      const current = new Set(row.disabledFeatures || []);
      if (enabled && !featureGranted(f, row.scopes || [])) {
        res.json({ success: true, data: { needsConsent: true, feature: f, features: featureView(row.scopes || [], [...current]) } });
        return;
      }
      if (enabled) current.delete(f); else current.add(f);
      const updated = await prisma.microsoftOAuthToken.update({ where: { id: row.id }, data: { disabledFeatures: [...current] }, select: { scopes: true, disabledFeatures: true } });
      await invalidateIntegrationStatusCache(userId);
      res.json({ success: true, data: { needsConsent: false, feature: f, features: featureView(updated.scopes || [], updated.disabledFeatures || []) } });
    } catch (error) {
      next(error);
    }
  }

  /** DELETE /disconnect — remove the stored connection. */
  async disconnect(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const result = await prisma.microsoftOAuthToken.deleteMany({ where: { userId } });
      await invalidateIntegrationStatusCache(userId);
      // AGT-8: the personal sync source goes with the connection (its synced copies are purged).
      if (result.count) await import('../work-sync/work-sync.service').then((m) => m.purgeForDisconnect(userId, 'microsoft')).catch(() => {});
      logger.info(`Microsoft OAuth: disconnected userId=${userId} (${result.count} row)`);
      res.json({
        success: true,
        message: result.count
          ? 'Microsoft 365 disconnected. Digby deleted its tokens. To also remove the app from your Microsoft account, open myapps.microsoft.com (work or school) or account.live.com/consent/Manage (personal).'
          : 'Microsoft 365 was not connected.',
      });
    } catch (error) {
      next(error);
    }
  }
}

export default new MicrosoftOAuthController();
