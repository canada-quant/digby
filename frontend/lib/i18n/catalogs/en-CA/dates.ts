/**
 * en-CA (source) — date and time words that Intl cannot produce on its own.
 * Everything else (month and day names, relative "3 hours ago", number and
 * date formats) comes from Intl with the active locale (lib/relative-time.ts,
 * lib/format-message-time.ts via useFormat()). Never hand-roll month names.
 */
const dates = {
  justNow: 'just now',
  inUnderAMinute: 'in <1 min',
  // Sidebar recency sections (lib/chat-recency.ts RECENCY_LABELS).
  recencyToday: 'Today',
  recencyYesterday: 'Yesterday',
  recencyWeek: 'Previous 7 days',
  recencyMonth: 'Previous 30 days',
  recencyOlder: 'Older',
} as const;

export default dates;
