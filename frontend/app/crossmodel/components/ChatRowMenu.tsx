'use client';

/**
 * ChatRowMenu — the ONE "⋮" menu of a sidebar chat row (2026-11-23 cleanup).
 *
 * page.tsx carried two hand-copied menus — the folder-tree rows and the
 * ungrouped rows — that had drifted: different owner gating, a different item
 * set, and a folder row on someone else's chat opened an EMPTY menu (every
 * item hidden one by one, the trigger still shown). One component, one order:
 *   Rename · Share · Move to folder · Export · Archive · Delete
 * Rules:
 *   - every action is owner-only server-side, so a row the viewer does not
 *     manage renders NO trigger at all (never an empty menu);
 *   - "Move to folder" shows only when the row offers it (`onMove`) — a folder
 *     row holds project lanes that are bound to their project's workspace;
 *   - Export never shows on a kid account.
 * Labels come from the caller (the page's translated strings) — no copy here.
 */
import { Archive, FolderOpen, MoreVertical, Pencil, Share2, Trash2 } from 'lucide-react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { ChatExportMenuItems } from './ChatTransferMenu';

export interface ChatRowMenuLabels {
  moreOptions: string;
  rename: string;
  share: string;
  moveToFolder: string;
  archive: string;
  delete: string;
}

export interface ChatRowMenuProps {
  chatId: string;
  /** The viewer owns this chat (or no owner is known yet) — false hides the whole menu. */
  canManage: boolean;
  isKid: boolean;
  labels: ChatRowMenuLabels;
  onRename: () => void;
  onShare: () => void;
  /** Present ⇒ the row offers "Move to folder". */
  onMove?: () => void;
  onArchive: () => void;
  onDelete: () => void;
}

/** The ordered item ids this row's menu shows — the single place the order and the gating live. Pure. */
export function chatRowMenuItems(input: { canManage: boolean; isKid: boolean; canMove: boolean }): Array<'rename' | 'share' | 'move' | 'export' | 'archive' | 'delete'> {
  if (!input.canManage) return [];
  return ['rename', 'share', ...(input.canMove ? ['move' as const] : []), ...(input.isKid ? [] : ['export' as const]), 'archive', 'delete'];
}

export default function ChatRowMenu({ chatId, canManage, isKid, labels, onRename, onShare, onMove, onArchive, onDelete }: ChatRowMenuProps) {
  const items = chatRowMenuItems({ canManage, isKid, canMove: !!onMove });
  if (!items.length) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className="p-1.5 md:p-1 rounded hover:bg-muted/80 text-muted-foreground hover:text-foreground transition-colors flex-shrink-0" title={labels.moreOptions} aria-label={labels.moreOptions} data-chat-row-menu>
          <MoreVertical className="size-3.5 md:h-3 md:w-3" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-40">
        {items.map((id) => {
          switch (id) {
            case 'rename':
              return <DropdownMenuItem key={id} onClick={onRename}><Pencil className="size-3.5 mr-2" />{labels.rename}</DropdownMenuItem>;
            case 'share':
              return <DropdownMenuItem key={id} onClick={onShare}><Share2 className="size-3.5 mr-2" />{labels.share}</DropdownMenuItem>;
            case 'move':
              return <DropdownMenuItem key={id} onClick={onMove}><FolderOpen className="size-3.5 mr-2" />{labels.moveToFolder}</DropdownMenuItem>;
            case 'export':
              return <ChatExportMenuItems key={id} chatId={chatId} />;
            // Archive above Delete — the primary de-clutter path (delete stays permanent).
            case 'archive':
              return <DropdownMenuItem key={id} onClick={onArchive}><Archive className="size-3.5 mr-2" />{labels.archive}</DropdownMenuItem>;
            default:
              return <DropdownMenuItem key={id} variant="destructive" onClick={onDelete}><Trash2 className="size-3.5 mr-2" />{labels.delete}</DropdownMenuItem>;
          }
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
