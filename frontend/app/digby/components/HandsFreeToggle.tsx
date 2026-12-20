'use client';

/**
 * HandsFreeToggle (CHAT-7) — the hands-free voice switch beside the composer
 * mic (an open chat's, and the home composer's via HomeHandsFreeToggle below).
 * A real toggle button (aria-pressed, a constant accessible name, a
 * tooltip naming what it does and how to stop it); while on, a visible state
 * chip (Listening / Hearing you / Thinking / Speaking) and an aria-live
 * status region announce every change. Never `disabled` (a disabled button
 * swallows its tooltip on Chromium — the GhostComposerToggle doctrine).
 */

import { useEffect, useImperativeHandle, useRef, type Ref } from 'react';
import { AudioLines } from 'lucide-react';
import { cn } from '@/lib/utils';
import { COMPOSER_TOOL_BTN } from './ChatComposer';
import { useHandsFree, type HandsFreeApi } from './use-hands-free';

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

/** What the page holds to carry a home session into the chat it creates. */
export interface HomeHandsFreeHandle {
  /** See HandsFreeApi.handOff. False when hands-free is off on home. */
  handOff: (chatId: string, transcripts?: readonly string[]) => boolean;
}

/**
 * The HOME composer's hands-free switch (owner 2026-11-19: "hands free should
 * work from home screen"). It owns the session while home is shown — inside
 * the composer, so the page itself never re-renders per voice event. A
 * finished utterance goes to `onTranscript` (the page's normal first-send
 * path); when that send creates the chat, the page calls handOff(newChatId)
 * and the chat view adopts the running session. Unmounting without a handoff
 * (opening another chat, signing out) stops it and releases the mic.
 */
export function HomeHandsFreeToggle({ available, onTranscript, onActivate, onActiveChange, handoffRef }: {
  /** Signed in, and the home composer is not armed to start a ghost chat. */
  available: boolean;
  onTranscript: (text: string) => void;
  onActivate?: () => void;
  /** On / off changes (the page's push-to-talk mic waits while it is on). */
  onActiveChange?: (active: boolean) => void;
  handoffRef: Ref<HomeHandsFreeHandle>;
}) {
  const handsFree = useHandsFree({ available, replyRunning: false, latestReply: null, onTranscript, onActivate });
  const { handOff, active } = handsFree;
  useImperativeHandle(handoffRef, () => ({ handOff }), [handOff]);
  const onActiveChangeRef = useRef(onActiveChange);
  useEffect(() => { onActiveChangeRef.current = onActiveChange; });
  useEffect(() => { onActiveChangeRef.current?.(active); }, [active]);
  useEffect(() => () => onActiveChangeRef.current?.(false), []);
  return <HandsFreeToggle handsFree={handsFree} />;
}
