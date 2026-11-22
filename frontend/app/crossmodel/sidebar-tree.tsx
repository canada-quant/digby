'use client';

/**
 * The chat sidebar's folder tree constants and attention indicators (per-device last-viewed markers, the
 * chat / folder attention dots). Split out of page.tsx (SEC-10, 2026-11-20; a pure move).
 */

import { Loader2 } from 'lucide-react';
import { chatHasUnreadReply } from '@/lib/chat-attention';
import { useT } from '@/lib/i18n/client';
import { CrossModelChat, Project } from '@/lib/api/crossmodel';

/** Server-enforced folder nesting cap (backend MAX_FOLDER_DEPTH). */
export const MAX_FOLDER_DEPTH = 5;

/** localStorage key for the sidebar folder tree's expanded/collapsed state. */
export const EXPANDED_FOLDERS_KEY = 'crossmodel.expandedFolders';
/** How many of a folder's most-recent chats the sidebar shows before a "Show more" toggle. */
export const FOLDER_CHAT_PREVIEW_COUNT = 5;
/** One nesting level of the folder tree: a 10px step + a 1px guide line + 6px
 *  gap (17px per level, linear). Rows inside carry no margin of their own —
 *  the container IS the indent (owner 2026-10-20 readability fix). */
export const NEST_LEVEL_CLASS = 'ml-2.5 border-l border-line pl-1.5';

/** Attention dots: per-device last-viewed markers (localStorage). */
const CHAT_VIEWED_KEY = (id: string) => `crossmodel.chatViewedAt.${id}`;

function chatViewedAtMs(id: string): number {
  try {
    const raw = typeof window !== 'undefined' ? localStorage.getItem(CHAT_VIEWED_KEY(id)) : null;
    const t = raw ? Date.parse(raw) : 0;
    return Number.isFinite(t) ? t : 0;
  } catch { return 0; }
}

export function writeChatViewed(id: string) {
  try { localStorage.setItem(CHAT_VIEWED_KEY(id), new Date().toISOString()); } catch { /* private mode */ }
}

/**
 * Unread = the latest message is the ASSISTANT's reply to a HUMAN turn and
 * newer than this device's last view of the chat. Keyed to lastMessageAt —
 * never updatedAt, which also bumps on renames/folder moves and must not flag
 * unread. Chats never opened on this device start clean (no dot storm on
 * first load). Owner 2026-09-16: machine-to-machine traffic (hook / schedule /
 * agent wakes, watchdog notes, status cards) never lights the dot — see
 * lib/chat-attention.ts.
 */
function chatHasUnread(chat: CrossModelChat): boolean {
  return chatHasUnreadReply(chat, chatViewedAtMs(chat.id));
}


/**
 * Sidebar attention indicator (in place of the spinner):
 * warn pulse = run blocked on YOUR input (approval/ask_user question),
 * ink-3 spinner = running, ok dot = unread reply waiting (Digby Frontier
 * neutral tokens, 2026-10-06 — no violet in chat chrome).
 */
export function ChatAttentionIndicator({ chat, generating, isOpen }: { chat: CrossModelChat; generating: boolean; isOpen: boolean }) {
  const t = useT('nav');
  if (chat.awaitingInput) {
    return (
      <span
        title={chat.awaitingKind === 'question' ? t('waitingForAnswer') : t('waitingForApproval')}
        className="size-2 rounded-full bg-warn animate-pulse flex-shrink-0"
      />
    );
  }
  if (generating || chat.running) {
    return <Loader2 className="size-3 animate-spin text-ink-3 flex-shrink-0" />;
  }
  if (!isOpen && chatHasUnread(chat)) {
    return <span title={t('newResponse')} className="size-2 rounded-full bg-ok flex-shrink-0" />;
  }
  return null;
}

/** Tree node: a folder with its child folders attached (chats render separately). */
export type FolderNode = Project & { children: FolderNode[]; treeDepth: number };

/** Aggregated status of a folder subtree (direct chats + all descendant folders'). */
type FolderStatus = 'awaiting' | 'running' | 'unread';

/**
 * Roll a folder subtree's chat statuses up into ONE indicator with the same
 * priority as ChatAttentionIndicator (awaiting > running > unread). Restores
 * the folder-row indicators lost when subfolders landed: a TOP-LEVEL folder
 * must surface activity happening anywhere inside it, including in nested
 * subfolders — otherwise a running/waiting/finished session is invisible
 * while the folder is collapsed.
 */
export function folderAggregateStatus(
  node: FolderNode,
  chats: CrossModelChat[],
  generatingIds: Set<string>,
  openChatId: string | null,
): FolderStatus | null {
  let awaiting = false;
  let running = false;
  let unread = false;
  const walk = (n: FolderNode) => {
    for (const c of chats) {
      if (c.projectId !== n.id) continue;
      if (c.awaitingInput) awaiting = true;
      else if (generatingIds.has(c.id) || c.running) running = true;
      else if (c.id !== openChatId && chatHasUnread(c)) unread = true;
    }
    n.children.forEach(walk);
  };
  walk(node);
  return awaiting ? 'awaiting' : running ? 'running' : unread ? 'unread' : null;
}

/** Folder-row counterpart of ChatAttentionIndicator (shown when the folder is collapsed). */
export function FolderAttentionIndicator({ status }: { status: FolderStatus | null }) {
  const t = useT('nav');
  if (status === 'awaiting') {
    return <span title={t('folderWaiting')} className="size-2 rounded-full bg-warn animate-pulse flex-shrink-0" />;
  }
  if (status === 'running') {
    return <Loader2 className="size-3 animate-spin text-ink-3 flex-shrink-0" />;
  }
  if (status === 'unread') {
    return <span title={t('folderNewResponse')} className="size-2 rounded-full bg-ok flex-shrink-0" />;
  }
  return null;
}
