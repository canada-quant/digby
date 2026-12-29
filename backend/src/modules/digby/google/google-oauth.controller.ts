/**
 * Google OAuth Controller
 *
 * Handles the Google OAuth 2.0 authorization flow and token management.
 * Supports multiple Google accounts per user (Personal, Work, custom labels).
 *
 * Endpoints:
 *   GET    /api/digby/google/auth          — Start OAuth flow (redirect to Google)
 *   GET    /api/digby/google/callback      — Handle OAuth callback from Google
 *   GET    /api/digby/google/status        — Check first connected account (compat)
 *   GET    /api/digby/google/accounts      — List all connected accounts
 *   PATCH  /api/digby/google/accounts/:id/label — Rename an account's label
 *   DELETE /api/digby/google/disconnect    — Revoke and delete token(s)
 *   POST   /api/digby/google/send-email    — Send email (called after UI confirmation)
 */

import { EXTERNAL_API_PREFIX } from '../../../api-prefixes';
import { publicBaseUrl } from '../platform/instance-identity';
import { Request, Response, NextFunction } from 'express';
import { randomBytes } from 'crypto';
import axios from 'axios';
import prisma from '../../../config/database';
import redisClient from '../../../config/redis';
import { stashOAuthReturnTo, takeOAuthReturnTo, withConnectedMarker } from '../integrations/oauth-return';
import { encrypt, decrypt, EncryptionKeyError } from './crypto';
import { sendGmailEmail, getGmailDraft, updateGmailDraft, sendGmailDraft } from './google-mcp';
import { fetchGmailProfileEmail } from './token-manager';
import { GOOGLE_ALL_SCOPES, missingGoogleWriteScopes } from './google-scopes';
import { googleSyncScopesFor } from '../work-sync/work-sync-scopes';
import { invalidateIntegrationStatusCache } from '../langgraph/integration-status-cache';
import {
  GOOGLE_OIDC_USERINFO_URL,
  getGoogleSigninConfig,
  googleSigninConfigured,
  isGoogleSigninState,
  safeSigninRedirect,
  verifyAndConsumeGoogleSigninState,
} from '../../auth/google-signin';
import logger from '../../../utils/logger';
import {
  getLastGoogleOAuthError,
  recordGoogleOAuthFailure,
  recordGoogleOAuthSuccess,
  sanitizeOauthError,
} from './google-oauth-health';

// ── OAuth configuration ────────────────────────────────────────────────────────

const GOOGLE_AUTH_URL   = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL  = 'https://oauth2.googleapis.com/token';
const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';

// Scopes requested — read + (2026-09-23) editing scopes for Docs/Sheets/Slides/
// Drive uploads/Gmail drafts. ONE list in google-scopes.ts (shared with the
// status badge + the agent write precheck). Existing accounts re-consent via
// the same /auth flow (prompt=consent, same label → row updated in place).
const SCOPES = GOOGLE_ALL_SCOPES.join(' ');

/** True when the OAuth app is configured on this instance (the Integrations tab reads it as `configured`). */
function oauthConfigured(): boolean {
  return !!(
    (process.env.GOOGLE_OAUTH_CLIENT_ID || process.env.GOOGLE_CLIENT_ID) &&
    (process.env.GOOGLE_OAUTH_CLIENT_SECRET || process.env.GOOGLE_CLIENT_SECRET)
  );
}

function getConfig() {
  const clientId     = process.env.GOOGLE_OAUTH_CLIENT_ID || process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET || process.env.GOOGLE_CLIENT_SECRET;
  const frontendUrl  = publicBaseUrl();
  // The callback derives from THIS instance's public URL (self-host setup
  // hardening 2026-10-20): a self-host without the explicit override used to
  // send its OAuth dance to production. On production FRONTEND_URL's first
  // entry is https://digby.ai, so the derived value is byte-identical.
  const redirectUri  = process.env.GOOGLE_OAUTH_REDIRECT_URI ||
    `${frontendUrl}${EXTERNAL_API_PREFIX}/google/callback`;

  if (!clientId || !clientSecret) {
    throw new Error('GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET must be set');
  }

  return { clientId, clientSecret, redirectUri, frontendUrl };
}

// ── State storage (Redis) ─────────────────────────────────────────────────────
// Each OAuth state stores { userId, label } as JSON.
// Single-use with 5-minute TTL.

interface OAuthStateData {
  userId: string;
  label:  string;
  desktop?: boolean;
}

// Use the shared Redis singleton — avoids creating a new connection per OAuth state operation.
// Previously each call created its own client + connection, leading to connection leaks
// when the client.quit() path was not reached (e.g. on exceptions).

