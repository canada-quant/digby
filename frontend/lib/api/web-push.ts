import apiClient from '../api-client';

/** Browser Web Push (AGT-1) — backend push.routes.ts /push/web/*. */
export interface WebPushConfig {
  /** false when the server cannot sign pushes (its stored VAPID key is unusable). */
  available: boolean;
  /** The VAPID applicationServerKey (base64url), or null when unavailable. */
  publicKey: string | null;
  /** MODEL_PROFILE=sovereign — the settings page says how push is relayed. */
  sovereign: boolean;
}

export interface WebPushDevice {
  id: string;
  userAgent: string | null;
  createdAt: string;
  lastSuccessAt: string | null;
}

export interface WebPushSubscriptionBody {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  userAgent?: string;
}

export const webPushApi = {
  getConfig: async (): Promise<WebPushConfig> => {
    const response = await apiClient.get('/crossmodel/push/web/config');
    return response.data.data;
  },
  listDevices: async (): Promise<WebPushDevice[]> => {
    const response = await apiClient.get('/crossmodel/push/web/subscriptions');
    return response.data.data;
  },
  subscribe: async (body: WebPushSubscriptionBody): Promise<{ id: string }> => {
    const response = await apiClient.post('/crossmodel/push/web/subscriptions', body);
    return response.data.data;
  },
  unsubscribe: async (endpoint: string): Promise<void> => {
    await apiClient.post('/crossmodel/push/web/subscriptions/remove', { endpoint });
  },
  removeDevice: async (id: string): Promise<void> => {
    await apiClient.delete(`/crossmodel/push/web/subscriptions/${encodeURIComponent(id)}`);
  },
  sendTest: async (): Promise<{ sent: number; pruned: number; failed: number }> => {
    const response = await apiClient.post('/crossmodel/push/web/test');
    return response.data.data;
  },
};

export type WebPushApi = typeof webPushApi;
