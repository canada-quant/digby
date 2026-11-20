'use client';

/**
 * One agent (SUP-2): who it is and its status, the controls (hand off, pause /
 * resume, stop, edit, delete, open its conversation) and six tabs — its
 * activity, its schedules, its memory, its Slack / Teams channels (SUP-3),
 * its meetings (SUP-4) and its settings. Pause, Stop and Delete
 * each confirm first and say exactly what happens.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import {
  Activity, Brain, CalendarClock, CircleStop, Hash, Loader2, MessageSquareText, Pause, Pencil, Play, Send, Settings2, ShieldCheck, Trash2, Video,
} from 'lucide-react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { LoadErrorState } from '@/components/ui/load-error-state';
import { ScrollableTabBar, type ScrollableTab } from '@/components/ui/scrollable-tab-bar';
import { namedAgentErrorMessage, namedAgentsApi, type NamedAgent, type NamedAgentMeta } from '@/lib/api/named-agents';
import { chatHref, relativeFrom } from '@/lib/named-agents';
import { useT } from '@/lib/i18n/client';
import { ActivityFeed } from './ActivityFeed';
import { AgentAvatar, BTN_DANGER, BTN_GHOST, BTN_PRIMARY, StatusPill } from './AgentBits';
import { AgentChannels } from './AgentChannels';
import { AgentProactive, withProactiveTab } from './AgentProactive';
import { AgentForm } from './AgentForm';
import { AgentMeetings } from './AgentMeetings';
import { AgentMemory } from './AgentMemory';
import { AgentSchedules } from './AgentSchedules';
import { HandoffDialog } from './HandoffDialog';

export type AgentDetailTab = 'activity' | 'schedules' | 'memory' | 'channels' | 'meetings' | 'settings';

type Confirm = null | 'pause' | 'stop' | 'delete';

const CONFIRM_COPY: Record<Exclude<Confirm, null>, { title: (n: string) => string; body: (n: string) => string; action: string; danger: boolean }> = {
  pause: {
    title: (n) => `Pause ${n}?`,
    body: () => 'Its schedules are skipped and new tasks wait until you resume it. A run already in progress finishes. Nothing is deleted.',
    action: 'Pause',
    danger: false,
  },
  stop: {
    title: (n) => `Stop ${n}?`,
    body: () => 'The run in progress is cancelled now, tasks waiting in its queue are dropped, and it stays paused until you resume it. Its history and memory are kept.',
    action: 'Stop',
    danger: true,
  },
  delete: {
    title: (n) => `Delete ${n}?`,
    body: () => 'It stops now, its schedules are cancelled and it leaves your agents. Its conversation is archived (still in your history) and nothing it did is erased.',
    action: 'Delete',
    danger: true,
  },
};

const TABS: ScrollableTab<AgentDetailTab>[] = [
  { id: 'activity', label: 'Activity', icon: Activity },
  { id: 'schedules', label: 'Schedules', icon: CalendarClock },
  { id: 'memory', label: 'Memory', icon: Brain },
  { id: 'channels', label: 'Channels', icon: Hash },
  { id: 'meetings', label: 'Meetings', icon: Video }, // SUP-4
  { id: 'settings', label: 'Settings', icon: Settings2 },
];

function SettingsSummary({ agent, meta }: { agent: NamedAgent; meta: NamedAgentMeta | null }) {
  const groupLabel = new Map((meta?.toolGroups ?? []).map((g) => [g.id, g.label]));
  const catLabel = new Map((meta?.ruleCategories ?? []).map((c) => [c.id, c.label]));
  return (
    <section aria-label="Settings" className="space-y-5" data-agent-settings>
      <div>
        <h3 className="mb-1 text-[13px] font-semibold text-ink">Responsibilities</h3>
        {agent.instructions
          ? <p className="whitespace-pre-wrap break-words rounded-lg border border-line bg-bg-2 p-3 text-[12.5px] leading-relaxed text-ink-2">{agent.instructions}</p>
          : <p className="text-[12.5px] italic text-ink-3">None written yet — it follows each task as given.</p>}
      </div>
      <div>
        <h3 className="mb-1 text-[13px] font-semibold text-ink">Tools</h3>
        <p className="text-[12.5px] text-ink-2">
          {agent.toolGroups === null ? 'All tools a normal chat can use.' : agent.toolGroups.length === 0 ? 'Only the basics every chat keeps.' : agent.toolGroups.map((g) => groupLabel.get(g) ?? g).join(', ')}
        </p>
      </div>
      <div>
        <h3 className="mb-1 flex items-center gap-1.5 text-[13px] font-semibold text-ink"><ShieldCheck className="size-3.5" aria-hidden="true" /> Approval rules</h3>
        {agent.approvalRules.length === 0 ? (
          <p className="text-[12.5px] text-ink-3">None of its own — your rules in Account → Approvals apply, as in every chat.</p>
        ) : (
          <ul className="space-y-1 text-[12.5px] text-ink-2">
            {agent.approvalRules.map((r) => (
              <li key={r.id}>
                {r.scope === 'custom' ? `“${r.match}”` : catLabel.get(r.match) ?? r.match}
                {' → '}
                <span className="font-medium text-ink">{r.decision === 'handoff' ? 'Hand it to me' : 'Ask me first'}</span>
              </li>
            ))}
          </ul>
        )}
        <p className="mt-1 text-[11px] text-ink-3">On top of your own rules; they can only make it more careful.</p>
      </div>
      <div>
        <h3 className="mb-1 text-[13px] font-semibold text-ink">Memory</h3>
        <p className="text-[12.5px] text-ink-2">{agent.readsUserMemory ? 'Its own memory, plus yours (shared).' : 'Its own memory only — yours is not shared with it.'}</p>
      </div>
      {meta?.isAdmin && (
        <div data-admin-model-summary>
          <h3 className="mb-1 text-[13px] font-semibold text-ink">Model <span className="ml-1 rounded-full border border-line px-1.5 py-0.5 align-middle text-[10px] font-medium text-ink-3">Admin</span></h3>
          <p className="text-[12.5px] text-ink-2">{agent.model || 'Instance default'}</p>
        </div>
      )}
    </section>
  );
}

export function AgentDetail({ agentId }: { agentId: string }) {
  const router = useRouter();
  const [agent, setAgent] = useState<NamedAgent | null>(null);
  const [error, setError] = useState<'missing' | 'failed' | null>(null);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<AgentDetailTab | 'proactive'>('activity');
  const [meta, setMeta] = useState<NamedAgentMeta | null>(null);
  const [metaError, setMetaError] = useState(false);
  const [editing, setEditing] = useState(false);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [acting, setActing] = useState<'pause' | 'resume' | 'stop' | 'delete' | null>(null);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [feedKey, setFeedKey] = useState(0);
  // SUP-4: the Meetings tab's label comes from the i18n catalog.
  const tMeetings = useT('meetings');
  // SUP-5: the Proactive tab, before Settings (its label from the `agents` catalog).
  const tAgents = useT('agents');
  const tabs = useMemo(
    () => withProactiveTab(TABS.map((x) => (x.id === 'meetings' ? { ...x, label: tMeetings('tab') } : x)), tAgents('proactiveTab')),
    [tMeetings, tAgents],
  );

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setAgent(await namedAgentsApi.get(agentId));
    } catch (err) {
      setError((err as { response?: { status?: number } })?.response?.status === 404 ? 'missing' : 'failed');
    } finally {
      setLoading(false);
    }
  }, [agentId]);

  useEffect(() => { void load(); }, [load]);
  const loadMeta = useCallback(() => {
    setMetaError(false);
    // The settings summary degrades to raw ids without it; the edit form shows a Retry.
    namedAgentsApi.meta().then(setMeta).catch(() => setMetaError(true));
  }, []);
  useEffect(() => { loadMeta(); }, [loadMeta]);

  const run = async (action: 'pause' | 'resume' | 'stop' | 'delete') => {
    if (!agent) return;
    setActing(action);
    try {
      if (action === 'delete') {
        await namedAgentsApi.remove(agent.id);
        toast.message(`Deleted ${agent.name}. Its conversation is archived in your history.`);
        router.push('/agents');
        return;
      }
      if (action === 'stop') {
        const r = await namedAgentsApi.stop(agent.id);
        setAgent(r);
        toast.message(r.stopped.runsCancelled ? `Stopped ${agent.name} and cancelled the run in progress.` : `Stopped ${agent.name}. Nothing was running.`);
      } else {
        const r = action === 'pause' ? await namedAgentsApi.pause(agent.id) : await namedAgentsApi.resume(agent.id);
        setAgent(r);
        toast.message(action === 'pause' ? `Paused ${agent.name}.` : `${agent.name} is working again.`);
      }
      setFeedKey((k) => k + 1);
    } catch (err) {
      toast.error(namedAgentErrorMessage(err, 'That did not work. Try again.'));
    } finally {
      setActing(null);
      setConfirm(null);
    }
  };

  if (loading && !agent) {
    return (
      <div aria-busy="true" aria-label="Loading the agent" className="space-y-4">
        <div className="flex items-center gap-3">
          <span className="size-14 animate-pulse rounded-xl bg-hover" />
          <span className="flex flex-col gap-2"><span className="h-4 w-44 animate-pulse rounded bg-hover" /><span className="h-3 w-64 animate-pulse rounded bg-hover" /></span>
        </div>
        <span className="block h-8 w-full animate-pulse rounded bg-hover" />
        <span className="block h-40 w-full animate-pulse rounded-lg bg-hover" />
      </div>
    );
  }
  if (error === 'missing') {
    return (
      <div className="py-16 text-center">
        <p className="text-[14px] font-semibold text-ink">This agent isn&apos;t here</p>
        <p className="mt-1 text-[12.5px] text-ink-3">It may have been deleted.</p>
        <Link href="/agents" className={`${BTN_GHOST} mt-4`}>Back to your agents</Link>
      </div>
    );
  }
  if (error || !agent) return <LoadErrorState message="Couldn't load this agent." onRetry={() => void load()} retrying={loading} />;

  if (editing) {
    if (!meta && metaError) return <LoadErrorState message="Couldn't load the agent form." onRetry={loadMeta} />;
    if (!meta) return <div className="flex justify-center py-16 text-ink-3"><Loader2 className="size-5 animate-spin" aria-label="Loading the form" /></div>;
    return (
      <div>
        <h2 className="mb-4 text-[15px] font-semibold text-ink">Edit {agent.name}</h2>
        <AgentForm
          meta={meta}
          initial={agent}
          onCancel={() => setEditing(false)}
          onSaved={(saved) => { setAgent(saved); setEditing(false); toast.success(`Saved ${saved.name}`); }}
        />
      </div>
    );
  }

  const active = agent.status === 'active';
  const copy = confirm ? CONFIRM_COPY[confirm] : null;

  return (
    <div data-agent-detail={agent.id} data-agent-status={agent.status}>
      <header className="flex flex-col gap-4 sm:flex-row sm:items-start">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <AgentAvatar emoji={agent.emoji} name={agent.name} color={agent.color} size="lg" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="truncate text-[18px] font-semibold text-ink">{agent.name}</h2>
              <StatusPill status={agent.status} running={agent.running} note={agent.statusNote} />
            </div>
            {agent.description && <p className="mt-0.5 text-[13px] text-ink-2">{agent.description}</p>}
            <p className="mt-1 text-[11.5px] text-ink-3" data-status-note>
              {agent.statusNote}
              {agent.lastHandoffAt ? ` Last task handed off ${relativeFrom(agent.lastHandoffAt)}.` : ''}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Agent controls">
          <button type="button" onClick={() => setHandoffOpen(true)} disabled={!active} className={BTN_PRIMARY} title={active ? undefined : 'Resume the agent to hand off work'}>
            <Send className="size-3.5" aria-hidden="true" /> Hand off a task
          </button>
          {active ? (
            <button type="button" onClick={() => setConfirm('pause')} disabled={!!acting} className={BTN_GHOST}>
              <Pause className="size-3.5" aria-hidden="true" /> Pause
            </button>
          ) : (
            <button type="button" onClick={() => void run('resume')} disabled={!!acting} className={BTN_GHOST}>
              {acting === 'resume' ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Play className="size-3.5" aria-hidden="true" />} Resume
            </button>
          )}
          {agent.status !== 'stopped' && (
            <button type="button" onClick={() => setConfirm('stop')} disabled={!!acting} className={BTN_DANGER}>
              <CircleStop className="size-3.5" aria-hidden="true" /> Stop
            </button>
          )}
          <button type="button" onClick={() => setEditing(true)} disabled={!!acting} className={BTN_GHOST}>
            <Pencil className="size-3.5" aria-hidden="true" /> Edit
          </button>
          {agent.homeChatId && (
            <Link href={chatHref(agent.homeChatId)} className={BTN_GHOST}>
              <MessageSquareText className="size-3.5" aria-hidden="true" /> Conversation
            </Link>
          )}
          <button type="button" onClick={() => setConfirm('delete')} disabled={!!acting} className={BTN_DANGER} aria-label={`Delete ${agent.name}`}>
            <Trash2 className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      </header>

      <div className="mt-5 border-b border-line">
        <ScrollableTabBar ariaLabel={`${agent.name} sections`} value={tab} onChange={setTab} tabs={tabs} />
      </div>
      <div className="pt-4">
        {tab === 'activity' && <ActivityFeed key={feedKey} agentId={agent.id} emptyBody={`When ${agent.name} starts work — a task you hand it or a scheduled run — it shows up here.`} />}
        {tab === 'schedules' && <AgentSchedules agent={agent} onChange={(schedules) => setAgent((a) => (a ? { ...a, schedules, scheduleCount: schedules.filter((s) => s.enabled).length } : a))} />}
        {tab === 'memory' && <AgentMemory agent={agent} />}
        {tab === 'channels' && <AgentChannels agent={agent} />}
        {tab === 'meetings' && <AgentMeetings agent={agent} />}
        {tab === 'proactive' && <AgentProactive agent={agent} />}
        {tab === 'settings' && <SettingsSummary agent={agent} meta={meta} />}
      </div>

      <HandoffDialog
        agent={{ id: agent.id, name: agent.name }}
        open={handoffOpen}
        onOpenChange={setHandoffOpen}
        onHandedOff={(a, r) => {
          setAgent((x) => (x ? { ...x, lastHandoffAt: new Date().toISOString(), running: r.delivery === 'started' || x.running } : x));
          setFeedKey((k) => k + 1);
          toast.success(r.delivery === 'started' ? `${a.name} is on it.` : `Queued for ${a.name} — it starts when the current run finishes.`, {
            action: { label: 'Open conversation', onClick: () => router.push(chatHref(r.chatId)) },
          });
        }}
      />

      <AlertDialog open={confirm !== null} onOpenChange={(o) => { if (!o && !acting) setConfirm(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{copy?.title(agent.name)}</AlertDialogTitle>
            <AlertDialogDescription>{copy?.body(agent.name)}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={!!acting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={!!acting}
              onClick={(e) => { e.preventDefault(); if (confirm) void run(confirm); }}
              className={copy?.danger ? 'bg-destructive text-white hover:bg-destructive/90' : undefined}
              data-confirm-action={confirm ?? undefined}
            >
              {acting && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />} {copy?.action}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
