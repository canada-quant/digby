/**
 * SUP-1 — the DECISION RESOLVER: one consequential tool call → allow / ask /
 * hand-off (or the built-in refusal).
 *
 * PURE — no I/O, no imports beyond the categories leaf. Everything it needs
 * (the user's rules, which custom rules apply, the content-check findings, the
 * instance policy, the run's kind) is computed by the caller
 * (action-gate.ts) and passed in, so the whole matrix is unit-testable.
 *
 * ORDER (each step can only make the decision stricter, except a permitted
 * `allow`):
 *
 *   1. builtin            today's behaviour for this call in this run
 *                         ('deny' = a built-in refusal, e.g. a scheduled run
 *                         may not send from your Gmail — FINAL, nothing below
 *                         changes it).
 *   2. instance floor     the admin's per-category minimum (system setting
 *                         `action_rules_policy`). Raises the decision.
 *   3. kid account        a child account's runs ignore rules entirely (kids
 *                         cannot manage rules; nothing a rule says reaches a
 *                         kid run).
 *   4. per-action rule    the tool rule if one exists, else the category rule.
 *                         ask / hand-off raise the decision. allow LOWERS it to
 *                         'allow' only when ALL of these hold:
 *                           - the category is not never-auto-approvable;
 *                           - the instance permits allow rules and sets no
 *                             floor for the category;
 *                           - a real person's turn started the run (machine-
 *                             triggered runs — schedules, hooks, agent wakes —
 *                             keep the built-in rule), unless the category
 *                             opts in (`allowOnMachineRuns`: only signing in
 *                             with a saved login, where the owner's explicit
 *                             Allow is the one way an unattended run may use
 *                             one);
 *                           - the coding session's permission mode is Auto
 *                             (Ask and Plan are never loosened).
 *   5. custom rules       every custom rule that applies raises the decision
 *                         to its own (ask / hand-off) — never lowers it.
 *   6. content check      any finding forces at least 'ask'.
 *
 * An equal-strength rule still OWNS the decision (source 'user_rule' etc.):
 * a user who said "ask" for a category gets a card even where the built-in
 * gate would have waived it (an autonomy grant, Auto-mode coding) — the
 * caller reads `source !== 'builtin'` as "a rule demands this".
 */

import {
  type ActionCategory,
  type ActionDecision,
  categoryDef,
  DECISION_LABEL,
  DECISION_RANK,
  NEVER_AUTO_APPROVABLE_CATEGORIES,
} from './action-categories';

export type BuiltinDecision = ActionDecision | 'deny';
export type ResolutionSource = 'builtin' | 'instance' | 'user_rule' | 'custom_rule' | 'content_check';

export interface PolicyRule {
  id: string;
  scope: 'tool' | 'category' | 'custom';
  match: string;
  decision: ActionDecision;
  note?: string | null;
}

/** The instance (admin) policy — system setting `action_rules_policy`. */
export interface InstancePolicy {
  /** false = no user `allow` rule applies on this instance. Default true. */
  allowRules?: boolean;
  /** Per-category minimum decision for every user. */
  floors?: Partial<Record<ActionCategory, 'ask' | 'handoff'>>;
}

export interface CustomRuleHit {
  rule: PolicyRule;
  /** Why it applies (keyword match / the judge / could not check — asking to be safe). */
  why: string;
  /**
   * SUP-2: the card's "why this asked" line when the hit is NOT one of the
   * user's own custom rules (a named agent's tighten-only rule). Absent = the
   * user's rule, phrased exactly as before.
   */
  label?: string;
}

export interface ResolveInput {
  tool: string;
  category: ActionCategory;
  builtin: BuiltinDecision;
  rules: readonly PolicyRule[];
  customHits?: readonly CustomRuleHit[];
  contentFindings?: readonly string[];
  instance?: InstancePolicy;
  isChild?: boolean;
  /** No real person's turn behind this run (schedule / hook / agent wake / machine-classified). */
  machineTriggered: boolean;
  /** The coding session's permission mode; undefined on chat runs. */
  permissionMode?: 'auto' | 'ask' | 'plan' | string;
}

export interface Resolution {
  decision: BuiltinDecision;
  source: ResolutionSource;
  rule?: PolicyRule;
  /** Human-readable "why this card asked" — undefined for the built-in decision. */
  triggeredBy?: string;
  /** Rules that matched but were clamped, and other notes (for logs / the card). */
  notes: string[];
  findings: string[];
}

const rank = (d: BuiltinDecision): number => DECISION_RANK[d];

