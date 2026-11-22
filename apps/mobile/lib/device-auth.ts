/**
 * Device authentication for in-app approvals (SUP-8).
 *
 * Approving a staged action makes Digby DO something (send the email, post
 * the message, pay the invoice). The app allows it only:
 *   1. inside the app — never from a notification action, a widget, a
 *      Shortcut or a deep link;
 *   2. after the owner proves presence: Face ID / Touch ID / fingerprint, or
 *      the device passcode as the fallback (expo-local-authentication);
 *   3. through the normal authenticated API (POST /confirmations/:id/confirm,
 *      Bearer + refresh) — the server re-checks ownership and executes the
 *      arguments it stored, never anything the phone sends.
 *
 * A phone with no passcode at all cannot approve; the owner approves on the web.
 */

import * as LocalAuthentication from 'expo-local-authentication';

export type DeviceAuthResult = 'ok' | 'unavailable' | 'failed';

export async function confirmWithDevice(promptMessage: string, cancelLabel: string): Promise<DeviceAuthResult> {
  try {
    const level = await LocalAuthentication.getEnrolledLevelAsync();
    if (level === LocalAuthentication.SecurityLevel.NONE) return 'unavailable';
    const r = await LocalAuthentication.authenticateAsync({ promptMessage, cancelLabel, disableDeviceFallback: false });
    return r.success ? 'ok' : 'failed';
  } catch {
    return 'failed';
  }
}
