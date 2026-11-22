/**
 * Foreground sync (SUP-8): when the app comes back to the foreground, refresh
 * the widget snapshot (and with it the Shortcuts agent list and launcher
 * shortcuts) and tell visible screens to reload.
 */

import { useEffect, useRef } from 'react';
import { AppState, DeviceEventEmitter } from 'react-native';
import type { DigbyApiClient } from '@digby/api';
import { refreshWidgets } from './widget-sync';

export const FOREGROUND_EVENT = 'digby.foreground';
/** Emitted by the Inbox with its "needs you" count, so the tab badge follows an approve / deny at once. */
export const INBOX_COUNT_EVENT = 'digby.inboxCount';

export function emitInboxCount(count: number): void {
  DeviceEventEmitter.emit(INBOX_COUNT_EVENT, count);
}

export function useForegroundSync(client: DigbyApiClient | undefined): void {
  const last = useRef(AppState.currentState);
  useEffect(() => {
    if (!client) return;
    const sub = AppState.addEventListener('change', (next) => {
      const wasBackground = last.current !== 'active';
      last.current = next;
      if (next === 'active' && wasBackground) {
        void refreshWidgets(client);
        DeviceEventEmitter.emit(FOREGROUND_EVENT);
      }
    });
    return () => sub.remove();
  }, [client]);
}

/** Run `reload` whenever the app returns to the foreground. */
export function useOnForeground(reload: () => void): void {
  const ref = useRef(reload);
  ref.current = reload;
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener(FOREGROUND_EVENT, () => ref.current());
    return () => sub.remove();
  }, []);
}
