'use client';

/**
 * One assistant as a card (CHAT-11): avatar, name, description, who made it
 * and who can see it, and the actions the viewer may take. "Start chat" is the
 * primary action; Edit / Share / Delete appear only when the viewer may edit
 * (the owner or an admin — the server enforces it either way); Duplicate is
 * offered to every adult viewer.
 */

import { Copy, Globe2, Loader2, Lock, MessageSquarePlus, Pencil, Trash2, Users } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { AssistantSummary } from '@/lib/api/assistants';

export const BTN_PRIMARY =
  'inline-flex items-center justify-center gap-1.5 rounded-md bg-brand px-3 py-1.5 text-xs font-medium text-brand-foreground ' +
  'hover:bg-brand-hover disabled:opacity-40 [@media(pointer:coarse)]:min-h-11';
export const BTN_GHOST =
  'inline-flex items-center justify-center gap-1.5 rounded-md border border-line px-3 py-1.5 text-xs text-ink hover:bg-hover disabled:opacity-40 ' +
  '[@media(pointer:coarse)]:min-h-11';
export const ICON_BTN =
  'inline-flex size-8 items-center justify-center rounded-md text-ink-3 hover:bg-hover hover:text-ink disabled:opacity-40 ' +
  '[@media(pointer:coarse)]:size-11';

/** The avatar disc: the assistant's emoji, or its initial. */
export function AssistantAvatar({ emoji, name, size = 'md' }: { emoji: string | null; name: string; size?: 'sm' | 'md' | 'lg' }) {
  const initial = (name.trim()[0] || 'A').toUpperCase();
  return (
    <span
      aria-hidden="true"
      className={cn(
        'flex flex-shrink-0 items-center justify-center rounded-xl border border-line bg-brand-soft text-brand-text select-none',
        size === 'sm' && 'size-7 text-[15px]',
        size === 'md' && 'size-10 text-[20px]',
        size === 'lg' && 'size-14 text-[28px]',
      )}
    >
      {emoji || <span className="text-[0.7em] font-semibold">{initial}</span>}
    </span>
  );
}

export function VisibilityBadge({ visibility }: { visibility: AssistantSummary['visibility'] }) {
  const Icon = visibility === 'org' ? Globe2 : visibility === 'shared' ? Users : Lock;
  const label = visibility === 'org' ? 'Workspace' : visibility === 'shared' ? 'Shared' : 'Private';
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-line px-2 py-0.5 text-[10.5px] text-ink-3">
      <Icon className="size-3" aria-hidden="true" /> {label}
    </span>
  );
}

export interface AssistantCardProps {
  assistant: AssistantSummary;
  /** Adults may duplicate; kids may only start a chat. */
  canDuplicate: boolean;
  busy?: 'start' | 'duplicate' | 'delete' | null;
  onStart: (a: AssistantSummary) => void;
  onEdit?: (a: AssistantSummary) => void;
  onShare?: (a: AssistantSummary) => void;
  onDuplicate?: (a: AssistantSummary) => void;
  onDelete?: (a: AssistantSummary) => void;
}

export function AssistantCard({ assistant: a, canDuplicate, busy, onStart, onEdit, onShare, onDuplicate, onDelete }: AssistantCardProps) {
  const titleId = `assistant-${a.id}-name`;
  return (
    <li
      data-assistant-card={a.id}
      aria-labelledby={titleId}
      className="group flex flex-col gap-3 rounded-xl border border-line bg-raised p-4 transition-colors duration-150 hover:border-line-2 focus-within:border-line-2"
    >
      <div className="flex items-start gap-3">
        <AssistantAvatar emoji={a.emoji} name={a.name} />
        <div className="min-w-0 flex-1">
          <h3 id={titleId} className="truncate text-[14px] font-semibold text-ink" title={a.name}>{a.name}</h3>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-ink-3">
            <span className="truncate">{a.isOwner ? 'By you' : `By ${a.owner.name}`}</span>
            <VisibilityBadge visibility={a.visibility} />
          </p>
        </div>
      </div>
      <p className={cn('line-clamp-3 min-h-[3.6em] whitespace-pre-wrap break-words text-[12.5px] leading-[1.45]', a.description ? 'text-ink-2' : 'italic text-ink-3')}>
        {a.description || 'No description yet.'}
      </p>
      {(a.knowledgeCount > 0 || a.starters.length > 0) && (
        <p className="text-[11px] text-ink-3">
          {[
            a.starters.length > 0 ? `${a.starters.length} starter${a.starters.length === 1 ? '' : 's'}` : null,
            a.knowledgeCount > 0 ? `${a.knowledgeCount} knowledge item${a.knowledgeCount === 1 ? '' : 's'}` : null,
          ].filter(Boolean).join(' · ')}
        </p>
      )}
      <div className="mt-auto flex items-center gap-1.5 pt-1">
        <button
          type="button"
          onClick={() => onStart(a)}
          disabled={busy === 'start'}
          className={BTN_PRIMARY}
          aria-label={`Start a chat with ${a.name}`}
        >
          {busy === 'start' ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <MessageSquarePlus className="size-3.5" aria-hidden="true" />}
          Start chat
        </button>
        <span className="flex-1" />
        {a.canEdit && onEdit && (
          <button type="button" onClick={() => onEdit(a)} className={ICON_BTN} aria-label={`Edit ${a.name}`} title="Edit">
            <Pencil className="size-3.5" aria-hidden="true" />
          </button>
        )}
        {a.canEdit && onShare && (
          <button type="button" onClick={() => onShare(a)} className={ICON_BTN} aria-label={`Share ${a.name}`} title="Share">
            <Users className="size-3.5" aria-hidden="true" />
          </button>
        )}
        {canDuplicate && onDuplicate && (
          <button type="button" onClick={() => onDuplicate(a)} disabled={busy === 'duplicate'} className={ICON_BTN} aria-label={`Duplicate ${a.name}`} title="Duplicate into my assistants">
            {busy === 'duplicate' ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
          </button>
        )}
        {a.canEdit && onDelete && (
          <button type="button" onClick={() => onDelete(a)} disabled={busy === 'delete'} className={cn(ICON_BTN, 'hover:text-destructive')} aria-label={`Delete ${a.name}`} title="Delete">
            <Trash2 className="size-3.5" aria-hidden="true" />
          </button>
        )}
      </div>
    </li>
  );
}

/** A loading placeholder in the card's shape. */
export function AssistantCardSkeleton() {
  return (
    <li aria-hidden="true" className="flex flex-col gap-3 rounded-xl border border-line bg-raised p-4">
      <div className="flex items-center gap-3">
        <span className="size-10 animate-pulse rounded-xl bg-hover" />
        <span className="h-3.5 w-32 animate-pulse rounded bg-hover" />
      </div>
      <span className="h-3 w-full animate-pulse rounded bg-hover" />
      <span className="h-3 w-2/3 animate-pulse rounded bg-hover" />
      <span className="mt-2 h-7 w-24 animate-pulse rounded-md bg-hover" />
    </li>
  );
}
