/**
 * Where the widget snapshot lives (SUP-8) and how the widgets are told to
 * redraw. The snapshot is built and sanitized by lib/widget-snapshot.ts —
 * counts and names only, never a token or message content.
 *
 *   iOS      App Group UserDefaults via @bacons/apple-targets' ExtensionStorage
 *            (suite group.ai.digby.mobile), then WidgetCenter reload.
 *   Android  SharedPreferences via the local DigbyNative module, then
 *            react-native-android-widget's requestWidgetUpdate, which re-runs the
 *            app's own widget renderer (widgets/widget-task-handler.tsx).
 *
 * The App Intents read the same iOS snapshot for their agent list.
 */

import { Platform } from 'react-native';
import { ExtensionStorage } from '@bacons/apple-targets';
import * as DigbyNative from '../modules/digby-native';
import { ANDROID_WIDGET_NAME, APP_GROUP, IOS_WIDGET_KIND, WIDGET_SNAPSHOT_KEY, parseSnapshot, sanitizeSnapshot, type WidgetSnapshot } from './widget-snapshot';

let iosStoreInstance: ExtensionStorage | null | undefined;
function getIosStore(): ExtensionStorage | null {
  if (Platform.OS !== 'ios') return null;
  if (iosStoreInstance === undefined) {
    try {
      iosStoreInstance = new ExtensionStorage(APP_GROUP);
    } catch {
      iosStoreInstance = null;
    }
  }
  return iosStoreInstance;
}

export function readSharedString(key: string): string | null {
  try {
    const store = getIosStore();
    if (store) return store.get(key);
    if (Platform.OS === 'android') return DigbyNative.getSharedString(key);
  } catch {
    /* fall through */
  }
  return null;
}

export function writeSharedString(key: string, value: string | null): void {
  try {
    const store = getIosStore();
    if (store) {
      if (value === null) store.remove(key);
      else store.set(key, value);
    } else if (Platform.OS === 'android') {
      DigbyNative.setSharedString(key, value);
    }
  } catch {
    /* best-effort */
  }
}

export function readWidgetSnapshot(): WidgetSnapshot {
  return parseSnapshot(readSharedString(WIDGET_SNAPSHOT_KEY));
}

/** Write (through the allow-list) and ask every widget to redraw. */
export async function writeWidgetSnapshot(snapshot: WidgetSnapshot): Promise<void> {
  writeSharedString(WIDGET_SNAPSHOT_KEY, JSON.stringify(sanitizeSnapshot(snapshot)));
  await reloadWidgets();
}

export async function reloadWidgets(): Promise<void> {
  try {
    if (Platform.OS === 'ios') {
      ExtensionStorage.reloadWidget(IOS_WIDGET_KIND);
    } else if (Platform.OS === 'android') {
      // Lazy: the widget library's renderer pulls in its own module graph.
      const [{ requestWidgetUpdate }, { renderAgentWidget }] = await Promise.all([
        import('react-native-android-widget'),
        import('../widgets/agent-widget-render'),
      ]);
      await requestWidgetUpdate({
        widgetName: ANDROID_WIDGET_NAME,
        renderWidget: (info) => renderAgentWidget(info.widgetId),
        widgetNotFound: () => undefined,
      });
    }
  } catch {
    /* no widget placed, or the native side is unavailable (Expo Go) */
  }
}
