'use client';

/**
 * A team agent's LEARNINGS (SUP-6). When a teammate's run learns something
 * worth keeping, it is PROPOSED here; only what a manager (or the owner)
 * approves rides the agent's runs. Reviewers see the queue — approve, edit
 * then approve, reject — and can add or remove learnings; a collaborator sees
 * the approved learnings and their own proposals, read-only.
 *
 * Every string comes from the `teamAgents` catalog (en-CA / fr-CA).
 */

import { useCallback, useEffect, useId, useState } from 'react';
import { toast } from 'sonner';
import { Check, Lightbulb, Loader2, Pencil, Plus, Trash2, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { LoadErrorState } from '@/components/ui/load-error-state';
import { useFormat, useT } from '@/lib/i18n/client';
import type { Translator } from '@/lib/i18n/translate';
import { namedAgentErrorMessage, namedAgentsApi, type LearningStatus, type LearningsView, type NamedAgent, type TeamLearning } from '@/lib/api/named-agents';
import { BTN_GHOST, BTN_PRIMARY, EmptyState, INPUT } from './AgentBits';

type T = Translator<'teamAgents'>;
type Filter = 'proposed' | 'approved' | 'rejected';

const FILTER_KEY = { proposed: 'filterWaiting', approved: 'filterApproved', rejected: 'filterNotUsed' } as const;
const IN_FILTER: Record<Filter, readonly LearningStatus[]> = { proposed: ['proposed'], approved: ['approved'], rejected: ['rejected', 'superseded'] };
const STATUS_KEY: Record<LearningStatus, 'statusProposed' | 'statusApproved' | 'statusRejected' | 'statusSuperseded'> = {
  proposed: 'statusProposed', approved: 'statusApproved', rejected: 'statusRejected', superseded: 'statusSuperseded',
};
const STATUS_CLASS: Record<LearningStatus, string> = {
  proposed: 'border-warn/40 bg-warn/10 text-warn-ink',
  approved: 'border-success-border bg-success-soft text-success-strong',
  rejected: 'border-line text-ink-3',
  superseded: 'border-line text-ink-3',
};

function LearningItem({ l, t, reviewer, busy, onApprove, onReject, onRemove }: {
  l: TeamLearning; t: T; reviewer: boolean; busy: boolean;
  onApprove: (l: TeamLearning, edit?: { key: string; value: string }) => void;
  onReject: (l: TeamLearning) => void;
  onRemove: (l: TeamLearning) => void;
}) {
  const fmt = useFormat();
  const ids = useId();
  const [editing, setEditing] = useState(false);
  const [key, setKey] = useState(l.key);
  const [value, setValue] = useState(l.value);
  const who = [
    l.proposedBy ? t(l.mine ? 'proposedByYou' : 'proposedBy', { name: l.proposedBy.name, when: fmt.relative(l.createdAt) }) : null,
    l.reviewedBy && l.status !== 'proposed' ? t(l.status === 'rejected' ? 'rejectedBy' : 'approvedBy', { name: l.reviewedBy.name }) : null,
  ].filter(Boolean).join(' · ');
  return (
    <li className="py-3" data-learning={l.id} data-learning-status={l.status}>
      {editing ? (
        <form
          className="space-y-2"
          onSubmit={(e) => { e.preventDefault(); onApprove(l, { key: key.trim(), value: value.trim() }); }}
        >
          <label htmlFor={`${ids}-k`} className="block text-[11.5px] font-medium text-ink-2">{t('labelField')}</label>
          <input id={`${ids}-k`} className={INPUT} value={key} onChange={(e) => setKey(e.target.value)} maxLength={60} disabled={busy} />
          <label htmlFor={`${ids}-v`} className="block text-[11.5px] font-medium text-ink-2">{t('textField')}</label>
          <textarea id={`${ids}-v`} className={cn(INPUT, 'min-h-[4.5rem]')} value={value} onChange={(e) => setValue(e.target.value)} maxLength={500} disabled={busy} />
          <div className="flex flex-wrap gap-1.5">
            <button type="submit" className={BTN_PRIMARY} disabled={busy || !key.trim() || !value.trim()}><Check className="size-3.5" aria-hidden="true" /> {t('approveEdited')}</button>
            <button type="button" className={BTN_GHOST} disabled={busy} onClick={() => { setEditing(false); setKey(l.key); setValue(l.value); }}>{t('cancel')}</button>
          </div>
        </form>
      ) : (
        <>
          <div className="flex flex-wrap items-start gap-2">
            <p className="min-w-0 flex-1 break-words text-[12.5px] text-ink"><span className="font-semibold">{l.key}</span>{t('keySeparator')}{l.value}</p>
            <span className={cn('rounded-full border px-2 py-0.5 text-[10.5px] font-medium', STATUS_CLASS[l.status])}>{t(STATUS_KEY[l.status])}</span>
          </div>
          {who && <p className="mt-1 text-[11.5px] text-ink-3">{who}</p>}
          {reviewer && l.status === 'proposed' && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              <button type="button" className={BTN_PRIMARY} disabled={busy} onClick={() => onApprove(l)}><Check className="size-3.5" aria-hidden="true" /> {t('approve')}</button>
              <button type="button" className={BTN_GHOST} disabled={busy} onClick={() => setEditing(true)}><Pencil className="size-3.5" aria-hidden="true" /> {t('editApprove')}</button>
              <button type="button" className={BTN_GHOST} disabled={busy} onClick={() => onReject(l)}><X className="size-3.5" aria-hidden="true" /> {t('reject')}</button>
            </div>
          )}
          {reviewer && l.status === 'approved' && (
            <div className="mt-2">
              <button type="button" className={BTN_GHOST} disabled={busy} onClick={() => onRemove(l)} aria-label={t('removeLearning', { key: l.key })}><Trash2 className="size-3.5" aria-hidden="true" /> {t('remove')}</button>
            </div>
          )}
        </>
      )}
    </li>
  );
}

