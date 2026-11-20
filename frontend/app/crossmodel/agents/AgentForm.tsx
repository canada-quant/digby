'use client';

/**
 * The agent form (SUP-2): name, avatar and colour, a one-line description,
 * responsibilities, the tools it may use, an optional first schedule (create),
 * its approval rules, its memory setting — and, for an ADMIN only, the model
 * (model choice is admin-only in every view). Text is rendered as React text,
 * never as HTML.
 */

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Brain, Check, Loader2, Sparkles } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Switch } from '@/components/ui/switch';
import {
  namedAgentErrorMessage,
  namedAgentsApi,
  type NamedAgent,
  type NamedAgentMeta,
} from '@/lib/api/named-agents';
import {
  AGENT_COLOR_CLASSES,
  AGENT_EMOJI_CHOICES,
  COLOR_LABELS,
  NAMED_AGENT_COLORS,
  NAMED_AGENT_LIMITS,
  draftFromNamedAgent,
  draftToInput,
  emptyNamedAgentDraft,
  scheduleMinutes,
  validateNamedAgentDraft,
  type NamedAgentDraft,
  type NamedAgentDraftErrors,
} from '@/lib/named-agents';
import { AgentAvatar, BTN_GHOST, BTN_PRIMARY, INPUT } from './AgentBits';
import { RulesEditor } from './RulesEditor';

const LEGEND = 'mb-1 text-[13px] font-semibold text-ink';
const HELP = 'mt-1 text-[11.5px] text-ink-3';

export interface AgentFormProps {
  meta: NamedAgentMeta;
  /** The agent being edited; omitted for a new one. */
  initial?: NamedAgent;
  onSaved: (a: NamedAgent, created: boolean, note?: string) => void;
  onCancel: () => void;
  /** SUP-6: a team agent's MANAGER is editing — the owner's memory switch is not theirs (hidden and never sent). */
  teamManager?: boolean;
}

