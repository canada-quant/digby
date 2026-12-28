/**
 * PER-ORG SSO LOGIN SURFACE — the OPEN half of federation (todo 3ad2b010).
 *
 * WHY THESE ROUTES ARE OPEN: a federated user is BY DEFINITION not signed in
 * yet. Mounting them behind the app-level `authenticate` guard would make the
 * only entry point to federation unreachable. They therefore live in a router
 * mounted BEFORE the guard (see app.ts), like `digby-open.routes.ts`, and
 * must never call `router.use(authenticate)` — route-posture.test.ts pins it.
 *
 * ── WHAT PROTECTS THEM INSTEAD OF A SESSION ────────────────────────────────
 *  1. `:orgId` is a UUID and the provider is only served when `enabled=true`.
 *     A tenant that never configured SSO answers 404, identical to an org id
 *     that does not exist — so this surface cannot be used to test whether an
 *     organization exists (the same 404-not-403 rule the member routes keep).
 *  2. Every callback must present a `state` this server issued, unexpired and
 *     unclaimed. `claimLoginState` is a single conditional UPDATE, so a captured
 *     callback URL is not replayable.
 *  3. The assertion is validated by the protocol library (node-saml verifies the
 *     XML signature; openid-client verifies the ID token against the issuer's
 *     JWKS). Nothing here parses trust-bearing XML or JWT by hand.
 *  4. `returnTo` is accepted only as a same-origin absolute path (`safeReturnTo`),
 *     re-checked at USE, so this cannot become an open redirect.
 *
 * ── WHAT THESE ROUTES DELIBERATELY DO NOT DO ───────────────────────────────
 *  - They do not reveal WHY a login failed beyond a generic message. "No such
 *    user" vs "domain not allowed" vs "not a member" would each tell an
 *    unauthenticated caller something about the tenant's people.
 *  - They do not create a session for an account that merely shares an email
 *    with an assertion. Only a prior `federated_identities` link (or a
 *    JIT-created account) can produce a session — see the service header.
 */
import { Router, type Request, type Response, type NextFunction } from 'express';
import { z, ZodError, type ZodType } from 'zod';
import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { logHandled } from '../../../utils/log-level';
import { AppError } from '../../../middleware/app-error';
import { generateAccessToken, generateRefreshToken } from '../../../utils/jwt';
import {
  beginOidcLogin,
  beginSamlLogin,
  claimLoginState,
  completeOidcLogin,
  completeSamlLogin,
  resolveOrProvisionUser,
  safeReturnTo,
  samlAcsUrl,
  type ProviderConfig,
} from './org-sso.service';
import { recordAuditEvent, auditContextFromRequest } from './audit-log';

export const orgSsoOpenRoutes = Router();

/** Columns the login path needs. Never the secret — that is read only at exchange. */
const LOGIN_SELECT = {
  id: true,
  organizationId: true,
  protocol: true,
  enabled: true,
  oidcIssuer: true,
  oidcClientId: true,
  samlEntryPoint: true,
  samlIssuer: true,
  samlIdpCert: true,
  allowedEmailDomains: true,
  jitEnabled: true,
  jitRole: true,
} as const;

const orgParam = z.object({ params: z.object({ orgId: z.string().uuid() }) });

const startSchema = z.object({
  params: z.object({ orgId: z.string().uuid() }),
  query: z.object({ returnTo: z.string().max(2048).optional() }).optional(),
});

const STALE_SIGNIN_LINK_MESSAGE = 'This sign-in link is no longer valid — start again';

/**
 * Expected handled 400 on the public SSO callback / ACS routes: a missing,
 * expired, or already-claimed login state (tickets 65d5d8d8 + 7a2feb10).
 * The 400 response IS the anti-replay defense; logging via `logHandled`
 * (info, never persisted to `app_error_logs`) keeps stale browser clicks and
 * unauthenticated scanner probes from firing false-positive log-signal tickets.
 */
