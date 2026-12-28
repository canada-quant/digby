'use client';

/**
 * Step card (ticket 9f94d009) — the two React hooks.
 *
 *   useStepCard(chatId)               → the chat's stored card, re-rendered on any change
 *   useLatestStepCard(messages, chatId, running, enabled)
 *                                     → finds the newest assistant answer with steps
 *                                       and pins it; returns the chat's card
 *
 * The card is scoped to the draft store's owner (lib/draft-store.ts), so both
 * hooks re-read when the account changes (`onDraftOwnerChange`): a card of the
 * previous account must leave the screen at the transition, and the new
 * account's card (if any) takes its place.
 */

import { useEffect, useState } from 'react';
import type { CodingMessage } from './api/coding';
import { onDraftOwnerChange } from './draft-store';
import { detectSteps, stepCardTitle, type StepCard } from './step-card';
import { clearStepCard, isStepCardDismissed, readStepCard, subscribeStepCards, writeStepCard } from './step-card-store';

/** A settled (persisted) message row's id; a streaming row has no UUID yet. */
const SETTLED_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-/i;

/** The chat's pinned step card (null when none), kept in step with the store AND the account. */
export function useStepCard(chatId: string | undefined | null): StepCard | null {
  const [card, setCard] = useState<StepCard | null>(() => (chatId ? readStepCard(chatId) : null));
  useEffect(() => {
    if (!chatId) { setCard(null); return; }
    setCard(readStepCard(chatId));
    const unsubscribeCards = subscribeStepCards(() => { setCard(readStepCard(chatId)); });
    // The store notifies BEFORE the new owner is in force: clear the outgoing
    // account's card now, then read under the new owner in the next effect.
    const unsubscribeOwner = onDraftOwnerChange(() => { setCard(null); });
    return () => { unsubscribeCards(); unsubscribeOwner(); };
  }, [chatId]);
  // After a transition the owner is in force: read the new account's card.
  const owner = useDraftOwnerVersion();
  useEffect(() => {
    setCard(chatId ? readStepCard(chatId) : null);
  }, [chatId, owner]);
  return card;
}

/** Re-renders each time the draft store's owner changes. */
function useDraftOwnerVersion(): number {
  const [version, setVersion] = useState(0);
  useEffect(() => onDraftOwnerChange(() => { setVersion((v) => v + 1); }), []);
  return version;
}

/**
 * When no run is live, scan the settled assistant rows newest-first. The NEWEST
 * answer that detects steps is the authoritative one: it is pinned once per
 * message (a card already stored for that messageId keeps its ticks); if the
 * user dismissed THAT message's card, nothing is pinned — an older answer with
 * steps never comes back in its place. An older message's card is kept only
 * while no newer answer has steps (leaving and coming back without dismissing
 * keeps the card and its ticks — the "see which step I was on" behaviour).
 *
 * `enabled` (default true) is the view's eligibility for the card: when false
 * (a guest, a kid, another member's chat, a supervisor chat) nothing is written.
 * `historyComplete` (default false) says the loaded transcript is the WHOLE
 * chat (no older page left) — only then does a card whose backing message is
 * absent from `messages` expire (ticket 9c9de74c).
 */
export function useLatestStepCard(
  messages: CodingMessage[],
  chatId: string | undefined | null,
  running: boolean,
  enabled: boolean = true,
  historyComplete: boolean = false,
): StepCard | null {
  const card = useStepCard(enabled ? chatId : undefined);
  useEffect(() => {
    if (!enabled || running || !chatId || !messages?.length) return;
    for (let i = messages.length - 1; i >= 0; i--) {
      const row = messages[i];
      if (!row || row.role !== 'assistant' || !SETTLED_ID_RE.test(row.id)) continue;
      const steps = detectSteps(row.content);
      if (!steps) continue;
      if (isStepCardDismissed(chatId, row.id)) return;
      if (readStepCard(chatId)?.messageId === row.id) return;
      writeStepCard(chatId, { title: stepCardTitle(row.content), messageId: row.id, createdAt: Date.now(), steps });
      return;
    }
    // No settled assistant row in the LOADED history produces steps (ticket
    // 9c9de74c). A stored card whose backing message IS loaded but no longer
    // qualifies (a detector fix like the diagnostic-framing veto, an edited
    // message, or a row that is not a settled assistant answer) is orphaned —
    // without this it would linger in the chat and the resume pill forever.
    // A card whose message is not in the loaded window (older page, not
    // fetched yet) is kept: absence from the page is not absence of the step.
    // Once the WHOLE transcript is loaded and the message is gone (deleted,
    // edited away, or a chat restored without it), the card is orphaned.
    const stored = readStepCard(chatId);
    if (!stored) return;
    const backing = messages.find((m) => m && m.id === stored.messageId);
    if (!backing && !historyComplete) return;
    clearStepCard(chatId);
  }, [messages, chatId, running, enabled, historyComplete]);
  return card;
}
