/**
 * Safe wrapper around `expo-updates` for surfacing the active OTA bundle id in
 * Settings → About and letting TestFlight/beta users check & apply an OTA
 * update in one tap (instead of waiting for a second cold restart).
 *
 * Fail-soft in dev builds, Expo Go, and Node unit tests where `expo-updates`
 * is disabled or unavailable.
 */

import * as Updates from 'expo-updates';

export type OtaCheckOutcome = 'ready' | 'up-to-date' | 'unavailable' | 'error';

/**
 * Short display tag for the active JS bundle:
 * - first 8 chars of `Updates.updateId` when running an EAS OTA update
 * - `'embedded'` when running the binary's built-in bundle
 * - `''` when updates are disabled (dev builds)
 */
export function getActiveOtaLabel(): string {
  try {
    if (!Updates.isEnabled) return '';
    if (Updates.isEmbeddedLaunch) return 'embedded';
    if (typeof Updates.updateId === 'string' && Updates.updateId.length > 0) {
      return Updates.updateId.slice(0, 8);
    }
    return '';
  } catch {
    return '';
  }
}

export async function checkAndFetchOtaUpdate(): Promise<OtaCheckOutcome> {
  try {
    if (!Updates.isEnabled) return 'unavailable';
    const check = await Updates.checkForUpdateAsync();
    if (!check.isAvailable) return 'up-to-date';
    const fetched = await Updates.fetchUpdateAsync();
    return fetched.isNew ? 'ready' : 'up-to-date';
  } catch {
    return 'error';
  }
}

export async function reloadToApplyOtaUpdate(): Promise<void> {
  try {
    if (Updates.isEnabled) {
      await Updates.reloadAsync();
    }
  } catch {
    // non-fatal
  }
}