export function isHandledStaleSsoLink(err: unknown): err is AppError {
  return (
    err instanceof AppError &&
    err.statusCode === 400 &&
    err.message === STALE_SIGNIN_LINK_MESSAGE
  );
}

/**
 * Like `validate(schema)`, except a ZodError on the unauthenticated open SSO
 * entry points (`/orgs/:orgId/sso/{start,metadata}`) logs via `logHandled`
 * instead of forwarding to `errorHandler`'s `logger.warn` — returning the exact
 * same HTTP 400 `{ error: 'Validation error', details }` body without flooding
 * `app_error_logs` on non-UUID `:orgId` scanner probes (ticket 65d5d8d8).
 * Any non-ZodError exception still forwards to `next(err)`.
 */
function validateOpenSso(schema: ZodType<{ body?: unknown; query?: unknown; params?: unknown }>) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const parsed = await schema.parseAsync({
        body: req.body,
        query: req.query,
        params: req.params,
      });
      if (parsed.body !== undefined) req.body = parsed.body;
      if (parsed.query !== undefined) {
        const merged = {
          ...(req.query as Record<string, unknown>),
          ...(parsed.query as Record<string, unknown>),
        };
        Object.defineProperty(req, 'query', {
          value: merged,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
      if (parsed.params !== undefined) Object.assign(req.params, parsed.params);
      next();
    } catch (err) {
      if (err instanceof ZodError) {
        logHandled('org-sso: rejected malformed open SSO request', {
          source: 'org-sso',
          method: req.method,
          path: req.path,
          statusCode: 400,
        });
        res.status(400).json({
          error: 'Validation error',
          details: err.issues,
        });
        return;
      }
      next(err);
    }
  };
}

/**
 * Load an ENABLED provider for an org, or throw the same 404 a stranger gets.
 *
 * The 404-not-403 posture applies to unauthenticated callers too: an org with no
 * SSO and an org that does not exist must be indistinguishable.
 */
async function loadEnabledProvider(orgId: string): Promise<ProviderConfig> {
  const provider = await prisma.orgIdentityProvider.findUnique({
    where: { organizationId: orgId },
    select: LOGIN_SELECT,
  });
  if (!provider || !provider.enabled) {
    throw new AppError(404, 'Single sign-on is not configured for this workspace');
  }
  return provider as ProviderConfig;
}

/**
 * GET /orgs/:orgId/sso/start — redirect the browser to the tenant's IdP.
 *
 * Returns the URL as JSON rather than a 302 so the SPA can decide how to
 * navigate (and can show its own error surface when this 404s). A redirect here
 * would make a refused login look like a broken page.
 */
orgSsoOpenRoutes.get('/orgs/:orgId/sso/start', validateOpenSso(startSchema), async (req, res, next) => {
  try {
    const { orgId } = req.params;
    const returnTo = safeReturnTo((req.query as { returnTo?: string }).returnTo);
    const provider = await loadEnabledProvider(orgId);

    if (provider.protocol === 'OIDC') {
      const { url, state } = await beginOidcLogin(provider, returnTo);
      return res.json({ url, state, protocol: 'OIDC' });
    }

    const { url, requestId } = await beginSamlLogin(provider, returnTo);
    res.json({ url, state: `saml:${requestId}`, protocol: 'SAML' });
  } catch (err) {
    next(err);
  }
});

/**
 * Issue a Digby session for a resolved federated identity.
 *
 * Mirrors the password login's token shape exactly (same generators, same
 * refresh-token persistence) so a federated session is NOT a second-class
 * session: every downstream guard sees an ordinary token.
 */
async function issueSession(userId: string): Promise<{ accessToken: string; refreshToken: string }> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, role: true },
  });
  if (!user) throw new AppError(401, 'Account not found');

  const accessToken = generateAccessToken({ userId: user.id, email: user.email, role: user.role });
  const refreshToken = generateRefreshToken({ userId: user.id, email: user.email, role: user.role });

  await prisma.refreshToken.create({
    data: {
      userId: user.id,
      token: refreshToken,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    },
  });

  return { accessToken, refreshToken };
}