export function AgentLearnings({ agent }: { agent: Pick<NamedAgent, 'id' | 'name'> }) {
  const t = useT('teamAgents');
  const ids = useId();
  const [view, setView] = useState<LearningsView | null>(null);
  const [filter, setFilter] = useState<Filter>('proposed');
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [newKey, setNewKey] = useState('');
  const [newValue, setNewValue] = useState('');

  // Everything the viewer may see (the server scopes it: a collaborator gets the approved ones and their own).
  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      setView(await namedAgentsApi.learnings(agent.id, { status: 'all' }));
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, [agent.id]);
  useEffect(() => { void load(); }, [load]);

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try {
      await fn();
      toast.success(ok);
      await load();
    } catch (err) {
      toast.error(namedAgentErrorMessage(err, t('saveFailed')));
    } finally {
      setBusy(false);
    }
  };

  if (loading && !view) return <div className="flex justify-center py-12 text-ink-3" aria-busy="true"><Loader2 className="size-5 animate-spin" aria-label={t('loadingLearnings')} /></div>;
  if (error || !view) return <LoadErrorState message={t('learningsLoadFailed')} onRetry={() => void load()} retrying={loading} />;

  const reviewer = view.reviewer;
  // A reviewer works the queue by status; a collaborator sees the approved learnings and their own proposals.
  const list = reviewer ? view.learnings.filter((l) => IN_FILTER[filter].includes(l.status)) : view.learnings.filter((l) => l.status === 'approved' || l.mine);
  return (
    <section aria-label={t('learningsTab')} className="space-y-4" data-agent-learnings data-learnings-reviewer={reviewer ? 'yes' : 'no'}>
      <div>
        <p className="text-[12.5px] text-ink-2">{t('learningsIntro', { name: agent.name })}</p>
        <p className="mt-1 text-[11.5px] text-ink-3">{reviewer ? t('learningsReviewerNote') : t('learningsCollaboratorNote')}</p>
      </div>

      {reviewer && (
        <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('filterLabel')}>
          {(Object.keys(FILTER_KEY) as Filter[]).map((f) => (
            <button
              key={f}
              type="button"
              aria-pressed={filter === f}
              onClick={() => setFilter(f)}
              className={cn('rounded-full border px-3 py-1 text-[12px]', filter === f ? 'border-brand-ring bg-brand-soft text-brand-text' : 'border-line text-ink-2 hover:bg-hover')}
            >
              {t(FILTER_KEY[f])}{f === 'proposed' && view.counts.proposed > 0 ? ` (${view.counts.proposed})` : ''}
            </button>
          ))}
        </div>
      )}

      {list.length === 0 ? (
        <EmptyState
          icon={Lightbulb}
          title={reviewer ? t(filter === 'proposed' ? 'emptyWaitingTitle' : filter === 'approved' ? 'emptyApprovedTitle' : 'emptyRejectedTitle') : t('emptyCollaboratorTitle')}
          body={reviewer && filter !== 'proposed' ? t('emptyOtherBody') : t('emptyWaitingBody', { name: agent.name })}
        />
      ) : (
        <ul className="divide-y divide-line rounded-xl border border-line bg-bg-2/40 px-4" aria-busy={loading}>
          {list.map((l) => (
            <LearningItem
              key={`${l.id}:${l.updatedAt}`}
              l={l}
              t={t}
              reviewer={reviewer}
              busy={busy}
              onApprove={(x, edit) => void run(() => namedAgentsApi.reviewLearning(agent.id, x.id, { action: 'approve', ...(edit ?? {}) }), t('approvedToast'))}
              onReject={(x) => void run(() => namedAgentsApi.reviewLearning(agent.id, x.id, { action: 'reject' }), t('rejectedToast'))}
              onRemove={(x) => void run(() => namedAgentsApi.removeLearning(agent.id, x.id), t('removedToast'))}
            />
          ))}
        </ul>
      )}

      {reviewer && (
        <form
          className="rounded-xl border border-dashed border-line p-4"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => { await namedAgentsApi.addLearning(agent.id, { key: newKey.trim(), value: newValue.trim() }); setNewKey(''); setNewValue(''); }, t('addedToast'));
          }}
        >
          <h3 className="mb-2 text-[13px] font-semibold text-ink">{t('addLearningHeading')}</h3>
          <div className="grid gap-2 sm:grid-cols-[12rem_1fr]">
            <label htmlFor={`${ids}-nk`} className="sr-only">{t('labelField')}</label>
            <input id={`${ids}-nk`} className={INPUT} value={newKey} onChange={(e) => setNewKey(e.target.value)} placeholder={t('labelPlaceholder')} maxLength={view.limits.keyMax} disabled={busy} />
            <label htmlFor={`${ids}-nv`} className="sr-only">{t('textField')}</label>
            <input id={`${ids}-nv`} className={INPUT} value={newValue} onChange={(e) => setNewValue(e.target.value)} placeholder={t('textPlaceholder')} maxLength={view.limits.valueMax} disabled={busy} />
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button type="submit" className={BTN_PRIMARY} disabled={busy || !newKey.trim() || !newValue.trim()}><Plus className="size-3.5" aria-hidden="true" /> {t('addLearning')}</button>
            <span className="text-[11px] text-ink-3">{t('addLearningHelp', { count: view.counts.approved, max: view.limits.approvedMax })}</span>
          </div>
        </form>
      )}
    </section>
  );
}
