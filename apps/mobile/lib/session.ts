/**
 * The ONE API client per process (SUP-8) — shared by the React tree
 * (auth-context.tsx) and the headless background work (lib/background.ts:
 * widget refresh, background notifications).
 *
 * Why a module singleton: the backend ROTATES the refresh token on every
 * refresh (the presented row is deleted), so two clients refreshing in the
 * same process would race and one would replay a dead token — signing the
 * user out. One client = one single-flight refresh.
 *
 * Token model (unchanged from M0, roadmap §3.2 item 4): the 15-min access
 * token lives in memory only; the 7-day refresh token lives in
 * expo-secure-store (Keychain / Keystore) under REFRESH_TOKEN_KEY and is sent
 * in the refresh BODY. It is never written to the App Group / SharedPreferences
 * the widgets read, and never shared with an extension or keychain access
 * group (the Shortcuts actions open the app to complete — lib/pending-intent.ts).
 *
 * Server address (self-host): Settings → Server stores a validated origin under
 * SERVER_URL_KEY (lib/server-url.ts: HTTPS only, localhost in dev builds);
 * changing it signs out first, because a refresh token belongs to one server.
 */

import * as SecureStore from 'expo-secure-store';
// expo/fetch (SDK 57): the WinterCG fetch with native response streaming
// (resp.body.getReader()) — the transport @digby/api's SSE layer needs.
import { fetch as expoFetch } from 'expo/fetch';
import { DigbyApiClient } from '@digby/api';
import { API_BASE_URL } from './config';
import { normalizeServerUrl } from './server-url';

export const REFRESH_TOKEN_KEY = 'digby.refreshToken';
export const SERVER_URL_KEY = 'digby.serverUrl';

let serverUrl: string | null = null;
let client: DigbyApiClient | null = null;
/** The origin `client` was built for — a self-host address loaded after startup rebuilds it. */
let clientBaseUrl: string | null = null;
const expiredListeners = new Set<() => void>();

const isDev = typeof __DEV__ !== 'undefined' && __DEV__;

/** The build's default server, validated (a bad EXPO_PUBLIC_API_BASE_URL falls back to digby.ai). */
function defaultServer(): string {
  const r = normalizeServerUrl(API_BASE_URL, { dev: isDev });
  return r.ok ? r.url : 'https://digby.ai';
}

/** Load the stored server address once (self-host), else the build default. */
export async function loadServerUrl(): Promise<string> {
  if (serverUrl) return serverUrl;
  let stored: string | null = null;
  try {
    stored = await SecureStore.getItemAsync(SERVER_URL_KEY);
  } catch {
    stored = null;
  }
  const r = stored ? normalizeServerUrl(stored, { dev: isDev }) : null;
  serverUrl = r?.ok ? r.url : defaultServer();
  return serverUrl;
}

export function currentServerUrl(): string {
  return serverUrl ?? defaultServer();
}

/** Subscribe to "the session is definitively over" (refresh failed). Returns the unsubscribe. */
export function onSessionExpired(listener: () => void): () => void {
  expiredListeners.add(listener);
  return () => expiredListeners.delete(listener);
}

export async function readRefreshToken(): Promise<string | undefined> {
  try {
    return (await SecureStore.getItemAsync(REFRESH_TOKEN_KEY)) ?? undefined;
  } catch {
    return undefined;
  }
}

export async function clearRefreshToken(): Promise<void> {
  await SecureStore.deleteItemAsync(REFRESH_TOKEN_KEY).catch(() => {});
}

/** The shared client for the current server (call loadServerUrl first at startup). */
export function getClient(): DigbyApiClient {
  const baseUrl = currentServerUrl();
  if (client && clientBaseUrl === baseUrl) return client;
  clientBaseUrl = baseUrl;
  client = new DigbyApiClient({
    baseUrl,
    fetch: expoFetch as unknown as DigbyApiClient['transport']['doFetch'],
    getRefreshToken: readRefreshToken,
    // ROTATION: persist the LATEST refresh token or the next refresh replays a deleted one.
    onRefreshToken: (token) => {
      void SecureStore.setItemAsync(REFRESH_TOKEN_KEY, token).catch(() => {});
    },
    onSessionExpired: () => {
      void clearRefreshToken();
      for (const l of [...expiredListeners]) {
        try {
          l();
        } catch {
          /* a listener's failure never blocks the others */
        }
      }
    },
  });
  return client;
}

/**
 * Point the app at another server (already validated by the caller). The
 * caller signs out first; this drops the old client so the next getClient()
 * talks to the new origin.
 */
export async function setServerUrl(url: string | null): Promise<string> {
  if (url) await SecureStore.setItemAsync(SERVER_URL_KEY, url);
  else await SecureStore.deleteItemAsync(SERVER_URL_KEY).catch(() => {});
  serverUrl = url ?? defaultServer();
  client?.setAccessToken(undefined);
  client = null;
  clientBaseUrl = null;
  return serverUrl;
}