/** Why an `allow` rule cannot apply here, or null when it may. Exported for the UI listing. */
export function allowBlockedReason(input: {
  category: ActionCategory;
  instance?: InstancePolicy;
  isChild?: boolean;
  machineTriggered?: boolean;
  permissionMode?: string;
}): string | null {
  if (NEVER_AUTO_APPROVABLE_CATEGORIES.has(input.category) || categoryDef(input.category).neverAutoApprovable) {
    return `Digby never auto-approves ${categoryDef(input.category).label.toLowerCase()}`;
  }
  if (input.instance?.allowRules === false) return 'your admin has turned off Allow rules on this instance';
  if (input.instance?.floors?.[input.category]) return `your admin requires at least ${DECISION_LABEL[input.instance.floors[input.category]!]} here`;
  if (input.isChild) return 'rules do not apply to child accounts';
  if (input.machineTriggered && !categoryDef(input.category).allowOnMachineRuns) return 'Allow covers only your own turns — scheduled and automatic runs keep the built-in rule';
  if (input.permissionMode && input.permissionMode !== 'auto') return `the session's ${input.permissionMode === 'plan' ? 'Plan' : 'Ask'} mode still applies`;
  return null;
}

export function describeRule(rule: PolicyRule): string {
  if (rule.scope === 'custom') return `your rule "${rule.match}"`;
  const what = rule.scope === 'category' ? categoryDef(rule.match as ActionCategory)?.label ?? rule.match : rule.match;
  return `your rule: ${what} → ${DECISION_LABEL[rule.decision]}`;
}

export function resolveActionDecision(input: ResolveInput): Resolution {
  const notes: string[] = [];
  const findings = [...(input.contentFindings ?? [])];
  let decision: BuiltinDecision = input.builtin;
  let source: ResolutionSource = 'builtin';
  let rule: PolicyRule | undefined;
  let triggeredBy: string | undefined;

  // 1. A built-in refusal is final.
  if (decision === 'deny') return { decision, source, notes: ['built-in refusal'], findings };

  // 2. Instance floor.
  const floor = input.instance?.floors?.[input.category];
  if (floor && rank(floor) >= rank(decision)) {
    decision = floor;
    source = 'instance';
    triggeredBy = `Your admin's policy: ${categoryDef(input.category).label} → ${DECISION_LABEL[floor]}`;
  }

  // 3. Kid accounts: rules never apply.
  const rules = input.isChild ? [] : input.rules;
  if (input.isChild && input.rules.length) notes.push('child account — rules ignored');

  // 4. Per-action rule — the tool rule beats the category rule.
  const actionRule = rules.find((r) => r.scope === 'tool' && r.match === input.tool)
    ?? rules.find((r) => r.scope === 'category' && r.match === input.category);
  if (actionRule) {
    if (actionRule.decision === 'allow') {
      const blocked = allowBlockedReason({ category: input.category, instance: input.instance, isChild: input.isChild, machineTriggered: input.machineTriggered, permissionMode: input.permissionMode });
      if (blocked) notes.push(`allow rule not applied: ${blocked}`);
      else if (rank(decision) > rank('allow')) {
        decision = 'allow';
        source = 'user_rule';
        rule = actionRule;
        triggeredBy = undefined;
      }
    } else if (rank(actionRule.decision) >= rank(decision)) {
      decision = actionRule.decision;
      source = 'user_rule';
      rule = actionRule;
      triggeredBy = `${capitalize(describeRule(actionRule))}${actionRule.note ? ` (${actionRule.note})` : ''}`;
    }
  }

  // 5. Custom rules — only ever tighten.
  for (const hit of input.customHits ?? []) {
    if (input.isChild) break;
    const d = hit.rule.decision === 'handoff' ? 'handoff' : 'ask';
    if (rank(d) > rank(decision) || (rank(d) === rank(decision) && source === 'builtin')) {
      decision = d;
      source = 'custom_rule';
      rule = hit.rule;
      // A user's rule reads exactly as before; a labelled (named-agent) rule drops the bare "matched".
      const named = hit.label ?? `Your rule: "${hit.rule.match}"`;
      const why = hit.why && !(hit.label && hit.why === 'matched') ? ` — ${hit.why}` : '';
      triggeredBy = `${named}${why}`;
    }
  }

  // 6. Content check — a finding forces at least ask.
  if (findings.length) {
    const line = `Content check: ${findings.join('; ')}`;
    if (rank(decision) < rank('ask')) {
      decision = 'ask';
      source = 'content_check';
      rule = undefined;
      triggeredBy = line;
    } else if (source === 'builtin') {
      source = 'content_check';
      triggeredBy = line;
    } else {
      triggeredBy = triggeredBy ? `${triggeredBy}. ${line}` : line;
    }
  }

  return { decision, source, ...(rule ? { rule } : {}), ...(triggeredBy ? { triggeredBy } : {}), notes, findings };
}

function capitalize(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}