async function storeOAuthState(state: string, userId: string, label: string, desktop = false): Promise<void> {
  const value = JSON.stringify({ userId, label, ...(desktop ? { desktop: true } : {}) });
  await redisClient.setEx(`google_oauth_state:${state}`, 300, value); // 5 min TTL
}

async function validateAndConsumeOAuthState(state: string): Promise<OAuthStateData | null> {
  const key = `google_oauth_state:${state}`;
  // Atomic GET+DEL: fetch the value, then delete it (single-use CSRF token)
  const raw = await redisClient.get(key);
  if (raw) await redisClient.del(key); // consume — single-use
  if (!raw) return null;
  try {
    return JSON.parse(raw) as OAuthStateData;
  } catch {
    // Legacy: older states stored just userId string — treat as Personal
    return { userId: raw, label: 'Personal' };
  }
}

// ── Controller ────────────────────────────────────────────────────────────────

export class GoogleOAuthController {

  /**
   * GET /api/digby/google/auth
   * [requires authentication via ?token= query param]
   *
   * Generate Google consent URL and redirect user to Google for authorization.
   * Accepts ?label=Personal|Work|<custom> to tag the connected account.
   * Stores CSRF state in Redis (5-min TTL).
   */
  async startAuth(req: Request, res: Response, next: NextFunction) {
    try {
      // optionalAuthenticate reads ?token= query param (needed for browser redirect flows)
      if (!req.user) {
        if (String(req.headers?.accept || '').includes('text/html')) {
          res.redirect(`${getConfig().frontendUrl}/account?tab=integrations&google=error&reason=auth_required`);
          return;
        }
        res.status(401).json({ error: 'Authentication required. Please log in to connect Google.' });
        return;
      }
      const userId = req.user.id;
      const label  = (req.query.label as string) || 'Personal';
      if (!oauthConfigured()) {
        // Self-host setup hardening (2026-10-20): the same not_configured redirect
        // Slack/Asana use — the tab says "not set up on this instance" + the how-to
        // instead of landing the browser on a raw 500 page.
        const frontendUrl = publicBaseUrl();
        logger.warn('Google OAuth: GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET not configured');
        res.redirect(`${frontendUrl}/account?tab=integrations&google=not_configured`);
        return;
      }
      const { clientId, redirectUri } = getConfig();
      const desktop = req.query.desktop === '1' || req.query.desktop === 'true';

      const state = randomBytes(32).toString('hex');
      await storeOAuthState(state, userId, label, desktop);
      await stashOAuthReturnTo('google', state, req.query.returnTo, userId);

      // AGT-8 work sync (public 9c3ee34 / PR #137): ?workSync=personal|org asks for its read-only Drive scope
      // (already in the standard list) and ?workSync=directory ALSO the optional Directory group scope an org
      // source's admin grants for group-aware permissions — incrementally (include_granted_scopes), only on that click.
      const ws = req.query.workSync;
      const extra = ws === 'directory' ? googleSyncScopesFor('org', { directory: true }) : ws === 'personal' || ws === 'org' ? googleSyncScopesFor(ws) : [];
      const params = new URLSearchParams({
        client_id:     clientId,
        redirect_uri:  redirectUri,
        response_type: 'code',
        scope:         extra.length ? [...new Set([...GOOGLE_ALL_SCOPES, ...extra])].join(' ') : SCOPES,
        access_type:   'offline',
        prompt:        'consent',  // always show consent to ensure refresh_token is returned
        state,
        ...(extra.length ? { include_granted_scopes: 'true' } : {}),
      });

      const consentUrl = `${GOOGLE_AUTH_URL}?${params}`;
      logger.info(`Google OAuth: starting flow for userId=${userId}, label=${label}`);
      res.redirect(consentUrl);
    } catch (error: any) {
      logger.error('Google OAuth startAuth error:', error.message);
      next(error);
    }
  }

