/**
 * The Inbox's model (SUP-8) — pure, unit-tested (inbox-model.test.ts).
 *
 * GET /confirmations/pending returns one flat list. The Inbox shows it as:
 *
 *   Approvals   staged consequential actions still pending (Approve / Deny in
 *               the app — Approve behind device auth) and live ask-mode tool
 *               approvals (answered in the chat: "Open chat");
 *   Needs you   questions: "Needs owner" cards (answer / dismiss) and live
 *               ask_user questions (answered in the chat);
 *   Your supervisor is on these   owner questions in the supervisor's triage
 *               window (answerable, not counted);
 *   Expired     staged actions that lapsed — a trace, no actions.
 *
 * `needsYouCount` is the tab badge: approvals + questions, never triaged or
 * expired rows.
 */

import type { InboxEntry } from '@digby/api';

export type InboxActionSet = 'approve_deny' | 'dismiss_only' | 'answer' | 'open_chat' | 'none';

export interface InboxItem {
  entry: InboxEntry;
  key: string;
  actions: InboxActionSet;
}

export interface InboxSections {
  approvals: InboxItem[];
  needsYou: InboxItem[];
  triaged: InboxItem[];
  expired: InboxItem[];
  needsYouCount: number;
}

export function actionsFor(e: InboxEntry): InboxActionSet {
  switch (e.kind) {
    case 'confirmation':
      if (e.expired) return 'none';
      return e.stale ? 'dismiss_only' : 'approve_deny';
    case 'owner_question':
      // A credential gate never resolves from answer text — the key goes in on the web.
      return e.needsCredential ? 'open_chat' : 'answer';
    case 'approval':
    case 'question':
    default:
      return 'open_chat';
  }
}

export function groupInbox(entries: InboxEntry[] | null | undefined, opts: { focusChatId?: string | null } = {}): InboxSections {
  const out: InboxSections = { approvals: [], needsYou: [], triaged: [], expired: [], needsYouCount: 0 };
  const seen = new Set<string>();
  for (const e of entries ?? []) {
    if (!e || typeof e.id !== 'string') continue;
    const key = `${e.kind}:${e.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const item: InboxItem = { entry: e, key, actions: actionsFor(e) };
    if (e.kind === 'confirmation' && e.expired) out.expired.push(item);
    else if (e.kind === 'confirmation' || e.kind === 'approval') out.approvals.push(item);
    else if (e.kind === 'owner_question' && e.triaged) out.triaged.push(item);
    else out.needsYou.push(item);
  }
  // A notification's chat first, then newest first.
  const focus = opts.focusChatId ?? null;
  const order = (a: InboxItem, b: InboxItem) =>
    (focus ? Number(b.entry.chatId === focus) - Number(a.entry.chatId === focus) : 0) || (b.entry.ts ?? 0) - (a.entry.ts ?? 0);
  out.approvals.sort(order);
  out.needsYou.sort(order);
  out.triaged.sort(order);
  out.expired.sort(order);
  out.needsYouCount = out.approvals.length + out.needsYou.length;
  return out;
}

/** The result of a resolve call → what to tell the user. */
export function outcomeOf(result: { success: boolean; error?: string } | null | undefined): 'ok' | 'already_resolved' | 'expired' | 'failed' {
  if (result?.success) return 'ok';
  if (result?.error === 'already_resolved' || result?.error === 'not_open' || result?.error === 'moot') return 'already_resolved';
  if (result?.error === 'expired') return 'expired';
  return 'failed';
}
