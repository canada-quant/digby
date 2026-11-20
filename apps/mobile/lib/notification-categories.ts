/**
 * The notification categories (action buttons) — pure, unit-tested
 * (notification-categories.test.ts). The backend picks a category per push
 * (backend push/mobile-push.ts MOBILE_NOTIFICATION_CATEGORY).
 *
 *   digby.approval   Review (opens the card in the Inbox) · Snooze 1 hour
 *   digby.default    Open · Snooze 1 hour
 *
 * There is deliberately NO Approve or Deny action: nothing is approved or
 * denied from the lock screen. The test pins it.
 */

export const CATEGORY_APPROVAL = 'digby.approval';
export const CATEGORY_DEFAULT = 'digby.default';
export const ACTION_OPEN = 'open';
export const ACTION_REVIEW = 'review';
export const ACTION_SNOOZE = 'snooze';
export const SNOOZE_SECONDS = 3600;

export interface CategoryAction {
  identifier: string;
  buttonTitle: string;
  options: { opensAppToForeground: boolean };
}

export interface CategoryDefinition {
  identifier: string;
  actions: CategoryAction[];
}

export type CategoryLabels = { open: string; review: string; snooze: string };

export function categoryDefinitions(labels: CategoryLabels): CategoryDefinition[] {
  const snooze: CategoryAction = { identifier: ACTION_SNOOZE, buttonTitle: labels.snooze, options: { opensAppToForeground: false } };
  return [
    {
      identifier: CATEGORY_APPROVAL,
      actions: [{ identifier: ACTION_REVIEW, buttonTitle: labels.review, options: { opensAppToForeground: true } }, snooze],
    },
    {
      identifier: CATEGORY_DEFAULT,
      actions: [{ identifier: ACTION_OPEN, buttonTitle: labels.open, options: { opensAppToForeground: true } }, snooze],
    },
  ];
}
