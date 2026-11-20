/**
 * SEC-8 — the reply-language line of the chat system prompt.
 *
 * When the user's UI language is Canadian French, the agent answers in French
 * unless the user writes in another language. ONE short line, appended by
 * chat-context.ts loadChatContextNode right after the date/time block. English
 * (the default) and "never chosen" add nothing, so an English user's prompt is
 * byte-identical to before.
 */
import type { UiLocale } from '../ui-locale';

export const FRENCH_REPLY_LINE =
  "The user's interface language is Canadian French (fr-CA): reply in French unless the user writes in another language.";

export function replyLanguageLine(locale: UiLocale | null | undefined): string {
  return locale === 'fr-CA' ? FRENCH_REPLY_LINE : '';
}
