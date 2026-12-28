/**
 * Pure Task Board helpers (zero React Native imports so Node tests run directly).
 * Mirrors frontend/app/digby/components/TaskBoardDrawer.tsx so iOS, Android,
 * and web pick the exact same default tab, badge counts, and cadence copy.
 */

import type { TaskBoardResponse, TaskBoardScheduledItem } from '@digby/api';

export type TaskBoardTab = 'running' | 'waitingOnYou' | 'scheduled' | 'done';

export function defaultTaskBoardTab(data: TaskBoardResponse | null): TaskBoardTab {
  if (!data) return 'waitingOnYou';
  if (data.waitingOnYou.length > 0) return 'waitingOnYou';
  if (data.running.length > 0) return 'running';
  if (data.scheduled.length > 0) return 'scheduled';
  if (data.done.length > 0) return 'done';
  return 'waitingOnYou';
}

export function taskBoardBadgeCount(data: TaskBoardResponse | null): number {
  if (!data) return 0;
  return data.waitingOnYou.length + data.running.length;
}

export interface CadenceLabels {
  once: string;
  recurring: string;
  everyDays: (count: number) => string;
  everyHours: (count: number) => string;
  everyMinutes: (count: number) => string;
}

export function formatScheduleCadence(item: TaskBoardScheduledItem, labels: CadenceLabels): string {
  if (item.cronHuman) return item.cronHuman;
  if (item.kind === 'once') return labels.once;
  const sec = item.intervalSec;
  if (!sec || sec <= 0) return labels.recurring;
  if (sec % 86_400 === 0) return labels.everyDays(sec / 86_400);
  if (sec % 3_600 === 0) return labels.everyHours(sec / 3_600);
  return labels.everyMinutes(Math.max(1, Math.round(sec / 60)));
}
