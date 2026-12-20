'use client';

/**
 * Account → Approvals (SUP-1) — when Digby acts, asks, or hands an action to
 * you.
 *
 * Per category (sending email, posting, schedules, …) the person picks
 * Default (today's built-in behaviour), Allow, Ask or Hand off — only the
 * options the category offers. Payments, deleting data, sharing publicly and
 * access / security never offer Allow. Below: the person's own plain-language
 * rules ("show me drafts before sending"), which can only make Digby more
 * careful, plus any per-tool rules with a way to remove them.
 *
 * Choosing an option saves at once (the latest choice wins if several land
 * while a save is in flight). Rule text is shown as React text — never
 * rendered as HTML. Child accounts never reach this tab (the account page
 * bounces them, and the API refuses them).
 */

import { useEffect, useId, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Loader2, Pencil, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { LoadErrorState } from '@/components/ui/load-error-state';
import {
  actionRuleErrorMessage,
  actionRulesApi,
  DECISION_HELP,
  DECISION_LABEL,
  type ActionCategory,
  type ActionDecision,
  type ActionRule,
} from '@/lib/api/action-rules';
import { CommerceLimitsSection } from './CommerceLimitsSection';

const INPUT =
  'w-full rounded-md border border-border bg-transparent px-2.5 py-1.5 text-sm outline-none focus:border-brand-ring ' +
  'aria-[invalid=true]:border-destructive';
const BTN_PRIMARY =
  'inline-flex items-center gap-1.5 rounded-md bg-brand px-3 py-1.5 text-xs text-brand-foreground disabled:opacity-40';
const BTN_GHOST =
  'inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs hover:bg-muted disabled:opacity-40';
const ICON_BTN = 'rounded p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground';

type Choice = ActionDecision | 'default';

const httpStatus = (err: unknown) => (err as { response?: { status?: number } })?.response?.status;

/** The options a category's control shows: Default first, then every decision the category offers that differs from it. Pure. */
export function categoryChoices(c: ActionCategory): Choice[] {
  return ['default', ...c.decisions.filter((d) => d !== c.builtin)];
}

/** The explanation line under a category. Pure. */
export function categoryExplanation(c: ActionCategory, rule: ActionRule | undefined): string {
  const parts: string[] = [];
  parts.push(rule ? `Your rule: ${DECISION_HELP[rule.decision]}` : `Default: ${c.builtinNote}`);
  if (c.neverAutoApprovable) parts.push('Digby always asks for this — a rule can only make it stricter.');
  else if (c.allowBlocked && c.decisions.includes('allow')) parts.push(`Allow is unavailable: ${c.allowBlocked}.`);
  if (c.instanceFloor) parts.push(`Your admin requires at least ${DECISION_LABEL[c.instanceFloor]} here.`);
  if (rule?.decision === 'allow') {
    parts.push(c.allowOnMachineRuns
      ? 'Allow here also covers scheduled and automatic runs.'
      : 'Allow covers only your own turns — scheduled runs keep the default.');
  }
  if (c.contentCheck) parts.push('A content check still runs first; anything it finds asks you.');
  return parts.join(' ');
}

interface CategoryRowProps {
  category: ActionCategory;
  rule: ActionRule | undefined;
  saving: boolean;
  onChoose: (c: ActionCategory, choice: Choice) => void;
}

function CategoryRow({ category: c, rule, saving, onChoose }: CategoryRowProps) {
  const ids = useId();
  const current: Choice = rule ? rule.decision : 'default';
  const choices = categoryChoices(c);
  const labelFor = (ch: Choice) => (ch === 'default' ? `Default (${DECISION_LABEL[c.builtin]})` : DECISION_LABEL[ch]);
  const disabledReason = (ch: Choice) => (ch === 'allow' && c.allowBlocked ? c.allowBlocked : null);

  return (
    <li data-category-row={c.id} className="rounded-lg border border-border px-3 py-2.5">
      <fieldset aria-describedby={`${ids}-note`} className="min-w-0">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1 basis-56">
            <legend className="text-xs font-medium">{c.label}</legend>
            <p className="mt-0.5 text-[11.5px] text-muted-foreground">{c.description}</p>
          </div>
          <div className="flex items-center gap-1.5">
            {saving && <Loader2 className="size-3.5 animate-spin text-muted-foreground" aria-label="Saving" />}
            <div className="inline-flex flex-wrap rounded-md border border-border p-0.5" data-choices={c.id}>
              {choices.map((ch) => {
                const reason = disabledReason(ch);
                const checked = current === ch;
                return (
                  <label
                    key={ch}
                    title={reason ?? undefined}
                    className={cn(
                      'relative cursor-pointer rounded px-2.5 py-1 text-[12px] transition-colors focus-within:ring-2 focus-within:ring-brand-ring',
                      checked ? 'bg-brand-soft font-medium text-foreground' : 'text-muted-foreground hover:bg-muted',
                      reason && 'cursor-not-allowed opacity-40',
                    )}
                  >
                    <input
                      type="radio"
                      name={`${ids}-choice`}
                      value={ch}
                      checked={checked}
                      disabled={!!reason}
                      onChange={() => onChoose(c, ch)}
                      className="sr-only"
                      aria-describedby={reason ? `${ids}-note` : undefined}
                    />
                    {labelFor(ch)}
                  </label>
                );
              })}
            </div>
          </div>
        </div>
        <p id={`${ids}-note`} className="mt-1.5 text-[11.5px] text-muted-foreground">{categoryExplanation(c, rule)}</p>
      </fieldset>
    </li>
  );
}

export interface CustomRuleFormProps {
  initial?: ActionRule;
  limits: { customMax: number; noteMax: number };
  onSave: (draft: { match: string; decision: ActionDecision; note: string | null }) => Promise<void>;
  onCancel: () => void;
}

/** Client-side bounds (the server re-checks every one). Pure. */
export function validateCustomRule(d: { match: string; note: string | null }, limits: { customMax: number; noteMax: number }): { match?: string; note?: string } {
  const errs: { match?: string; note?: string } = {};
  if (!d.match.trim()) errs.match = 'Write the rule, for example "show me drafts before sending".';
  else if (/[\r\n]/.test(d.match)) errs.match = 'Keep the rule on one line.';
  else if (d.match.trim().length > limits.customMax) errs.match = `Keep the rule under ${limits.customMax} characters.`;
  if (d.note && d.note.trim().length > limits.noteMax) errs.note = `Keep the note under ${limits.noteMax} characters.`;
  return errs;
}

export function CustomRuleForm({ initial, limits, onSave, onCancel }: CustomRuleFormProps) {
  const ids = useId();
  const [match, setMatch] = useState(initial?.match ?? '');
  const [decision, setDecision] = useState<ActionDecision>(initial?.decision === 'handoff' ? 'handoff' : 'ask');
  const [note, setNote] = useState(initial?.note ?? '');
  const [errors, setErrors] = useState<{ match?: string; note?: string }>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const matchRef = useRef<HTMLInputElement>(null);
  const noteRef = useRef<HTMLInputElement>(null);

  useEffect(() => { matchRef.current?.focus(); }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const draft = { match: match.trim(), decision, note: note.trim() ? note.trim() : null };
    const errs = validateCustomRule(draft, limits);
    setErrors(errs);
    setFormError(null);
    if (errs.match) { matchRef.current?.focus(); return; }
    if (errs.note) { noteRef.current?.focus(); return; }
    setSaving(true);
    try {
      await onSave(draft);
    } catch (err) {
      const message = actionRuleErrorMessage(err, 'Could not save the rule. Try again.');
      if (httpStatus(err) === 409) { setErrors({ match: message }); matchRef.current?.focus(); }
      else setFormError(message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      data-custom-rule-form={initial ? 'edit' : 'new'}
      onSubmit={submit}
      noValidate
      className="space-y-3 rounded-xl border border-border p-3"
      aria-label={initial ? 'Edit rule' : 'New rule'}
    >
      <div>
        <label htmlFor={`${ids}-match`} className="mb-1 block text-xs font-medium">Rule</label>
        <input
          ref={matchRef}
          id={`${ids}-match`}
          value={match}
          maxLength={limits.customMax + 50}
          placeholder="e.g. Show me drafts before sending"
          onChange={(e) => setMatch(e.target.value)}
          aria-invalid={!!errors.match}
          aria-describedby={`${ids}-match-help${errors.match ? ` ${ids}-match-error` : ''}`}
          className={INPUT}
        />
        <p id={`${ids}-match-help`} className="mt-1 text-[11.5px] text-muted-foreground">
          Plain words. Name the action, a channel (#general), a person or a domain (outside acme.com).
        </p>
        {errors.match && <p id={`${ids}-match-error`} role="alert" className="mt-1 text-[11.5px] text-destructive">{errors.match}</p>}
      </div>

      <fieldset>
        <legend className="mb-1 block text-xs font-medium">When it applies</legend>
        <div className="flex flex-wrap gap-2">
          {(['ask', 'handoff'] as const).map((d) => (
            <label
              key={d}
              className={cn(
                'flex cursor-pointer items-start gap-2 rounded-lg border px-3 py-2 text-xs focus-within:ring-2 focus-within:ring-brand-ring',
                decision === d ? 'border-brand-accent bg-brand-soft' : 'border-border hover:bg-muted/50',
              )}
            >
              <input type="radio" name={`${ids}-decision`} value={d} checked={decision === d} onChange={() => setDecision(d)} className="mt-0.5 accent-brand-accent" />
              <span className="flex flex-col">
                <span className="font-medium">{DECISION_LABEL[d]}</span>
                <span className="text-[11.5px] text-muted-foreground">{DECISION_HELP[d]}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      <div>
        <label htmlFor={`${ids}-note`} className="mb-1 block text-xs font-medium">Note (optional)</label>
        <input
          ref={noteRef}
          id={`${ids}-note`}
          value={note}
          maxLength={limits.noteMax + 20}
          placeholder="Why this rule exists"
          onChange={(e) => setNote(e.target.value)}
          aria-invalid={!!errors.note}
          aria-describedby={errors.note ? `${ids}-note-error` : undefined}
          className={INPUT}
        />
        {errors.note && <p id={`${ids}-note-error`} role="alert" className="mt-1 text-[11.5px] text-destructive">{errors.note}</p>}
      </div>

      {formError && <p role="alert" className="text-[12px] text-destructive">{formError}</p>}

      <div className="flex items-center gap-2">
        <button type="submit" disabled={saving} className={BTN_PRIMARY}>
          {saving && <Loader2 className="size-3.5 animate-spin" />}
          {initial ? 'Save changes' : 'Save rule'}
        </button>
        <button type="button" onClick={onCancel} disabled={saving} className={BTN_GHOST}>Cancel</button>
      </div>
    </form>
  );
}

export function ApprovalsTab() {
  const [categories, setCategories] = useState<ActionCategory[] | null>(null);
  const [rules, setRules] = useState<ActionRule[]>([]);
  const [limit, setLimit] = useState(100);
  const [limits, setLimits] = useState({ customMax: 500, noteMax: 280 });
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [savingCategory, setSavingCategory] = useState<Record<string, boolean>>({});
  /** 'new', a custom rule id being edited, or null. */
  const [editing, setEditing] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  // Latest-choice-wins per category while a save is in flight.
  const desired = useRef<Record<string, Choice>>({});
  const inflight = useRef<Record<string, boolean>>({});
  const rulesRef = useRef<ActionRule[]>([]);
  rulesRef.current = rules;

  const load = () => {
    setLoading(true);
    setLoadError(false);
    actionRulesApi.list()
      .then((r) => { setCategories(r.categories); setRules(r.rules); setLimit(r.limit); setLimits(r.limits); })
      .catch(() => setLoadError(true))
      .finally(() => setLoading(false));
  };
  useEffect(() => { load(); }, []);

  const categoryRule = (id: string) => rulesRef.current.find((r) => r.scope === 'category' && r.match === id);
  const customRules = rules.filter((r) => r.scope === 'custom');
  const toolRules = rules.filter((r) => r.scope === 'tool');
  const atCap = rules.length >= limit;

  const applyChoice = async (c: ActionCategory) => {
    if (inflight.current[c.id]) return;
    inflight.current[c.id] = true;
    setSavingCategory((s) => ({ ...s, [c.id]: true }));
    try {
      // Loop until the saved state matches the latest choice.
      for (let i = 0; i < 5; i++) {
        const want = desired.current[c.id];
        const existing = categoryRule(c.id);
        const have: Choice = existing ? existing.decision : 'default';
        if (want === undefined || want === have) break;
        if (want === 'default') {
          await actionRulesApi.remove(existing!.id).catch((err) => { if (httpStatus(err) !== 404) throw err; });
          setRules((cur) => cur.filter((r) => r.id !== existing!.id));
          rulesRef.current = rulesRef.current.filter((r) => r.id !== existing!.id);
        } else if (existing) {
          const saved = await actionRulesApi.update(existing.id, { decision: want });
          setRules((cur) => cur.map((r) => (r.id === saved.id ? saved : r)));
          rulesRef.current = rulesRef.current.map((r) => (r.id === saved.id ? saved : r));
        } else {
          const saved = await actionRulesApi.create({ scope: 'category', match: c.id, decision: want });
          setRules((cur) => [...cur, saved]);
          rulesRef.current = [...rulesRef.current, saved];
        }
      }
      const after = categoryRule(c.id);
      toast.success(`${c.label}: ${after ? DECISION_LABEL[after.decision] : 'back to default'}`);
    } catch (err) {
      const after = categoryRule(c.id);
      desired.current[c.id] = after ? after.decision : 'default';
      toast.error(actionRuleErrorMessage(err, `Could not save the rule for ${c.label.toLowerCase()}.`));
    } finally {
      inflight.current[c.id] = false;
      setSavingCategory((s) => ({ ...s, [c.id]: false }));
    }
  };

  const choose = (c: ActionCategory, choice: Choice) => {
    desired.current[c.id] = choice;
    void applyChoice(c);
  };

  const saveCustom = async (draft: { match: string; decision: ActionDecision; note: string | null }, id?: string) => {
    const saved = id
      ? await actionRulesApi.update(id, draft)
      : await actionRulesApi.create({ scope: 'custom', ...draft });
    setRules((cur) => (id ? cur.map((r) => (r.id === id ? saved : r)) : [...cur, saved]));
    setEditing(null);
    toast.success(id ? 'Rule saved' : 'Rule added');
  };

  const remove = async (rule: ActionRule) => {
    setDeleting(rule.id);
    try {
      await actionRulesApi.remove(rule.id);
      setRules((cur) => cur.filter((r) => r.id !== rule.id));
      toast.message('Rule deleted');
    } catch (err) {
      if (httpStatus(err) === 404) setRules((cur) => cur.filter((r) => r.id !== rule.id));
      else toast.error(actionRuleErrorMessage(err, 'Could not delete the rule.'));
    } finally {
      setDeleting(null);
      setConfirmingDelete(null);
    }
  };

  const deleteConfirm = (rule: ActionRule, what: string) => confirmingDelete === rule.id && (
    <div role="group" aria-label={`Confirm deleting ${what}`} className="mt-2 flex flex-wrap items-center gap-2 rounded-md bg-muted/60 px-2.5 py-2 text-xs">
      <span>Delete this rule? That action goes back to the default.</span>
      <span className="flex-1" />
      <button
        type="button"
        onClick={() => void remove(rule)}
        disabled={deleting === rule.id}
        className="inline-flex items-center gap-1.5 rounded-md bg-destructive px-2.5 py-1 text-xs text-destructive-foreground disabled:opacity-40"
      >
        {deleting === rule.id && <Loader2 className="size-3.5 animate-spin" />} Delete
      </button>
      <button type="button" onClick={() => setConfirmingDelete(null)} className={BTN_GHOST}>Cancel</button>
    </div>
  );

  if (loading && !categories) {
    return (
      <div role="status" aria-label="Loading approvals" className="flex items-center justify-center py-16 text-muted-foreground">
        <Loader2 className="size-5 animate-spin" />
      </div>
    );
  }

  return (
    <div className="max-w-2xl space-y-8" data-approvals-tab>
      <div>
        <div className="mb-1 flex items-center gap-2">
          <ShieldCheck className="size-4 text-brand-accent" aria-hidden="true" />
          <h2 className="text-sm font-semibold">Approvals</h2>
        </div>
        <p className="text-xs text-muted-foreground">
          Choose when Digby acts for you, when it asks first, and when it hands the last step to you. Allow skips the
          confirm card on your own turns only; scheduled and automatic runs keep the default (signing in with a saved
          login is the one exception). Rules never loosen
          what your admin, a kid account or a coding session&apos;s Ask and Plan modes require, and Digby always asks
          before payments, deleting data, sharing publicly or changing access.
        </p>
      </div>

      {loadError && !categories ? (
        <LoadErrorState message="Couldn't load your approval rules." onRetry={load} retrying={loading} className="py-6" />
      ) : (
        <>
          <section aria-labelledby="approvals-categories-heading" className="space-y-3">
            <h3 id="approvals-categories-heading" className="text-xs font-semibold">Actions</h3>
            <ul className="space-y-1.5" aria-label="Action categories">
              {(categories ?? []).map((c) => (
                <CategoryRow
                  key={c.id}
                  category={c}
                  rule={rules.find((r) => r.scope === 'category' && r.match === c.id)}
                  saving={!!savingCategory[c.id]}
                  onChoose={choose}
                />
              ))}
            </ul>
          </section>

          <section aria-labelledby="approvals-custom-heading" className="space-y-3">
            <div>
              <h3 id="approvals-custom-heading" className="text-xs font-semibold">Your own rules</h3>
              <p className="mt-0.5 text-[11.5px] text-muted-foreground">
                Write a rule in plain words, like &ldquo;show me drafts before sending&rdquo; or &ldquo;never post to #general
                without asking&rdquo;. Digby checks each action against your rules. A rule can only make Digby more careful.
              </p>
            </div>

            {editing !== 'new' && (
              <div className="flex flex-wrap items-center gap-3">
                <button type="button" onClick={() => { setEditing('new'); setConfirmingDelete(null); }} disabled={atCap} className={BTN_PRIMARY}>
                  <Plus className="size-3.5" /> New rule
                </button>
                <span className="text-[11.5px] text-muted-foreground tabular-nums">{rules.length} of {limit} rules</span>
              </div>
            )}
            {atCap && editing !== 'new' && (
              <p className="text-[11.5px] text-muted-foreground">You have {limit} rules, the most you can keep. Delete one to add another.</p>
            )}
            {editing === 'new' && <CustomRuleForm limits={limits} onSave={(d) => saveCustom(d)} onCancel={() => setEditing(null)} />}

            {customRules.length === 0 ? (
              editing !== 'new' && <p className="text-xs text-muted-foreground">No rules of your own yet.</p>
            ) : (
              <ul className="space-y-1.5" aria-label="Your own rules">
                {customRules.map((rule) => (
                  editing === rule.id ? (
                    <li key={rule.id}>
                      <CustomRuleForm initial={rule} limits={limits} onSave={(d) => saveCustom(d, rule.id)} onCancel={() => setEditing(null)} />
                    </li>
                  ) : (
                    <li key={rule.id} data-custom-rule={rule.id} className="rounded-lg border border-border px-3 py-2.5">
                      <div className="flex items-start gap-2">
                        <p className="min-w-0 flex-1 break-words text-xs">{rule.match}</p>
                        <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium text-foreground">{DECISION_LABEL[rule.decision]}</span>
                        <button type="button" onClick={() => { setEditing(rule.id); setConfirmingDelete(null); }} aria-label={`Edit rule: ${rule.match}`} title="Edit" className={ICON_BTN}>
                          <Pencil className="size-3.5" />
                        </button>
                        <button type="button" onClick={() => setConfirmingDelete(rule.id)} aria-label={`Delete rule: ${rule.match}`} title="Delete" className={cn(ICON_BTN, 'hover:text-destructive')}>
                          <Trash2 className="size-3.5" />
                        </button>
                      </div>
                      {rule.note && <p className="mt-1 break-words text-[11.5px] text-muted-foreground">Note: {rule.note}</p>}
                      {rule.interpretation && (
                        <p className={cn('mt-1 text-[11.5px]', rule.interpretation.loosening ? 'text-destructive' : 'text-muted-foreground')}>
                          {rule.interpretation.summary}
                        </p>
                      )}
                      {deleteConfirm(rule, rule.match)}
                    </li>
                  )
                ))}
              </ul>
            )}
          </section>

          {toolRules.length > 0 && (
            <section aria-labelledby="approvals-tool-heading" className="space-y-3">
              <h3 id="approvals-tool-heading" className="text-xs font-semibold">Rules for single tools</h3>
              <ul className="space-y-1.5" aria-label="Rules for single tools">
                {toolRules.map((rule) => (
                  <li key={rule.id} data-tool-rule={rule.match} className="rounded-lg border border-border px-3 py-2.5">
                    <div className="flex items-center gap-2">
                      <code className="min-w-0 flex-1 truncate font-mono text-xs">{rule.match}</code>
                      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium text-foreground">{DECISION_LABEL[rule.decision]}</span>
                      <button type="button" onClick={() => setConfirmingDelete(rule.id)} aria-label={`Delete rule for ${rule.match}`} title="Delete" className={cn(ICON_BTN, 'hover:text-destructive')}>
                        <Trash2 className="size-3.5" />
                      </button>
                    </div>
                    {deleteConfirm(rule, rule.match)}
                  </li>
                ))}
              </ul>
            </section>
          )}

          <CommerceLimitsSection />
        </>
      )}
    </div>
  );
}
