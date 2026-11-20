/**
 * Notification categories, channels and taps (SUP-8).
 *
 * CATEGORIES (the action buttons under a notification; the backend picks one
 * per push — push/mobile-push.ts MOBILE_NOTIFICATION_CATEGORY):
 *   digby.approval   Review (opens the card in the Inbox) · Snooze 1 hour
 *   digby.default    Open · Snooze 1 hour
 * There is deliberately NO Approve or Deny action: nothing is approved from the
 * lock screen. Approving happens in the app, behind device authentication
 * (lib/device-auth.ts), through the normal API.
 *
 * CHANNELS (Android): runs · agents (findings, finished hand-offs) ·
 * approvals (approvals and decisions — high importance).
 *
 * TAPS: the default tap and Open / Review deep-link to the push's `url`
 * (lib/deep-links.ts hrefFromNotificationData). Snooze re-posts the same
 * notification locally an hour later and clears this one — no server call.
 * When the app is not running, the OS may not wake its JavaScript for a
 * background action, in which case Snooze only dismisses (documented in
 * apps/mobile/README.md).
 */

import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import { hrefFromNotificationData } from './deep-links';
import { translate } from './i18n';
import { ACTION_OPEN, ACTION_REVIEW, ACTION_SNOOZE, CATEGORY_DEFAULT, SNOOZE_SECONDS, categoryDefinitions } from './notification-categories';

let configured = false;

/** Register categories and channels once per launch (idempotent, best-effort). */
export async function configureNotifications(): Promise<void> {
  if (configured) return;
  configured = true;
  try {
    const defs = categoryDefinitions({
      open: translate('notifications', 'actionOpen'),
      review: translate('notifications', 'actionReview'),
      snooze: translate('notifications', 'actionSnooze'),
    });
    for (const d of defs) await Notifications.setNotificationCategoryAsync(d.identifier, d.actions);
    if (Platform.OS === 'android') {
      await Notifications.setNotificationChannelAsync('runs', { name: translate('notifications', 'channelRuns'), importance: Notifications.AndroidImportance.DEFAULT });
      await Notifications.setNotificationChannelAsync('agents', { name: translate('notifications', 'channelAgents'), importance: Notifications.AndroidImportance.DEFAULT });
      await Notifications.setNotificationChannelAsync('approvals', { name: translate('notifications', 'channelApprovals'), importance: Notifications.AndroidImportance.HIGH });
    }
  } catch {
    configured = false; // try again next launch
  }
}

export type ResponseOutcome = { kind: 'navigate'; href: string } | { kind: 'snoozed' } | { kind: 'ignored' };

/** What a tap / action should do (the effects are applied by handleNotificationResponse). */
export function outcomeForResponse(actionIdentifier: string, data: unknown): ResponseOutcome {
  if (actionIdentifier === ACTION_SNOOZE) return { kind: 'snoozed' };
  if (actionIdentifier === ACTION_OPEN || actionIdentifier === ACTION_REVIEW || actionIdentifier === Notifications.DEFAULT_ACTION_IDENTIFIER) {
    return { kind: 'navigate', href: hrefFromNotificationData(data) };
  }
  return { kind: 'ignored' };
}

/** Apply a response: navigate, or snooze (re-post in an hour, clear this one). */
export async function handleNotificationResponse(response: Notifications.NotificationResponse, navigate: (href: string) => void): Promise<void> {
  const content = response.notification.request.content;
  const outcome = outcomeForResponse(response.actionIdentifier, content.data);
  if (outcome.kind === 'navigate') {
    navigate(outcome.href);
    return;
  }
  if (outcome.kind === 'snoozed') {
    try {
      await Notifications.scheduleNotificationAsync({
        content: {
          title: content.title ?? undefined,
          body: content.body ?? undefined,
          data: { ...(content.data ?? {}), snoozed: '1' },
          categoryIdentifier: content.categoryIdentifier ?? CATEGORY_DEFAULT,
        },
        trigger: { type: Notifications.SchedulableTriggerInputTypes.TIME_INTERVAL, seconds: SNOOZE_SECONDS },
      });
      await Notifications.dismissNotificationAsync(response.notification.request.identifier);
    } catch {
      /* best-effort */
    }
  }
}

/** Does this push change counts (findings, approvals, decisions, hand-offs)? Then refresh the widgets. */
export function changesCounts(data: unknown): boolean {
  return !!data && typeof data === 'object' && (data as Record<string, unknown>).widget === '1';
}
