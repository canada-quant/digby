import { Request, Response, NextFunction } from 'express';
import authService from './auth.service';
import { registerSchema, loginSchema, refreshSchema, deleteAccountSchema, changePasswordSchema, forgotPasswordSchema, resetPasswordSchema, claimFirstAdminSchema } from './auth.validation';
import { generateAccessToken } from '../../utils/jwt';
import { selfhostAdminCandidateFor } from '../digby/platform/instance-setup';
import { requestPasswordReset, resetPasswordWithToken } from './password-reset.service';
import { googleSigninConfigured, getGoogleSigninConfig, createGoogleSigninState, buildGoogleSigninAuthUrl } from './google-signin';
import { AuthRequest } from '../../middleware/auth';
import { ACCESS_COOKIE, cookieSecure, issueAccessCookie } from './auth-cookie';
import contextService from '../digby/context.service';
import logger from '../../utils/logger';
import { chooseFbc, eventSourceUrlFrom, resolveMetaEventId, sendMetaCompleteRegistration } from './meta-capi';
import { cookieTouch, FIRST_TOUCH_COOKIE, LAST_TOUCH_COOKIE, recordAuthVisit } from '../digby/visitors/visitor.service';
// Phase 2 Cloud: email verification surfaces (todo ea95fa0b leg 1 item 1).
import { consumeEmailVerification, resendEmailVerification } from '../digby/org/email-verification.service';
// Roadmap SEC-7: directory (LDAP / Active Directory) sign-in.
import { ldapLogin, ldapStatus } from './ldap/ldap-login.service';

/** Cookie name for anonymous CrossModel session */
const CM_SESSION_COOKIE = 'cm_session';

// ACCESS_COOKIE / accessCookieOpts live in ./auth-cookie (shared with the auth
// middleware, which re-issues the cookie sliding-style on Bearer requests).

export class AuthController {
  async register(req: Request, res: Response, next: NextFunction) {
    try {
      const validatedData = registerSchema.parse(req.body);
      const result = await authService.register(validatedData, req);

      res.cookie('refreshToken', result.refreshToken, {
        httpOnly: true,
        secure: cookieSecure(),
        sameSite: 'strict',
        maxAge: 7 * 24 * 60 * 60 * 1000,
      });
      issueAccessCookie(res, result.accessToken);

      res.status(201).json({
        success: true,
        data: {
          user: result.user,
          accessToken: result.accessToken,
        },
        message: 'Registration successful',
      });

      // First-party visitor analytics (owner 2026-10-07): stitch this browser's visitor id to the new account +
      // the authoritative signup_complete. A Digby Kids account erases the visitor instead. Fire-and-forget.
      void recordAuthVisit(req, result.user, 'signup_complete');
      // Fire-and-forget: Meta Conversions API CompleteRegistration (inert without META_CAPI_ACCESS_TOKEN), sharing the
      // browser pixel's event id (body `metaEventId`) so Meta counts the sign-up once — ./meta-capi.ts.
      void sendMetaCompleteRegistration({
        email: result.user.email,
        userId: result.user.id,
        eventId: resolveMetaEventId(req.body?.metaEventId),
        eventSourceUrl: eventSourceUrlFrom(req.get('referer')),
        clientUserAgent: req.get('user-agent') || undefined,
        clientIpAddress: req.ip || undefined,
        fbp: typeof req.cookies?._fbp === 'string' ? req.cookies._fbp : undefined,
        // Meta ClickID: the _fbc cookie, the browser's copy, else built from our own fbclid capture (meta-capi chooseFbc).
        fbc: chooseFbc({ cookie: req.cookies?._fbc, body: req.body?.metaFbc, touches: [cookieTouch(req, LAST_TOUCH_COOKIE), cookieTouch(req, FIRST_TOUCH_COOKIE)] }),
      });

      // Fire-and-forget: migrate anonymous session to the new account
      const sessionId = req.cookies?.[CM_SESSION_COOKIE];
      if (sessionId) {
        contextService.migrateSessionToChat(sessionId, result.user.id).catch(err => {
          logger.warn('Session migration after register failed:', err);
        });
      }
    } catch (error) {
      next(error);
    }
  }