  /**
   * GET /api/digby/google/callback
   * [no authentication — callback from Google]
   *
   * Serves BOTH Google flows on the single registered callback URI:
   *   1. Sign in with Google (`state` prefixed with `gsi.`): HMAC-verified,
   *      single-use nonce, minimal `openid email profile` scopes, verifies
   *      `email_verified === true` (fail-closed), issues normal Digby session
   *      cookies, and redirects to a validated same-origin relative path.
   *   2. Workspace integration connect (hex CSRF state in Redis): exchanges code
   *      for tokens, encrypts and stores in DB, redirects to Account → Integrations.
   */
  async handleCallback(req: Request, res: Response, next: NextFunction) {
    const { code, state, error: oauthError } = req.query as Record<string, string>;

    if (isGoogleSigninState(state)) {
      return this.handleGoogleSigninCallback(req, res);
    }

    const { clientId, clientSecret, redirectUri, frontendUrl } = getConfig();
    const finishRedirect = (path: string, _isDesktop?: boolean) =>
      res.redirect(`${frontendUrl}${path}`);
    const errorRedirect = (reason: string, isDesktop?: boolean) =>
      finishRedirect(
        `/account?tab=integrations&google=error&reason=${encodeURIComponent(sanitizeOauthError(reason))}`,
        isDesktop,
      );
    let isDesktopFlow = false;
    let oauthUserId: string | undefined;

    try {
      if (oauthError) {
        logger.warn(`Google OAuth callback error: ${oauthError}`);
        if (state) {
          const st = await validateAndConsumeOAuthState(state);
          isDesktopFlow = st?.desktop === true;
          oauthUserId = st?.userId;
        }
        const reason = sanitizeOauthError(oauthError);
        if (reason !== 'access_denied') {
          await recordGoogleOAuthFailure(oauthUserId, reason, `Google returned error=${reason} from the consent screen`);
        }
        return errorRedirect(reason, isDesktopFlow);
      }

      if (!code || !state) {
        logger.warn('Google OAuth callback: missing code or state');
        return errorRedirect('invalid_request', false);
      }

      // Validate CSRF state and extract userId + label
      const stateData = await validateAndConsumeOAuthState(state);
      if (!stateData) {
        logger.warn('Google OAuth callback: invalid or expired state');
        return errorRedirect('invalid_state', false);
      }

      const { userId, label } = stateData;
      oauthUserId = userId;
      isDesktopFlow = stateData.desktop === true;

      // Exchange code for tokens
      const params = new URLSearchParams({
        code,
        client_id:     clientId,
        client_secret: clientSecret,
        redirect_uri:  redirectUri,
        grant_type:    'authorization_code',
      });

      const tokenRes = await axios.post(
        GOOGLE_TOKEN_URL,
        params.toString(),
        {
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          timeout: 15000,
        }
      );

      const { access_token, refresh_token, expires_in, scope } = tokenRes.data as {
        access_token:  string;
        refresh_token: string;
        expires_in:    number;
        scope:         string;
        token_type:    string;
      };

      if (!refresh_token) {
        // Google only returns refresh_token on first authorization (or with prompt=consent).
        // This shouldn't happen since we set prompt=consent, but handle it gracefully.
        logger.error(`Google OAuth: no refresh_token in response for userId=${userId}`);
        await recordGoogleOAuthFailure(userId, 'no_refresh_token', 'Google did not return a refresh_token');
        return errorRedirect('no_refresh_token', isDesktopFlow);
      }

      // Get the user's Google email for display purposes
      let googleEmail: string | undefined;
      try {
        const infoRes = await axios.get('https://www.googleapis.com/oauth2/v2/userinfo', {
          headers: { Authorization: `Bearer ${access_token}` },
          timeout: 5000,
        });
        googleEmail = infoRes.data.email;
      } catch { /* non-critical — email display only */ }
      // 0bacd2c2: pre-userinfo.email consents 401 on /userinfo — fall back to
      // Gmail users.getProfile, which the gmail.readonly scope a Gmail-granting
      // consent already carries. A row still lands email-less only when BOTH
      // lookups fail (a Gmail-less consent or a transient outage); the lazy
      // backfill in getAllValidTokens heals it on the next resolution.
      if (!googleEmail) {
        googleEmail = (await fetchGmailProfileEmail(access_token)) || undefined;
      }

      const expiresAt    = new Date(Date.now() + expires_in * 1000);
      const grantedScopes = scope.split(' ');

      // Upsert encrypted token in DB — keyed on (userId, label)
      await (prisma as any).googleOAuthToken.upsert({
        where:  { userId_label: { userId, label } },
        create: {
          userId,
          label,
          accessToken:  encrypt(access_token),
          refreshToken: encrypt(refresh_token),
          expiresAt,
          scopes:       grantedScopes,
          email:        googleEmail || null,
        },
        update: {
          accessToken:  encrypt(access_token),
          refreshToken: encrypt(refresh_token),
          expiresAt,
          scopes:       grantedScopes,
          email:        googleEmail || null,
        },
      });

      await invalidateIntegrationStatusCache(userId); // surface the new connection immediately (don't wait for TTL)
      await recordGoogleOAuthSuccess(userId);
      // Auto-enable account-level ambient mail & calendar watch on connect (honors explicit opt-out).
      void import('../proactive/account-watch.service')
        .then((m) => m.ensureAccountWatchAutoEnabled(userId))
        .catch(() => undefined);
      logger.info(`Google OAuth: connected userId=${userId}, label=${label}, email=${googleEmail || 'unknown'}`);
      const chatReturn = await takeOAuthReturnTo('google', state);
      if (chatReturn) {
        const target = withConnectedMarker(chatReturn, 'google');
        finishRedirect(target, isDesktopFlow);
        return;
      }
      finishRedirect('/account?tab=integrations&google=connected', isDesktopFlow);
    } catch (error: any) {
      logger.error('Google OAuth callback error:', error.message);
      // A completed consent that cannot be stored (no GOOGLE_TOKEN_ENCRYPTION_KEY on
      // this instance) is a configuration fact, not "try again" (2026-10-20).
      if (error instanceof EncryptionKeyError) {
        await recordGoogleOAuthFailure(oauthUserId, 'encryption_key', 'The instance could not encrypt the Google token');
        finishRedirect('/account?tab=integrations&google=not_configured&reason=encryption_key', isDesktopFlow);
        return;
      }
      const providerData = error?.response?.data;
      const providerError = sanitizeOauthError(
        providerData && typeof providerData === 'object' && (providerData as any).error
          ? (providerData as any).error
          : 'token_exchange_failed',
      );
      const providerDetail =
        providerData && typeof providerData === 'object' && typeof (providerData as any).error_description === 'string'
          ? (providerData as any).error_description
          : (typeof error?.message === 'string' ? error.message : undefined);
      await recordGoogleOAuthFailure(oauthUserId, providerError, providerDetail);
      return errorRedirect(providerError, isDesktopFlow);
    }
  }

