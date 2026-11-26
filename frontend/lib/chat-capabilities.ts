/**
 * Chat capabilities (F1, owner 2026-11-22: "everything is a chat") — which
 * Settings sections a chat shows (pure; the component and the tests share it).
 *
 * Order (the owner's spec): Instructions (existing, above), Template, Let
 * others reach this chat, Watch my inbox & calendar, Share with my team,
 * Background. A section shows only what is AVAILABLE on this instance for this
 * chat — or something that is already on (so it can always be turned off). A
 * chat that cannot carry capabilities (a coding session, a supervisor chat, an
 * archived chat, a chat that belongs to another chat) shows none of them; a
 * ghost chat or a live shared conversation keeps Template and Background.
 */

import { PER_CHAT_REACH, type ChatCapabilities, type ReachProvider } from './api/chat-capabilities';

export type CapabilitySectionId = 'template' | 'reach' | 'inbox' | 'team' | 'background';

export const CAPABILITY_SECTION_ORDER: readonly CapabilitySectionId[] = ['template', 'reach', 'inbox', 'team', 'background'];

export interface ReachRows {
  /** Slack / Teams / meetings rows this chat can use (or has on). */
  perChat: ReachProvider[];
  /** Admins only: per-chat places this instance has not set up, with the "how". */
  adminHints: ReachProvider[];
  /** Account channels (email / WhatsApp / iMessage) this instance offers. */
  account: ReachProvider[];
}

export function reachRows(c: ChatCapabilities): ReachRows {
  const perChat: ReachProvider[] = [];
  const adminHints: ReachProvider[] = [];
  const account: ReachProvider[] = [];
  for (const [p, e] of Object.entries(c.reach) as Array<[ReachProvider, ChatCapabilities['reach'][ReachProvider]]>) {
    if (PER_CHAT_REACH.includes(p)) {
      if (e.available || e.enabled) perChat.push(p);
      else if (e.unavailableReason === 'not_set_up' && e.details?.howToSetUp) adminHints.push(p);
    } else if (e.available) {
      account.push(p);
    }
  }
  const order = (a: ReachProvider, b: ReachProvider) => PER_CHAT_REACH.indexOf(a) - PER_CHAT_REACH.indexOf(b);
  return { perChat: perChat.sort(order), adminHints: adminHints.sort(order), account };
}

/** The sections to render, in order. */
export function visibleCapabilitySections(c: ChatCapabilities | null | undefined): CapabilitySectionId[] {
  if (!c || !c.eligible) return [];
  const rows = reachRows(c);
  const show: Record<CapabilitySectionId, boolean> = {
    template: c.template.available,
    reach: rows.perChat.length > 0 || rows.adminHints.length > 0 || !!c.identity,
    inbox: c.inboxWatch.available || c.inboxWatch.enabled,
    team: c.team.available || c.team.published,
    background: true,
  };
  return CAPABILITY_SECTION_ORDER.filter((id) => show[id]);
}

/** Pause is offered when something can be paused; resume when it is paused or stopped. */
export function backgroundAction(c: ChatCapabilities): 'pause' | 'resume' | null {
  if (c.background.status !== 'active') return 'resume';
  if (c.identity) return 'pause';
  return c.background.schedules.some((s) => s.enabled) ? 'pause' : null;
}

/** "Slack" → the channel ids a person pastes: a Teams "Get link to channel" URL becomes its channel id. */
export function channelIdFromInput(provider: ReachProvider, raw: string): string {
  const v = String(raw ?? '').trim();
  if (provider !== 'teams') return v;
  const m = /\/channel\/([^/?#]+)/.exec(v);
  if (!m) return v;
  try { return decodeURIComponent(m[1]); } catch { return m[1]; }
}

/** Starter prompts typed one per line (blank lines dropped, at most 4). */
export function startersFromText(text: string): string[] {
  return String(text ?? '').split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 4);
}

/** Where an old /agents/<id> link lands: the chat with the side panel's Settings tab open. */
export function chatSettingsHref(chatId: string): string {
  return `/?chatId=${encodeURIComponent(chatId)}&panel=settings`;
}

/** Where an old /assistants link lands: the new-chat flow's template picker. */
export const TEMPLATES_HREF = '/?templates=1';
