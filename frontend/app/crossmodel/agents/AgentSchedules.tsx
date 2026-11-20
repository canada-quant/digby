'use client';

/**
 * An agent's schedules (SUP-2): ordinary schedules on its home conversation —
 * the same rows, caps and audit as a chat's Schedules panel. Add, pause /
 * resume or remove each one. While the agent is paused or stopped every
 * schedule is skipped (it is not changed), and fires again once you resume.
 */

import { useId, useState } from 'react';
import { toast } from 'sonner';
import { CalendarClock, Loader2, Plus, Trash2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Switch } from '@/components/ui/switch';
import { namedAgentErrorMessage, namedAgentsApi, type NamedAgent, type NamedAgentSchedule } from '@/lib/api/named-agents';
import { NAMED_AGENT_LIMITS, describeInterval, isProactiveSchedulePrompt, relativeFrom, scheduleMinutes, type ScheduleDraft } from '@/lib/named-agents';
import { useT } from '@/lib/i18n/client';
import { BTN_GHOST, BTN_PRIMARY, EmptyState, ICON_BTN, INPUT } from './AgentBits';

function lastStatusLine(s: NamedAgentSchedule): string | null {
  const st = s.lastStatus ?? '';
  if (!st) return null;
  if (st === 'skipped:agent_paused') return 'Last one skipped while the agent was paused';
  if (st === 'started' || st === 'resumed') return null;
  if (st.startsWith('error')) return 'The last run hit an error';
  if (st.startsWith('skipped')) return 'The last one was skipped';
  if (st === 'cancelled' || st.startsWith('paused')) return null;
  return null;
}

