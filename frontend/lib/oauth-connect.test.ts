import { describe, expect, it, vi } from 'vitest';
import {
  beginGoogleOAuth,
  detectEmbeddedWebview,
  googleOAuthErrorGuidance,
  googleOAuthErrorToast,
  isEmbeddedWebview,
  resolveGoogleConnectAction,
  type OAuthWindowLike,
} from './oauth-connect';

describe('oauth-connect webview detection & Google OAuth routing', () => {
  it('routes normal desktop browsers via navigate', () => {
    const win: OAuthWindowLike = {
      navigator: { userAgent: 'Mozilla/5.0 Chrome/131.0 Safari/537.36' },
      location: { href: '' },
    };
    expect(detectEmbeddedWebview(win)).toBe('none');
    expect(isEmbeddedWebview(win)).toBe(false);
    expect(beginGoogleOAuth('https://example.test/api/digby/google/auth', win)).toBe('navigate');
    expect(win.location!.href).toBe('https://example.test/api/digby/google/auth');
  });

  it('routes Windows shell with canOpenExternal to system-browser via postMessage', () => {
    const postMessage = vi.fn();
    const win: OAuthWindowLike = {
      __digbyDesktop: { platform: 'windows', canOpenExternal: true },
      webkit: { messageHandlers: { digby: { postMessage } } },
    };
    expect(resolveGoogleConnectAction('https://example.test/auth', win)).toBe('system-browser');
    expect(beginGoogleOAuth('https://example.test/auth', win)).toBe('system-browser');
    expect(postMessage).toHaveBeenCalledWith({ type: 'openExternal', url: 'https://example.test/auth' });
  });

  it('blocks navigation in embedded webviews without system-browser support', () => {
    const win: OAuthWindowLike = {
      __digbyDesktop: { platform: 'windows' },
      location: { href: 'https://example.test/account' },
    };
    expect(beginGoogleOAuth('https://example.test/auth', win)).toBe('embedded-blocked');
    expect(win.location!.href).toBe('https://example.test/account');
  });

  it('routes macOS native OAuth through the digby webkit handler', () => {
    const postMessage = vi.fn();
    const win: OAuthWindowLike = {
      __digbyDesktop: { platform: 'mac', canNativeOAuth: true },
      webkit: { messageHandlers: { digby: { postMessage } } },
    };
    expect(beginGoogleOAuth('https://example.test/auth', win)).toBe('native');
    expect(postMessage).toHaveBeenCalledWith({ type: 'oauth', url: 'https://example.test/auth' });
  });

  it('maps error codes to plain-language guidance and toast copy', () => {
    expect(googleOAuthErrorGuidance('disallowed_useragent').title).toContain('embedded app window');
    expect(googleOAuthErrorGuidance('redirect_uri_mismatch').nextStep).toContain('GOOGLE_OAUTH_REDIRECT_URI');
    expect(googleOAuthErrorToast('invalid_grant')).toContain('(invalid_grant)');
  });
});
