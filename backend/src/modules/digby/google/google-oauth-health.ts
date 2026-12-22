/**
 * Google OAuth connect diagnostics.
 *
 * Persists the last failed Google OAuth connect attempt per USER + provider
 * (`google_oauth:<userId>`) via IntegrationHealth so web and worker share it
 * through Postgres without leaking one user's failure to another user.
 * Every write/read is best-effort — diagnostics never break the OAuth flow.
 */
import { recordReadOutcome, getReadHealth } from '../integration-health';
import logger from '../../../utils/logger';

export const GOOGLE_OAUTH_HEALTH_PROVIDER = 'google_oauth';

/** IntegrationHealth provider key for one user's Google OAuth connect outcome. */
export function googleOAuthHealthProvider(userId: string): string {
  return `${GOOGLE_OAUTH_HEALTH_PROVIDER}:${userId}`;
}

export interface GoogleOAuthLastError {
  /** Sanitized provider/flow error code, e.g. access_denied, invalid_grant. */
  code: string;
  /** Optional short provider description (never tokens or raw redirect URLs). */
  detail: string | null;
  at: string | null;
}

/** Sanitize a Google OAuth error code for safe embedding in a redirect URL and storage. */
export function sanitizeOauthError(raw: unknown): string {
  const s = String(raw ?? '').slice(0, 64);
  return /^[a-z0-9_.:-]+$/i.test(s) ? s : 'error';
}

const MAX_DETAIL_CHARS = 240;

function encodeErrorPayload(code: string, detail?: unknown): string {
  const cleanDetail = typeof detail === 'string' && detail.trim()
    ? detail.trim().slice(0, MAX_DETAIL_CHARS)
    : null;
  return JSON.stringify({ code, detail: cleanDetail });
}

/** Parse the stored lastError back into { code, detail }. Tolerates plain code strings. */
export function parseStoredOAuthError(raw: unknown): { code: string; detail: string | null } | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.code === 'string') {
      return {
        code: sanitizeOauthError(parsed.code),
        detail: typeof parsed.detail === 'string' ? parsed.detail : null,
      };
    }
  } catch { /* legacy/plain string */ }
  return { code: sanitizeOauthError(raw), detail: null };
}

/** Record a failed Google OAuth connect attempt for one user. Never throws. */
export async function recordGoogleOAuthFailure(
  userId: string | null | undefined,
  code: unknown,
  detail?: unknown,
): Promise<void> {
  if (!userId) return;
  const cleanCode = sanitizeOauthError(code);
  try {
    await recordReadOutcome(googleOAuthHealthProvider(userId), false, encodeErrorPayload(cleanCode, detail));
  } catch (err: any) {
    logger.warn(`google-oauth-health: recording failure failed (non-blocking): ${err?.message || err}`);
  }
}

/** Record a successful Google OAuth connect for one user. */
export async function recordGoogleOAuthSuccess(userId: string | null | undefined): Promise<void> {
  if (!userId) return;
  try {
    await recordReadOutcome(googleOAuthHealthProvider(userId), true);
  } catch (err: any) {
    logger.warn(`google-oauth-health: recording success failed (non-blocking): ${err?.message || err}`);
  }
}

/**
 * The last failed Google OAuth connect attempt for one user, or null when the
 * last recorded outcome was a success or none exists yet. Never throws.
 */
export async function getLastGoogleOAuthError(userId: string | null | undefined): Promise<GoogleOAuthLastError | null> {
  if (!userId) return null;
  const health = await getReadHealth(googleOAuthHealthProvider(userId));
  if (!health || health.status === 'ok' || !health.lastError) return null;
  const parsed = parseStoredOAuthError(health.lastError);
  if (!parsed) return null;
  return {
    code: parsed.code,
    detail: parsed.detail,
    at: health.lastErrorAt ? new Date(health.lastErrorAt).toISOString() : null,
  };
}
