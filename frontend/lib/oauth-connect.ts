/**
 * OAuth connect-flow routing and error guidance.
 *
 * Google blocks its consent screen inside embedded user agents
 * (`disallowed_useragent`). Desktop shells are embedded webviews:
 * - macOS Digby.app with `canNativeOAuth` launches an ASWebAuthenticationSession.
 * - Windows Digby shell (WebView2) with `canOpenExternal` hands the URL to the
 *   OS default browser (Chrome/Edge).
 * - Older desktop shells or generic in-app webviews show clear browser guidance
 *   instead of navigating to a dead-end 403 page.
 */
export type EmbeddedWebviewKind =
  | 'none'
  | 'digby-native-oauth'
  | 'digby-shell'
  | 'webview2'
  | 'electron'
  | 'ios-webview'
  | 'android-webview'
  | 'in-app-browser';

export interface OAuthWindowLike {
  __digbyDesktop?: {
    version?: string;
    platform?: string;
    canSetupIMessage?: boolean;
    canNativeOAuth?: boolean;
    canOpenExternal?: boolean;
  };
  webkit?: { messageHandlers?: { digby?: { postMessage?: (msg: unknown) => void } } };
  chrome?: { webview?: { postMessage?: (msg: unknown) => void } };
  navigator?: { userAgent?: string };
  location?: { origin?: string; href?: string };
  open?: (url: string, target?: string, features?: string) => unknown;
}

export type OAuthConnectAction = 'native' | 'system-browser' | 'navigate' | 'embedded-blocked';

/** Shown when Google sign-in cannot start from inside an embedded app window. */
export const EMBEDDED_WEBVIEW_GOOGLE_HELP =
  'Google blocks sign-in inside this app\'s embedded window. Open this Digby instance in Chrome, Edge, or Safari, then go to Account → Integrations → Connect Google.';

function currentWindow(win?: OAuthWindowLike): OAuthWindowLike | undefined {
  return win ?? (typeof window !== 'undefined' ? (window as unknown as OAuthWindowLike) : undefined);
}

