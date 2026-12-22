import { Router } from 'express';
import authController from './auth.controller';
import { authenticate, rejectChild } from '../../middleware/auth';

const router = Router();

/**
 * @swagger
 * /api/auth/register:
 *   post:
 *     summary: Register a new user
 *     tags: [Auth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - email
 *               - password
 *             properties:
 *               email:
 *                 type: string
 *               password:
 *                 type: string
 *               firstName:
 *                 type: string
 *               lastName:
 *                 type: string
 */
router.post('/register', authController.register);

/**
 * @swagger
 * /api/auth/login:
 *   post:
 *     summary: Login user
 *     tags: [Auth]
 */
router.post('/login', authController.login);

/**
 * @swagger
 * /api/auth/ldap/status:
 *   get:
 *     summary: Whether directory (LDAP / Active Directory) sign-in is enabled
 *     description: >
 *       Public — the login page asks before offering "Sign in with your
 *       directory account". Returns only `{ enabled }`; nothing about the
 *       directory itself. Enabled exactly when LDAP_URL is set (docs/LDAP.md).
 *     tags: [Auth]
 */
router.get('/ldap/status', authController.ldapStatus);

/**
 * @swagger
 * /api/auth/ldap/login:
 *   post:
 *     summary: Sign in with a directory account
 *     description: >
 *       Public, rate-limited with /login, and subject to the same per-account
 *       lockout. The directory checks the password (service-account search,
 *       then a bind as the user over LDAPS or StartTLS); an empty password is
 *       refused before anything is sent. The first sign-in creates (or, when
 *       the operator allows it, links) the Digby account. Same cookies and body
 *       as /login. 404 when directory sign-in is off; 401 for a wrong password,
 *       an unknown or an ambiguous user alike; 503 when the directory is
 *       unreachable or misconfigured.
 *     tags: [Auth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - username
 *               - password
 *             properties:
 *               username:
 *                 type: string
 *               password:
 *                 type: string
 */
router.post('/ldap/login', authController.ldapLogin);

/**
 * @swagger
 * /api/auth/refresh:
 *   post:
 *     summary: Refresh access token
 *     tags: [Auth]
 */
router.post('/refresh', authController.refresh);

/**
 * @swagger
 * /api/auth/logout:
 *   post:
 *     summary: Logout user
 *     tags: [Auth]
 */
router.post('/logout', authController.logout);

/**
 * @swagger
 * /api/auth/me:
 *   get:
 *     summary: Get current user
 *     tags: [Auth]
 *     security:
 *       - bearerAuth: []
 */
router.get('/me', authenticate, authController.me);

/**
 * @swagger
 * /api/auth/change-password:
 *   post:
 *     summary: Change the current user's password
 *     description: >
 *       Re-auths with the current password, stores the new one (same length
 *       rule as register), revokes every refresh token of the user (all
 *       devices) and cuts off every access token issued before the change.
 *       The caller gets a fresh token pair (cookies + accessToken in the
 *       body, like login), so the tab that changed it stays signed in. A
 *       wrong current password answers 400; child accounts answer 403.
 *     tags: [Auth]
 *     security:
 *       - bearerAuth: []
 *       - cookieAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - currentPassword
 *               - newPassword
 *             properties:
 *               currentPassword:
 *                 type: string
 *               newPassword:
 *                 type: string
 */
router.post('/change-password', authenticate, authController.changePassword);

/**
 * @swagger
 * /api/auth/account:
 *   delete:
 *     summary: Permanently delete the current user's account
 *     description: >
 *       App Store 5.1.1(v) / Play Data-deletion compliance surface. Requires
 *       the account password in the body (re-auth — a stolen bearer token
 *       alone cannot delete the account). Hard-deletes the user row; every FK
 *       is Cascade, so chats, messages, runs, receipts, refresh tokens, push
 *       tokens, and memory go with it.
 *     tags: [Auth]
 *     security:
 *       - bearerAuth: []
 *       - cookieAuth: []
 */
router.delete('/account', authenticate, authController.deleteAccount);

/**
 * @swagger
 * /api/auth/verify-email:
 *   post:
 *     summary: Consume an email-verification token
 *     description: >
 *       Public on purpose — the emailed link is opened in whatever browser the
 *       user reads mail in. The token is the credential (32 random bytes,
 *       stored only as sha256, single-use, 24 h). A repeat use of a burned
 *       token answers success when the account is already verified, and is
 *       refused when it is not.
 *     tags: [Auth]
 */
router.post('/verify-email', authController.verifyEmail);

/**
 * @swagger
 * /api/auth/resend-verification:
 *   post:
 *     summary: Re-send the verification link to the signed-in user
 *     tags: [Auth]
 *     security:
 *       - bearerAuth: []
 *       - cookieAuth: []
 */
router.post('/resend-verification', authenticate, authController.resendVerification);

/**
 * @swagger
 * /api/auth/forgot-password:
 *   post:
 *     summary: Request a password-reset email
 *     tags: [Auth]
 */
router.post('/forgot-password', authController.forgotPassword);

/**
 * @swagger
 * /api/auth/reset-password:
 *   post:
 *     summary: Reset an account's password with an emailed reset token
 *     tags: [Auth]
 */
router.post('/reset-password', authController.resetPassword);

/**
 * @swagger
 * /api/auth/google/status:
 *   get:
 *     summary: Check whether Sign in with Google is enabled on this instance
 *     tags: [Auth]
 */
router.get('/google/status', authController.googleStatus);

/**
 * @swagger
 * /api/auth/google/start:
 *   get:
 *     summary: Start Sign in with Google OAuth flow (openid email profile only)
 *     tags: [Auth]
 */
router.get('/google/start', authController.googleStart);

/**
 * @swagger
 * /api/auth/claim-first-admin:
 *   post:
 *     summary: Claim the first Administrator seat on a self-hosted instance with the one-time startup Setup Code
 *     description: >
 *       Self-host only, rate-limited with login/register, and strictly one-time
 *       while zero usable admins exist. Verifies the 120-bit code logged at
 *       startup in constant time, promotes the signed-in adult user to ADMIN,
 *       burns the code, and returns a fresh ADMIN token pair.
 *     tags: [Auth]
 *     security:
 *       - bearerAuth: []
 *       - cookieAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - code
 *             properties:
 *               code:
 *                 type: string
 */
router.post('/claim-first-admin', authenticate, rejectChild, authController.claimFirstAdmin);

export default router;
