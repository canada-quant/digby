'use client';

/**
 * HandsFreeToggle (CHAT-7) — the hands-free voice switch beside the composer
 * mic. A real toggle button (aria-pressed, a constant accessible name, a
 * tooltip naming what it does and how to stop it); while on, a visible state
 * chip (Listening / Hearing you / Thinking / Speaking) and an aria-live
 * status region announce every change. Never `disabled` (a disabled button
 * swallows its tooltip on Chromium — the GhostComposerToggle doctrine).
 */

import { AudioLines } from 'lucide-react';
import { cn } from '@/lib/utils';
import { COMPOSER_TOOL_BTN } from './ChatComposer';
import type { HandsFreeApi } from './use-hands-free';

export const HANDS_FREE_LABEL = 'Hands-free voice';
export const HANDS_FREE_TOOLTIP_OFF = 'Hands-free voice — talk without pressing the mic; Digby reads replies aloud';
export const HANDS_FREE_TOOLTIP_ON = 'Hands-free is on — press (or Esc) to turn it off and release the microphone';

export default function HandsFreeToggle({ handsFree }: { handsFree: HandsFreeApi }) {
  if (!handsFree.supported) return null;
  const on = handsFree.active;
  const hearing = handsFree.phase === 'hearing';
  return (
    <>
      {on && (
        <span
          data-hands-free-status={handsFree.phase}
          // The live region below announces it; this is the sighted twin.
          aria-hidden
          className="inline-flex min-w-0 max-w-[8.5rem] items-center gap-1.5 truncate whitespace-nowrap rounded-full bg-hover px-2.5 py-1 text-[12px] leading-none text-ink-2 select-none"
        >
          <span className={cn('size-1.5 shrink-0 rounded-full', hearing ? 'bg-destructive animate-pulse' : handsFree.phase === 'speaking' ? 'bg-ink-2' : 'bg-ink-3')} />
          {handsFree.label}
        </span>
      )}
      <button
        type="button"
        onClick={handsFree.toggle}
        aria-pressed={on}
        aria-label={HANDS_FREE_LABEL}
        title={on ? HANDS_FREE_TOOLTIP_ON : HANDS_FREE_TOOLTIP_OFF}
        data-hands-free-toggle
        data-hands-free-phase={handsFree.phase}
        className={cn(
          COMPOSER_TOOL_BTN,
          on && 'text-ink bg-hover ring-1 ring-line-2',
          hearing && 'text-destructive bg-destructive/10 dark:bg-destructive/15',
        )}
      >
        <AudioLines className={cn('size-[17px]', hearing && 'animate-pulse')} strokeWidth={1.75} />
      </button>
      <span role="status" aria-live="polite" aria-atomic="true" className="sr-only" data-hands-free-live>
        {handsFree.announcement}
      </span>
    </>
  );
}
