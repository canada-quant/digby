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
import {
  DigbyApiClient,
  fetchAgents,
  fetchAmbientWatch,
  fetchAuth,
  fetchBrowserRunCards,
  fetchCrossModelChats,
  fetchEntityRefs,
  fetchFeedback,
  fetchGoogle,
  fetchHome,
  fetchImessage,
  fetchInbox,
  fetchJobs,
  fetchMemory,
  fetchNotes,
  fetchPreferences,
  fetchProjects,
  fetchPrompts,
  fetchPush,
  fetchTemplates,
  fetchVoice,
  fetchWorkspace,
  homePanelsApi,
  taskBoardApi,
} from '@digby/api';
import type { AppleSignInCredentials, User, UserPreferences } from '@digby/api';
import { clearRefreshToken, currentServerUrl, getClient, loadServerUrl, onSessionExpired, REFRESH_TOKEN_KEY, setServerUrl } from './session';
import { unregisterPushToken, usePushRegistration } from './push';
import { clearWidgets, refreshWidgets } from './widget-sync';
import { registerBackgroundWork, unregisterBackgroundWork } from './background';

export interface AuthState {
  /** The shared @digby/api client (refresh-from-SecureStore, rotation persisted). */
  api: DigbyApiClient;
  auth: ReturnType<typeof fetchAuth>;
  /** /api/digby/chats — the surface the SSE stream targets. */
  crossChats: ReturnType<typeof fetchCrossModelChats>;
  projects: ReturnType<typeof fetchProjects>;
  notes: ReturnType<typeof fetchNotes>;
  templates: ReturnType<typeof fetchTemplates>;
  preferences: ReturnType<typeof fetchPreferences>;
  memory: ReturnType<typeof fetchMemory>;
  prompts: ReturnType<typeof fetchPrompts>;
  home: ReturnType<typeof fetchHome>;
  taskBoard: ReturnType<typeof taskBoardApi>;
  ambientWatch: ReturnType<typeof fetchAmbientWatch>;
  homePanels: ReturnType<typeof homePanelsApi>;
  voice: ReturnType<typeof fetchVoice>;
  workspace: ReturnType<typeof fetchWorkspace>;
  agents: ReturnType<typeof fetchAgents>;
  inbox: ReturnType<typeof fetchInbox>;
  jobs: ReturnType<typeof fetchJobs>;
  push: ReturnType<typeof fetchPush>;
  google: ReturnType<typeof fetchGoogle>;
  imessage: ReturnType<typeof fetchImessage>;
  feedback: ReturnType<typeof fetchFeedback>;
  browserRun: ReturnType<typeof fetchBrowserRunCards>;
  entityRefs: ReturnType<typeof fetchEntityRefs>;
  /** Server-stored preferences (displayName, followUpSuggestionsEnabled, etc.). */
  userPrefs: UserPreferences;
  refreshUserPrefs: () => Promise<void>;
  /** null = still restoring; undefined = signed out; User = signed in. */
  user: User | null | undefined;
  /** The server this app talks to (https://digby.ai or a self-hosted origin). */
  serverUrl: string;
  signIn: (email: string, password: string) => Promise<void>;
  signUp: (email: string, password: string) => Promise<void>;
  signInWithApple: (credentials: AppleSignInCredentials) => Promise<void>;
  signOut: () => Promise<void>;
  /** Sign out, then point the app at another (validated) server; null = the default. */
  changeServer: (url: string | null) => Promise<void>;
}

const AuthContext = createContext<AuthState | undefined>(undefined);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [serverUrl, setServerUrlState] = useState<string>(currentServerUrl());
  const [client, setClient] = useState<DigbyApiClient>(() => getClient());
  const [user, setUser] = useState<User | null | undefined>(null);
  const [userPrefs, setUserPrefs] = useState<UserPreferences>({});

  const auth = useMemo(() => fetchAuth(client), [client]);
  const crossChats = useMemo(() => fetchCrossModelChats(client), [client]);
  const projects = useMemo(() => fetchProjects(client), [client]);
  const notes = useMemo(() => fetchNotes(client), [client]);
  const templates = useMemo(() => fetchTemplates(client), [client]);
  const preferences = useMemo(() => fetchPreferences(client), [client]);
  const memory = useMemo(() => fetchMemory(client), [client]);
  const prompts = useMemo(() => fetchPrompts(client), [client]);
  const home = useMemo(() => fetchHome(client), [client]);
  const taskBoard = useMemo(() => taskBoardApi(client), [client]);
  const ambientWatch = useMemo(() => fetchAmbientWatch(client), [client]);
  const homePanels = useMemo(() => homePanelsApi(client), [client]);
  const voice = useMemo(() => fetchVoice(client), [client]);
  const workspace = useMemo(() => fetchWorkspace(client), [client]);
  const agents = useMemo(() => fetchAgents(client), [client]);
  const inbox = useMemo(() => fetchInbox(client), [client]);
  const jobs = useMemo(() => fetchJobs(client), [client]);
  const push = useMemo(() => fetchPush(client), [client]);
  const google = useMemo(() => fetchGoogle(client), [client]);
  const imessage = useMemo(() => fetchImessage(client), [client]);
  const feedback = useMemo(() => fetchFeedback(client), [client]);
  const browserRun = useMemo(() => fetchBrowserRunCards(client), [client]);
  const entityRefs = useMemo(() => fetchEntityRefs(client), [client]);

  const refreshUserPrefs = useCallback(async () => {
    try {
      const next = await preferences.get();
      setUserPrefs(next);
    } catch {
      // best-effort
    }
  }, [preferences]);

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

  // Signed in: background widget refresh + an immediate snapshot + user preferences.
  useEffect(() => {
    if (!user) {
      setUserPrefs({});
      return;
    }
    void registerBackgroundWork();
    void refreshWidgets(client);
    void refreshUserPrefs();
  }, [user, client, refreshUserPrefs]);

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

  const signUp = useCallback(
    async (email: string, password: string) => {
      const res = await auth.register({ email, password, acceptedTerms: true });
      if (res.refreshToken) await SecureStore.setItemAsync(REFRESH_TOKEN_KEY, res.refreshToken);
      client.setAccessToken(res.accessToken);
      setUser(res.user);
    },
    [auth, client]
  );

  const signInWithApple = useCallback(
    async (credentials: AppleSignInCredentials) => {
      const res = await auth.appleSignIn(credentials);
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
    () => ({
      api: client,
      auth,
      crossChats,
      projects,
      notes,
      templates,
      preferences,
      memory,
      prompts,
      home,
      taskBoard,
      ambientWatch,
      homePanels,
      voice,
      workspace,
      agents,
      inbox,
      jobs,
      push,
      google,
      imessage,
      feedback,
      browserRun,
      entityRefs,
      userPrefs,
      refreshUserPrefs,
      user,
      serverUrl,
      signIn,
      signUp,
      signInWithApple,
      signOut,
      changeServer,
    }),
    [
      client,
      auth,
      crossChats,
      projects,
      notes,
      templates,
      preferences,
      memory,
      prompts,
      home,
      taskBoard,
      ambientWatch,
      homePanels,
      voice,
      workspace,
      agents,
      inbox,
      jobs,
      push,
      google,
      imessage,
      feedback,
      browserRun,
      entityRefs,
      userPrefs,
      refreshUserPrefs,
      user,
      serverUrl,
      signIn,
      signUp,
      signInWithApple,
      signOut,
      changeServer,
    ]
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
