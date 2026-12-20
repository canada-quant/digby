/**
 * Microsoft 365 (AGT-3) — instance configuration from env. Near-leaf: it
 * imports only the pure instance-identity resolver, so its derived callback
 * follows the same public-origin rule as the other OAuth controllers.
 *
 *   MS_GRAPH_CLIENT_ID      the Entra ID app registration's Application (client) ID.
 *                           Unset = the whole integration is OFF: no routes act, no
 *                           tools are offered, nothing is fetched.
 *   MS_GRAPH_CLIENT_SECRET  optional. Set it for a confidential "Web" platform app
 *                           (recommended). Unset = a public client: the redirect URI
 *                           must be registered on the "Mobile and desktop applications"
 *                           platform; PKCE protects the code either way.
 *   MS_GRAPH_TENANT         `common` (default — work/school AND personal accounts),
 *                           `organizations`, `consumers`, a tenant GUID or a verified
 *                           domain (single-tenant). A malformed value turns the
 *                           integration OFF rather than silently widening it to
 *                           `common` — a single-tenant operator must never end up
 *                           accepting every tenant because of a typo.
 *   MS_GRAPH_REDIRECT_URI   optional override; default <public URL>/api/crossmodel/microsoft/callback.
 *   MS_GRAPH_FEATURES       optional comma list of feature groups (microsoft-scopes.ts).
 *   MS_GRAPH_EXTRA_SCOPES   optional admin-consented extras (allowlisted).
 *
 * Tokens are encrypted with GOOGLE_TOKEN_ENCRYPTION_KEY through google/crypto.ts
 * — the same helper and key Xero and Plaid already use.
 */

import { publicBaseUrl } from '../../digby/platform/instance-identity';

export const GRAPH_BASE_URL = 'https://graph.microsoft.com/v1.0';
export const GRAPH_ORIGIN = 'https://graph.microsoft.com';
export const MS_LOGIN_ORIGIN = 'https://login.microsoftonline.com';

const TENANT_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,253}[A-Za-z0-9])?$/;

/** The configured tenant segment, or null when MS_GRAPH_TENANT is malformed. */
export function microsoftTenant(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = String(env.MS_GRAPH_TENANT ?? '').trim();
  if (!raw) return 'common';
  return TENANT_RE.test(raw) ? raw : null;
}

export function microsoftClientId(env: NodeJS.ProcessEnv = process.env): string {
  return String(env.MS_GRAPH_CLIENT_ID ?? '').trim();
}

export function microsoftClientSecret(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const s = String(env.MS_GRAPH_CLIENT_SECRET ?? '').trim();
  return s || undefined;
}

/** True when the integration is ON: a client id and a well-formed tenant. */
export function microsoftGraphConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!microsoftClientId(env) && microsoftTenant(env) !== null;
}

/** Why the integration is off (null when configured) — for the not_configured redirect reason and logs. */
export function microsoftConfigProblem(env: NodeJS.ProcessEnv = process.env): 'client_id' | 'tenant' | null {
  if (!microsoftClientId(env)) return 'client_id';
  if (microsoftTenant(env) === null) return 'tenant';
  return null;
}

export function microsoftAuthorizeUrl(tenant: string): string {
  return `${MS_LOGIN_ORIGIN}/${encodeURIComponent(tenant)}/oauth2/v2.0/authorize`;
}

export function microsoftTokenUrl(tenant: string): string {
  return `${MS_LOGIN_ORIGIN}/${encodeURIComponent(tenant)}/oauth2/v2.0/token`;
}

/** This instance's public origin (the Google controller's rule: publicBaseUrl). */
export function microsoftFrontendUrl(env: NodeJS.ProcessEnv = process.env): string {
  return publicBaseUrl(env);
}

/** The registered callback: MS_GRAPH_REDIRECT_URI, else derived from this instance's public URL. */
export function microsoftRedirectUri(env: NodeJS.ProcessEnv = process.env): string {
  const override = String(env.MS_GRAPH_REDIRECT_URI ?? '').trim();
  return override || `${microsoftFrontendUrl(env)}/api/crossmodel/microsoft/callback`;
}