/** GET /orgs/sso/callback — OIDC authorization-code return. */
orgSsoOpenRoutes.get('/orgs/sso/callback', async (req, res, next) => {
  // Tracked OUTSIDE the try so the catch can attribute a failed login to a
  // tenant. Both stay null until the state row names the org: a failure before
  // that point cannot be attributed to any tenant and must not be guessed.
  let auditOrgId: string | null = null;
  let auditUserId: string | null = null;
  try {
    const query = req.query as Record<string, string | undefined>;
    const state = query.state;
    if (!state) throw new AppError(400, 'This sign-in link is no longer valid — start again');

    // Claim BEFORE exchanging: a replayed callback must not reach the IdP.
    const stateRow = await claimLoginState(state);
    if (!stateRow) throw new AppError(400, 'This sign-in link is no longer valid — start again');

    auditOrgId = stateRow.organizationId;
    const provider = await loadEnabledProvider(stateRow.organizationId);
    if (provider.protocol !== 'OIDC') {
      throw new AppError(400, 'This workspace is not configured for OpenID Connect');
    }
    if (!stateRow.codeVerifier) {
      throw new AppError(400, 'This sign-in link is no longer valid — start again');
    }

    // Rebuild the URL the IdP called us on: openid-client validates the callback
    // parameters AND that redirect_uri matches what we registered.
    const base =
      process.env.API_PUBLIC_BASE_URL ||
      process.env.SSO_PUBLIC_BASE_URL ||
      process.env.FRONTEND_URL ||
      'http://localhost:3000';
    const currentUrl = new URL('/api/digby/orgs/sso/callback', base.replace(/\/+$/, ''));
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) currentUrl.searchParams.set(key, value);
    }

    const identity = await completeOidcLogin({
      provider,
      currentUrl,
      state,
      expectedNonce: stateRow.nonce,
      codeVerifier: stateRow.codeVerifier,
    });

    const resolved = await resolveOrProvisionUser({ provider, ...identity });
    auditUserId = resolved.userId;
    const session = await issueSession(resolved.userId);

    logger.info('sso: OIDC login succeeded', {
      source: 'org-sso',
      organizationId: provider.organizationId,
      userId: resolved.userId,
      created: resolved.created,
    });
    // A federated login is the moment a tenant's identity boundary is exercised.
    // The ledger records WHICH tenant, WHICH user, and whether the account was
    // newly JIT-provisioned — the three facts an auditor asks for.
    await recordAuditEvent({
      organizationId: provider.organizationId,
      action: 'sso.login.succeeded',
      category: 'sso',
      actor: { userId: resolved.userId, type: 'user' },
      detail: { protocol: 'OIDC', created: resolved.created },
      ...auditContextFromRequest(req),
    });

    res.json({
      ...session,
      created: resolved.created,
      returnTo: safeReturnTo(stateRow.returnTo),
    });
  } catch (err) {
    // FAILED FEDERATED LOGIN — the arm a security team actually alerts on.
    // The tenant is known only once the state row was claimed, so it is captured
    // as we go (`auditOrgId`); a failure before that point has no tenant to
    // attribute the attempt to and is deliberately not recorded against one.
    //
    // The response message is NOT copied into the ledger: it is written to be
    // uniformly uninformative, and echoing it into a stream the tenant reads
    // would undo that property. What IS recorded is that a OIDC login failed,
    // against which tenant, and for which user when the identity got that far.
    if (auditOrgId) {
      await recordAuditEvent({
        organizationId: auditOrgId,
        action: 'sso.login.failed',
        category: 'sso',
        actor: { userId: auditUserId, type: auditUserId ? 'user' : 'system' },
        detail: { protocol: 'OIDC', reason: err instanceof AppError ? `http_${err.statusCode}` : 'error' },
        ...auditContextFromRequest(req),
      });
    }
    if (isHandledStaleSsoLink(err)) {
      logHandled('org-sso: rejected stale or invalid sign-in link', {
        source: 'org-sso',
        protocol: 'OIDC',
        statusCode: 400,
      });
      res.status(400).json({ error: err.message });
      return;
    }
    next(err);
  }
});

