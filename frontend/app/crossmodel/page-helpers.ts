/**
 * Small constants and pure helpers of the crossmodel page: the composer message cap, the side-panel
 * auto-collapse width, the guest starters, the sidebar recency keys and the Apple-calendar notice of the Today
 * card. Split out of page.tsx (SEC-10, 2026-11-20; a pure move).
 */

import { type ClientTranslator } from '@/lib/i18n/client';
import type { MessageKey } from '@/lib/i18n/translate';
import { CalendarAppleHalf } from '@/lib/api/crossmodel';

/**
 * Composer message cap (ticket 4b7a32b1) — mirrors the supervisor composer's
 * gate (ticket eb7a3919 / SupervisorChatTab MAX_SUPERVISOR_MESSAGE_CHARS).
 * Oversized sends used to fail opaquely (a truncating fallback silently clipped
 * the message to 1,500 chars, or the register/URL path rejected it); now the
 * composer refuses up front with the length named, and a live character counter
 * appears once the draft nears the cap.
 * 2026-09-12 (ticket df145eb3): 8,000 → 100,000 — HUMAN-typed messages may
 * carry very large pasted context; the backend stream/register + sendChatMessage
 * paths impose no human-path length cap (platformSendMessageSchema has allowed
 * 100,000 all along) and express.json's 75mb body limit is nowhere near. The
 * machine-origin limits (schedule_self prompt 8,000, webhook 20,000) are
 * separate and unchanged.
 */
export const MAX_CHAT_MESSAGE_CHARS = 100_000;
/** Show the live character counter from this length on. */
export const NEAR_LIMIT_CHAT_CHARS = MAX_CHAT_MESSAGE_CHARS - 10_000;

export const PANEL_AUTOCOLLAPSE_BELOW_PX = 1280;

/** Starter prompts under the guest home composer (2026-10-16 site review) — a
 *  tap prefills the composer; signed-in users get personalised ones instead. */
// SEC-8: the starter copy lives in the home catalog.
export const GUEST_STARTERS: readonly MessageKey<'home'>[] = [
  'guestStarterTrip',
  'guestStarterTenant',
  'guestStarterNews',
  'guestStarterEmail',
];

/** Sidebar recency section → its dates-catalog label (lib/chat-recency RECENCY_LABELS is the en-CA copy). */
export const RECENCY_KEYS = {
  today: 'recencyToday',
  yesterday: 'recencyYesterday',
  week: 'recencyWeek',
  month: 'recencyMonth',
  older: 'recencyOlder',
} as const satisfies Record<string, MessageKey<'dates'>>;

// ─── Types ────────────────────────────────────────────────────────────────────

// (C3 deletion pass, §5b: the local formatMessageTime moved to
// @/lib/format-message-time — the legacy transcript now imports the shared
// copy. MODEL_ROLES / inferModelSet / ModelCard died with the admin-only
// More-info model-response panel: it required a signed-in admin, and
// signed-in chats no longer render on this page's legacy transcript.)

// ─── Main Page ────────────────────────────────────────────────────────────────

/**
 * One honest sentence for the macOS Calendar half of the Today card
 * (2026-11-06). The owner's report — "calendar sync isn't working or showing in
 * my digby calendar on new chats or context" — was made worse by a card that
 * showed a Mac read failure as an ordinary free day. So this function exists to
 * be blunt: it names the Mac, says what state it is in, and never turns a
 * never-granted Mac into "Nothing on your calendar today".
 *
 * The consent clause repeats ONLY what the agent observed; it can never claim a
 * dialog appeared, because the agent's request is asynchronous and its outcome
 * is not observable from here.
 */
export function appleCalendarNotice(apple: CalendarAppleHalf, t: ClientTranslator<'home'>, intl?: string): string {
  const device = apple.device || t('yourMac');
  const at = apple.consent ? new Date(apple.consent.at) : null;
  const when = at && !Number.isNaN(at.getTime())
    ? at.toLocaleString(intl, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
    : '';
  switch (apple.state) {
    case 'calendar-never-requested':
      return apple.consent?.state === 'dialog-open'
        ? t('appleWaitingForPermission', { device })
        : apple.consent?.state === 'bridge-failed'
          ? t('applePromptFailed', { device })
          : t('appleNotGranted', { device });
    case 'calendar-denied':
      return t('appleDenied', { device });
    case 'no-calendar-account':
      // 58394975: never assert "signed out" from a zero calendar count — the
      // agent cannot see EKEventStore.sources, so an iCloud account with
      // Calendars toggled off and a Mac with no account look identical here.
      return t('appleNoCalendars', { device });
    case 'calendar-unreachable':
      return t('appleUnreachable', { device });
    case 'unsupported':
      return t('appleUnsupported', { device });
    case 'no-agent':
      return t('appleNoAgent');
    default:
      return when ? t('appleLastChecked', { when }) : '';
  }
}
