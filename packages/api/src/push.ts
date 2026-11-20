/**
 * Mobile push registration (M1 — roadmap §3.2 item 2).
 *
 * The mobile app registers its Expo Push token after sign-in (and on token
 * rotation); the backend fires on chat run completion. These ride the client's
 * normal Bearer + refresh loop — no separate auth surface.
 */

import { DigbyApiClient, ApiError } from './client';

export interface RegisterPushArgs {
  /** The device token (Expo Push token by default). */
  token: string;
  provider?: 'expo' | 'apns' | 'fcm';
  platform?: 'ios' | 'android';
  /** Client-stable device id (advisory — (userId, token) is the real key). */
  deviceId?: string;
  appVersion?: string;
}

export interface PushTransports {
  expo: boolean;
  apns: boolean;
  fcm: boolean;
}

/** SUP-8: the categories a mobile push can belong to ('runs' = ordinary chats, account-wide only). */
export type MobilePushCategory = 'findings' | 'decisions' | 'approvals' | 'handoffs' | 'runs';
export type AgentPushCategory = Exclude<MobilePushCategory, 'runs'>;

/** GET/PUT /api/crossmodel/push/mobile/prefs — the backend filters what it sends with these. */
export interface MobilePushPrefs {
  /** Show the agent's name and a short preview on the lock screen (default off: title + counts only). */
  showPreviews: boolean;
  categories: Record<MobilePushCategory, boolean>;
  /** Per-agent overrides; an absent key follows the account-wide switch. */
  agents: Record<string, Partial<Record<AgentPushCategory, boolean>>>;
  /** Local whole hours [start, end), wrapping midnight; null = off. */
  quietHours: { startHour: number; endHour: number } | null;
  timeZone: string | null;
}

export interface MobilePushPrefsPatch {
  showPreviews?: boolean;
  categories?: Partial<Record<MobilePushCategory, boolean>>;
  /** null clears that agent's overrides. */
  agents?: Record<string, Partial<Record<AgentPushCategory, boolean>> | null>;
  quietHours?: { startHour: number; endHour: number } | null;
  timeZone?: string | null;
}

export function fetchPush(client: DigbyApiClient) {
  return {
    /** POST /api/crossmodel/push/register — idempotent; bumps lastSeenAt. */
    async register(args: RegisterPushArgs): Promise<PushTransports> {
      const res = await client.request<{ success: boolean; data: { registered: boolean; transports: PushTransports } }>(
        '/api/crossmodel/push/register',
        { method: 'POST', body: args }
      );
      return res.data.transports;
    },

    /** DELETE /api/crossmodel/push/:token — logout / OS revoked it. */
    async unregister(token: string): Promise<void> {
      await client.request<{ success: boolean }>(
        `/api/crossmodel/push/${encodeURIComponent(token)}`,
        { method: 'DELETE' }
      ).catch((err) => {
        // Unregister is best-effort (mirrors logout): the server row goes
        // stale via lastSeenAt anyway. Surfacing a 404 as a hard error would
        // block sign-out.
        if (!(err instanceof ApiError)) throw err;
      });
    },

    /** GET /api/crossmodel/push/mobile/prefs — SUP-8 notification settings (defaults when never saved). */
    async getMobilePrefs(): Promise<MobilePushPrefs> {
      const res = await client.request<{ success: boolean; data: MobilePushPrefs }>('/api/crossmodel/push/mobile/prefs');
      return res.data;
    },

    /** PUT /api/crossmodel/push/mobile/prefs — merge a change; returns the saved settings. */
    async saveMobilePrefs(patch: MobilePushPrefsPatch): Promise<MobilePushPrefs> {
      const res = await client.request<{ success: boolean; data: MobilePushPrefs }>('/api/crossmodel/push/mobile/prefs', { method: 'PUT', body: patch });
      return res.data;
    },

    /** GET /api/crossmodel/push/status — which transports the server configured. */
    async status(): Promise<PushTransports> {
      const res = await client.request<{ success: boolean; data: PushTransports }>(
        '/api/crossmodel/push/status'
      );
      return res.data;
    },
  };
}
