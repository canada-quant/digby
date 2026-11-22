/**
 * DigbyNative (SUP-8, Android only — a local Expo module autolinked from
 * apps/mobile/modules): SharedPreferences for the widget snapshot, and dynamic
 * launcher shortcuts for pinned agents. On iOS (and in Expo Go / tests) the
 * module is absent and every call is a no-op; iOS widget storage goes through
 * @bacons/apple-targets' ExtensionStorage (App Group UserDefaults) instead.
 */

import { requireOptionalNativeModule } from 'expo';

interface DigbyNativeModule {
  setSharedString(key: string, value: string | null): void;
  getSharedString(key: string): string | null;
  setAgentShortcuts(items: Array<{ id: string; shortLabel: string; longLabel: string; url: string }>): boolean;
  clearAgentShortcuts(): void;
}

const native = requireOptionalNativeModule<DigbyNativeModule>('DigbyNative');

export const isAvailable = native !== null;

export function setSharedString(key: string, value: string | null): void {
  try {
    native?.setSharedString(key, value);
  } catch {
    /* best-effort: a widget shows its last good snapshot */
  }
}

export function getSharedString(key: string): string | null {
  try {
    return native?.getSharedString(key) ?? null;
  } catch {
    return null;
  }
}

export function setAgentShortcuts(items: Array<{ id: string; shortLabel: string; longLabel: string; url: string }>): boolean {
  try {
    return native?.setAgentShortcuts(items) ?? false;
  } catch {
    return false;
  }
}

export function clearAgentShortcuts(): void {
  try {
    native?.clearAgentShortcuts();
  } catch {
    /* best-effort */
  }
}