export function AgentForm({ meta, initial, onSaved, onCancel, teamManager = false }: AgentFormProps) {
  const ids = useId();
  const isAdmin = meta.isAdmin === true;
  const creating = !initial;
  const [draft, setDraft] = useState<NamedAgentDraft>(() => (initial ? draftFromNamedAgent(initial) : emptyNamedAgentDraft()));
  const [errors, setErrors] = useState<NamedAgentDraftErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);

  useEffect(() => { nameRef.current?.focus(); }, []);

  const set = <K extends keyof NamedAgentDraft>(key: K, value: NamedAgentDraft[K]) => setDraft((d) => ({ ...d, [key]: value }));
  const setSchedule = (patch: Partial<NamedAgentDraft['schedule']>) => setDraft((d) => ({ ...d, schedule: { ...d.schedule, ...patch } }));
  const toggleGroup = (id: string) => setDraft((d) => {
    const cur = d.toolGroups ?? [];
    return { ...d, toolGroups: cur.includes(id) ? cur.filter((g) => g !== id) : [...cur, id] };
  });
  const toolSummary = useMemo(() => {
    if (draft.toolGroups === null) return 'All tools';
    if (draft.toolGroups.length === 0) return 'Only the basics';
    const labels = new Map(meta.toolGroups.map((g) => [g.id, g.label]));
    return draft.toolGroups.map((g) => labels.get(g) ?? g).join(', ');
  }, [draft.toolGroups, meta.toolGroups]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const errs = validateNamedAgentDraft(draft, { creating });
    setErrors(errs);
    setFormError(null);
    if (errs.name) { nameRef.current?.focus(); return; }
    if (Object.keys(errs).length) return;
    setSaving(true);
    try {
      const body = draftToInput(draft, { isAdmin, omitOwnerFields: teamManager });
      let saved = initial ? await namedAgentsApi.update(initial.id, body) : await namedAgentsApi.create(body);
      let note: string | undefined;
      if (creating && draft.schedule.enabled) {
        try {
          const s = await namedAgentsApi.addSchedule(saved.id, { prompt: draft.schedule.prompt.trim(), kind: draft.schedule.kind, intervalMinutes: scheduleMinutes(draft.schedule) });
          saved = { ...saved, schedules: [...saved.schedules, s], scheduleCount: saved.scheduleCount + 1, nextRunAt: s.nextRunAt };
          note = s.warning;
        } catch (err) {
          note = `The agent was created, but its schedule wasn't: ${namedAgentErrorMessage(err, 'try adding it from the agent page.')}`;
        }
      }
      onSaved(saved, creating, note);
    } catch (err) {
      setFormError(namedAgentErrorMessage(err, 'Could not save the agent. Try again.'));
    } finally {
      setSaving(false);
    }
  };

  const fieldError = (key: keyof NamedAgentDraftErrors) => errors[key]
    ? <p id={`${ids}-${key}-error`} role="alert" className="mt-1 text-[11.5px] text-destructive">{errors[key]}</p>
    : null;

  return (
    <form onSubmit={submit} noValidate aria-label={initial ? `Edit ${initial.name}` : 'New agent'} className="max-w-3xl space-y-7" data-agent-form={initial ? 'edit' : 'new'}>
      {/* Identity */}
      <fieldset className="space-y-3">
        <legend className={LEGEND}>Basics</legend>
        <div className="flex items-start gap-4">
          <AgentAvatar emoji={draft.emoji.trim() || null} name={draft.name || 'Agent'} color={draft.color} size="lg" />
          <div className="min-w-0 flex-1 space-y-3">
            <div>
              <label htmlFor={`${ids}-name`} className="mb-1 block text-xs font-medium text-ink">Name</label>
              <input
                ref={nameRef}
                id={`${ids}-name`}
                value={draft.name}
                maxLength={NAMED_AGENT_LIMITS.nameMax}
                placeholder="e.g. Inbox triage"
                onChange={(e) => set('name', e.target.value)}
                aria-invalid={!!errors.name}
                aria-describedby={errors.name ? `${ids}-name-error` : undefined}
                className={INPUT}
              />
              {fieldError('name')}
            </div>
            <div>
              <label htmlFor={`${ids}-description`} className="mb-1 block text-xs font-medium text-ink">What it does, in one line</label>
              <input
                id={`${ids}-description`}
                value={draft.description}
                maxLength={NAMED_AGENT_LIMITS.descriptionMax}
                placeholder="e.g. Sorts my inbox every morning and flags what needs me"
                onChange={(e) => set('description', e.target.value)}
                aria-invalid={!!errors.description}
                aria-describedby={`${ids}-description-help${errors.description ? ` ${ids}-description-error` : ''}`}
                className={INPUT}
              />
              <p id={`${ids}-description-help`} className={cn(HELP, 'text-right tabular-nums')}>{draft.description.length} / {NAMED_AGENT_LIMITS.descriptionMax}</p>
              {fieldError('description')}
            </div>
          </div>
        </div>
        <div>
          <span id={`${ids}-emoji-label`} className="mb-1 block text-xs font-medium text-ink">Avatar</span>
          <div role="radiogroup" aria-labelledby={`${ids}-emoji-label`} className="flex flex-wrap items-center gap-1.5">
            {AGENT_EMOJI_CHOICES.map((e) => (
              <button
                key={e}
                type="button"
                role="radio"
                aria-checked={draft.emoji === e}
                aria-label={`Avatar ${e}`}
                onClick={() => set('emoji', e)}
                className={cn(
                  'flex size-9 items-center justify-center rounded-lg border text-[18px] transition-colors [@media(pointer:coarse)]:size-11',
                  draft.emoji === e ? 'border-brand bg-brand-soft' : 'border-line hover:bg-hover',
                )}
              >
                {e}
              </button>
            ))}
            <label htmlFor={`${ids}-emoji`} className="sr-only">Custom avatar emoji</label>
            <input
              id={`${ids}-emoji`}
              value={(AGENT_EMOJI_CHOICES as readonly string[]).includes(draft.emoji) ? '' : draft.emoji}
              maxLength={NAMED_AGENT_LIMITS.emojiMax}
              placeholder="Other"
              onChange={(e) => set('emoji', e.target.value)}
              aria-invalid={!!errors.emoji}
              className={cn(INPUT, 'w-20 text-center')}
            />
          </div>
          {fieldError('emoji')}
        </div>
        <div>
          <span id={`${ids}-color-label`} className="mb-1 block text-xs font-medium text-ink">Colour</span>
          <div role="radiogroup" aria-labelledby={`${ids}-color-label`} className="flex flex-wrap items-center gap-1.5">
            {NAMED_AGENT_COLORS.map((c) => (
              <button
                key={c}
                type="button"
                role="radio"
                aria-checked={draft.color === c}
                aria-label={COLOR_LABELS[c]}
                title={COLOR_LABELS[c]}
                onClick={() => set('color', c)}
                className={cn(
                  'flex size-8 items-center justify-center rounded-full border-2 transition-colors [@media(pointer:coarse)]:size-11',
                  draft.color === c ? 'border-ink' : 'border-transparent hover:border-line-2',
                )}
              >
                <span className={cn('size-5 rounded-full', AGENT_COLOR_CLASSES[c].dot)} aria-hidden="true" />
              </button>
            ))}
          </div>
        </div>
      </fieldset>

      {/* Responsibilities */}
      <fieldset>
        <legend className={LEGEND}>Responsibilities</legend>
        <label htmlFor={`${ids}-instructions`} className="sr-only">Responsibilities</label>
        <textarea
          id={`${ids}-instructions`}
          value={draft.instructions}
          rows={7}
          maxLength={NAMED_AGENT_LIMITS.instructionsMax}
          placeholder={'e.g. Each morning, go through new email. Label anything from clients "Client", archive newsletters, and write me a five-line summary of what needs a reply today.'}
          onChange={(e) => set('instructions', e.target.value)}
          aria-invalid={!!errors.instructions}
          aria-describedby={`${ids}-instructions-help${errors.instructions ? ` ${ids}-instructions-error` : ''}`}
          className={cn(INPUT, 'resize-y leading-relaxed')}
        />
        <p id={`${ids}-instructions-help`} className={cn(HELP, 'flex justify-between gap-3')}>
          <span>Standing instructions for everything this agent does: tasks you hand it and its scheduled runs.</span>
          <span className="shrink-0 tabular-nums">{draft.instructions.length.toLocaleString('en-US')} / {NAMED_AGENT_LIMITS.instructionsMax.toLocaleString('en-US')}</span>
        </p>
        {fieldError('instructions')}
      </fieldset>

      {/* Tools */}
      <fieldset>
        <legend className={LEGEND}>Tools</legend>
        <div role="radiogroup" aria-label="Which tools this agent can use" className="space-y-1.5">
          <label className="flex items-start gap-2 text-[12.5px] text-ink">
            <input type="radio" name={`${ids}-tools`} checked={draft.toolGroups === null} onChange={() => set('toolGroups', null)} className="mt-0.5 accent-(--color-brand)" />
            <span><span className="font-medium">All tools</span> <span className="text-ink-3">— everything a normal chat can use on this Digby.</span></span>
          </label>
          <label className="flex items-start gap-2 text-[12.5px] text-ink">
            <input type="radio" name={`${ids}-tools`} checked={draft.toolGroups !== null} onChange={() => set('toolGroups', draft.toolGroups ?? [])} className="mt-0.5 accent-(--color-brand)" />
            <span><span className="font-medium">Only the tools I pick</span> <span className="text-ink-3">— basics like documents always stay on.</span></span>
          </label>
        </div>
        {draft.toolGroups !== null && (
          <ul className="mt-2 grid gap-1 sm:grid-cols-2" aria-label="Tool groups">
            {meta.toolGroups.map((g) => (
              <li key={g.id}>
                <label className="flex cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 hover:bg-hover">
                  <input type="checkbox" checked={draft.toolGroups!.includes(g.id)} onChange={() => toggleGroup(g.id)} className="mt-0.5 size-3.5 accent-(--color-brand)" />
                  <span className="min-w-0">
                    <span className="block text-[12.5px] text-ink">{g.label}</span>
                    <span className="block text-[11px] leading-snug text-ink-3">{g.description}</span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
        )}
        <p className={HELP} data-tool-summary>{toolSummary}. An agent can only turn tools off — it never gets a tool your account or this Digby doesn&apos;t already allow.</p>
      </fieldset>

      {/* Schedule (create) */}
      {creating && (
        <fieldset data-schedule-fieldset>
          <legend className={LEGEND}>Schedule</legend>
          <label className="flex items-center gap-2 text-[12.5px] text-ink">
            <Switch checked={draft.schedule.enabled} onCheckedChange={(v) => setSchedule({ enabled: v })} aria-label="Run on a schedule" />
            Run on a schedule
          </label>
          {draft.schedule.enabled ? (
            <div className="mt-3 space-y-2 rounded-lg border border-line p-3">
              <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-ink">
                <label htmlFor={`${ids}-sched-kind`} className="sr-only">How often</label>
                <select id={`${ids}-sched-kind`} value={draft.schedule.kind} onChange={(e) => setSchedule({ kind: e.target.value as 'once' | 'recurring' })} className={cn(INPUT, 'w-auto bg-background')}>
                  <option value="recurring">Every</option>
                  <option value="once">Once, in</option>
                </select>
                <label htmlFor={`${ids}-sched-every`} className="sr-only">Interval</label>
                <input
                  id={`${ids}-sched-every`}
                  type="number"
                  min={1}
                  value={draft.schedule.every}
                  onChange={(e) => setSchedule({ every: Number(e.target.value) })}
                  aria-invalid={!!errors.schedule}
                  className={cn(INPUT, 'w-20')}
                />
                <label htmlFor={`${ids}-sched-unit`} className="sr-only">Unit</label>
                <select id={`${ids}-sched-unit`} value={draft.schedule.unit} onChange={(e) => setSchedule({ unit: e.target.value as 'minutes' | 'hours' | 'days' })} className={cn(INPUT, 'w-auto bg-background')}>
                  <option value="minutes">minutes</option>
                  <option value="hours">hours</option>
                  <option value="days">days</option>
                </select>
              </div>
              <label htmlFor={`${ids}-sched-prompt`} className="block text-xs font-medium text-ink">What it should do each time</label>
              <textarea
                id={`${ids}-sched-prompt`}
                value={draft.schedule.prompt}
                rows={2}
                maxLength={NAMED_AGENT_LIMITS.handoffMax}
                placeholder="e.g. Triage today's new email and post the summary here."
                onChange={(e) => setSchedule({ prompt: e.target.value })}
                aria-invalid={!!errors.schedule}
                className={cn(INPUT, 'resize-y')}
              />
              {fieldError('schedule')}
              <p className={HELP}>Scheduled runs happen without you: anything that needs your approval waits in your inbox. You can add more schedules on the agent&apos;s page.</p>
            </div>
          ) : (
            <p className={HELP}>Off: it works only when you hand it a task.</p>
          )}
        </fieldset>
      )}

      {/* Rules */}
      <fieldset>
        <legend className={LEGEND}>Approval rules</legend>
        <RulesEditor rules={draft.rules} categories={meta.ruleCategories} onChange={(rules) => set('rules', rules)} error={errors.rules} />
      </fieldset>

      {/* Memory — the owner's own memory switch (SUP-6: never a team manager's) */}
      {!teamManager && <fieldset>
        <legend className={LEGEND}>Memory</legend>
        <p className="mb-2 flex items-start gap-1.5 text-[11.5px] text-ink-3">
          <Brain className="mt-px size-3.5 flex-shrink-0" aria-hidden="true" />
          <span>The agent keeps its own memory, apart from yours. You can see, delete or share each thing it remembers on its page.</span>
        </p>
        <label className="flex items-start gap-2 text-[12.5px] text-ink">
          <Switch checked={draft.readsUserMemory} onCheckedChange={(v) => set('readsUserMemory', v)} aria-label="Let this agent use my memory" className="mt-0.5" />
          <span>
            <span className="font-medium">Let it use my memory</span>{' '}
            <span className="text-ink-3">— what Digby remembers about you (preferences, people, past chats) is shared with this agent&apos;s runs.</span>
          </span>
        </label>
      </fieldset>}

      {/* Model — ADMIN ONLY. Never rendered for anyone else. */}
      {isAdmin && (
        <fieldset data-admin-model-field>
          <legend className={LEGEND}>Model <span className="ml-1 rounded-full border border-line px-1.5 py-0.5 align-middle text-[10px] font-medium text-ink-3">Admin</span></legend>
          <label htmlFor={`${ids}-model`} className="sr-only">Model</label>
          <select id={`${ids}-model`} value={draft.model} onChange={(e) => set('model', e.target.value)} className={cn(INPUT, 'bg-background')}>
            <option value="">Instance default</option>
            {draft.model && !(meta.models ?? []).some((m) => m.spec === draft.model) && <option value={draft.model}>{draft.model} (not currently offered)</option>}
            {(meta.models ?? []).map((m) => <option key={m.spec} value={m.spec}>{m.name}</option>)}
          </select>
          <p className={HELP}>Used only when the instance&apos;s model policy allows it. Ghost chats and sovereign instances never route to a model they don&apos;t allow. Hidden from everyone who isn&apos;t an admin.</p>
        </fieldset>
      )}

      {formError && <p role="alert" className="text-[12px] text-destructive">{formError}</p>}

      <div className="flex items-center gap-2 border-t border-line pt-4">
        <button type="submit" disabled={saving} className={BTN_PRIMARY}>
          {saving ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : initial ? <Check className="size-3.5" aria-hidden="true" /> : <Sparkles className="size-3.5" aria-hidden="true" />}
          {initial ? 'Save changes' : 'Create agent'}
        </button>
        <button type="button" onClick={onCancel} disabled={saving} className={BTN_GHOST}>Cancel</button>
      </div>
    </form>
  );
}