  async login(req: Request, res: Response, next: NextFunction) {
    try {
      const validatedData = loginSchema.parse(req.body);
      const result = await authService.login(validatedData);

      res.cookie('refreshToken', result.refreshToken, {
        httpOnly: true,
        secure: cookieSecure(),
        sameSite: 'strict',
        maxAge: 7 * 24 * 60 * 60 * 1000,
      });
      issueAccessCookie(res, result.accessToken);

      logger.info(`User logged in: ${result.user.email}`);

      res.json({
        success: true,
        data: {
          user: result.user,
          accessToken: result.accessToken,
        },
        message: 'Login successful',
      });

      // First-party visitor analytics (owner 2026-10-07): stitch visitor → user + the authoritative login event.
      void recordAuthVisit(req, result.user, 'login');

      // Fire-and-forget: migrate anonymous session to their account
      const sessionId = req.cookies?.[CM_SESSION_COOKIE];
      if (sessionId) {
        contextService.migrateSessionToChat(sessionId, result.user.id).catch(err => {
          logger.warn('Session migration after login failed:', err);
        });
      }
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET /api/auth/ldap/status — public. `{ enabled }` tells the login page
   * whether to offer "Sign in with your directory account". Says nothing else
   * about the directory (no host, no base DN).
   */
  async ldapStatus(_req: Request, res: Response) {
    res.json({ success: true, data: ldapStatus() });
  }

  /**
   * POST /api/auth/ldap/login — { username, password }. Directory sign-in
   * (roadmap SEC-7, docs/LDAP.md). Same cookies and body as /login: the session
   * is minted by authService.issueSession. Rate-limited with login (app.ts).
   */
  async ldapLogin(req: Request, res: Response, next: NextFunction) {
    try {
      const body = (req.body ?? {}) as { username?: unknown; password?: unknown };
      const result = await ldapLogin({
        username: typeof body.username === 'string' ? body.username : '',
        password: typeof body.password === 'string' ? body.password : '',
        ipAddress: req.ip ?? null,
        userAgent: req.get('user-agent') ?? null,
      });

      res.cookie('refreshToken', result.refreshToken, {
        httpOnly: true,
        secure: cookieSecure(),
        sameSite: 'strict',
        maxAge: 7 * 24 * 60 * 60 * 1000,
      });
      issueAccessCookie(res, result.accessToken);

      logger.info(`User logged in via directory: ${result.user.email}`);

      res.json({
        success: true,
        data: {
          user: result.user,
          accessToken: result.accessToken,
        },
        message: 'Login successful',
      });

      void recordAuthVisit(req, result.user, result.ldap.created ? 'signup_complete' : 'login');

      const sessionId = req.cookies?.[CM_SESSION_COOKIE];
      if (sessionId) {
        contextService.migrateSessionToChat(sessionId, result.user.id).catch(err => {
          logger.warn('Session migration after directory login failed:', err);
        });
      }
    } catch (error) {
      next(error);
    }
  }

  async refresh(req: Request, res: Response, next: NextFunction) {
    try {
      // body-parser 2 (Express 5) leaves req.body UNDEFINED when nothing parsed —
      // a bodiless POST without the cookie must 401, not TypeError→500.
      const refreshToken = req.cookies.refreshToken || req.body?.refreshToken;

      if (!refreshToken) {
        res.status(401).json({ error: 'Refresh token not provided' });
        return;
      }

      const result = await authService.refresh(refreshToken);

      res.cookie('refreshToken', result.refreshToken, {
        httpOnly: true,
        secure: cookieSecure(),
        sameSite: 'strict',
        maxAge: 7 * 24 * 60 * 60 * 1000,
      });
      issueAccessCookie(res, result.accessToken);

      res.json({
        success: true,
        data: {
          accessToken: result.accessToken,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  async logout(req: Request, res: Response, next: NextFunction) {
    try {
      const refreshToken = req.cookies.refreshToken;

      if (refreshToken) {
        await authService.logout(refreshToken);
      }

      res.clearCookie('refreshToken');
      res.clearCookie(ACCESS_COOKIE, { path: '/' });

      res.json({
        success: true,
        message: 'Logout successful',
      });
    } catch (error) {
      next(error);
    }
  }

  async me(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      let user = await authService.me(req.user.userId);

      // If the operator configured SELFHOST_ADMIN_EMAIL / SELFHOST_ADMIN_FIRST_SIGNUP
      // and restarted while this user was already signed in, promote once under the
      // same advisory-locked transaction without forcing a logout/login dance.
      if (user.role !== 'ADMIN' && !user.isChild && selfhostAdminCandidateFor(user.email)) {
        const promoted = await authService.trySelfhostAdminBootstrapForUser(user.id);
        if (promoted) user = promoted;
      }

      // Whenever DB role differs from the JWT claim (freshly promoted via env,
      // another admin, or setup claim), immediately issue a fresh access token +
      // cookie so the UI and subsequent Admin API calls succeed on the spot.
      let accessToken: string | undefined;
      if (user.role !== req.user.role) {
        accessToken = generateAccessToken({
          userId: user.id,
          email: user.email,
          role: user.role,
          isChild: user.isChild,
          parentId: user.parentId,
        });
        issueAccessCookie(res, accessToken);
      }

      res.json({
        success: true,
        data: user,
        ...(accessToken ? { accessToken } : {}),
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/auth/claim-first-admin — { code }.
   * Authenticated non-child user claims the first Administrator seat on a
   * self-hosted instance using the one-time Setup Code printed in server logs.
   * Rate-limited with authRateLimit (app.ts). Mints fresh ADMIN cookies + token.
   */
  async claimFirstAdmin(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      const validated = claimFirstAdminSchema.parse(req.body);
      const result = await authService.claimFirstAdmin(req.user.userId, validated.code);

      res.cookie('refreshToken', result.refreshToken, {
        httpOnly: true,
        secure: cookieSecure(),
        sameSite: 'strict',
        maxAge: 7 * 24 * 60 * 60 * 1000,
      });
      issueAccessCookie(res, result.accessToken);

      res.json({
        success: true,
        data: {
          user: result.user,
          accessToken: result.accessToken,
        },
        message: 'Administrator access claimed',
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/auth/change-password — { currentPassword, newPassword }.
   * Inline `authenticate` (the /api/auth router mounts BEFORE the app-level
   * guard, like /me). The service revokes every refresh token of the user and
   * mints a fresh pair; this handler sets both cookies and returns the new
   * access token exactly like login, so the caller's tab stays signed in
   * while every other device is signed out. Rate-limited with login/register
   * (app.ts authRateLimit).
   */
  async changePassword(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      const validated = changePasswordSchema.parse(req.body);
      const result = await authService.changePassword(req.user.userId, validated);

      res.cookie('refreshToken', result.refreshToken, {
        httpOnly: true,
        secure: cookieSecure(),
        sameSite: 'strict',
        maxAge: 7 * 24 * 60 * 60 * 1000,
      });
      issueAccessCookie(res, result.accessToken);

      res.json({
        success: true,
        data: {
          accessToken: result.accessToken,
          refreshTokensRevoked: result.refreshTokensRevoked,
          // false = Redis did not take the cutoff: other devices cannot refresh,
          // but an access token they already hold works until it expires.
          accessTokensCutOff: result.accessTokensCutOff,
        },
        message: 'Password changed',
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * DELETE /api/auth/account — permanent account deletion (App Store 5.1.1(v),
   * Play Data-deletion; the mobile Settings screen's destructive action).
   * Inline `authenticate` (the /api/auth router mounts BEFORE the app-level
   * guard, like /me). Password re-auth in the service layer.
   */
  async deleteAccount(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      const validated = deleteAccountSchema.parse(req.body);
      const result = await authService.deleteAccount(req.user.userId, validated);

      // Tear down the web session's cookies too (belt-and-braces — the
      // refresh-token rows are already gone via the user cascade).
      res.clearCookie('refreshToken');
      res.clearCookie(ACCESS_COOKIE, { path: '/' });

      res.json({
        success: true,
        data: result,
        message: 'Account deleted',
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/auth/verify-email — consume a verification token (public).
   *
   * Unauthenticated on purpose: the link is often opened in a different browser
   * or on a phone than the one that signed up, so requiring a session would
   * strand exactly the users verification exists to serve. The token itself is
   * the credential (32 random bytes, sha256-stored, single-use, 24 h).
   */
  async verifyEmail(req: Request, res: Response, next: NextFunction) {
    try {
      const rawToken = typeof req.body?.token === 'string' ? req.body.token : '';
      const result = await consumeEmailVerification(rawToken);
      res.json({
        success: true,
        data: { alreadyVerified: result.alreadyVerified },
        message: result.alreadyVerified ? 'This email address is already verified.' : 'Email verified',
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/auth/resend-verification — re-send the link to a signed-in,
   * still-unverified user. Inline `authenticate` (this router mounts before the
   * app-level guard, like /me and DELETE /account).
   */
  async resendVerification(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      const result = await resendEmailVerification(req.user.userId);
      res.json({
        success: true,
        data: { mailed: result.mailed, ...(result.error ? { error: result.error } : {}) },
        message: result.mailed
          ? 'Verification email sent'
          : 'We could not send the verification email right now.',
      });
    } catch (error) {
      next(error);
    }
  }

  async forgotPassword(req: Request, res: Response, next: NextFunction) {
    try {
      const validated = forgotPasswordSchema.parse(req.body);
      const result = await requestPasswordReset(validated.email);
      res.json({ success: true, message: result.message });
    } catch (error) {
      next(error);
    }
  }

  async resetPassword(req: Request, res: Response, next: NextFunction) {
    try {
      const validated = resetPasswordSchema.parse(req.body);
      const result = await resetPasswordWithToken(validated.token, validated.newPassword);
      res.clearCookie('refreshToken');
      res.clearCookie(ACCESS_COOKIE, { path: '/' });
      res.json({
        success: true,
        data: {
          refreshTokensRevoked: result.refreshTokensRevoked,
          accessTokensCutOff: result.accessTokensCutOff,
        },
        message: 'Password reset successful. You can now sign in with your new password.',
      });
    } catch (error) {
      next(error);
    }
  }

  async googleStatus(_req: Request, res: Response, next: NextFunction) {
    try {
      const enabled = googleSigninConfigured();
      res.json({ success: true, enabled, data: { enabled } });
    } catch (error) {
      next(error);
    }
  }

  async googleStart(req: Request, res: Response, next: NextFunction) {
    try {
      if (!googleSigninConfigured()) {
        res.status(503).json({ success: false, error: 'Google sign-in is not configured on this instance.' });
        return;
      }
      const { clientId, redirectUri } = getGoogleSigninConfig();
      const { state } = await createGoogleSigninState({ redirect: req.query.redirect });
      const url = buildGoogleSigninAuthUrl({ clientId, redirectUri, state });
      const format = typeof req.query.format === 'string' ? req.query.format : '';
      const mode = typeof req.query.mode === 'string' ? req.query.mode : '';
      if (format === 'json' || mode === 'json') {
        res.json({ success: true, url, data: { url } });
        return;
      }
      res.redirect(302, url);
    } catch (error) {
      next(error);
    }
  }
}

export default new AuthController();