  /**
   * Sign in with Google callback branch (Phase 2B).
   * Reuses the registered `/api/digby/google/callback` URI when the OAuth
   * `state` carries a verified signed `flow: 'signin'` payload.
   */
  private async handleGoogleSigninCallback(req: Request, res: Response) {
    const { code, state, error: oauthError } = req.query as Record<string, string>;
    const frontendUrl = publicBaseUrl();
    const signinError = (reason: string) =>
      res.redirect(`${frontendUrl}/login?googleError=${encodeURIComponent(reason)}`);

    try {
      if (oauthError) {
        logger.warn(`Google Sign-In callback error: ${oauthError}`);
        return signinError(oauthError === 'access_denied' ? 'cancelled' : 'oauth_error');
      }

      if (!code || !state) {
        logger.warn('Google Sign-In callback: missing code or state');
        return signinError('invalid_request');
      }

      if (!googleSigninConfigured()) {
        logger.warn('Google Sign-In callback: Google OAuth credentials not configured');
        return signinError('not_configured');
      }

      // Verify timing-safe HMAC signature, TTL, flow==='signin', and consume single-use nonce.
      const statePayload = await verifyAndConsumeGoogleSigninState(state);
      if (!statePayload) {
        logger.warn('Google Sign-In callback: invalid, expired, or replayed state');
        return signinError('invalid_state');
      }

      const { clientId, clientSecret, redirectUri } = getGoogleSigninConfig();

      // Exchange authorization code for an access token (no refresh_token needed for identity sign-in).
      const tokenParams = new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      });

      const tokenRes = await axios.post(
        GOOGLE_TOKEN_URL,
        tokenParams.toString(),
        {
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          timeout: 15000,
        },
      );

      const accessToken = (tokenRes.data as { access_token?: string })?.access_token;
      if (!accessToken) {
        logger.error('Google Sign-In callback: token response missing access_token');
        return signinError('token_exchange_failed');
      }

      // Fetch OIDC userinfo and fail closed unless email_verified === true.
      const infoRes = await axios.get(GOOGLE_OIDC_USERINFO_URL, {
        headers: { Authorization: `Bearer ${accessToken}` },
        timeout: 10000,
      });

      const info = (infoRes.data || {}) as {
        email?: unknown;
        email_verified?: unknown;
        given_name?: unknown;
        family_name?: unknown;
        picture?: unknown;
      };

      if (typeof info.email !== 'string' || !info.email.trim() || info.email_verified !== true) {
        logger.warn('Google Sign-In callback: rejected unverified or missing Google email');
        return signinError('email_unverified');
      }

