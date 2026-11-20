'use client';

/**
 * Agents (SUP-2) — small shared pieces: the avatar disc (emoji on the agent's
 * colour), the status pill, the empty state and the button classes (the
 * assistants screens' own, so the two areas read as one product).
 */

import { cn } from '@/lib/utils';
import type { NamedAgentColor, NamedAgentStatus } from '@/lib/api/named-agents';
import { AGENT_COLOR_CLASSES, STATUS_PILL } from '@/lib/named-agents';
export { BTN_GHOST, BTN_PRIMARY, ICON_BTN } from '../assistants/AssistantCard';

export const BTN_DANGER =
  'inline-flex items-center justify-center gap-1.5 rounded-md border border-destructive/40 px-3 py-1.5 text-xs text-destructive hover:bg-destructive/10 disabled:opacity-40 ' +
  '[@media(pointer:coarse)]:min-h-11';

export const INPUT =
  'w-full rounded-md border border-line bg-transparent px-2.5 py-1.5 text-sm text-ink outline-none placeholder:text-ink-3 focus:border-brand-ring ' +
  'aria-[invalid=true]:border-destructive';

/** The avatar disc: the agent's emoji (or initial) on its colour. */
export function AgentAvatar({ emoji, name, color, size = 'md' }: { emoji: string | null; name: string; color: NamedAgentColor | null; size?: 'xs' | 'sm' | 'md' | 'lg' }) {
  const c = color ? AGENT_COLOR_CLASSES[color] : null;
  const initial = (name.trim()[0] || 'A').toUpperCase();
  return (
    <span
      aria-hidden="true"
      data-agent-color={color ?? 'none'}
      className={cn(
        'flex flex-shrink-0 items-center justify-center rounded-xl border select-none',
        c ? cn(c.soft, c.border, c.text) : 'border-line bg-brand-soft text-brand-text',
        size === 'xs' && 'size-5 rounded-md text-[11px]',
        size === 'sm' && 'size-7 text-[15px]',
        size === 'md' && 'size-10 text-[20px]',
        size === 'lg' && 'size-14 text-[28px]',
      )}
    >
      {emoji || <span className="text-[0.7em] font-semibold">{initial}</span>}
    </span>
  );
}

/** Active / Paused / Stopped — with what it means on hover, and a pulse while a run is in progress. */
export function StatusPill({ status, running, note }: { status: NamedAgentStatus; running?: boolean; note?: string }) {
  const pill = STATUS_PILL[status];
  return (
    <span
      data-status-pill={status}
      title={note}
      className={cn('inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10.5px] font-medium', pill.className)}
    >
      <span className={cn('size-1.5 rounded-full bg-current', running && status === 'active' && 'animate-pulse')} aria-hidden="true" />
      {running && status === 'active' ? 'Working' : pill.label}
    </span>
  );
}

export function EmptyState({ icon: Icon, title, body, action }: { icon: React.ElementType; title: string; body: string; action?: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-line px-6 py-14 text-center" data-agents-empty>
      <span className="flex size-11 items-center justify-center rounded-full bg-brand-soft text-brand-text">
        <Icon className="size-5" aria-hidden="true" />
      </span>
      <p className="text-[14px] font-semibold text-ink">{title}</p>
      <p className="max-w-sm text-[12.5px] text-ink-3">{body}</p>
      {action}
    </div>
  );
}
