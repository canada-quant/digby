/**
 * Pure helpers for the Mobile Home 1-Tap Action Feed & Pinned Live Panels (B9).
 *
 * Pure TypeScript (no React / RN imports) so every edge case — fleet/supervisor
 * filtering, UUID scrubbing, HTTPS-only link validation, and panel prompt
 * derivation — is unit-tested directly under Node.
 */

import type {
  FindingContextMeta,
  FleetHiddenIds,
  HomePanel,
  TaskBoardCounts,
  TaskBoardFindingItem,
  TaskBoardResponse,
  TaskBoardWaitingItem,
} from '@digby/api';

/** Canonical backend sentinel description for the hidden account-level ambient watch anchor. */
export const ACCOUNT_WATCH_SENTINEL = '__digby_account_ambient_watch__';

/** True if an agent description is the internal account-watch sentinel (never show raw to users). Pure. */
export function isAccountWatchSentinel(description: string | null | undefined): boolean {
  return typeof description === 'string' && description.trim() === ACCOUNT_WATCH_SENTINEL;
}

/**
 * Extract the seeded `FindingContextMeta` from a focused card chat's transcript rows, if present.
 * Pure — validates minimum required fields so malformed rows never crash the sticky bar.
 */
export function extractFindingContextFromMessages(
  rows: ReadonlyArray<{ metadata?: Record<string, unknown> | null | undefined }>
): FindingContextMeta | null {
  for (const row of rows) {
    const md = row?.metadata;
    if (!md || md.kind !== 'finding_context') continue;
    const fc = md.findingContext;
    if (!fc || typeof fc !== 'object' || Array.isArray(fc)) continue;
    const obj = fc as Record<string, unknown>;
    const findingId = typeof obj.findingId === 'string' ? obj.findingId.trim() : '';
    if (!findingId) continue;
    const rawKind = typeof obj.kind === 'string' ? obj.kind : 'open_loop';
    const kind =
      rawKind === 'deadline' || rawKind === 'meeting' || rawKind === 'decision' || rawKind === 'open_loop'
        ? rawKind
        : 'open_loop';
    return {
      findingId,
      kind,
      source: typeof obj.source === 'string' ? obj.source : '',
      status: typeof obj.status === 'string' ? obj.status : 'open',
      title: typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : 'Open item',
      dueAt: typeof obj.dueAt === 'string' && obj.dueAt.trim() ? obj.dueAt : null,
      link: isSafeActionHttpsUrl(obj.link as string | null | undefined) ? (obj.link as string).trim() : null,
      isDraft: Boolean(obj.isDraft),
      draftSubject: typeof obj.draftSubject === 'string' && obj.draftSubject.trim() ? obj.draftSubject.trim() : null,
      hydrated: Boolean(obj.hydrated),
    };
  }
  return null;
}

const RAW_UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const INTERNAL_PREFIX_ID_RE = /\b(?:cf|oq|br|cr|run)_[0-9a-z-]{6,}\b/gi;

/** Remove raw 36-char UUIDs and internal prefix IDs so they never surface to users. Pure. */
export function stripRawUuids(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || !raw) return '';
  return raw
    .replace(RAW_UUID_RE, '')
    .replace(INTERNAL_PREFIX_ID_RE, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s·—–:,-]+|[\s·—–:,-]+$/g, '')
    .trim();
}

/** True when a chatId points to a real, navigable user chat (never anon/chatless). Pure. */
export function isNavigableChatId(chatId: string | null | undefined): chatId is string {
  if (typeof chatId !== 'string') return false;
  const trimmed = chatId.trim();
  if (!trimmed) return false;
  if (/^(?:anon|chatless)-/i.test(trimmed)) return false;
  return /^[A-Za-z0-9_-]{1,128}$/.test(trimmed);
}

/** Validate an HTTPS-only user-clickable URL (no credentials, no loopback). Pure. */
export function isSafeActionHttpsUrl(raw: string | null | undefined): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if (!host || host === 'localhost' || host === '127.0.0.1' || host === '::1') return false;
    return true;
  } catch {
    return false;
  }
}

/** Extract the best safe external draft/reference HTTPS link from a finding, if any. Pure. */
export function resolveSafeFindingLink(
  item: Pick<TaskBoardFindingItem, 'action'>
): { url: string; isDraft: boolean } | null {
  const draftUrl = item.action?.draft?.link;
  if (isSafeActionHttpsUrl(draftUrl)) return { url: draftUrl.trim(), isDraft: true };
  if (item.action?.draft?.links) {
    for (const candidate of Object.values(item.action.draft.links)) {
      if (isSafeActionHttpsUrl(candidate)) return { url: candidate.trim(), isDraft: true };
    }
  }
  const direct = item.action?.link;
  if (isSafeActionHttpsUrl(direct)) {
    return { url: direct.trim(), isDraft: Boolean(item.action?.draft) };
  }
  return null;
}

/**
 * Defense-in-depth client filter for TaskBoardResponse:
 *   - Drops any running / waitingOnYou / scheduled / done items belonging to
 *     fleet/framework/hidden chats (`fleetHidden.chatIds`).
 *   - Scrubs raw 36-char UUIDs from visible titles & summaries.
 *   - Recomputes `counts` strictly from the visible filtered buckets.
 */
