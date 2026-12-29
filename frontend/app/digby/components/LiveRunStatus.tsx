'use client';

/**
 * The live bubble's status row — "Digby is working" hat + the ONE status
 * sentence + the run clock. A leaf so the resumed-run state renders under
 * react-dom/server (resumed-run-composer.test.tsx): a polled guest resume
 * shows the calm GUEST_RESUME_STATUS line with NO clock (`since` null —
 * nothing is attached in that tab), an attached stream shows the clock.
 */

import { useEffect, useState } from 'react';
import { Check, ChevronDown, ChevronRight } from 'lucide-react';
import { DigbyLoader } from '@/components/ui/custom/DigbyLoader';
import { useBranding } from '@/app/branding/BrandingProvider';
import { fmtElapsed } from './code-transcript';
import { isReconnectStatus } from '../stream-reconnect-status';

/** The reconnect diagnosis line: rendered ONLY under a reconnect status, never under a normal working status. */
export function ReconnectHint({ status, hint }: { status?: string; hint?: string }) {
  if (!hint || !isReconnectStatus(status)) return null;
  return <div className="mt-1 max-w-[60ch] text-[12px] leading-snug text-ink-3" data-reconnect-hint>{hint}</div>;
}

/** Isolated 1s clock — ticking the elapsed label must not re-render the whole
 *  session view (transcript + panel) every second (flicker review 2026-07-18). */
export function ElapsedTimer({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [since]);
  return <>{fmtElapsed(now - since)}</>;
}

export function LiveRunStatus({ stopping, status, since }: {
  stopping?: boolean;
  /** The harness's status line (or the resume line); "Working" when absent. */
  status?: string;
  /** Run start (ms) — the clock renders only when set. */
  since?: number | null;
}) {
  const branding = useBranding();
  return (
    <div className="mt-1.5 flex h-6 items-center gap-2 text-xs leading-none text-muted-foreground min-w-0 select-none [contain:layout_style]">
      <DigbyLoader size={22} label={stopping ? 'Stopping' : `${branding.name} is working`} />
      {/* Two spans (audit 2026-09-15): the sentence truncates, the clock never
          does — one truncating span used to swallow the timer on narrow
          viewports. */}
      <span className="truncate min-w-0 leading-5">{stopping ? 'Stopping…' : (status || `${branding.name} is on it`)}{since || status ? '' : '…'}</span>
      {since && <span className="inline-block min-w-[3.2ch] shrink-0 leading-5 tabular-nums">· <ElapsedTimer since={since} /></span>}
    </div>
  );
}

// ── Digby Frontier thinking + streaming states (2026-10-06) ────────────────

/** Max steps the Thinking list keeps (oldest drop first). */
export const THINKING_STEPS_MAX = 12;

/** The harness's elapsed-time pulse ("Still digging — 1:32 so far…",
 *  backend chat-agent/status-voice.ts) — the run clock already says that, so
 *  a pulse is never a step and never the shown status line (owner 2026-10-07:
 *  "looking at the streaming status there seems to be a lot going on"). */
export function isHeartbeatStatus(msg: string | undefined | null): boolean {
  return !!msg && /^Still\b.*—\s*\d+:\d{2}\s+so far/i.test(msg.trim());
}

/** Bare "Thinking…" / "Thinking..." / "Digby is thinking it through…" lines
 *  duplicate the ThinkingBlock header itself — suppress them as a standalone
 *  subtitle/step so the UI never reads "Thinking 3s" with "Thinking..." right
 *  underneath it. Pure. */
export function isRedundantThinkingLabel(msg: string | undefined | null): boolean {
  return !!msg && /^(?:digby\s+is\s+)?thinking(?:\s+it\s+through)?[.…]*$/i.test(msg.trim());
}

/** Pre-prose status lines that should not linger underneath an already-streaming
 *  answer in StreamingDot once prose tokens are visibly arriving. Active
 *  parallel checks, reconnects, and stopping notices still render. Pure. */
const STALE_PRE_PROSE_STATUS_RE = /^(?:analyzing\s+your\s+request|reviewing\s+(?:files|results)|thinking|working|digby\s+is\s+(?:thinking|getting\s+oriented|working\s+on\s+it))[.…]*$/i;

export function streamingStatusLabel(status: string | undefined | null, stopping?: boolean): string | null {
  if (stopping) return 'Stopping…';
  const t = (status || '').trim();
  if (!t || isHeartbeatStatus(t)) return null;
  if (STALE_PRE_PROSE_STATUS_RE.test(t)) return null;
  return t;
}

/** Append a progress line to the step list: distinct lines only (a repeat of
 *  an earlier line is not a new step), heartbeat pulses and bare redundant
 *  "Thinking…" echoes skipped, capped. Pure. */
