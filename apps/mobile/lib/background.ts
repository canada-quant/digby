/**
 * Background work (SUP-8): keep the widgets fresh while the app is closed.
 *
 *   WIDGET_REFRESH_TASK        expo-background-task — WorkManager (Android) /
 *                              BGTaskScheduler (iOS). The OS decides when it runs
 *                              (minimumInterval is a floor, not a schedule; iOS may
 *                              defer it for hours on a lightly used app).
 *   PUSH_BACKGROUND_TASK       expo-notifications' background task — a push whose
 *                              data says counts changed (widget: '1', sent with
 *                              content-available) refreshes the widgets.
 *
 * Both run the app's own JavaScript with the shared client (lib/session.ts), so
 * the refresh token never leaves SecureStore. TaskManager.defineTask must run
 * at module scope before the app renders — index.ts imports this file first.
 */

import * as TaskManager from 'expo-task-manager';
import * as BackgroundTask from 'expo-background-task';
import * as Notifications from 'expo-notifications';
import { getClient, loadServerUrl, readRefreshToken } from './session';
import { refreshWidgets } from './widget-sync';

export const WIDGET_REFRESH_TASK = 'digby-widget-refresh';
export const PUSH_BACKGROUND_TASK = 'digby-push-background';

async function refreshFromBackground(): Promise<boolean> {
  // Signed out: nothing to refresh (and nothing to leak).
  if (!(await readRefreshToken())) return false;
  await loadServerUrl();
  return (await refreshWidgets(getClient())) !== null;
}

/** Does a background push payload say the counts changed? (payload shapes differ per platform) */
export function backgroundPushChangesCounts(payload: unknown): boolean {
  try {
    return /"widget"\s*:\s*"1"/.test(JSON.stringify(payload ?? {}));
  } catch {
    return false;
  }
}

TaskManager.defineTask(WIDGET_REFRESH_TASK, async () => {
  try {
    return (await refreshFromBackground()) ? BackgroundTask.BackgroundTaskResult.Success : BackgroundTask.BackgroundTaskResult.Failed;
  } catch {
    return BackgroundTask.BackgroundTaskResult.Failed;
  }
});

TaskManager.defineTask(PUSH_BACKGROUND_TASK, async ({ data, error }) => {
  if (error || !backgroundPushChangesCounts(data)) return;
  await refreshFromBackground().catch(() => false);
});

/** After sign-in. Best-effort: Expo Go and simulators may not support background work. */
export async function registerBackgroundWork(): Promise<void> {
  try {
    if (!(await TaskManager.isTaskRegisteredAsync(WIDGET_REFRESH_TASK))) {
      await BackgroundTask.registerTaskAsync(WIDGET_REFRESH_TASK, { minimumInterval: 30 });
    }
  } catch {
    /* unsupported here */
  }
  try {
    await Notifications.registerTaskAsync(PUSH_BACKGROUND_TASK);
  } catch {
    /* unsupported here */
  }
}

/** After sign-out. */
export async function unregisterBackgroundWork(): Promise<void> {
  await BackgroundTask.unregisterTaskAsync(WIDGET_REFRESH_TASK).catch(() => {});
  await Notifications.unregisterTaskAsync(PUSH_BACKGROUND_TASK).catch(() => {});
}