export function filterTaskBoardForUser(
  board: TaskBoardResponse | null | undefined,
  fleetHidden?: FleetHiddenIds | null
): TaskBoardResponse | null {
  if (!board) return null;
  const hiddenChats = new Set(fleetHidden?.chatIds ?? []);

  const running = board.running
    .filter((item) => !hiddenChats.has(item.chatId))
    .map((item) => ({
      ...item,
      title: stripRawUuids(item.title) || 'Chat',
      summary: stripRawUuids(item.summary),
    }));

  const waitingOnYou: TaskBoardWaitingItem[] = board.waitingOnYou
    .filter((item) => {
      if (item.itemType === 'confirmation') {
        return !item.chatId || !hiddenChats.has(item.chatId);
      }
      return !item.chatId || !hiddenChats.has(item.chatId);
    })
    .map((item) => {
      if (item.itemType === 'confirmation') {
        return {
          ...item,
          chatTitle: stripRawUuids(item.chatTitle) || 'Chat',
          summary: stripRawUuids(item.summary),
          approvalPreview: {
            ...item.approvalPreview,
            where: stripRawUuids(item.approvalPreview.where) || 'External service',
            whatChanges: stripRawUuids(item.approvalPreview.whatChanges) || stripRawUuids(item.summary),
            ...(item.approvalPreview.who ? { who: stripRawUuids(item.approvalPreview.who) } : {}),
            ...(item.approvalPreview.amount ? { amount: stripRawUuids(item.approvalPreview.amount) } : {}),
          },
        };
      }
      return {
        ...item,
        title: stripRawUuids(item.title) || 'Open item',
        summary: stripRawUuids(item.summary),
        ...(item.agentName ? { agentName: stripRawUuids(item.agentName) } : {}),
      };
    });

  const scheduled = board.scheduled
    .filter((item) => !hiddenChats.has(item.sessionId))
    .map((item) => ({
      ...item,
      name: item.name ? stripRawUuids(item.name) || null : null,
      prompt: stripRawUuids(item.prompt),
      chatTitle: stripRawUuids(item.chatTitle) || 'Chat',
    }));

  const done = board.done
    .filter((item) => !item.chatId || !hiddenChats.has(item.chatId))
    .map((item) => ({
      ...item,
      title: stripRawUuids(item.title) || 'Completed item',
      summary: stripRawUuids(item.summary),
    }));

  return {
    running,
    waitingOnYou,
    scheduled,
    done,
    counts: {
      running: running.length,
      waitingOnYou: waitingOnYou.length,
      scheduled: scheduled.length,
      done: done.length,
    },
    generatedAt: board.generatedAt,
  };
}

export interface ActionFeedSummaryCounts extends TaskBoardCounts {
  hasActivity: boolean;
}

/** Derive visibility & badge counts for the Home Action Feed strip. Pure. */
export function summarizeActionFeedCounts(board: TaskBoardResponse | null | undefined): ActionFeedSummaryCounts {
  const running = board?.counts.running ?? 0;
  const waitingOnYou = board?.counts.waitingOnYou ?? 0;
  const scheduled = board?.counts.scheduled ?? 0;
  const done = board?.counts.done ?? 0;
  return {
    running,
    waitingOnYou,
    scheduled,
    done,
    hasActivity: running > 0 || waitingOnYou > 0 || scheduled > 0,
  };
}

/**
 * Determine the best action when a user taps "Open" on a pinned Home Panel on mobile.
 * Pure — keeps routing rules testable without React Navigation.
 */
export type HomePanelOpenAction =
  | { kind: 'inbox' }
  | { kind: 'chat'; chatId: string }
  | { kind: 'integrations' }
  | { kind: 'prompt'; prompt: string };

export function resolveHomePanelOpenAction(panel: HomePanel): HomePanelOpenAction {
  if (panel.kind === 'commitments') {
    const firstChatId = panel.items?.find((it) => isNavigableChatId(it.chatId))?.chatId;
    if (isNavigableChatId(firstChatId)) return { kind: 'chat', chatId: firstChatId };
    return { kind: 'inbox' };
  }
  if (panel.kind === 'routines') {
    const firstChatId = panel.items?.find((it) => isNavigableChatId(it.chatId))?.chatId;
    if (isNavigableChatId(firstChatId)) return { kind: 'chat', chatId: firstChatId };
    return { kind: 'prompt', prompt: 'Show my active scheduled routines and when they run next.' };
  }
  if ((panel.kind === 'plaid' || panel.kind === 'mcp') && (!panel.items || panel.items.length === 0)) {
    return { kind: 'integrations' };
  }
  if (panel.kind === 'calendar') {
    return { kind: 'prompt', prompt: 'Summarize my calendar for today and highlight anything I should prepare for.' };
  }
  if (panel.kind === 'plaid') {
    return { kind: 'prompt', prompt: `Give me an update on my ${stripRawUuids(panel.title) || 'accounts and recent spending'}.` };
  }
  if (panel.kind === 'mcp') {
    return { kind: 'prompt', prompt: `Check the latest status from ${stripRawUuids(panel.title) || 'my connected MCP sources'}.` };
  }
  const cleanPrompt = stripRawUuids(panel.prompt) || stripRawUuids(panel.title);
  return {
    kind: 'prompt',
    prompt: cleanPrompt || 'Give me an update on this panel.',
  };
}