      // Lazy-import auth service & cookie helpers so google-oauth.controller stays lean for unit tests.
      const [
        { default: authService },
        { cookieSecure, issueAccessCookie },
      ] = await Promise.all([
        import('../../auth/auth.service'),
        import('../../auth/auth-cookie'),
      ]);

      const result = await authService.authenticateWithGoogle(
        {
          email: info.email,
          emailVerified: true,
          firstName: typeof info.given_name === 'string' ? info.given_name : undefined,
          lastName: typeof info.family_name === 'string' ? info.family_name : undefined,
          avatar: typeof info.picture === 'string' ? info.picture : undefined,
        },
        req,
      );

      res.cookie('refreshToken', result.refreshToken, {
        httpOnly: true,
        secure: cookieSecure(),
        sameSite: 'strict',
        maxAge: 7 * 24 * 60 * 60 * 1000,
      });
      issueAccessCookie(res, result.accessToken);

      // Best-effort visitor stitching + anonymous session migration (mirrors AuthController).
      void import('../visitors/visitor.service')
        .then(({ recordAuthVisit }) => recordAuthVisit(req, result.user, result.created ? 'signup_complete' : 'login'))
        .catch(() => undefined);

      const sessionId = (req as any).cookies?.cm_session;
      if (sessionId) {
        void import('../context.service')
          .then(({ default: contextService }) => contextService.migrateSessionToChat(sessionId, result.user.id))
          .catch((err) => logger.warn('Session migration after Google sign-in failed:', err));
      }

