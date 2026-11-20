'use client';

/**
 * What an agent remembers (SUP-2) — its OWN memory, kept apart from yours.
 * The agent writes it as it works; you can add a fact, delete one, or share
 * one into your own memory (then your other chats know it too). SUP-3: mark a
 * fact "Shareable in channels" — the only memory a Slack / Teams channel run
 * of the agent sees.
 */

import { useCallback, useEffect, useId, useState } from 'react';
import { toast } from 'sonner';
import { Brain, Hash, Loader2, Plus, Share2, Trash2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { LoadErrorState } from '@/components/ui/load-error-state';
import { namedAgentErrorMessage, namedAgentsApi, type NamedAgent, type NamedAgentMemory } from '@/lib/api/named-agents';
import { NAMED_AGENT_LIMITS, relativeFrom } from '@/lib/named-agents';
import { BTN_GHOST, BTN_PRIMARY, EmptyState, ICON_BTN, INPUT } from './AgentBits';

export function AgentMemory({ agent, onCount }: { agent: NamedAgent; onCount?: (n: number) => void }) {
  const ids = useId();
  const [items, setItems] = useState<NamedAgentMemory[] | null>(null);
  const [limit, setLimit] = useState(200);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [adding, setAdding] = useState(false);
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      const r = await namedAgentsApi.memories(agent.id);
      setItems(r.memories);
      setLimit(r.limit);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, [agent.id]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { if (items) onCount?.(items.length); }, [items, onCount]);

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!key.trim() || !value.trim()) { setFormError('Give the fact a short label and write it'); return; }
    setSaving(true);
    setFormError(null);
    try {
      const r = await namedAgentsApi.addMemory(agent.id, { key: key.trim(), value: value.trim() });
      setItems(r.memories);
      setKey(''); setValue(''); setAdding(false);
    } catch (err) {
      setFormError(namedAgentErrorMessage(err, 'Could not save that.'));
    } finally {
      setSaving(false);
    }
  };

  const remove = async (m: NamedAgentMemory) => {
    setBusyId(m.id);
    try {
      await namedAgentsApi.removeMemory(agent.id, m.id);
      setItems((l) => (l ? l.filter((x) => x.id !== m.id) : l));
      toast.message(`${agent.name} forgot "${m.key}".`);
    } catch (err) {
      toast.error(namedAgentErrorMessage(err, 'Could not delete that.'));
    } finally {
      setBusyId(null);
    }
  };

  const setChannelShareable = async (m: NamedAgentMemory, shareable: boolean) => {
    setBusyId(m.id);
    try {
      const r = await namedAgentsApi.setMemoryChannelShareable(agent.id, m.id, shareable);
      setItems(r.memories);
      toast.message(shareable ? `"${m.key}" can now be used in ${agent.name}'s channels.` : `"${m.key}" stays out of ${agent.name}'s channels.`);
    } catch (err) {
      toast.error(namedAgentErrorMessage(err, 'Could not change that.'));
    } finally {
      setBusyId(null);
    }
  };

  const share = async (m: NamedAgentMemory) => {
    setBusyId(m.id);
    try {
      await namedAgentsApi.shareMemory(agent.id, m.id);
      setItems((l) => (l ? l.map((x) => (x.id === m.id ? { ...x, sharedAt: new Date().toISOString() } : x)) : l));
      toast.success(`"${m.key}" is now in your own memory too.`);
    } catch (err) {
      toast.error(namedAgentErrorMessage(err, 'Could not share that.'));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section aria-label="Memory" data-agent-memory>
      <p className="mb-3 flex items-start gap-1.5 text-[12px] text-ink-3">
        <Brain className="mt-px size-3.5 flex-shrink-0" aria-hidden="true" />
        <span>
          {agent.name} keeps its own memory, apart from yours.{' '}
          {agent.readsUserMemory ? 'It can also use your memory (you turned that on).' : 'It does not see your memory; turn that on in its settings if you want it to.'}
          {' '}In Slack and Teams channels it uses only the facts you mark shareable in channels (#).
        </span>
      </p>
      {error && !items ? (
        <LoadErrorState message="Couldn't load what this agent remembers." onRetry={() => void load()} retrying={loading} />
      ) : loading && !items ? (
        <ul aria-busy="true" aria-label="Loading memory" className="space-y-2">
          {Array.from({ length: 3 }, (_, i) => <li key={i} aria-hidden="true" className="h-12 animate-pulse rounded-lg bg-hover" />)}
        </ul>
      ) : (items ?? []).length === 0 && !adding ? (
        <EmptyState
          icon={Brain}
          title="Nothing remembered yet"
          body={`As ${agent.name} works it saves what helps next time — preferences for this work, standing decisions, where things are. You can add a fact yourself too.`}
          action={<button type="button" onClick={() => setAdding(true)} className={BTN_GHOST}><Plus className="size-3.5" aria-hidden="true" /> Add a fact</button>}
        />
      ) : (
        <>
          <ul className="divide-y divide-line rounded-lg border border-line" aria-label={`What ${agent.name} remembers`}>
            {(items ?? []).map((m) => (
              <li key={m.id} data-memory-row={m.id} className="flex items-start gap-3 px-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <p className="text-[12.5px] text-ink"><span className="font-medium">{m.key}</span>: <span className="break-words">{m.value}</span></p>
                  <p className="mt-0.5 text-[11px] text-ink-3">
                    {m.source === 'user' ? 'Added by you' : 'Saved by the agent'} · {relativeFrom(m.updatedAt)}{m.sharedAt ? ' · shared with your memory' : ''}{m.channelShareable ? ' · shareable in channels' : ''}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void setChannelShareable(m, !m.channelShareable)}
                  disabled={busyId === m.id}
                  className={cn(ICON_BTN, m.channelShareable && 'text-brand-text')}
                  aria-pressed={!!m.channelShareable}
                  aria-label={`${m.channelShareable ? 'Stop sharing' : 'Share'} "${m.key}" in channels`}
                  title={m.channelShareable ? 'Shareable in channels — click to keep it out' : 'Keep out of channels — click to make it shareable in Slack / Teams'}
                  data-channel-shareable={m.channelShareable ? 'on' : 'off'}
                >
                  <Hash className="size-3.5" aria-hidden="true" />
                </button>
                <button type="button" onClick={() => void share(m)} disabled={busyId === m.id || !!m.sharedAt} className={ICON_BTN} aria-label={`Share "${m.key}" with my memory`} title={m.sharedAt ? 'Already in your memory' : 'Copy into my memory'}>
                  <Share2 className="size-3.5" aria-hidden="true" />
                </button>
                <button type="button" onClick={() => void remove(m)} disabled={busyId === m.id} className={cn(ICON_BTN, 'hover:text-destructive')} aria-label={`Delete "${m.key}"`}>
                  {busyId === m.id ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Trash2 className="size-3.5" aria-hidden="true" />}
                </button>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-[11px] tabular-nums text-ink-3">{(items ?? []).length} of {limit} facts</p>
        </>
      )}
      {adding ? (
        <form onSubmit={add} noValidate className="mt-3 space-y-2 rounded-lg border border-line p-3" data-memory-form>
          <div className="grid gap-2 sm:grid-cols-[minmax(0,180px)_1fr]">
            <div>
              <label htmlFor={`${ids}-key`} className="mb-1 block text-xs font-medium text-ink">Label</label>
              <input id={`${ids}-key`} value={key} maxLength={NAMED_AGENT_LIMITS.memoryKeyMax} onChange={(e) => setKey(e.target.value)} placeholder="e.g. invoice approver" className={INPUT} />
            </div>
            <div>
              <label htmlFor={`${ids}-value`} className="mb-1 block text-xs font-medium text-ink">Fact</label>
              <input id={`${ids}-value`} value={value} maxLength={NAMED_AGENT_LIMITS.memoryValueMax} onChange={(e) => setValue(e.target.value)} placeholder="e.g. Dana approves anything over £500" className={INPUT} />
            </div>
          </div>
          {formError && <p role="alert" className="text-[11.5px] text-destructive">{formError}</p>}
          <div className="flex items-center gap-2">
            <button type="submit" disabled={saving} className={BTN_PRIMARY}>{saving && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />} Save</button>
            <button type="button" onClick={() => { setAdding(false); setFormError(null); }} disabled={saving} className={BTN_GHOST}>Cancel</button>
          </div>
        </form>
      ) : (items ?? []).length > 0 && (
        <button type="button" onClick={() => setAdding(true)} className={cn(BTN_GHOST, 'mt-3')}><Plus className="size-3.5" aria-hidden="true" /> Add a fact</button>
      )}
    </section>
  );
}
