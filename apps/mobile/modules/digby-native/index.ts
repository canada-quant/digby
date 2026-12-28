/**
 * DigbyNative — local autolinked Expo module for iOS & Android (`apps/mobile/modules/digby-native`):
 *   - iOS & Android: native in-app agentic browser view (`WKWebView` / `android.webkit.WebView`),
 *     imperative controls, structured agent action execution, and screen keep-awake.
 *   - iOS: ActivityKit Live Activities / Dynamic Island lifecycle + APNs push token updates.
 *   - Android: SharedPreferences widget snapshot, dynamic launcher shortcuts, Share Sheet intake.
 *
 * In Expo Go, Node tests, or older native binaries where a method or view is absent,
 * every wrapper degrades gracefully to a safe no-op / null.
 */

import type * as React from 'react';
import type { ViewProps } from 'react-native';
import { requireNativeView, requireOptionalNativeModule } from 'expo';
import type { AndroidShareIntentRaw } from '../../lib/share-intake';

export interface NativeBrowserStateEvent {
  url: string;
  title: string;
  loading: boolean;
  progress: number;
  canGoBack: boolean;
  canGoForward: boolean;
}

export interface NativeBrowserAgentResultEvent {
  cmdId: string;
  json: string;
}

export interface NativeBrowserOAuthBlockedEvent {
  url: string;
  provider: string;
}

export interface DigbyBrowserNativeViewProps extends ViewProps {
  desktopMode?: boolean;
  onStateChange?: (event: { nativeEvent: NativeBrowserStateEvent }) => void;
  onAgentResult?: (event: { nativeEvent: NativeBrowserAgentResultEvent }) => void;
  onOAuthBlocked?: (event: { nativeEvent: NativeBrowserOAuthBlockedEvent }) => void;
}

interface DigbyNativeModuleShape {
  setSharedString?(key: string, value: string | null): void;
  getSharedString?(key: string): string | null;
  setAgentShortcuts?(items: Array<{ id: string; shortLabel: string; longLabel: string; url: string }>): boolean;
  clearAgentShortcuts?(): void;
  consumePendingShareIntent?(): AndroidShareIntentRaw | null;
  setKeepScreenAwake?(enabled: boolean): void;
  browserLoadUrl?(url: string): void;
  browserGoBack?(): void;
  browserGoForward?(): void;
  browserReload?(): void;
  browserStopLoading?(): void;
  browserExecuteAction?(cmdId: string, actionJson: string): boolean;
  startBrowserLiveActivity?(runId: string, chatId: string, domain: string, status: string, step: number): boolean;
  updateBrowserLiveActivity?(
    runId: string,
    domain: string,
    status: string,
    step: number,
    needsTakeover: boolean,
    reason: string | null,
  ): void;
  endBrowserLiveActivity?(runId: string, finalStatus: string): void;
  addListener?(
    eventName: 'onLiveActivityPushToken',
    listener: (payload: { runId: string; token: string }) => void,
  ): { remove(): void };
}

const native = requireOptionalNativeModule<DigbyNativeModuleShape>('DigbyNative');

export const isAvailable = native !== null;
export const hasNativeBrowser = native !== null && typeof native.browserExecuteAction === 'function';

let cachedBrowserView: React.ComponentType<DigbyBrowserNativeViewProps> | null = null;
try {
  if (hasNativeBrowser) {
    cachedBrowserView = requireNativeView<DigbyBrowserNativeViewProps>('DigbyNative');
  }
} catch {
  cachedBrowserView = null;
}

export const DigbyBrowserNativeView: React.ComponentType<DigbyBrowserNativeViewProps> | null = cachedBrowserView;

export function setSharedString(key: string, value: string | null): void {
  try {
    native?.setSharedString?.(key, value);
  } catch {
    /* best-effort: a widget shows its last good snapshot */
  }
}

export function getSharedString(key: string): string | null {
  try {
    return native?.getSharedString?.(key) ?? null;
  } catch {
    return null;
  }
}

export function setAgentShortcuts(items: Array<{ id: string; shortLabel: string; longLabel: string; url: string }>): boolean {
  try {
    return native?.setAgentShortcuts?.(items) ?? false;
  } catch {
    return false;
  }
}

export function clearAgentShortcuts(): void {
  try {
    native?.clearAgentShortcuts?.();
  } catch {
    /* best-effort */
  }
}

export function consumePendingShareIntent(): AndroidShareIntentRaw | null {
  try {
    return typeof native?.consumePendingShareIntent === 'function'
      ? native.consumePendingShareIntent() ?? null
      : null;
  } catch {
    return null;
  }
}

export function setKeepScreenAwake(enabled: boolean): void {
  try {
    native?.setKeepScreenAwake?.(enabled);
  } catch {
    /* best-effort */
  }
}

export function browserLoadUrl(url: string): void {
  try {
    native?.browserLoadUrl?.(url);
  } catch {
    /* best-effort */
  }
}

export function browserGoBack(): void {
  try {
    native?.browserGoBack?.();
  } catch {
    /* best-effort */
  }
}

export function browserGoForward(): void {
  try {
    native?.browserGoForward?.();
  } catch {
    /* best-effort */
  }
}

export function browserReload(): void {
  try {
    native?.browserReload?.();
  } catch {
    /* best-effort */
  }
}

export function browserStopLoading(): void {
  try {
    native?.browserStopLoading?.();
  } catch {
    /* best-effort */
  }
}

export function browserExecuteAction(cmdId: string, action: Record<string, unknown>): boolean {
  try {
    if (typeof native?.browserExecuteAction !== 'function') return false;
    return Boolean(native.browserExecuteAction(cmdId, JSON.stringify(action)));
  } catch {
    return false;
  }
}

export function startBrowserLiveActivity(
  runId: string,
  chatId: string,
  domain: string,
  status: string,
  step = 0,
): boolean {
  try {
    return Boolean(native?.startBrowserLiveActivity?.(runId, chatId, domain, status, step));
  } catch {
    return false;
  }
}

export function updateBrowserLiveActivity(
  runId: string,
  domain: string,
  status: string,
  step: number,
  needsTakeover: boolean,
  reason: string | null = null,
): void {
  try {
    native?.updateBrowserLiveActivity?.(runId, domain, status, step, needsTakeover, reason);
  } catch {
    /* best-effort */
  }
}

export function endBrowserLiveActivity(runId: string, finalStatus = 'Done'): void {
  try {
    native?.endBrowserLiveActivity?.(runId, finalStatus);
  } catch {
    /* best-effort */
  }
}

export function addLiveActivityTokenListener(
  listener: (payload: { runId: string; token: string }) => void,
): { remove(): void } {
  try {
    if (typeof native?.addListener === 'function') {
      return native.addListener('onLiveActivityPushToken', listener);
    }
  } catch {
    /* ignore */
  }
  return { remove() {} };
}
