/**
 * Self-host server address (SUP-8) — pure, unit-tested (server-url.test.ts).
 *
 * A self-host user points the app at their own instance from Settings →
 * Server (or "Use a self-hosted Digby" on the sign-in screen). The rule:
 *
 *   - HTTPS only — the refresh token and every Bearer request ride this
 *     origin, so a plain-HTTP address would hand them to anyone on the path;
 *   - EXCEPT localhost / 127.0.0.1 / ::1 / 10.0.2.2 (the Android emulator's
 *     host alias) over http, and ONLY in a development build (`__DEV__`);
 *   - an origin, not a page: no credentials, query or fragment; a path is
 *     kept only as a sub-path prefix (an instance behind /digby), trailing
 *     slashes and a trailing /api dropped (the client appends /api/...).
 *
 * The default is the hosted service, https://digby.ai.
 */

export const DEFAULT_SERVER_URL = 'https://digby.ai';

export type ServerUrlError = 'invalid' | 'https_only' | 'localhost_dev_only' | 'credentials';

export type ServerUrlResult = { ok: true; url: string; host: string } | { ok: false; error: ServerUrlError };

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1', '10.0.2.2']);

/**
 * Parse without relying on the platform URL class (React Native's is
 * incomplete): scheme, optional userinfo, host, optional port, path.
 */
const URL_RE = /^([a-z][a-z0-9+.-]*):\/\/(?:([^@/?#]*)@)?(\[[0-9a-f:.]+\]|[^:/?#]+)(?::(\d{1,5}))?([^?#]*)(\?[^#]*)?(#.*)?$/i;
const HOST_RE = /^(?:\[[0-9a-f:.]+\]|(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)$/i;

export function normalizeServerUrl(input: string, opts: { dev: boolean }): ServerUrlResult {
  let raw = String(input ?? '').trim();
  if (!raw) return { ok: false, error: 'invalid' };
  // A bare host ("digby.example.com") means https.
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `https://${raw}`;
  const m = URL_RE.exec(raw);
  if (!m) return { ok: false, error: 'invalid' };
  const [, schemeRaw, userinfo, hostRaw, port, pathRaw = '', queryPart, fragment] = m;
  const scheme = schemeRaw.toLowerCase();
  const host = hostRaw.toLowerCase();
  if (userinfo !== undefined) return { ok: false, error: 'credentials' };
  if (!HOST_RE.test(host)) return { ok: false, error: 'invalid' };
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) return { ok: false, error: 'invalid' };
  if ((queryPart && queryPart !== '?') || (fragment && fragment !== '#')) return { ok: false, error: 'invalid' };

  if (scheme === 'http') {
    if (!LOOPBACK_HOSTS.has(host)) return { ok: false, error: 'https_only' };
    if (!opts.dev) return { ok: false, error: 'localhost_dev_only' };
  } else if (scheme !== 'https') {
    return { ok: false, error: 'https_only' };
  }

  let path = pathRaw.replace(/\/+$/, '');
  if (/\/api$/i.test(path)) path = path.slice(0, -4);
  if (path && !/^(\/[A-Za-z0-9._~-]+)+$/.test(path)) return { ok: false, error: 'invalid' };
  const portPart = port && !((scheme === 'https' && port === '443') || (scheme === 'http' && port === '80')) ? `:${port}` : '';
  return { ok: true, url: `${scheme}://${host}${portPart}${path}`, host: `${host}${portPart}` };
}

/** The host shown in the UI ("digby.ai", "digby.example.com:8443"). */
export function displayHost(url: string): string {
  const m = URL_RE.exec(url);
  if (!m) return url;
  return `${m[3].toLowerCase()}${m[4] ? `:${m[4]}` : ''}`;
}

export function isDefaultServer(url: string): boolean {
  return url.replace(/\/+$/, '') === DEFAULT_SERVER_URL;
}

/**
 * True when `url` points at Digby Cloud (`digby.ai` or `*.digby.ai`).
 * Fail-closed (`true`) on unparseable URLs so Digby Cloud-specific iOS
 * App Review guardrails stay engaged even before normalization.
 */
export function isDigbyCloudServer(url: string): boolean {
  const m = URL_RE.exec(String(url ?? '').trim());
  if (!m) return true;
  const host = m[3].toLowerCase();
  return host === 'digby.ai' || host.endsWith('.digby.ai');
}
