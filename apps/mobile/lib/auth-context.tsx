/**
 * Auth context — the mobile session owner (roadmap §3.2 item 4; SUP-8).
 *
 * Token model (verified against backend/src/modules/auth/):
 *   - ACCESS token: 15-min TTL, kept IN MEMORY only (inside the shared client,
 *     lib/session.ts) — never persisted.
 *   - REFRESH token: 7-day TTL. The web gets it as an httpOnly cookie; the
 *     mobile app persists the token it sends in the refresh BODY in
 *     expo-secure-store (Keychain / Keystore) — the backend accepts
 *     `req.cookies.refreshToken || req.body?.refreshToken` — and stores every
 *     ROTATED token (the presented one is deleted server-side on each refresh).
 *
 * On launch: load the server address (self-host) → refresh → me. On sign-in:
 * register push silently, schedule background widget refresh. On sign-out (or
 * a definitive session expiry): unregister this device's push token, clear the
 * widgets and agent shortcuts, drop the refresh token.
 */

import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import * as SecureStore from 'expo-secure-store';
import { DigbyApiClient, fetchAgents, fetchAuth, fetchCrossModelChats, fetchInbox, fetchPush } from '@digby/api';
import type { User } from '@digby/api';
import { clearRefreshToken, currentServerUrl, getClient, loadServerUrl, onSessionExpired, REFRESH_TOKEN_KEY, setServerUrl } from './session';
import { unregisterPushToken, usePushRegistration } from './push';
import { clearWidgets, refreshWidgets } from './widget-sync';
import { registerBackgroundWork, unregisterBackgroundWork } from './background';

export interface AuthState {
  /** The shared @digby/api client (refresh-from-SecureStore, rotation persisted). */
  api: DigbyApiClient;
  auth: ReturnType<typeof fetchAuth>;
  /** /api/crossmodel/chats — the surface the SSE stream targets. */
  crossChats: ReturnType<typeof fetchCrossModelChats>;
  agents: ReturnType<typeof fetchAgents>;
  inbox: ReturnType<typeof fetchInbox>;
  push: ReturnType<typeof fetchPush>;
  /** null = still restoring; undefined = signed out; User = signed in. */
  user: User | null | undefined;
  /** The server this app talks to (https://digby.ai or a self-hosted origin). */
  serverUrl: string;
  signIn: (email: string, password: string) => Promise<void>;
  signOut: () => Promise<void>;
  /** Sign out, then point the app at another (validated) server; null = the default. */
  changeServer: (url: string | null) => Promise<void>;
}

const AuthContext = createContext<AuthState | undefined>(undefined);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [serverUrl, setServerUrlState] = useState<string>(currentServerUrl());
  const [client, setClient] = useState<DigbyApiClient>(() => getClient());
  const [user, setUser] = useState<User | null | undefined>(null);

  const auth = useMemo(() => fetchAuth(client), [client]);
  const crossChats = useMemo(() => fetchCrossModelChats(client), [client]);
  const agents = useMemo(() => fetchAgents(client), [client]);
  const inbox = useMemo(() => fetchInbox(client), [client]);
  const push = useMemo(() => fetchPush(client), [client]);

  // A definitive session expiry (refresh failed) anywhere — UI or background.
  useEffect(
    () =>
      onSessionExpired(() => {
        setUser(undefined);
        void clearWidgets();
        void unregisterBackgroundWork();
      }),
    []
  );

  // Launch restore: server address → refresh → me. A failure of both refresh
  // transports (SecureStore body token, cookie jar) = signed out.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const url = await loadServerUrl();
      const c = getClient();
      if (!cancelled) {
        setServerUrlState(url);
        setClient(c);
      }
      try {
        await c.refresh();
        const me = await fetchAuth(c).me();
        if (!cancelled) setUser(me);
      } catch {
        if (!cancelled) setUser(undefined);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Signed in: background widget refresh + an immediate snapshot.
  useEffect(() => {
    if (!user) return;
    void registerBackgroundWork();
    void refreshWidgets(client);
  }, [user, client]);

  const signIn = useCallback(
    async (email: string, password: string) => {
      const res = await auth.login({ email, password });
      // LoginResponse.refreshToken carries the Set-Cookie refresh token when the
      // transport exposed headers (expo/fetch does); later rotations go through
      // the client's onRefreshToken hook (lib/session.ts).
      if (res.refreshToken) await SecureStore.setItemAsync(REFRESH_TOKEN_KEY, res.refreshToken);
      client.setAccessToken(res.accessToken);
      setUser(res.user);
    },
    [auth, client]
  );

  const signOut = useCallback(async () => {
    await unregisterPushToken(client);
    await auth.logout().catch(() => {});
    await clearRefreshToken();
    client.setAccessToken(undefined);
    await clearWidgets();
    await unregisterBackgroundWork();
    setUser(undefined);
  }, [auth, client]);

  const changeServer = useCallback(
    async (url: string | null) => {
      if (user) await signOut();
      const next = await setServerUrl(url);
      setServerUrlState(next);
      setClient(getClient());
      setUser(undefined);
    },
    [user, signOut]
  );

  const value = useMemo<AuthState>(
    () => ({ api: client, auth, crossChats, agents, inbox, push, user, serverUrl, signIn, signOut, changeServer }),
    [client, auth, crossChats, agents, inbox, push, user, serverUrl, signIn, signOut, changeServer]
  );

  // M1: register the device's Expo Push token once signed in (silent; the ask
  // is the soft-prompt / Settings); taps deep-link via lib/notifications.ts.
  usePushRegistration(user ? client : undefined, !!user);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>');
  return ctx;
}
