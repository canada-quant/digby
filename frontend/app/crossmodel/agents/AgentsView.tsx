'use client';

/**
 * The Agents list (SUP-2): your named agents as cards with status pills, what
 * each has going on, quick hand-off and pause / resume, and the form for a new
 * agent. Every state is honest: a loading skeleton, an error with Retry, and a
 * real empty state that explains what an agent is.
 */

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Loader2, Plus, Workflow } from 'lucide-react';
import { LoadErrorState } from '@/components/ui/load-error-state';
import {
  namedAgentErrorMessage,
  namedAgentsApi,
  type NamedAgent,
  type NamedAgentMeta,
  type NamedAgentSummary,
} from '@/lib/api/named-agents';
import { chatHref } from '@/lib/named-agents';
import { AgentCard, AgentCardSkeleton } from './AgentCard';
import { AgentForm } from './AgentForm';
import { BTN_PRIMARY, EmptyState } from './AgentBits';
import { HandoffDialog, type HandoffTarget } from './HandoffDialog';

const GRID = 'grid gap-3 sm:grid-cols-2 xl:grid-cols-3';

export interface AgentsViewProps {
  /** Tell the host the form opened/closed (it hides the tab strip while editing). */
  onEditingChange?: (editing: boolean) => void;
}

export function AgentsView({ onEditingChange }: AgentsViewProps) {
  const router = useRouter();
  const [agents, setAgents] = useState<NamedAgentSummary[] | null>(null);
  const [limit, setLimit] = useState(10);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [meta, setMeta] = useState<NamedAgentMeta | null>(null);
  const [metaError, setMetaError] = useState(false);
  const [busy, setBusy] = useState<{ id: string; action: 'pause' | 'resume' } | null>(null);
  const [handoff, setHandoff] = useState<HandoffTarget | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      const r = await namedAgentsApi.list();
      setAgents(r.agents);
      setLimit(r.limit);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { onEditingChange?.(creating); }, [creating, onEditingChange]);

  const openForm = async () => {
    setCreating(true);
    if (!meta) {
      setMetaError(false);
      try { setMeta(await namedAgentsApi.meta()); } catch { setMetaError(true); }
    }
  };

  const onSaved = (saved: NamedAgent, _created: boolean, note?: string) => {
    setCreating(false);
    setAgents((l) => (l ? [saved, ...l] : [saved]));
    toast.success(`Created ${saved.name}`, note ? { description: note } : undefined);
    router.push(`/agents/${encodeURIComponent(saved.id)}`);
  };

  const setStatus = async (a: NamedAgentSummary, action: 'pause' | 'resume') => {
    setBusy({ id: a.id, action });
    try {
      const next = action === 'pause' ? await namedAgentsApi.pause(a.id) : await namedAgentsApi.resume(a.id);
      setAgents((l) => (l ? l.map((x) => (x.id === a.id ? { ...x, ...next } : x)) : l));
      toast.message(action === 'pause' ? `Paused ${a.name}. A run already in progress will finish.` : `${a.name} is working again.`);
    } catch (err) {
      toast.error(namedAgentErrorMessage(err, action === 'pause' ? 'Could not pause the agent.' : 'Could not resume the agent.'));
    } finally {
      setBusy(null);
    }
  };

  // ── The form replaces the list while open ──
  if (creating) {
    if (metaError) return <LoadErrorState message="Couldn't load the agent form." onRetry={() => { setMeta(null); void openForm(); }} />;
    if (!meta) return <div className="flex justify-center py-16 text-ink-3"><Loader2 className="size-5 animate-spin" aria-label="Loading the form" /></div>;
    return (
      <div>
        <h2 className="mb-4 text-[15px] font-semibold text-ink">New agent</h2>
        <AgentForm meta={meta} onSaved={onSaved} onCancel={() => setCreating(false)} />
      </div>
    );
  }

  const list = agents ?? [];
  const atCap = !!agents && list.length >= limit;

  return (
    <section aria-labelledby="agents-list-title" data-agents-list>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <h2 id="agents-list-title" className="sr-only">Your agents</h2>
        <p className="min-w-0 flex-1 text-[12.5px] text-ink-3">
          An agent is a named teammate for ongoing work: give it responsibilities, the tools it may use and a schedule, then hand it tasks. It keeps its own memory and asks before anything you have told it to.
        </p>
        {agents && <span className="text-[11.5px] tabular-nums text-ink-3">{list.length} of {limit}</span>}
        <button type="button" onClick={() => void openForm()} disabled={atCap} className={BTN_PRIMARY} title={atCap ? `You can have up to ${limit} agents` : undefined}>
          <Plus className="size-3.5" aria-hidden="true" /> New agent
        </button>
      </div>
      {error && !agents ? (
        <LoadErrorState message="Couldn't load your agents." onRetry={() => void load()} retrying={loading} />
      ) : loading && !agents ? (
        <ul className={GRID} aria-busy="true" aria-label="Loading agents">
          {Array.from({ length: 3 }, (_, i) => <AgentCardSkeleton key={i} />)}
        </ul>
      ) : list.length === 0 ? (
        <EmptyState
          icon={Workflow}
          title="No agents yet"
          body="Create one for work that keeps coming back: triage your inbox every morning, prepare a weekly report, watch a project and flag what needs you."
          action={<button type="button" onClick={() => void openForm()} className={BTN_PRIMARY}><Plus className="size-3.5" aria-hidden="true" /> Create your first agent</button>}
        />
      ) : (
        <ul className={GRID} aria-label="Your agents">
          {list.map((a) => (
            <AgentCard
              key={a.id}
              agent={a}
              busy={busy?.id === a.id ? busy.action : null}
              onHandoff={(x) => setHandoff({ id: x.id, name: x.name })}
              onPause={(x) => void setStatus(x, 'pause')}
              onResume={(x) => void setStatus(x, 'resume')}
            />
          ))}
        </ul>
      )}

      <HandoffDialog
        agent={handoff}
        open={handoff !== null}
        onOpenChange={(o) => { if (!o) setHandoff(null); }}
        onHandedOff={(a, r) => {
          setAgents((l) => (l ? l.map((x) => (x.id === a.id ? { ...x, lastHandoffAt: new Date().toISOString(), running: r.delivery === 'started' || x.running } : x)) : l));
          toast.success(r.delivery === 'started' ? `${a.name} is on it.` : `Queued for ${a.name} — it starts when the current run finishes.`, {
            action: { label: 'Open conversation', onClick: () => router.push(chatHref(r.chatId)) },
          });
        }}
      />
    </section>
  );
}