      const safeTarget = safeSigninRedirect(statePayload.redirect, '/digby');
      logger.info(`Google Sign-In: ${result.created ? 'created' : 'signed in'} userId=${result.user.id}`);
      return res.redirect(`${frontendUrl}${safeTarget}`);
    } catch (error: any) {
      const status = typeof error?.statusCode === 'number' ? error.statusCode : 500;
      logger.warn(`Google Sign-In callback failed (status=${status}): ${error?.message ?? error}`);
      if (status === 429) return signinError('rate_limited');
      if (status === 403) return signinError('access_denied');
      return signinError('signin_failed');
    }
  }

  /**
   * GET /api/digby/google/status
   * [requires authentication]
   *
   * Backward-compat: returns the first connected account's status.
   * New code should use /accounts instead.
   */
  async getStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const lastOAuthError = await getLastGoogleOAuthError(userId);

      const row = await (prisma as any).googleOAuthToken.findFirst({
        where:  { userId },
        select: { email: true, scopes: true, expiresAt: true, createdAt: true, label: true },
        orderBy: { createdAt: 'asc' },
      });

      if (!row) {
        return res.json({ success: true, data: { connected: false, configured: oauthConfigured(), lastOAuthError } });
      }

      res.json({
        success: true,
        data: {
          connected: true,
          email:      row.email    || null,
          scopes:     row.scopes   || [],
          label:      row.label,
          expiresAt:  row.expiresAt,
          connectedAt: row.createdAt,
          lastOAuthError,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET /api/digby/google/accounts
   * [requires authentication]
   *
   * Returns all connected Google accounts for the current user.
   */
  async listAccounts(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;

      const rows = await (prisma as any).googleOAuthToken.findMany({
        where:   { userId },
        select:  { id: true, label: true, email: true, scopes: true, expiresAt: true, createdAt: true },
        orderBy: { createdAt: 'asc' },
      });

      res.json({
        success: true,
        data: rows.map((r: any) => ({
          id:          r.id,
          label:       r.label,
          email:       r.email   || null,
          scopes:      r.scopes  || [],
          missingWriteScopes: missingGoogleWriteScopes(r.scopes || []), // 2026-09-23: drives the "Update permissions" CTA
          expiresAt:   r.expiresAt,
          connectedAt: r.createdAt,
        })),
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * PATCH /api/digby/google/accounts/:id/label
   * [requires authentication]
   *
   * Renames the display label of one of the current user's connected Google
   * accounts (feedback abeb36a2 — e.g. relabel "Work" → "Sunday Market Media").
   * Body: { label: string } — 1–40 chars after trim.
   * 400 invalid label · 404 account id is not one of the user's · 409 another of
   * the user's accounts already uses the label (labels are unique per user).
   */
  async updateAccountLabel(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const id     = req.params.id;
      const raw    = (req.body as any)?.label;
      const label  = typeof raw === 'string' ? raw.trim() : '';

      if (!label || label.length > 40) {
        return res.status(400).json({ success: false, error: 'Label must be 1–40 characters' });
      }

      // Ownership scoping: the id must resolve to a row owned by THIS user.
      const row = await (prisma as any).googleOAuthToken.findFirst({ where: { id, userId } });
      if (!row) {
        return res.status(404).json({ success: false, error: 'Google account not found' });
      }

      const payload = (r: any) => ({
        id:          r.id,
        label:       r.label,
        email:       r.email   || null,
        scopes:      r.scopes  || [],
        expiresAt:   r.expiresAt,
        connectedAt: r.createdAt,
      });

      if (row.label === label) {
        return res.json({ success: true, data: payload(row) }); // no-op rename
      }

      const conflict = await (prisma as any).googleOAuthToken.findFirst({
        where: { userId, label, NOT: { id } },
      });
      if (conflict) {
        return res.status(409).json({ success: false, error: `Another connected account already uses the label "${label}"` });
      }

      const updated = await (prisma as any).googleOAuthToken.update({ where: { id }, data: { label } });
      logger.info(`Google OAuth: relabeled account id=${id} for userId=${userId}: "${row.label}" → "${label}"`);
      res.json({ success: true, data: payload(updated) });
    } catch (error) {
      next(error);
    }
  }

  /**
   * DELETE /api/digby/google/disconnect
   * [requires authentication]
   *
   * Revokes the access token with Google and deletes the token from DB.
   * If ?label=<label> is provided, disconnects only that account.
   * Otherwise disconnects ALL accounts (backward compat).
   */
  async disconnect(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const label  = typeof req.query.label === 'string' ? req.query.label : null;

      if (label) {
        // Disconnect specific account by label
        const row = await (prisma as any).googleOAuthToken.findUnique({
          where: { userId_label: { userId, label } },
        });

        if (!row) {
          return res.json({ success: true, message: `Not connected with label "${label}"` });
        }

        // Try to revoke with Google (non-critical)
        try {
          const accessToken = decrypt(row.accessToken);
          await axios.post(`${GOOGLE_REVOKE_URL}?token=${accessToken}`, {}, { timeout: 5000 });
        } catch { /* revocation failure is non-critical */ }

        await (prisma as any).googleOAuthToken.delete({ where: { id: row.id } });
        await invalidateIntegrationStatusCache(userId);
        // AGT-8: that account's personal sync source goes with it (its synced copies are purged).
        await import('../work-sync/work-sync.service').then((m) => m.purgeForDisconnect(userId, 'google', label)).catch(() => {});
        logger.info(`Google OAuth: disconnected userId=${userId}, label=${label}`);
        return res.json({ success: true, message: `Google account "${label}" disconnected` });
      }

      // No label — disconnect ALL accounts
      const rows = await (prisma as any).googleOAuthToken.findMany({ where: { userId } });
      if (rows.length === 0) {
        return res.json({ success: true, message: 'Not connected to Google' });
      }

      // Try to revoke each token (non-critical)
      await Promise.allSettled(
        rows.map(async (row: any) => {
          try {
            const accessToken = decrypt(row.accessToken);
            await axios.post(`${GOOGLE_REVOKE_URL}?token=${accessToken}`, {}, { timeout: 5000 });
          } catch { /* revocation failure is non-critical */ }
        })
      );

      await (prisma as any).googleOAuthToken.deleteMany({ where: { userId } });
      await invalidateIntegrationStatusCache(userId);
      await import('../work-sync/work-sync.service').then((m) => m.purgeForDisconnect(userId, 'google')).catch(() => {});
      logger.info(`Google OAuth: disconnected all accounts for userId=${userId}`);
      res.json({ success: true, message: 'All Google accounts disconnected' });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/digby/google/send-email
   * [requires authentication]
   *
   * Send an email on behalf of the user after explicit UI confirmation.
   * Body: { to, subject, body, cc?, bcc?, label?, chatId?, messageId? }
   * label: which Google account to use (defaults to first connected)
   * chatId/messageId: OPTIONAL provenance (ticket ba5cee97) — the drafting row.
   *   When both are supplied and the row is that caller's row in that chat, the
   *   send is stamped into the row's metadata (`emailSent`) so the card's "Email
   *   sent!" state survives a remount instead of re-offering Send.
   */
  async sendEmail(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { to, subject, body, cc, bcc, label, chatId, messageId } = req.body as {
        to:      string;
        subject: string;
        body:    string;
        cc?:     string;
        bcc?:    string;
        label?:  string;
        /** Optional provenance (ticket ba5cee97): the chat + assistant row the
         *  draft card was rendered from. When both are supplied AND the caller
         *  owns that row, the send is stamped into the row's metadata so the
         *  "Email sent!" confirmation survives a remount — it used to live only
         *  in the card's useState and the owner reported "it said sent then when
         *  i went to a new chat and back here it doesn't show sent anymore". */
        chatId?:    string;
        messageId?: string;
      };

      if (!to?.trim())      return res.status(400).json({ error: '"to" is required' });
      if (!subject?.trim()) return res.status(400).json({ error: '"subject" is required' });
      if (!body?.trim())    return res.status(400).json({ error: '"body" is required' });

      const result = await sendGmailEmail(userId, to.trim(), subject.trim(), body.trim(), cc, bcc, label?.trim() || undefined);

      if (!result.success) {
        logger.warn(`send-email failed for userId=${userId}: ${result.error}`);
        return res.status(502).json({ success: false, error: result.error });
      }

      // ── Durable "sent" stamp (ticket ba5cee97) ──────────────────────────────
      // BEST-EFFORT and deliberately AFTER the send: the mail has already left,
      // so a stamp failure must never turn a delivered email into an error the
      // user retries (which would send it twice). Extracted to stampEmailSent
      // (ticket b6952bd4) so the draft card's send-draft route shares the exact
      // same ownership gate and failure posture.
      const stamped = await this.stampEmailSent({
        userId,
        chatId,
        messageId,
        to: to.trim(),
        ...(label ? { label } : {}),
        ...(result.messageId ? { gmailMessageId: result.messageId } : {}),
      });

      logger.info(`send-email success for userId=${userId} to=${to}${label ? ` from=${label}` : ''}`);
      res.json({
        success: true,
        messageId: result.messageId,
        label: label || null,
        ...(stamped ? { emailSent: stamped } : {}),
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Best-effort durable "sent" stamp (ticket ba5cee97, shared by the
   * send-email and send-draft routes since b6952bd4): write
   * `metadata.emailSent` on the drafting row ONLY when that row is genuinely
   * this caller's row in that chat. Returns the stamp payload when it LANDED,
   * null otherwise — a stamp that claims provenance for a skipped/failed
   * write would be a lie the client could one day trust (review finding 4),
   * and a failure must never turn a delivered email into a retriable error.
   */
  private async stampEmailSent(opts: {
    userId: string;
    chatId?: string;
    messageId?: string;
    to?: string;
    label?: string;
    gmailMessageId?: string;
  }): Promise<{ at: string; to?: string } | null> {
    const { userId, chatId, messageId, to, label, gmailMessageId } = opts;
    if (!chatId || !messageId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(messageId))) {
      return null;
    }
    const at = new Date().toISOString();
    try {
      const row = await prisma.crossModelMessage.findUnique({
        where: { id: messageId },
        select: { id: true, chatId: true, metadata: true, chat: { select: { userId: true } } },
      });
      if (row && row.chatId === chatId && row.chat?.userId === userId) {
        const existing = row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
          ? (row.metadata as Record<string, unknown>)
          : {};
        await prisma.crossModelMessage.update({
          where: { id: row.id },
          data: {
            metadata: {
              ...existing,
              emailSent: {
                at,
                ...(to ? { to } : {}),
                ...(label ? { label } : {}),
                ...(gmailMessageId ? { gmailMessageId } : {}),
              },
            } as any,
          },
        });
        return { at, ...(to ? { to } : {}) };
      }
      // Wrong chat / foreign row / no such row — same answer for all three,
      // because this is a WRITE-adjacent probe and must not be an oracle.
      logger.warn(`send-email: provenance stamp skipped (row not owned) userId=${userId} chat=${chatId}`);
    } catch (err: any) {
      logger.warn(`send-email: provenance stamp failed for ${messageId}: ${err.message}`);
    }
    return null;
  }

  /**
   * GET /api/digby/google/draft
   * [authenticated] Read one REAL Gmail draft for the in-chat draft card
   * (ticket b6952bd4). Query: { draftId, label? } — `label` is the connected
   * account that holds the draft; the card passes the tool envelope's account
   * string and resolveGoogleAccount's matcher accepts "Label (email)", the
   * bare label, or the email. The draft's content is authoritative from Gmail
   * (the card never trusts the model's narration of what it drafted).
   */
  async getDraft(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const draftId = String(req.query.draftId ?? '').trim();
      const label = String(req.query.label ?? '').trim() || undefined;
      if (!draftId) return res.status(400).json({ error: '"draftId" is required' });
      const result = await getGmailDraft(userId, draftId, label);
      if (!result.success || !result.draft) {
        return res.status(404).json({ success: false, error: result.error });
      }
      res.json({ success: true, draft: result.draft, ...(label ? { label } : {}) });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/digby/google/draft
   * [authenticated] Round-trip the card's edits onto the REAL Gmail draft
   * (ticket b6952bd4 — gmail_manage_draft action=update, update never a fork).
   * Body: { draftId, label?, to?, subject?, body?, cc?, bcc? } — omitted fields
   * keep the existing draft's values; at least one field is required.
   */
  async updateDraft(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { draftId, label, to, subject, body, cc, bcc, attachments, dropAttachments } = req.body as {
        draftId?: string;
        label?: string;
        to?: string;
        subject?: string;
        body?: string;
        cc?: string;
        bcc?: string;
        attachments?: unknown[];
        dropAttachments?: unknown[];
      };
      if (!String(draftId ?? '').trim()) return res.status(400).json({ error: '"draftId" is required' });
      const fields: Record<string, string> = {};
      for (const [k, v] of Object.entries({ to, subject, body, cc, bcc })) {
        if (typeof v === 'string') fields[k] = v;
      }
      // Attachment specs pass through as objects only — shape validation (and
      // the whole-call refusal on an unresolvable item) is
      // resolveGmailWriteAttachments' job, the same path agent writes ride.
      const specs = Array.isArray(attachments) ? attachments.filter((a) => !!a && typeof a === 'object' && !Array.isArray(a)) : [];
      const drops = Array.isArray(dropAttachments) ? dropAttachments.filter((d): d is string => typeof d === 'string' && !!d.trim()) : [];
      if (Object.keys(fields).length === 0 && specs.length === 0 && drops.length === 0) {
        return res.status(400).json({ error: 'Nothing to update — pass at least one of to, subject, body, cc, bcc, attachments, dropAttachments' });
      }
      const result = await updateGmailDraft(
        userId,
        String(draftId).trim(),
        {
          ...fields,
          ...(specs.length ? { attachments: specs } : {}),
          ...(drops.length ? { dropAttachments: drops } : {}),
        },
        typeof label === 'string' ? label.trim() || undefined : undefined,
      );
      if (!result.success) {
        logger.warn(`draft update failed for userId=${userId}: ${result.error}`);
        return res.status(502).json({ success: false, error: result.error });
      }
      // The fresh post-update view rides back so the card re-renders the real
      // draft (new messageId, carried-forward + newly added attachments).
      res.json({ success: true, ...(result.draft ? { draft: result.draft } : {}) });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/digby/google/send-draft
   * [authenticated] Send the REAL Gmail draft after the card's Send click —
   * the same UI-confirmed-send contract POST /google/send-email already
   * serves for composed emails (ticket b6952bd4). Body: { draftId, label?,
   * chatId?, messageId? } — chatId/messageId are optional provenance
   * (ba5cee97 idiom): the send stamps `metadata.emailSent` on the drafting row
   * so the card's sent state survives a remount. The stamped `to` is read
   * from the draft itself (best-effort, BEFORE the send) — never trusted from
   * the client.
   */
  async sendDraft(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { draftId, label, chatId, messageId } = req.body as {
        draftId?: string;
        label?: string;
        chatId?: string;
        messageId?: string;
      };
      const id = String(draftId ?? '').trim();
      if (!id) return res.status(400).json({ error: '"draftId" is required' });
      const lab = typeof label === 'string' ? label.trim() || undefined : undefined;

      // Truthful `to` for the stamp — read from the real draft, best-effort and
      // BEFORE the send (a read failure must not block the send).
      let to: string | undefined;
      try {
        const view = await getGmailDraft(userId, id, lab);
        if (view.success && view.draft) to = view.draft.to;
      } catch { /* best-effort only */ }

      const result = await sendGmailDraft(userId, id, lab);
      if (!result.success) {
        logger.warn(`send-draft failed for userId=${userId}: ${result.error}`);
        return res.status(502).json({ success: false, error: result.error });
      }

      const stamped = await this.stampEmailSent({
        userId,
        chatId,
        messageId,
        ...(to ? { to } : {}),
        ...(lab ? { label: lab } : {}),
        ...(result.messageId ? { gmailMessageId: result.messageId } : {}),
      });

      logger.info(`send-draft success for userId=${userId} draftId=${id}${lab ? ` from=${lab}` : ''}`);
      res.json({
        success: true,
        messageId: result.messageId,
        label: lab ?? null,
        ...(stamped ? { emailSent: stamped } : {}),
      });
    } catch (error) {
      next(error);
    }
  }
}

export default new GoogleOAuthController();
