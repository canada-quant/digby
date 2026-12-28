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
/** Emitted when a finding is resolved/snoozed/dismissed outside Home (e.g., sticky bar in card chat). */
export const TASK_BOARD_CHANGED_EVENT = 'digby.taskBoardChanged';

export function emitInboxCount(count: number): void {
  DeviceEventEmitter.emit(INBOX_COUNT_EVENT, count);
}

export function emitTaskBoardChanged(findingId?: string, status?: string): void {
  DeviceEventEmitter.emit(TASK_BOARD_CHANGED_EVENT, {
    findingId: findingId ?? null,
    status: status ?? null,
  });
}

/** Run `onChange` whenever a finding is mutated from another view (e.g., FindingContextBar or a chat turn). */
export function useOnTaskBoardChanged(
  onChange: (findingId: string | null, status: string | null) => void
): void {
  const ref = useRef(onChange);
  ref.current = onChange;
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener(
      TASK_BOARD_CHANGED_EVENT,
      (payload?: { findingId?: string | null; status?: string | null }) =>
        ref.current(payload?.findingId ?? null, payload?.status ?? null)
    );
    return () => sub.remove();
  }, []);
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
