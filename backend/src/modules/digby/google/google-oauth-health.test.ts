/**
 * Unit tests: per-user Google OAuth connect diagnostics.
 */
const mockRecord = jest.fn();
const mockGet = jest.fn();
jest.mock('../integration-health', () => ({
  __esModule: true,
  recordReadOutcome: (...args: any[]) => mockRecord(...args),
  getReadHealth: (...args: any[]) => mockGet(...args),
}));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import {
  googleOAuthHealthProvider,
  getLastGoogleOAuthError,
  parseStoredOAuthError,
  recordGoogleOAuthFailure,
  recordGoogleOAuthSuccess,
  sanitizeOauthError,
} from './google-oauth-health';

beforeEach(() => jest.clearAllMocks());

describe('google-oauth-health', () => {
  it('sanitizes provider error codes and rejects unsafe strings', () => {
    expect(sanitizeOauthError('access_denied')).toBe('access_denied');
    expect(sanitizeOauthError('invalid_grant')).toBe('invalid_grant');
    expect(sanitizeOauthError('bad/../../script')).toBe('error');
    expect(sanitizeOauthError('')).toBe('error');
  });

  it('keys health rows per userId and ignores unattributable null userId', async () => {
    await recordGoogleOAuthFailure(null, 'invalid_state');
    expect(mockRecord).not.toHaveBeenCalled();

    await recordGoogleOAuthFailure('u-1', 'invalid_grant', 'Token expired');
    expect(mockRecord).toHaveBeenCalledWith(
      googleOAuthHealthProvider('u-1'),
      false,
      JSON.stringify({ code: 'invalid_grant', detail: 'Token expired' }),
    );

    await recordGoogleOAuthSuccess('u-1');
    expect(mockRecord).toHaveBeenCalledWith(googleOAuthHealthProvider('u-1'), true);
  });

  it('reads back structured errors and returns null when status is ok', async () => {
    const ts = new Date('2026-12-22T10:00:00.000Z');
    mockGet.mockResolvedValueOnce({
      status: 'degraded',
      lastError: JSON.stringify({ code: 'redirect_uri_mismatch', detail: 'Mismatch' }),
      lastErrorAt: ts,
    });
    expect(await getLastGoogleOAuthError('u-1')).toEqual({
      code: 'redirect_uri_mismatch',
      detail: 'Mismatch',
      at: ts.toISOString(),
    });

    mockGet.mockResolvedValueOnce({ status: 'ok', lastError: null, lastErrorAt: null });
    expect(await getLastGoogleOAuthError('u-1')).toBeNull();
    expect(parseStoredOAuthError('legacy_error')).toEqual({ code: 'legacy_error', detail: null });
  });
});