/** Classify the current runtime. */
export function detectEmbeddedWebview(win?: OAuthWindowLike): EmbeddedWebviewKind {
  const w = currentWindow(win);
  if (!w) return 'none';
  const desktop = w.__digbyDesktop;
  if (desktop) {
    if (desktop.canNativeOAuth && typeof w.webkit?.messageHandlers?.digby?.postMessage === 'function') {
      return 'digby-native-oauth';
    }
    return 'digby-shell';
  }
  if (w.chrome?.webview) return 'webview2';
  const ua = w.navigator?.userAgent || '';
  if (/Electron\//i.test(ua)) return 'electron';
  if (/iPhone|iPad|iPod/i.test(ua) && !/Safari\//i.test(ua)) return 'ios-webview';
  if (/Android/i.test(ua) && (/;\s*wv\)/i.test(ua) || /Version\/[\d.]+.*Chrome\//i.test(ua))) {
    return 'android-webview';
  }
  if (/\b(FBAN|FBAV|Instagram|Line|Twitter|LinkedIn|Snapchat)\b/i.test(ua)) return 'in-app-browser';
  return 'none';
}

/** True when Google's consent screen will be blocked in this runtime. */
export function isEmbeddedWebview(win?: OAuthWindowLike): boolean {
  const kind = detectEmbeddedWebview(win);
  return kind !== 'none' && kind !== 'digby-native-oauth';
}

/** Decide how a Google OAuth start URL must be opened in this runtime. */
export function resolveGoogleConnectAction(
  _authUrl: string,
  win?: OAuthWindowLike,
): OAuthConnectAction {
  const w = currentWindow(win);
  if (!w) return 'navigate';
  const kind = detectEmbeddedWebview(w);
  if (kind === 'digby-native-oauth') return 'native';
  if (kind === 'digby-shell' && w.__digbyDesktop?.canOpenExternal) return 'system-browser';
  if (kind !== 'none') return 'embedded-blocked';
  return 'navigate';
}

/** Ask the desktop shell to open a URL in the OS default browser. */
export function postOpenExternal(url: string, win?: OAuthWindowLike): boolean {
  const w = currentWindow(win);
  if (!w || !w.__digbyDesktop?.canOpenExternal) return false;
  try {
    const webkitPost = w.webkit?.messageHandlers?.digby?.postMessage;
    if (typeof webkitPost === 'function') {
      webkitPost({ type: 'openExternal', url });
      return true;
    }
    const webviewPost = w.chrome?.webview?.postMessage;
    if (typeof webviewPost === 'function') {
      webviewPost({ type: 'openExternal', url });
      return true;
    }
  } catch { /* fall through */ }
  return false;
}

/** Kick off the Google connect flow using the runtime-appropriate route. */
export function beginGoogleOAuth(authUrl: string, win?: OAuthWindowLike): OAuthConnectAction {
  const w = currentWindow(win);
  const action = resolveGoogleConnectAction(authUrl, w);
  if (action === 'native') {
    try {
      const post = w?.webkit?.messageHandlers?.digby?.postMessage;
      if (typeof post === 'function') {
        post({ type: 'oauth', url: authUrl });
        return 'native';
      }
    } catch { /* fall through */ }
    return 'embedded-blocked';
  }
  if (action === 'system-browser') {
    return postOpenExternal(authUrl, w) ? 'system-browser' : 'embedded-blocked';
  }
  if (action === 'navigate' && w?.location) {
    w.location.href = authUrl;
  }
  return action;
}

export interface GoogleOAuthErrorGuidance {
  title: string;
  detail: string;
  nextStep: string;
  code: string | null;
}

/** Turn a sanitized OAuth error reason into plain-language text + next step. */
export function googleOAuthErrorGuidance(reason?: string | null): GoogleOAuthErrorGuidance {
  const raw = typeof reason === 'string' ? reason.trim().slice(0, 64) : '';
  const code = raw || null;
  switch ((code || '').toLowerCase()) {
    case 'access_denied':
      return {
        code,
        title: 'Google sign-in was cancelled',
        detail: 'Google reported access_denied — the requested permissions were not granted.',
        nextStep: 'Click Connect Google again and approve every requested permission.',
      };
    case 'disallowed_useragent':
    case 'embedded_webview_blocked':
      return {
        code,
        title: 'Google blocked sign-in inside an embedded app window',
        detail: 'Google does not allow its consent screen inside embedded browsers (error disallowed_useragent).',
        nextStep: EMBEDDED_WEBVIEW_GOOGLE_HELP,
      };
    case 'invalid_scope':
      return {
        code,
        title: 'Google rejected one of the requested permissions',
        detail: 'Google reported invalid_scope.',
        nextStep: 'Try again; if it repeats, an admin must enable the Google APIs and scopes for this instance\'s OAuth app.',
      };
    case 'redirect_uri_mismatch':
    case 'invalid_client':
    case 'unauthorized_client':
      return {
        code,
        title: 'This instance\'s Google OAuth app rejected the sign-in',
        detail: `Google reported ${code}.`,
        nextStep: 'An administrator must check GOOGLE_OAUTH_REDIRECT_URI and the OAuth client in Google Cloud Console.',
      };
    case 'invalid_grant':
      return {
        code,
        title: 'Google sign-in code expired',
        detail: 'Google reported invalid_grant — the authorization code was already used or expired.',
        nextStep: 'Click Connect Google again to restart the flow.',
      };
    case 'no_refresh_token':
      return {
        code,
        title: 'Google did not return a refresh token',
        detail: 'Digby needs offline access to keep the account connected.',
        nextStep: 'Remove Digby at myaccount.google.com/permissions, then connect again.',
      };
    case 'invalid_state':
    case 'invalid_request':
      return {
        code,
        title: 'The sign-in session expired',
        detail: `Google sign-in returned ${code} — the connect attempt was started more than 5 minutes ago or in a different browser.`,
        nextStep: 'Click Connect Google again and finish in the same browser window.',
      };
    case 'auth_required':
      return {
        code,
        title: 'Your Digby session expired',
        detail: 'The connect link was opened without a valid Digby login.',
        nextStep: 'Sign in to Digby again and click Connect Google.',
      };
    case 'encryption_key':
      return {
        code,
        title: 'This instance cannot store the Google connection',
        detail: 'GOOGLE_TOKEN_ENCRYPTION_KEY is missing or invalid.',
        nextStep: 'An administrator must fix the instance\'s GOOGLE_TOKEN_ENCRYPTION_KEY, then retry.',
      };
    case 'token_exchange_failed':
      return {
        code,
        title: 'Google token exchange failed',
        detail: 'Digby could not exchange the authorization code for tokens.',
        nextStep: 'Try again; if it repeats, check the server logs for the Google token endpoint response.',
      };
    default:
      return {
        code,
        title: 'Failed to connect Google',
        detail: code ? `Google sign-in failed (reason: ${code}).` : 'The Google sign-in did not complete.',
        nextStep: 'If you are using the Digby desktop app, open this instance in Chrome, Edge, or Safari and connect from Account → Integrations; otherwise try again.',
      };
  }
}

/** Single-line toast text for a failed Google connect redirect. */
export function googleOAuthErrorToast(reason?: string | null): string {
  const g = googleOAuthErrorGuidance(reason);
  const codePart = g.code ? ` (${g.code})` : '';
  return `${g.title}${codePart} — ${g.nextStep}`;
}
