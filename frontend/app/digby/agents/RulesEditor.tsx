'use client';

/**
 * The agent's own approval rules (SUP-2). They sit ON TOP of your rules in
 * Account → Approvals and can only make this agent MORE careful: every rule
 * here is Ask (a confirm card) or Hand off (it drafts, you do the last step).
 * Allow rules — fewer confirmations — live only in Account → Approvals.
 */

import { useId } from 'react';
import { Plus, ShieldCheck, Trash2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { NamedAgentMeta, NamedAgentRuleDecision, NamedAgentRuleInput } from '@/lib/api/named-agents';
import { NAMED_AGENT_LIMITS } from '@/lib/named-agents';
import { BTN_GHOST, ICON_BTN, INPUT } from './AgentBits';

const DECISIONS: Array<{ id: NamedAgentRuleDecision; label: string; hint: string }> = [
  { id: 'ask', label: 'Ask me first', hint: 'a confirm card; nothing happens until you approve' },
  { id: 'handoff', label: 'Hand it to me', hint: 'it prepares the draft; you do the last step' },
];

export function RulesEditor({ rules, categories, onChange, error }: {
  rules: NamedAgentRuleInput[];
  categories: NamedAgentMeta['ruleCategories'];
  onChange: (rules: NamedAgentRuleInput[]) => void;
  error?: string;
}) {
  const ids = useId();
  const usedCategories = new Set(rules.filter((r) => r.scope === 'category').map((r) => r.match));
  const firstFree = categories.find((c) => !usedCategories.has(c.id));
  const full = rules.length >= NAMED_AGENT_LIMITS.rulesMax;
  const set = (i: number, patch: Partial<NamedAgentRuleInput>) => onChange(rules.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const remove = (i: number) => onChange(rules.filter((_, j) => j !== i));
  const label = (id: string) => categories.find((c) => c.id === id)?.label ?? id;

  return (
    <div className="space-y-2" data-rules-editor>
      <p className="flex items-start gap-1.5 text-[11.5px] text-ink-3">
        <ShieldCheck className="mt-px size-3.5 flex-shrink-0" aria-hidden="true" />
        <span>These add to your own approval rules and can only make this agent more careful. When nobody is around (a scheduled run), an approval waits in your inbox.</span>
      </p>
      {rules.length > 0 && (
        <ul className="space-y-2" aria-label="This agent's approval rules">
          {rules.map((r, i) => (
            <li key={r.id ?? `new-${i}`} className="rounded-lg border border-line p-2.5" data-rule-row={r.scope}>
              <div className="flex flex-wrap items-center gap-2">
                {r.scope === 'category' ? (
                  <>
                    <label htmlFor={`${ids}-cat-${i}`} className="sr-only">Action type</label>
                    <select
                      id={`${ids}-cat-${i}`}
                      value={r.match}
                      onChange={(e) => set(i, { match: e.target.value })}
                      className={cn(INPUT, 'w-auto min-w-0 flex-1 bg-background')}
                    >
                      {categories.filter((c) => c.id === r.match || !usedCategories.has(c.id)).map((c) => (
                        <option key={c.id} value={c.id}>{c.label}</option>
                      ))}
                    </select>
                  </>
                ) : r.scope === 'tool' ? (
                  <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink">{r.match}</span>
                ) : (
                  <>
                    <label htmlFor={`${ids}-custom-${i}`} className="sr-only">Rule in your words</label>
                    <input
                      id={`${ids}-custom-${i}`}
                      value={r.match}
                      maxLength={NAMED_AGENT_LIMITS.ruleTextMax}
                      placeholder='e.g. "ask before emailing anyone outside acme.com"'
                      onChange={(e) => set(i, { match: e.target.value })}
                      className={cn(INPUT, 'min-w-0 flex-1')}
                    />
                  </>
                )}
                <label htmlFor={`${ids}-dec-${i}`} className="sr-only">Decision</label>
                <select
                  id={`${ids}-dec-${i}`}
                  value={r.decision}
                  onChange={(e) => set(i, { decision: e.target.value as NamedAgentRuleDecision })}
                  className={cn(INPUT, 'w-auto bg-background')}
                >
                  {DECISIONS.map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}
                </select>
                <button type="button" onClick={() => remove(i)} className={cn(ICON_BTN, 'hover:text-destructive')} aria-label={`Remove rule ${r.scope === 'category' ? label(r.match) : r.match || 'new rule'}`}>
                  <Trash2 className="size-3.5" aria-hidden="true" />
                </button>
              </div>
              {r.scope === 'category' && (
                <p className="mt-1 text-[11px] text-ink-3">{categories.find((c) => c.id === r.match)?.description}</p>
              )}
            </li>
          ))}
        </ul>
      )}
      {error && <p role="alert" className="text-[11.5px] text-destructive">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={full || !firstFree}
          onClick={() => firstFree && onChange([...rules, { scope: 'category', match: firstFree.id, decision: 'ask', note: null }])}
          className={BTN_GHOST}
        >
          <Plus className="size-3.5" aria-hidden="true" /> Rule for an action type
        </button>
        <button type="button" disabled={full} onClick={() => onChange([...rules, { scope: 'custom', match: '', decision: 'ask', note: null }])} className={BTN_GHOST}>
          <Plus className="size-3.5" aria-hidden="true" /> Rule in your words
        </button>
      </div>
      <p className="text-[11px] text-ink-3">{DECISIONS.map((d) => `${d.label}: ${d.hint}.`).join(' ')}</p>
    </div>
  );
}
