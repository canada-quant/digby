/**
 * Push notifications (M1 — roadmap §3.2 item 2; M1.5 item G timing split;
 * SUP-8 categories, per-agent preferences and deep links).
 *
 * Registration here is SILENT — this module NEVER asks for permission. If the
 * permission is already granted (the user accepted the soft-prompt in
 * push-soft-prompt.tsx after their first completed run, turned it on in
 * Settings → Notifications, or granted it in OS settings), the Expo Push token
 * is (re)registered with the backend after sign-in via @digby/api's push
 * namespace. What each push may carry and when is decided SERVER-side from the
 * user's preferences (Settings → Notifications; backend push/mobile-push.ts).
 *
 * Taps and the Open / Review / Snooze actions route through lib/notifications.ts;
 * every notification type deep-links (lib/deep-links.ts).
 */

import { useEffect } from 'react';
import { Platform } from 'react-native';
import Constants from 'expo-constants';
import * as Application from 'expo-application';
import * as Notifications from 'expo-notifications';
import { useRouter } from 'expo-router';
import type { DigbyApiClient } from '@digby/api';
import { fetchPush } from '@digby/api';
import { changesCounts, configureNotifications, handleNotificationResponse } from './notifications';
import { refreshWidgets } from './widget-sync';

/** How the app presents pushes while foregrounded. */
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: false,
  }),
});

/** The token we last handed the backend THIS session (dedup across calls; unregistered on sign-out). */
let lastRegisteredToken: string | null = null;
const handledResponses = new Set<string>();

/**
 * Silent registration: register the Expo Push token with the backend ONLY
 * when notification permission is already granted — this never prompts.
 * Every failure is swallowed — push is best-effort and never blocks the app.
 */
export async function registerExpoPushTokenIfGranted(client: DigbyApiClient): Promise<void> {
  try {
    const settings = await Notifications.getPermissionsAsync();
    if (!settings.granted) return;
    // EAS project attribution (M1.5 item C): the projectId `eas init` writes to
    // app.json (expo.extra.eas.projectId). Pre-EAS this stays undefined and the
    // token call fails softly below — push stays off.
    const projectId = Constants.expoConfig?.extra?.eas?.projectId;
    const token = (await Notifications.getExpoPushTokenAsync(typeof projectId === 'string' && projectId ? { projectId } : {})).data;
    if (!token || token === lastRegisteredToken) return;
    lastRegisteredToken = token;
    await fetchPush(client).register({
      token,
      provider: 'expo',
      platform: Platform.OS === 'ios' ? 'ios' : 'android',
      appVersion: Application.nativeApplicationVersion ?? undefined,
    });
  } catch {
    // Push is best-effort: registration failure never blocks the app.
  }
}

/** Sign-out: stop this device receiving the account's pushes. Best-effort. */
export async function unregisterPushToken(client: DigbyApiClient): Promise<void> {
  const token = lastRegisteredToken;
  lastRegisteredToken = null;
  if (token) await fetchPush(client).unregister(token).catch(() => {});
}

/**
 * Wire push for the signed-in session: categories + channels, SILENT token
 * registration, the tap / action → deep-link listener (including the tap that
 * cold-started the app), and the foreground "counts changed" refresh.
 */
export function usePushRegistration(client: DigbyApiClient | undefined, signedIn: boolean): void {
  const router = useRouter();

  useEffect(() => {
    if (!client || !signedIn) return;
    void configureNotifications();
    void registerExpoPushTokenIfGranted(client);

    const navigate = (href: string) => router.push(href as never);
    // The launching tap can arrive both as the "last response" and through the
    // listener — act on each (notification, action) pair once.
    const once = (response: Notifications.NotificationResponse) => {
      const key = `${response.notification.request.identifier}:${response.actionIdentifier}`;
      if (handledResponses.has(key)) return;
      handledResponses.add(key);
      void handleNotificationResponse(response, navigate);
    };
    const responses = Notifications.addNotificationResponseReceivedListener(once);
    // A tap that launched the app from a killed state.
    void Notifications.getLastNotificationResponseAsync()
      .then((response) => {
        if (response) {
          once(response);
          void Notifications.clearLastNotificationResponseAsync().catch(() => {});
        }
      })
      .catch(() => {});
    const received = Notifications.addNotificationReceivedListener((n) => {
      if (changesCounts(n.request.content.data)) void refreshWidgets(client);
    });
    return () => {
      responses.remove();
      received.remove();
    };
  }, [client, signedIn, router]);
}
