/**
 * Sidebar chat grouping and home hero date/greeting helpers — pure, unit-tested.
 * Mirrors the Digby Frontier web sidebar's date buckets (Today / Yesterday /
 * Previous 7 days / Older) and safe Hermes-compatible date formatting.
 */

import type { CrossModelChat } from '@digby/api';

export type ChatDateBucket = 'today' | 'yesterday' | 'week' | 'older';

export interface ChatGroup {
  key: ChatDateBucket;
  chats: CrossModelChat[];
}

function startOfLocalDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

export function bucketForChat(chat: Pick<CrossModelChat, 'updatedAt' | 'lastMessageAt' | 'createdAt'>, now = new Date()): ChatDateBucket {
  const raw = chat.lastMessageAt || chat.updatedAt || chat.createdAt;
  const ts = raw ? Date.parse(raw) : NaN;
  if (!Number.isFinite(ts)) return 'older';
  const todayStart = startOfLocalDay(now);
  const dayMs = 86_400_000;
  if (ts >= todayStart) return 'today';
  if (ts >= todayStart - dayMs) return 'yesterday';
  if (ts >= todayStart - 7 * dayMs) return 'week';
  return 'older';
}

export function groupChatsByDate(chats: CrossModelChat[], now = new Date()): ChatGroup[] {
  const buckets: Record<ChatDateBucket, CrossModelChat[]> = {
    today: [],
    yesterday: [],
    week: [],
    older: [],
  };
  for (const chat of chats) {
    if (chat.archivedAt) continue;
    buckets[bucketForChat(chat, now)].push(chat);
  }
  const order: ChatDateBucket[] = ['today', 'yesterday', 'week', 'older'];
  return order
    .filter((k) => buckets[k].length > 0)
    .map((key) => ({ key, chats: buckets[key] }));
}

export type GreetingPeriod = 'morning' | 'afternoon' | 'evening';

export function greetingPeriodForHour(hour: number): GreetingPeriod {
  if (hour < 12) return 'morning';
  if (hour < 17) return 'afternoon';
  return 'evening';
}

const WEEKDAYS_EN = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS_EN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEKDAYS_FR = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
const MONTHS_FR = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];

/** Hermes-safe hero date line (e.g. "Monday, November 30" / "lundi 30 novembre"). */
export function formatHeroDate(now = new Date(), locale = 'en-CA'): string {
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.DateTimeFormat === 'function') {
      return new Intl.DateTimeFormat(locale, { weekday: 'long', month: 'long', day: 'numeric' }).format(now);
    }
  } catch {
    // Fallback below.
  }
  const fr = locale.toLowerCase().startsWith('fr');
  const w = (fr ? WEEKDAYS_FR : WEEKDAYS_EN)[now.getDay()] ?? '';
  const m = (fr ? MONTHS_FR : MONTHS_EN)[now.getMonth()] ?? '';
  const d = now.getDate();
  return fr ? `${w} ${d} ${m}` : `${w}, ${m} ${d}`;
}