export function appendThinkingStep(steps: string[] | undefined, msg: string): string[] {
  const t = (msg || '').trim();
  const list = steps ?? [];
  if (!t || list.includes(t) || isHeartbeatStatus(t) || isRedundantThinkingLabel(t)) return list;
  const next = [...list, t];
  return next.length > THINKING_STEPS_MAX ? next.slice(next.length - THINKING_STEPS_MAX) : next;
}

/** True once the live turn has visible prose (the first token arrived). */
export function liveHasText(parts: Array<{ type: string; text?: string }>): boolean {
  return parts.some(p => p.type === 'text' && !!p.text?.trim());
}

/**
 * Before the first token — ONE calm block (owner 2026-10-07, "there seems to
 * be a lot going on"): the spinning hat + "Thinking" (shimmer) + the run clock,
 * and under it ONE line — the current step. Every earlier step sits behind a
 * quiet "N steps" toggle (collapsed by default); heartbeat pulses never show
 * (the clock covers them). The live tool run is not repeated above it (plain
 * chats pass quietLiveTail to AssistantParts) — the settled row keeps the full
 * "Tool activity" fold.
 */
export function ThinkingBlock({ steps, status, stopping, since }: {
  steps?: string[];
  status?: string;
  stopping?: boolean;
  since?: number | null;
}) {
  const [open, setOpen] = useState(false);
  const list = (steps && steps.length ? steps : (status ? [status] : []))
    .filter(t => !isHeartbeatStatus(t) && !isRedundantThinkingLabel(t));
  const current = list[list.length - 1];
  const earlier = list.length - 1;
  return (
    <div className="mt-1 font-sans [contain:layout_style]" data-thinking role="status" aria-live="polite">
      <div className="flex h-7 items-center gap-2 min-w-0 select-none">
        {/* The owner's ANIMATED propeller hat (DigbyLoader → /digbyspin.gif):
            owner 2026-10-06, "the animated propeller spinning loader was way
            better" — never the static png. */}
        <DigbyLoader size={24} label={stopping ? 'Stopping' : 'Digby is thinking'} />
        <span className="dg-shimmer shrink-0 text-[14px] font-medium leading-5">{stopping ? 'Stopping' : 'Thinking'}</span>
        {since ? (
          <span className="inline-block min-w-[3.2ch] shrink-0 text-[12px] leading-5 text-ink-3 tabular-nums">
            <ElapsedTimer since={since} />
          </span>
        ) : null}
        {earlier > 0 && (
          <button
            type="button"
            onClick={() => setOpen(o => !o)}
            aria-expanded={open}
            data-thinking-toggle
            className="inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 text-[12px] leading-none text-ink-3 tabular-nums hover:bg-hover hover:text-ink-2 transition-colors"
          >
            {open ? <ChevronDown className="size-3 shrink-0" aria-hidden /> : <ChevronRight className="size-3 shrink-0" aria-hidden />}
            <span>{list.length} steps</span>
          </button>
        )}
      </div>
      {open && earlier > 0 ? (
        <div className="mt-1.5 ml-[11px] flex flex-col gap-1 border-l border-line pl-5" data-thinking-steps>
          {list.map((t, i) => {
            const done = i < list.length - 1;
            return (
              <div key={t} className="flex h-5 items-center gap-2 text-[13px] leading-5 text-ink-3">
                {done
                  ? <Check className="size-[13px] shrink-0" aria-hidden />
                  : <span className="flex w-[13px] shrink-0 justify-center" aria-hidden><span className="dg-pulse size-1.5 rounded-full bg-ink-2" /></span>}
                <span className="min-w-0 truncate">{t}</span>
              </div>
            );
          })}
        </div>
      ) : current ? (
        <div className="mt-1 ml-[32px] h-5 min-w-0 truncate text-[13px] leading-5 text-ink-2" data-thinking-current>{current}</div>
      ) : (
        <div className="mt-1 ml-[32px] h-5" aria-hidden="true" />
      )}
    </div>
  );
}

/** While words stream: the spinning propeller hat keeps turning after the text
 *  (owner 2026-10-06 — the animated loader, not a pulsing dot), plus only
 *  meaningful live status (stopping, reconnect, parallel checker) — stale
 *  pre-prose tool labels never linger under already-streaming prose. */
export function StreamingDot({ status, stopping }: { status?: string; stopping?: boolean }) {
  const branding = useBranding();
  const label = streamingStatusLabel(status, stopping);
  return (
    <div className="mt-1.5 flex h-6 items-center gap-2 font-sans select-none [contain:layout_style]" role="status" aria-live="polite">
      <DigbyLoader size={20} label={stopping ? 'Stopping' : `${branding.name} is writing`} />
      {label && <span className="min-w-0 truncate text-[12.5px] leading-5 text-ink-3">{label}</span>}
    </div>
  );
}
