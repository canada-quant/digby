import apiClient from './api-client';
import { forgetBrowserPushLocally } from './web-push';

export interface User {
  id: string;
  email: string;
  firstName?: string;
  lastName?: string;
  role: string;
  avatar?: string;
  // Digby Kids
  isChild?: boolean;
  parentId?: string | null;
  childAge?: number | null;
}

export interface LoginCredentials {
  email: string;
  password: string;
}

/** Directory (LDAP / Active Directory) sign-in: a directory username, not an email. */
export interface DirectoryCredentials {
  username: string;
  password: string;
}

export interface RegisterData {
  email: string;
  password: string;
  firstName?: string;
  lastName?: string;
  /** Meta Pixel event id shared with the server's Conversions API event (dedup) — lib/meta-pixel.ts. */
  metaEventId?: string;
  /** Meta ClickID (`_fbc`) — the backend also reads the cookie and our own fbclid capture. */
  metaFbc?: string;
  /**
   * "I accept the Terms of Service and Acceptable Use" (Phase 2 Cloud, todo
   * ea95fa0b). Sent only when the box is actually ticked — see the signup form.
   * The backend records it against the new user (terms.service) and decides
   * whether a MISSING acceptance refuses the signup via the live
   * `require_terms_acceptance` policy (default OFF).
   */
  acceptedTerms?: boolean;
}

export const authApi = {
  async login(credentials: LoginCredentials) {
    const response = await apiClient.post('/auth/login', credentials);
    if (response.data.data.accessToken) {
      localStorage.setItem('accessToken', response.data.data.accessToken);
    }
    return response.data.data;
  },

  /**
   * GET /auth/ldap/status — is directory (LDAP / Active Directory) sign-in on?
   * Public. Any failure reads as "off", so a backend without the route (or a
   * network blip) simply shows the normal form.
   */
  async ldapStatus(): Promise<{ enabled: boolean }> {
    try {
      const response = await apiClient.get('/auth/ldap/status');
      return { enabled: response.data?.data?.enabled === true };
    } catch {
      return { enabled: false };
    }
  },

  /**
   * POST /auth/ldap/login — sign in with a directory account (docs/LDAP.md).
   * Same response and cookies as login(); the password is sent exactly as typed
   * (a directory password may start or end with a space).
   */
  async ldapLogin(credentials: DirectoryCredentials) {
    const response = await apiClient.post('/auth/ldap/login', credentials);
    if (response.data.data.accessToken) {
      localStorage.setItem('accessToken', response.data.data.accessToken);
    }
    return response.data.data;
  },

  async register(data: RegisterData) {
    const response = await apiClient.post('/auth/register', data);
    if (response.data.data.accessToken) {
      localStorage.setItem('accessToken', response.data.data.accessToken);
    }
    return response.data.data;
  },

  async logout() {
    // AGT-1: drop this browser's push subscription with the session (local only).
    void forgetBrowserPushLocally();
    await apiClient.post('/auth/logout');
    localStorage.removeItem('accessToken');
  },

  async getCurrentUser(): Promise<User> {
    const response = await apiClient.get('/auth/me');
    // When an account's role changes (e.g. operator configured SELFHOST_ADMIN_EMAIL
    // or another admin promoted them), /auth/me mints a fresh access token so the
    // browser upgrades immediately without requiring a manual log-out / log-in.
    if (response.data?.accessToken) {
      localStorage.setItem('accessToken', response.data.accessToken);
    }
    return response.data.data;
  },

  /**
   * POST /auth/claim-first-admin — redeem the one-time startup Setup Code on a
   * freshly unpacked self-hosted instance with zero admins yet. Returns fresh
   * ADMIN session tokens immediately.
   */
  async claimFirstAdmin(code: string): Promise<{ user: User; accessToken: string }> {
    const response = await apiClient.post('/auth/claim-first-admin', { code });
    if (response.data?.data?.accessToken) {
      localStorage.setItem('accessToken', response.data.data.accessToken);
    }
    return response.data.data;
  },

  /**
   * POST /auth/change-password. The backend signs out every other device and
   * hands this browser a fresh token pair (refresh cookie + accessToken), so
   * store the new access token exactly like login. Throws on failure (a wrong
   * current password is a 400 with `error`, never a 401).
   */
  async changePassword(data: { currentPassword: string; newPassword: string }) {
    const response = await apiClient.post('/auth/change-password', data);
    if (response.data.data?.accessToken) {
      localStorage.setItem('accessToken', response.data.data.accessToken);
    }
    return response.data.data as { accessToken: string; refreshTokensRevoked: number; accessTokensCutOff: boolean };
  },

  async refreshToken() {
    const response = await apiClient.post('/auth/refresh');
    if (response.data.data.accessToken) {
      localStorage.setItem('accessToken', response.data.data.accessToken);
    }
    return response.data.data;
  },

  /**
   * POST /auth/verify-email { token } — consume an emailed verification token.
   *
   * DELIBERATELY UNAUTHENTICATED (the /verify-email page calls this): the link is
   * routinely opened in a different browser or on a phone than the one that
   * signed up, so requiring a session would strand exactly the users verification
   * exists to serve. The token IS the credential — 32 random bytes, sha256-stored
   * server-side, single-use, 24 h.
   */
  async verifyEmail(token: string) {
    const response = await apiClient.post('/auth/verify-email', { token });
    return response.data.data as { alreadyVerified: boolean };
  },

  /**
   * POST /auth/resend-verification — re-send the link to the signed-in user.
   * Returns `mailed: false` (with an `error`) when SMTP is unavailable, which
   * the page reports honestly rather than claiming an email arrived.
   */
  async resendVerification() {
    const response = await apiClient.post('/auth/resend-verification');
    return response.data.data as { mailed: boolean; error?: string };
  },

  async forgotPassword(email: string) {
    const response = await apiClient.post('/auth/forgot-password', { email });
    return response.data as { success: boolean; message?: string };
  },

  async resetPassword(tokenOrData: string | { token: string; newPassword: string }, maybeNewPassword?: string) {
    const data = typeof tokenOrData === 'string'
      ? { token: tokenOrData, newPassword: maybeNewPassword ?? '' }
      : tokenOrData;
    const response = await apiClient.post('/auth/reset-password', data);
    return response.data as { success: boolean; message?: string; data?: { refreshTokensRevoked: number; accessTokensCutOff: boolean } };
  },

  async googleStatus(): Promise<{ enabled: boolean }> {
    const response = await apiClient.get('/auth/google/status');
    return { enabled: Boolean(response.data?.enabled ?? response.data?.data?.enabled) };
  },
};