export function AgentSchedules({ agent, onChange }: { agent: NamedAgent; onChange: (schedules: NamedAgentSchedule[]) => void }) {
  const ids = useId();
  const tAgents = useT('agents');
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState<ScheduleDraft>({ enabled: true, kind: 'recurring', every: 1, unit: 'days', prompt: '' });
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const schedules = agent.schedules;
  const live = schedules.filter((s) => s.enabled);
  const full = live.length >= NAMED_AGENT_LIMITS.schedulesMax;
  const paused = agent.status !== 'active';

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    const minutes = scheduleMinutes(draft);
    if (!draft.prompt.trim()) { setError('Say what the agent should do each time'); return; }
    if (!Number.isFinite(minutes) || minutes < NAMED_AGENT_LIMITS.scheduleMinMinutes) { setError('The shortest interval is 15 minutes'); return; }
    if (minutes > NAMED_AGENT_LIMITS.scheduleMaxMinutes) { setError('The longest interval is 30 days'); return; }
    setSaving(true);
    setError(null);
    try {
      const s = await namedAgentsApi.addSchedule(agent.id, { prompt: draft.prompt.trim(), kind: draft.kind, intervalMinutes: minutes });
      onChange([...schedules, s]);
      setAdding(false);
      setDraft({ enabled: true, kind: 'recurring', every: 1, unit: 'days', prompt: '' });
      toast.success('Schedule added', s.warning ? { description: s.warning } : undefined);
    } catch (err) {
      setError(namedAgentErrorMessage(err, 'Could not add the schedule.'));
    } finally {
      setSaving(false);
    }
  };

  const toggle = async (s: NamedAgentSchedule, enabled: boolean) => {
    setBusyId(s.id);
    try {
      const next = await namedAgentsApi.setScheduleEnabled(agent.id, s.id, enabled);
      onChange(schedules.map((x) => (x.id === s.id ? { ...x, ...next } : x)));
    } catch (err) {
      toast.error(namedAgentErrorMessage(err, 'Could not change the schedule.'));
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (s: NamedAgentSchedule) => {
    setBusyId(s.id);
    try {
      await namedAgentsApi.removeSchedule(agent.id, s.id);
      onChange(schedules.filter((x) => x.id !== s.id));
      toast.message('Schedule removed');
    } catch (err) {
      toast.error(namedAgentErrorMessage(err, 'Could not remove the schedule.'));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section aria-label="Schedules" data-agent-schedules>
      {paused && schedules.some((s) => s.enabled) && (
        <p className="mb-3 rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-[12px] text-warn-ink" role="status">
          {agent.name} is {agent.status}, so these schedules are skipped until you resume it. Nothing about them changes.
        </p>
      )}
      {schedules.length === 0 && !adding ? (
        <EmptyState
          icon={CalendarClock}
          title="No schedule"
          body={`${agent.name} works only when you hand it a task. Add a schedule to have it work on its own — every morning, every hour, or once later.`}
          action={<button type="button" onClick={() => setAdding(true)} className={BTN_PRIMARY}><Plus className="size-3.5" aria-hidden="true" /> Add a schedule</button>}
        />
      ) : (
        <ul className="space-y-2" aria-label={`${agent.name}'s schedules`}>
          {schedules.map((s) => {
            const note = lastStatusLine(s);
            // SUP-5: the schedule that paces proactive work is changed from the Proactive tab only.
            const managed = isProactiveSchedulePrompt(s.prompt);
            return (
              <li key={s.id} data-schedule-row={s.id} className={cn('flex items-start gap-3 rounded-lg border border-line p-3', !s.enabled && 'opacity-70')}>
                <CalendarClock className="mt-0.5 size-4 flex-shrink-0 text-ink-3" aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <p className="text-[12.5px] font-medium text-ink">
                    {describeInterval(s.kind, s.intervalSec)}
                    {s.enabled && s.nextRunAt && <span className="font-normal text-ink-3"> · next {relativeFrom(s.nextRunAt)}{paused ? ' (skipped while paused)' : ''}</span>}
                    {!s.enabled && <span className="font-normal text-ink-3"> · off</span>}
                  </p>
                  <p className="mt-0.5 line-clamp-2 whitespace-pre-wrap break-words text-[12px] text-ink-2" {...(managed ? { 'data-schedule-managed': true } : {})}>{managed ? tAgents('scheduleManaged') : s.prompt}</p>
                  {note && <p className="mt-0.5 text-[11px] text-ink-3">{note}</p>}
                </div>
                {!managed && <><Switch
                  checked={s.enabled}
                  disabled={busyId === s.id || (!s.enabled && full)}
                  onCheckedChange={(v) => void toggle(s, v)}
                  aria-label={`${s.enabled ? 'Turn off' : 'Turn on'} this schedule`}
                  className="mt-0.5"
                />
                <button type="button" onClick={() => void remove(s)} disabled={busyId === s.id} className={cn(ICON_BTN, 'hover:text-destructive')} aria-label="Remove this schedule">
                  {busyId === s.id ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Trash2 className="size-3.5" aria-hidden="true" />}
                </button></>}
              </li>
            );
          })}
        </ul>
      )}

      {adding ? (
        <form onSubmit={add} noValidate className="mt-3 space-y-2 rounded-lg border border-line p-3" data-schedule-form>
          <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-ink">
            <label htmlFor={`${ids}-kind`} className="sr-only">How often</label>
            <select id={`${ids}-kind`} value={draft.kind} onChange={(e) => setDraft((d) => ({ ...d, kind: e.target.value as 'once' | 'recurring' }))} className={cn(INPUT, 'w-auto bg-background')}>
              <option value="recurring">Every</option>
              <option value="once">Once, in</option>
            </select>
            <label htmlFor={`${ids}-every`} className="sr-only">Interval</label>
            <input id={`${ids}-every`} type="number" min={1} value={draft.every} onChange={(e) => setDraft((d) => ({ ...d, every: Number(e.target.value) }))} className={cn(INPUT, 'w-20')} />
            <label htmlFor={`${ids}-unit`} className="sr-only">Unit</label>
            <select id={`${ids}-unit`} value={draft.unit} onChange={(e) => setDraft((d) => ({ ...d, unit: e.target.value as ScheduleDraft['unit'] }))} className={cn(INPUT, 'w-auto bg-background')}>
              <option value="minutes">minutes</option>
              <option value="hours">hours</option>
              <option value="days">days</option>
            </select>
          </div>
          <label htmlFor={`${ids}-prompt`} className="block text-xs font-medium text-ink">What it should do each time</label>
          <textarea id={`${ids}-prompt`} value={draft.prompt} rows={2} maxLength={NAMED_AGENT_LIMITS.handoffMax} onChange={(e) => setDraft((d) => ({ ...d, prompt: e.target.value }))} placeholder="e.g. Triage today's new email and post the summary here." className={cn(INPUT, 'resize-y')} />
          {error && <p role="alert" className="text-[11.5px] text-destructive">{error}</p>}
          <div className="flex items-center gap-2">
            <button type="submit" disabled={saving} className={BTN_PRIMARY}>{saving && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />} Add schedule</button>
            <button type="button" onClick={() => { setAdding(false); setError(null); }} disabled={saving} className={BTN_GHOST}>Cancel</button>
          </div>
        </form>
      ) : schedules.length > 0 && (
        <div className="mt-3 flex items-center gap-3">
          <button type="button" onClick={() => setAdding(true)} disabled={full} className={BTN_GHOST}><Plus className="size-3.5" aria-hidden="true" /> Add a schedule</button>
          {full && <span className="text-[11.5px] text-ink-3">Up to {NAMED_AGENT_LIMITS.schedulesMax} active schedules.</span>}
        </div>
      )}
      <p className="mt-3 text-[11px] text-ink-3">Scheduled runs happen without you: anything that needs your approval waits in your inbox instead of going ahead.</p>
    </section>
  );
}
