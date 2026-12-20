'use client';

/**
 * One agent as a card (SUP-2): avatar, name, status pill, the one-line
 * description, and what is live right now — its schedule, a run in progress,
 * anything waiting on you. The whole card opens the agent; the quick actions
 * (hand off, pause / resume) sit at the bottom.
 */

import Link from 'next/link';
import { CalendarClock, Inbox, Loader2, Pause, Play, Send } from 'lucide-react';
import { cn } from '@/lib/utils';
import { agentCan, type NamedAgentSummary } from '@/lib/api/named-agents';
import { relativeFrom } from '@/lib/named-agents';
import { AgentAvatar, BTN_GHOST, ICON_BTN, StatusPill } from './AgentBits';

export interface AgentCardProps {
  agent: NamedAgentSummary;
  busy?: 'pause' | 'resume' | null;
  onHandoff: (a: NamedAgentSummary) => void;
  onPause: (a: NamedAgentSummary) => void;
  onResume: (a: NamedAgentSummary) => void;
  /** SUP-6: a team agent's role badge (the viewer's role, or "published to"). */
  badge?: React.ReactNode;
}

export function AgentCard({ agent: a, busy, onHandoff, onPause, onResume, badge }: AgentCardProps) {
  const titleId = `agent-${a.id}-name`;
  const active = a.status === 'active';
  // SUP-6: on a team agent, only the controls the viewer's role allows (the server refuses the rest anyway).
  const canHandoff = agentCan(a, 'handoff');
  const canLifecycle = agentCan(a, 'lifecycle');
  return (
    <li
      data-agent-card={a.id}
      aria-labelledby={titleId}
      className="group relative flex flex-col gap-3 rounded-xl border border-line bg-raised p-4 transition-colors duration-150 hover:border-line-2 focus-within:border-line-2"
    >
      <div className="flex items-start gap-3">
        <AgentAvatar emoji={a.emoji} name={a.name} color={a.color} />
        <div className="min-w-0 flex-1">
          <h3 id={titleId} className="truncate text-[14px] font-semibold text-ink" title={a.name}>
            {/* The stretched link makes the whole card open the agent; the buttons below sit above it. */}
            <Link href={`/agents/${encodeURIComponent(a.id)}`} className="outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:underline">
              {a.name}
            </Link>
          </h3>
          <p className="mt-1 flex flex-wrap items-center gap-1.5">
            <StatusPill status={a.status} running={a.running} note={a.statusNote} />
            {badge}
          </p>
        </div>
      </div>
      <p className={cn('line-clamp-2 min-h-[2.9em] break-words text-[12.5px] leading-[1.45]', a.description ? 'text-ink-2' : 'italic text-ink-3')}>
        {a.description || 'No description yet.'}
      </p>
      <ul className="space-y-1 text-[11.5px] text-ink-3" aria-label={`What ${a.name} has going on`}>
        <li className="flex items-center gap-1.5">
          <CalendarClock className="size-3.5 flex-shrink-0" aria-hidden="true" />
          {a.scheduleCount === 0
            ? 'No schedule — works when you hand it something'
            : `${a.scheduleCount} schedule${a.scheduleCount === 1 ? '' : 's'}${a.nextRunAt && active ? ` · next ${relativeFrom(a.nextRunAt)}` : active ? '' : ' · skipped while paused'}`}
        </li>
        {a.waitingCount > 0 && (
          <li className="flex items-center gap-1.5 font-medium text-warn-ink" data-agent-waiting>
            <Inbox className="size-3.5 flex-shrink-0" aria-hidden="true" />
            {a.waitingCount} waiting for you
          </li>
        )}
      </ul>
      <div className="relative z-10 mt-auto flex items-center gap-1.5 pt-1">
        {canHandoff && (
          <button type="button" onClick={() => onHandoff(a)} disabled={!active} className={BTN_GHOST} aria-label={`Hand off a task to ${a.name}`} title={active ? 'Hand off a task' : 'Resume the agent to hand off work'}>
            <Send className="size-3.5" aria-hidden="true" /> Hand off
          </button>
        )}
        <span className="flex-1" />
        {!canLifecycle ? null : active ? (
          <button type="button" onClick={() => onPause(a)} disabled={busy === 'pause'} className={ICON_BTN} aria-label={`Pause ${a.name}`} title="Pause">
            {busy === 'pause' ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Pause className="size-3.5" aria-hidden="true" />}
          </button>
        ) : (
          <button type="button" onClick={() => onResume(a)} disabled={busy === 'resume'} className={ICON_BTN} aria-label={`Resume ${a.name}`} title="Resume">
            {busy === 'resume' ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Play className="size-3.5" aria-hidden="true" />}
          </button>
        )}
      </div>
    </li>
  );
}

/** A loading placeholder in the card's shape. */
export function AgentCardSkeleton() {
  return (
    <li aria-hidden="true" className="flex flex-col gap-3 rounded-xl border border-line bg-raised p-4">
      <div className="flex items-center gap-3">
        <span className="size-10 animate-pulse rounded-xl bg-hover" />
        <span className="flex flex-col gap-1.5">
          <span className="h-3.5 w-32 animate-pulse rounded bg-hover" />
          <span className="h-3 w-14 animate-pulse rounded-full bg-hover" />
        </span>
      </div>
      <span className="h-3 w-full animate-pulse rounded bg-hover" />
      <span className="h-3 w-2/3 animate-pulse rounded bg-hover" />
      <span className="mt-2 h-7 w-24 animate-pulse rounded-md bg-hover" />
    </li>
  );
}
