'use client';

/**
 * SlashCommandMenu (CHAT-9) — the composer's "/" picker: the user's saved
 * prompts (and any built-in commands) as a listbox floating over the composer.
 *
 * PRESENTATIONAL. ChatComposerTextarea owns what is open, the query, the
 * active row and every key (focus never leaves the textarea — the textarea
 * points at the active row with aria-activedescendant). This renders rows and
 * reports pointer hover / click; mousedown is prevented so a click never
 * blurs the composer.
 *
 * Bodies and names are rendered as React TEXT (escaped) — never HTML.
 */

import Link from 'next/link';
import { cn } from '@/lib/utils';
import type { SlashCommandItem } from '@/lib/saved-prompts';

export type SlashMenuStatus = 'loading' | 'error' | 'ready';

export interface SlashCommandMenuProps {
  /** id of the listbox (the textarea's aria-controls). */
  listId: string;
  items: SlashCommandItem[];
  /** Index into `items` of the highlighted row (-1: none). */
  activeIndex: number;
  query: string;
  status: SlashMenuStatus;
  /** True when the user has no saved prompts at all (vs. none matching). */
  libraryEmpty: boolean;
  placement: 'above' | 'below';
  onHover: (index: number) => void;
  onPick: (index: number) => void;
}

/** The option element id for row `index` (the textarea's aria-activedescendant). */
export const slashOptionId = (listId: string, index: number) => `${listId}-opt-${index}`;

/** A one-line, length-bounded preview of a prompt body. */
function preview(body: string): string {
  const line = body.replace(/\s+/g, ' ').trim();
  return line.length > 90 ? `${line.slice(0, 89)}…` : line;
}

export default function SlashCommandMenu({
  listId, items, activeIndex, query, status, libraryEmpty, placement, onHover, onPick,
}: SlashCommandMenuProps) {
  const choosable = items.filter((i) => !i.shadowed).length;
  let emptyLine: string | null = null;
  if (items.length === 0) {
    if (status === 'loading') emptyLine = 'Loading your prompts…';
    else if (status === 'error') emptyLine = 'Could not load your saved prompts.';
    else if (libraryEmpty) emptyLine = 'No saved prompts yet.';
    else emptyLine = `No saved prompt matches /${query}.`;
  }

  return (
    <div
      data-slash-menu
      className={cn(
        'absolute inset-x-0 z-30 overflow-hidden rounded-2xl border border-line bg-raised shadow-(--shadow-f)',
        placement === 'above' ? 'bottom-full mb-2' : 'top-full mt-2',
      )}
      // Keep focus (and the caret) in the composer when the menu is clicked.
      onMouseDown={(e) => e.preventDefault()}
    >
      <div className="flex items-center justify-between gap-2 px-4 pt-2.5 pb-1 text-[11.5px] text-ink-3">
        <span className="font-medium">Saved prompts</span>
        <span aria-hidden="true" className="hidden sm:inline">↑↓ choose · Enter insert · Esc close</span>
      </div>
      {/* Screen-reader summary of the open picker (the rows themselves are announced via aria-activedescendant). */}
      <p className="sr-only" aria-live="polite">
        {emptyLine ?? `${choosable} saved prompt${choosable === 1 ? '' : 's'}. Up and down arrows to choose, Enter to insert, Escape to close.`}
      </p>
      {emptyLine ? (
        <p data-slash-empty className="px-4 pb-3 pt-1 text-[13px] text-ink-2">{emptyLine}</p>
      ) : (
        <ul id={listId} role="listbox" aria-label="Saved prompts" className="max-h-64 overflow-y-auto px-1.5 pb-1.5">
          {items.map((item, index) => {
            const active = index === activeIndex;
            return (
              <li
                key={item.key}
                id={slashOptionId(listId, index)}
                role="option"
                aria-selected={active}
                aria-disabled={item.shadowed || undefined}
                data-slash-option={item.command}
                data-active={active || undefined}
                onMouseMove={() => { if (!item.shadowed && !active) onHover(index); }}
                onClick={() => { if (!item.shadowed) onPick(index); }}
                className={cn(
                  'flex cursor-pointer flex-col gap-0.5 rounded-xl px-2.5 py-2',
                  active && 'bg-hover',
                  item.shadowed && 'cursor-default opacity-60',
                )}
              >
                <span className="flex min-w-0 items-baseline gap-2">
                  <span className="shrink-0 font-mono text-[13px] font-medium text-ink">/{item.command}</span>
                  <span className="min-w-0 truncate text-[13px] text-ink-2">{item.name}</span>
                  {item.source === 'builtin' && (
                    <span className="ml-auto shrink-0 rounded-full border border-line px-1.5 text-[10.5px] text-ink-3">Built-in</span>
                  )}
                  {item.source === 'mcp' && (
                    <span className="ml-auto shrink-0 rounded-full border border-line px-1.5 text-[10.5px] text-ink-3">{item.mcpServerName ? `MCP · ${item.mcpServerName}` : 'MCP'}</span>
                  )}
                </span>
                {item.shadowed ? (
                  <span data-slash-shadowed className="text-[12px] text-ink-3">
                    Hidden — the built-in /{item.command} uses this name. Rename it in Account → Prompts.
                  </span>
                ) : (
                  <span className="truncate text-[12px] text-ink-3">{preview(item.body)}</span>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <div className="border-t border-line px-4 py-2 text-[12px]">
        <Link href="/account?tab=prompts" className="text-ink-2 underline decoration-line-2 underline-offset-[3px] hover:text-ink">
          {libraryEmpty && status === 'ready' ? 'Create prompts in Account → Prompts' : 'Manage prompts'}
        </Link>
      </div>
    </div>
  );
}
