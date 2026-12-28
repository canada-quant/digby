/**
 * Replay pin for open SSO handled-400 log-signal tickets (65d5d8d8 + 7a2feb10).
 *
 * Unauthenticated scanner probes and stale browser tabs hit the four public
 * SSO routes (`/orgs/:orgId/sso/{start,metadata}` and `/orgs/sso/{callback,acs}`)
 * with non-UUID `:orgId` path segments or expired/replayed state tokens.
 *
 * The HTTP 400 response IS the fail-closed anti-replay / input-validation
 * boundary. Previously these routes forwarded those expected 400s to the global
 * `errorHandler`, which persisted one `logger.warn` row per request (including
 * raw multi-line Zod v4 JSON arrays) into `app_error_logs` and tripped
 * `log-signal-sweep` into filing recurring false-positive tickets.
 *
 * Pins:
 *  - Non-UUID `:orgId` on `/orgs/:orgId/sso/{start,metadata}` answers 400
 *    `{ error: 'Validation error', details }` and logs via `logHandled` (info)
 *    without reaching the Express error middleware (`next(err)`).
 *  - Missing / expired / replayed state on `/orgs/sso/{callback,acs}` answers
 *    400 `{ error: 'This sign-in link is no longer valid — start again' }` and
 *    logs via `logHandled` without reaching the Express error middleware.
 *  - Tenant audit logging (`sso.login.failed`) still runs when a claimed state
 *    identifies the tenant before failing with the stale-link 400.
 *  - Genuine errors (404 unconfigured workspace, protocol mismatch, 500 DB
 *    faults) still forward to `next(err)` untouched.
 */

jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    orgIdentityProvider: { findUnique: jest.fn() },
    ssoLoginState: { updateMany: jest.fn(), findUnique: jest.fn(), create: jest.fn() },
    auditEvent: { create: jest.fn().mockResolvedValue({ id: 'ae-1' }) },
    user: { findUnique: jest.fn() },
    refreshToken: { create: jest.fn() },
  },
}));

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: {
    error: jest.fn(),
    warn: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
    log: jest.fn(),
  },
}));

jest.mock('../../../utils/jwt', () => ({
  __esModule: true,
  generateAccessToken: jest.fn(() => 'placeholder-access-token'),
  generateRefreshToken: jest.fn(() => 'placeholder-refresh-token'),
}));

jest.mock('./audit-log', () => ({
  __esModule: true,
  recordAuditEvent: jest.fn().mockResolvedValue(undefined),
  auditContextFromRequest: jest.fn(() => ({ ip: '127.0.0.1', userAgent: 'jest' })),
}));

import express, { type Express } from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { AppError } from '../../../middleware/app-error';
import { recordAuditEvent } from './audit-log';
import { orgSsoOpenRoutes, isHandledStaleSsoLink } from './org-sso-open.routes';

const db = prisma as unknown as Record<string, any>;
const mockLogger = logger as unknown as Record<string, jest.Mock>;
const mockRecordAuditEvent = recordAuditEvent as unknown as jest.Mock;

const ORG_A = '11111111-1111-4111-8111-111111111111';

