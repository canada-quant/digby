/**
 * "Send this as my next message" for anything rendered inside the chat
 * markdown body (ticket 36d1f586, stat-card action buttons): the chat view's
 * own send(), published by CodeSessionView so a component nested deep inside
 * a rendered message — a stat-card's action button — can post its label
 * exactly as if the user had typed and sent it. Null elsewhere (the /help
 * renderer, dashboards, canvas panels): callers render inert-but-complete,
 * the same no-provider contract TaskCardActionsContext follows.
 *
 * Sibling of chat-open-context.ts (2026-10-08 interlinks), which published
 * openChatById the same way.
 */

import { createContext } from 'react';

export type SendFromMarkdown = (message: string) => void;

export const SendFromMarkdownContext = createContext<SendFromMarkdown | null>(null);
