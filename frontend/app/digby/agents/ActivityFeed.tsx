'use client';

/**
 * ONE activity view across your agents (SUP-2): tasks handed off and runs
 * started, what they produced, actions taken, approvals and questions waiting
 * on you (deep-linked into the inbox's existing cards), errors, and the
 * agent's own lifecycle. Filterable per agent; paged with "Show more". Built
 * by the server from records Digby already keeps — nothing extra is logged.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
  AlertTriangle, ArrowRightLeft, CheckCircle2, CircleHelp, CircleStop, Hash, Inbox, Loader2, MessageSquareText, Play, Radar, RefreshCw,
  Send, Settings2, ShieldQuestion, Sparkles, Wrench,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { LoadErrorState } from '@/components/ui/load-error-state';
import { namedAgentsApi, type ActivityAgentRef, type ActivityItem, type ActivityPage } from '@/lib/api/named-agents';
import { APPROVALS_HREF, activityDayLabel, activityNeedsYou, chatHref, relativeFrom } from '@/lib/named-agents';
import { AgentAvatar, BTN_GHOST, EmptyState, ICON_BTN } from './AgentBits';

const PAGE = 30;

const KIND_ICON: Record<ActivityItem['kind'], React.ElementType> = {
  handoff: Send,
  run_started: Play,
  output: Sparkles,
  stopped: CircleStop,
  action: Wrench,
  approval: ShieldQuestion,
  question: CircleHelp,
  lifecycle: Settings2,
  // SUP-3: in a Slack / Teams channel; handed to another agent.
  channel: Hash,
  coordination: ArrowRightLeft,
  // SUP-5: a proactive pass found something.
  proactive: Radar,
};

const STATUS_BADGE: Partial<Record<NonNullable<ActivityItem['status']>, { label: string; className: string }>> = {
  waiting: { label: 'Waiting for you', className: 'border-warn/40 bg-warn/10 text-warn-ink' },
  error: { label: 'No reply recorded', className: 'border-destructive/40 bg-destructive/10 text-destructive' },
  failed: { label: 'Failed', className: 'border-destructive/40 bg-destructive/10 text-destructive' },
  approved: { label: 'Approved', className: 'border-success-border bg-success-soft text-success-strong' },
  declined: { label: 'Declined', className: 'border-line text-ink-3' },
  expired: { label: 'Expired', className: 'border-line text-ink-3' },
  answered: { label: 'Answered', className: 'border-success-border bg-success-soft text-success-strong' },
  dismissed: { label: 'Dismissed', className: 'border-line text-ink-3' },
};

function ActivityRow({ item, showAgent }: { item: ActivityItem; showAgent: boolean }) {
  const Icon = item.status === 'error' || item.status === 'failed' ? AlertTriangle : item.kind === 'output' && item.status === 'ok' ? CheckCircle2 : KIND_ICON[item.kind] ?? MessageSquareText;
  const badge = item.status ? STATUS_BADGE[item.status] : undefined;
  const needsYou = activityNeedsYou(item);
  // SUP-3: a channel reply held for review waits in the inbox too.
  const waitingApproval = (item.kind === 'approval' || item.kind === 'question' || item.kind === 'channel') && item.status === 'waiting';
  return (
    <li data-activity-row={item.kind} data-activity-id={item.id} className={cn('flex gap-3 rounded-lg px-2 py-2.5', needsYou && 'bg-warn/5')}>
      <span
        className={cn(
          'mt-0.5 flex size-7 flex-shrink-0 items-center justify-center rounded-full border',
          item.status === 'error' || item.status === 'failed' ? 'border-destructive/40 text-destructive' : waitingApproval ? 'border-warn/40 text-warn-ink' : 'border-line text-ink-3',
        )}
        aria-hidden="true"
      >
        <Icon className="size-3.5" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {showAgent && (
            <Link href={`/agents/${encodeURIComponent(item.agent.id)}`} className="inline-flex min-w-0 items-center gap-1.5 text-[12px] font-medium text-ink hover:underline">
              <AgentAvatar emoji={item.agent.emoji} name={item.agent.name} color={item.agent.color} size="xs" />
              <span className="truncate">{item.agent.name}</span>
            </Link>
          )}
          <span className="text-[12.5px] font-medium text-ink" data-activity-title>{item.title}</span>
          {badge && <span className={cn('rounded-full border px-1.5 py-px text-[10.5px] font-medium', badge.className)}>{badge.label}</span>}
          <time dateTime={item.at} title={new Date(item.at).toLocaleString()} className="ml-auto text-[11px] tabular-nums text-ink-3">{relativeFrom(item.at)}</time>
        </div>
        {item.detail && <p className="mt-0.5 line-clamp-3 whitespace-pre-wrap break-words text-[12px] leading-[1.45] text-ink-2">{item.detail}</p>}
        {(item.chatId || waitingApproval) && (
          <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[11.5px]">
            {waitingApproval && (
              <Link href={APPROVALS_HREF} className="inline-flex items-center gap-1 font-medium text-warn-ink hover:underline" data-approval-link>
                <Inbox className="size-3" aria-hidden="true" /> {item.kind === 'question' ? 'Answer in inbox' : 'Review in inbox'}
              </Link>
            )}
            {item.chatId && (
              <Link href={chatHref(item.chatId)} className="inline-flex items-center gap-1 text-ink-3 hover:text-ink hover:underline" data-chat-link>
                <MessageSquareText className="size-3" aria-hidden="true" /> Open conversation
              </Link>
            )}
          </div>
        )}
      </div>
    </li>
  );
}

function FeedSkeleton() {
  return (
    <ul aria-busy="true" aria-label="Loading activity" className="space-y-1">
      {Array.from({ length: 5 }, (_, i) => (
        <li key={i} aria-hidden="true" className="flex gap-3 px-2 py-2.5">
          <span className="size-7 animate-pulse rounded-full bg-hover" />
          <span className="flex flex-1 flex-col gap-1.5">
            <span className="h-3 w-40 animate-pulse rounded bg-hover" />
            <span className="h-3 w-3/4 animate-pulse rounded bg-hover" />
          </span>
        </li>
      ))}
    </ul>
  );
}

export interface ActivityFeedProps {
  /** One agent's feed (the detail page); absent = every agent, with a filter. */
  agentId?: string;
  /** A message for the empty state (the detail page names the agent). */
  emptyBody?: string;
}