describe('org-sso-open handled 400 rejections (tickets 65d5d8d8 + 7a2feb10)', () => {
  let server: Server;
  let base: string;
  const forwardedErrors: unknown[] = [];

  beforeAll(async () => {
    const app: Express = express();
    app.use(express.json());
    app.use(orgSsoOpenRoutes);
    app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      forwardedErrors.push(err);
      if (err instanceof AppError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Internal server error' });
    });
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address() as AddressInfo;
    base = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    jest.clearAllMocks();
    forwardedErrors.length = 0;
  });

  it('65d5d8d8: GET /orgs/<non-uuid>/sso/start answers 400 via logHandled and never reaches errorHandler', async () => {
    const res = await fetch(`${base}/orgs/probe-org-slug/sso/start`);
    const body = (await res.json()) as { error: string; details: Array<{ path: string[]; code: string }> };

    expect(res.status).toBe(400);
    expect(body.error).toBe('Validation error');
    expect(Array.isArray(body.details)).toBe(true);
    expect(body.details[0]?.path).toEqual(['params', 'orgId']);
    expect(forwardedErrors).toEqual([]);
    expect(mockLogger.warn).not.toHaveBeenCalled();
    expect(mockLogger.error).not.toHaveBeenCalled();
    expect(mockLogger.info).toHaveBeenCalledWith(
      'org-sso: rejected malformed open SSO request',
      expect.objectContaining({ source: 'org-sso', statusCode: 400, logClass: 'handled' }),
    );
    expect(db.orgIdentityProvider.findUnique).not.toHaveBeenCalled();
  });

  it('65d5d8d8: GET /orgs/<non-uuid>/sso/metadata answers 400 via logHandled and never reaches errorHandler', async () => {
    const res = await fetch(`${base}/orgs/probe-org-slug/sso/metadata`);
    const body = (await res.json()) as { error: string; details: Array<{ path: string[] }> };

    expect(res.status).toBe(400);
    expect(body.error).toBe('Validation error');
    expect(body.details[0]?.path).toEqual(['params', 'orgId']);
    expect(forwardedErrors).toEqual([]);
    expect(mockLogger.warn).not.toHaveBeenCalled();
    expect(mockLogger.info).toHaveBeenCalledWith(
      'org-sso: rejected malformed open SSO request',
      expect.objectContaining({ source: 'org-sso', statusCode: 400, logClass: 'handled' }),
    );
  });

  it('7a2feb10: GET /orgs/sso/callback with missing or replayed state answers 400 via logHandled', async () => {
    // Missing state
    const resMissing = await fetch(`${base}/orgs/sso/callback`);
    expect(resMissing.status).toBe(400);
    expect(await resMissing.json()).toEqual({ error: 'This sign-in link is no longer valid — start again' });

    // Unknown / expired / replayed state
    db.ssoLoginState.updateMany.mockResolvedValueOnce({ count: 0 });
    const resReplayed = await fetch(`${base}/orgs/sso/callback?code=probe-code&state=probe-state`);
    expect(resReplayed.status).toBe(400);
    expect(await resReplayed.json()).toEqual({ error: 'This sign-in link is no longer valid — start again' });

    expect(forwardedErrors).toEqual([]);
    expect(mockLogger.warn).not.toHaveBeenCalled();
    expect(mockLogger.info).toHaveBeenCalledWith(
      'org-sso: rejected stale or invalid sign-in link',
      expect.objectContaining({ source: 'org-sso', protocol: 'OIDC', statusCode: 400, logClass: 'handled' }),
    );
  });

  it('7a2feb10: POST /orgs/sso/acs with missing body fields or replayed RelayState answers 400 via logHandled', async () => {
    const resEmpty = await fetch(`${base}/orgs/sso/acs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(resEmpty.status).toBe(400);
    expect(await resEmpty.json()).toEqual({ error: 'This sign-in link is no longer valid — start again' });

    db.ssoLoginState.updateMany.mockResolvedValueOnce({ count: 0 });
    const resReplayed = await fetch(`${base}/orgs/sso/acs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ SAMLResponse: 'placeholder-saml-body', RelayState: 'saml:expired' }),
    });
    expect(resReplayed.status).toBe(400);
    expect(await resReplayed.json()).toEqual({ error: 'This sign-in link is no longer valid — start again' });

    expect(forwardedErrors).toEqual([]);
    expect(mockLogger.warn).not.toHaveBeenCalled();
    expect(mockLogger.info).toHaveBeenCalledWith(
      'org-sso: rejected stale or invalid sign-in link',
      expect.objectContaining({ source: 'org-sso', protocol: 'SAML', statusCode: 400, logClass: 'handled' }),
    );
  });

  it('still records tenant audit event when a claimed OIDC state lacks codeVerifier before returning handled 400', async () => {
    db.ssoLoginState.updateMany.mockResolvedValueOnce({ count: 1 });
    db.ssoLoginState.findUnique.mockResolvedValueOnce({
      id: 'st-1',
      organizationId: ORG_A,
      state: 'valid-state',
      nonce: 'n-1',
      codeVerifier: null,
      requestId: null,
      returnTo: '/',
    });
    db.orgIdentityProvider.findUnique.mockResolvedValueOnce({
      id: 'idp-1',
      organizationId: ORG_A,
      protocol: 'OIDC',
      enabled: true,
      oidcIssuer: 'https://idp.example.test',
      oidcClientId: 'client-1',
      samlEntryPoint: null,
      samlIssuer: null,
      samlIdpCert: null,
      allowedEmailDomains: ['example.test'],
      jitEnabled: true,
      jitRole: 'MEMBER',
    });

    const res = await fetch(`${base}/orgs/sso/callback?code=c1&state=valid-state`);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'This sign-in link is no longer valid — start again' });
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: ORG_A,
        action: 'sso.login.failed',
        detail: { protocol: 'OIDC', reason: 'http_400' },
      }),
    );
    expect(forwardedErrors).toEqual([]);
  });

  it('still forwards genuine non-stale errors (404 unconfigured tenant, protocol mismatch, 500 DB faults) to errorHandler', async () => {
    // 404 on valid UUID with no provider
    db.orgIdentityProvider.findUnique.mockResolvedValueOnce(null);
    const res404 = await fetch(`${base}/orgs/${ORG_A}/sso/start`);
    expect(res404.status).toBe(404);

    // 400 protocol mismatch on callback (NOT a stale link)
    db.ssoLoginState.updateMany.mockResolvedValueOnce({ count: 1 });
    db.ssoLoginState.findUnique.mockResolvedValueOnce({
      id: 'st-2',
      organizationId: ORG_A,
      state: 'saml-org-state',
      nonce: 'n-2',
      codeVerifier: 'v-2',
      requestId: null,
      returnTo: '/',
    });
    db.orgIdentityProvider.findUnique.mockResolvedValueOnce({
      id: 'idp-2',
      organizationId: ORG_A,
      protocol: 'SAML',
      enabled: true,
      oidcIssuer: null,
      oidcClientId: null,
      samlEntryPoint: 'https://idp.example.test/sso',
      samlIssuer: 'https://idp.example.test',
      samlIdpCert: 'cert',
      allowedEmailDomains: ['example.test'],
      jitEnabled: true,
      jitRole: 'MEMBER',
    });
    const resMismatch = await fetch(`${base}/orgs/sso/callback?code=c2&state=saml-org-state`);
    expect(resMismatch.status).toBe(400);
    expect(await resMismatch.json()).toEqual({ error: 'This workspace is not configured for OpenID Connect' });

    // 500 DB error
    db.ssoLoginState.updateMany.mockRejectedValueOnce(new Error('db connection dropped'));
    const res500 = await fetch(`${base}/orgs/sso/callback?code=c3&state=db-fail`);
    expect(res500.status).toBe(500);

    expect(forwardedErrors).toHaveLength(3);
  });

  it('isHandledStaleSsoLink narrows strictly to the exact 400 stale-link AppError', () => {
    expect(isHandledStaleSsoLink(new AppError(400, 'This sign-in link is no longer valid — start again'))).toBe(true);
    expect(isHandledStaleSsoLink(new AppError(400, 'This workspace is not configured for OpenID Connect'))).toBe(false);
    expect(isHandledStaleSsoLink(new AppError(500, 'This sign-in link is no longer valid — start again'))).toBe(false);
    expect(isHandledStaleSsoLink(new Error('This sign-in link is no longer valid — start again'))).toBe(false);
  });
});