/** POST /orgs/sso/acs — SAML Assertion Consumer Service. */
orgSsoOpenRoutes.post('/orgs/sso/acs', async (req, res, next) => {
  let auditOrgId: string | null = null;
  let auditUserId: string | null = null;
  try {
    const body = req.body as { SAMLResponse?: string; RelayState?: string };
    const samlResponse = body?.SAMLResponse;
    if (!samlResponse) throw new AppError(400, 'This sign-in link is no longer valid — start again');

    // RelayState carries the opaque `saml:<requestId>` state we issued.
    const relay = body?.RelayState;
    if (!relay) throw new AppError(400, 'This sign-in link is no longer valid — start again');

    const stateRow = await claimLoginState(relay);
    if (!stateRow) throw new AppError(400, 'This sign-in link is no longer valid — start again');

    auditOrgId = stateRow.organizationId;
    const provider = await loadEnabledProvider(stateRow.organizationId);
    if (provider.protocol !== 'SAML') {
      throw new AppError(400, 'This workspace is not configured for SAML');
    }

    const identity = await completeSamlLogin({
      provider,
      samlResponse,
      expectedRequestId: stateRow.requestId,
    });

    const resolved = await resolveOrProvisionUser({ provider, ...identity });
    auditUserId = resolved.userId;
    const session = await issueSession(resolved.userId);

    logger.info('sso: SAML login succeeded', {
      source: 'org-sso',
      organizationId: provider.organizationId,
      userId: resolved.userId,
      created: resolved.created,
    });
    await recordAuditEvent({
      organizationId: provider.organizationId,
      action: 'sso.login.succeeded',
      category: 'sso',
      actor: { userId: resolved.userId, type: 'user' },
      detail: { protocol: 'SAML', created: resolved.created },
      ...auditContextFromRequest(req),
    });

    res.json({
      ...session,
      created: resolved.created,
      returnTo: safeReturnTo(stateRow.returnTo),
    });
  } catch (err) {
    // FAILED FEDERATED LOGIN — the arm a security team actually alerts on.
    // The tenant is known only once the state row was claimed, so it is captured
    // as we go (`auditOrgId`); a failure before that point has no tenant to
    // attribute the attempt to and is deliberately not recorded against one.
    //
    // The response message is NOT copied into the ledger: it is written to be
    // uniformly uninformative, and echoing it into a stream the tenant reads
    // would undo that property. What IS recorded is that a SAML login failed,
    // against which tenant, and for which user when the identity got that far.
    if (auditOrgId) {
      await recordAuditEvent({
        organizationId: auditOrgId,
        action: 'sso.login.failed',
        category: 'sso',
        actor: { userId: auditUserId, type: auditUserId ? 'user' : 'system' },
        detail: { protocol: 'SAML', reason: err instanceof AppError ? `http_${err.statusCode}` : 'error' },
        ...auditContextFromRequest(req),
      });
    }
    if (isHandledStaleSsoLink(err)) {
      logHandled('org-sso: rejected stale or invalid sign-in link', {
        source: 'org-sso',
        protocol: 'SAML',
        statusCode: 400,
      });
      res.status(400).json({ error: err.message });
      return;
    }
    next(err);
  }
});

/** GET /orgs/:orgId/sso/metadata — SP metadata a SAML tenant registers at its IdP. */
orgSsoOpenRoutes.get('/orgs/:orgId/sso/metadata', validateOpenSso(orgParam), async (req, res, next) => {
  try {
    const provider = await loadEnabledProvider(req.params.orgId);
    if (provider.protocol !== 'SAML') {
      throw new AppError(404, 'This workspace is not configured for SAML');
    }
    res.json({
      acsUrl: samlAcsUrl(),
      // The entity id the customer must register; it is whatever they configured
      // as `samlIssuer`, echoed back so the two sides can be compared by eye.
      entityId: provider.samlIssuer,
      protocol: 'SAML',
    });
  } catch (err) {
    next(err);
  }
});