export function ActivityFeed({ agentId, emptyBody }: ActivityFeedProps) {
  const [page, setPage] = useState<ActivityPage | null>(null);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState(false);
  const [filter, setFilter] = useState<string>('');
  const [knownAgents, setKnownAgents] = useState<ActivityAgentRef[]>([]);
  const req = useRef(0);
  const scopeId = agentId ?? (filter || undefined);

  const load = useCallback(async () => {
    const n = ++req.current;
    setLoading(true);
    setError(false);
    setMoreError(false);
    try {
      const p = await namedAgentsApi.activity({ agentId: scopeId, limit: PAGE });
      if (n !== req.current) return;
      setPage(p);
      if (!agentId && !filter) setKnownAgents(p.agents);
    } catch {
      if (n === req.current) setError(true);
    } finally {
      if (n === req.current) setLoading(false);
    }
  }, [scopeId, agentId, filter]);

  useEffect(() => { void load(); }, [load]);

  const more = async () => {
    if (!page?.nextCursor) return;
    const n = req.current;
    setLoadingMore(true);
    setMoreError(false);
    try {
      const next = await namedAgentsApi.activity({ agentId: scopeId, before: page.nextCursor, limit: PAGE });
      if (n !== req.current) return;
      setPage((p) => (p ? { ...next, items: [...p.items, ...next.items] } : next));
    } catch {
      setMoreError(true);
    } finally {
      setLoadingMore(false);
    }
  };

  // Day headers: group the (already newest-first) rows by calendar day.
  const groups = useMemo(() => {
    const out: Array<{ day: string; items: ActivityItem[] }> = [];
    for (const item of page?.items ?? []) {
      const day = activityDayLabel(item.at);
      const last = out[out.length - 1];
      if (last && last.day === day) last.items.push(item);
      else out.push({ day, items: [item] });
    }
    return out;
  }, [page]);
  const waiting = (page?.items ?? []).filter((i) => (i.kind === 'approval' || i.kind === 'question') && i.status === 'waiting').length;

  return (
    <section aria-label={agentId ? 'This agent’s activity' : 'Activity across your agents'} data-activity-feed={agentId ?? 'all'}>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        {!agentId && (
          <>
            <label htmlFor="activity-agent-filter" className="sr-only">Show activity for</label>
            <select
              id="activity-agent-filter"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              className="rounded-md border border-line bg-background px-2.5 py-1.5 text-xs text-ink outline-none focus:border-brand-ring"
            >
              <option value="">All agents</option>
              {knownAgents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </>
        )}
        {waiting > 0 && (
          <Link href={APPROVALS_HREF} className="inline-flex items-center gap-1 rounded-full border border-warn/40 bg-warn/10 px-2 py-0.5 text-[11px] font-medium text-warn-ink hover:underline" data-waiting-summary>
            <Inbox className="size-3" aria-hidden="true" /> {waiting} waiting for you
          </Link>
        )}
        <span className="flex-1" />
        <button type="button" onClick={() => void load()} disabled={loading} className={ICON_BTN} aria-label="Refresh activity" title="Refresh">
          <RefreshCw className={cn('size-3.5', loading && page && 'animate-spin')} aria-hidden="true" />
        </button>
      </div>

      {error && !page ? (
        <LoadErrorState message="Couldn't load the activity." onRetry={() => void load()} retrying={loading} />
      ) : loading && !page ? (
        <FeedSkeleton />
      ) : !page || page.items.length === 0 ? (
        <EmptyState
          icon={Sparkles}
          title="Nothing yet"
          body={emptyBody ?? (filter ? 'This agent has no activity yet.' : 'When your agents start work — a task you hand off or a scheduled run — it shows up here, with anything that needs you.')}
        />
      ) : (
        <>
          <div className="space-y-4">
            {groups.map((g) => (
              <div key={g.day}>
                <h3 className="mb-1 px-2 text-[11px] font-medium uppercase tracking-[0.06em] text-ink-3">{g.day}</h3>
                <ul className="divide-y divide-line/60">
                  {g.items.map((item) => <ActivityRow key={item.id} item={item} showAgent={!agentId} />)}
                </ul>
              </div>
            ))}
          </div>
          {page.nextCursor && (
            <div className="mt-4 flex justify-center">
              <button type="button" onClick={() => void more()} disabled={loadingMore} className={BTN_GHOST} data-activity-more>
                {loadingMore && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />} Show more
              </button>
            </div>
          )}
          {moreError && <p role="alert" className="mt-3 text-center text-[12px] text-destructive">Couldn&apos;t load more. Try again.</p>}
        </>
      )}
    </section>
  );
}
