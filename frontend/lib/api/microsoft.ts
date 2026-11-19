/**
 * Microsoft 365 integration API (AGT-3) — `/api/crossmodel/microsoft/*`.
 * One connection per user. The status payload never carries a token: the
 * account, the granted delegated scopes and the per-feature state (admin
 * allowed · granted · switched off by the user) that drive the toggles.
 */

import apiClient from '../api-client';

export type MicrosoftFeatureId = 'mail' | 'calendar' | 'teams' | 'files';

export interface MicrosoftFeatureState {
  id: MicrosoftFeatureId;
  label: string;
  /** The instance admin allows this group (MS_GRAPH_FEATURES). */
  adminEnabled: boolean;
  /** Every scope the group needs was granted at consent. */
  granted: boolean;
  /** The user switched the group off for their connection. */
  userDisabled: boolean;
  /** Digby's tools for this group run. */
  enabled: boolean;
  missingScopes: string[];
}

export interface MicrosoftStatus {
  /** MS_GRAPH_CLIENT_ID is set on this instance. */
  configured: boolean;
  connected: boolean;
  email?: string | null;
  displayName?: string | null;
  /** Granted delegated scopes, canonical case (e.g. "Mail.Send"). */
  scopes?: string[];
  features: MicrosoftFeatureState[];
  connectedAt?: string;
  /** Platform-side Graph read health (null = no recorded outcome). */
  readHealth?: { status: 'ok' | 'fail'; lastError: string | null; lastErrorAt: string | null } | null;
}

export interface MicrosoftFeatureUpdate {
  needsConsent: boolean;
  feature: MicrosoftFeatureId;
  features: MicrosoftFeatureState[];
}

export const microsoftApi = {
  getStatus: async (): Promise<MicrosoftStatus> => {
    const response = await apiClient.get('/crossmodel/microsoft/status');
    return response.data.data;
  },
  /** Switch one feature group on or off. `needsConsent` = the scopes were never granted — re-run the connect flow. */
  setFeature: async (feature: MicrosoftFeatureId, enabled: boolean): Promise<MicrosoftFeatureUpdate> => {
    const response = await apiClient.patch('/crossmodel/microsoft/features', { feature, enabled });
    return response.data.data;
  },
  disconnect: async (): Promise<string> => {
    const response = await apiClient.delete('/crossmodel/microsoft/disconnect');
    return String(response.data?.message ?? 'Microsoft 365 disconnected');
  },
};

/**
 * The browser-redirect URL that starts the consent (the Google pattern:
 * ?token= because a redirect cannot carry an Authorization header).
 * `features` narrows the consent to those groups' scopes.
 */
export function microsoftConnectUrl(apiBase: string, token: string | null, features?: MicrosoftFeatureId[]): string {
  const q = new URLSearchParams();
  if (token) q.set('token', token);
  if (features && features.length) q.set('features', features.join(','));
  return `${apiBase.replace(/\/+$/, '')}/crossmodel/microsoft/auth?${q.toString()}`;
}

/** The ?microsoft=error&reason=… redirect → toast copy. */
export function microsoftErrorCopy(reason: string | null | undefined): string {
  switch (reason) {
    case 'admin_consent_required':
      return 'Your organization requires an administrator to approve Digby for Microsoft 365. Ask your IT admin to grant consent in Microsoft Entra ID, then connect again.';
    case 'access_denied':
      return 'Microsoft 365 connection was cancelled — the permission prompt was declined.';
    case 'tenant_not_allowed':
      return 'That Microsoft account is not allowed by this instance’s app registration (it is set up for a different organization or account type).';
    case 'no_refresh_token':
      return 'Microsoft did not grant offline access, so Digby could not keep the connection. Try again and accept every permission.';
    case 'invalid_state':
    case 'code_expired':
      return 'The Microsoft 365 sign-in took too long or was already used — please try again.';
    case 'app_misconfigured':
    case 'invalid_scope':
      return 'Microsoft rejected this instance’s app registration — an administrator needs to check it (see the Microsoft 365 guide).';
    default:
      return reason ? `Failed to connect Microsoft 365 (${reason}) — please try again.` : 'Failed to connect Microsoft 365 — please try again.';
  }
}
