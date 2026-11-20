/**
 * SUP-2 named agents — the agent's APPROVAL RULES: validation, the defensive
 * read of the stored JSON, and how they apply to one call. PURE (imports only
 * the SUP-1 leaves), so action-rules/action-gate.ts can use it at the dispatch
 * seam without a database chain.
 *
 * TIGHTEN-ONLY, by construction:
 *   - an agent rule's decision is 'ask' or 'handoff' — never 'allow' (refused
 *     on write; dropped on read if one were ever stored);
 *   - at decision time an agent rule is NOT a "per-action rule" (the resolver's
 *     step 4, the only step where a user's `allow` may lower a decision) — it
 *     enters as a CustomRuleHit (step 5), which can only RAISE the decision.
 *     So an agent rule can never loosen the owner's rules, the instance floor,
 *     the never-auto-approvable categories, Ask / Plan modes or the built-in
 *     refusal: the user's rules resolve exactly as before and the agent's are
 *     layered on top (pinned by named-agent-rules.test.ts).
 *   - plain-language agent rules that read as a request to ask LESS are
 *     refused on write (SUP-1 stores them flagged; an agent has no reason to).
 */

import {
  categorizeTool,
  categoryDef,
  isActionCategory,
  TOOL_CATEGORY,
  DECISION_LABEL,
  type ActionCategory,
} from '../action-rules/action-categories';
import { interpretCustomRule, matchCustomRule, parseCustomRule, type ActionDescriptor } from '../action-rules/custom-rules';
import type { CustomRuleHit, PolicyRule } from '../action-rules/action-policy';
import { NAMED_AGENT_LIMITS } from './named-agent-limits';

export const NAMED_AGENT_RULE_SCOPES = ['tool', 'category', 'custom'] as const;
export type NamedAgentRuleScope = (typeof NAMED_AGENT_RULE_SCOPES)[number];
/** An agent rule can only make Digby MORE careful. */
export const NAMED_AGENT_RULE_DECISIONS = ['ask', 'handoff'] as const;
export type NamedAgentRuleDecision = (typeof NAMED_AGENT_RULE_DECISIONS)[number];

export interface NamedAgentRule {
  id: string;
  scope: NamedAgentRuleScope;
  match: string;
  decision: NamedAgentRuleDecision;
  note: string | null;
}

export interface NamedAgentRuleInput {
  id?: string;
  scope: NamedAgentRuleScope;
  match: string;
  decision: string;
  note?: string | null;
}

const isScope = (v: unknown): v is NamedAgentRuleScope => typeof v === 'string' && (NAMED_AGENT_RULE_SCOPES as readonly string[]).includes(v);
const isTightDecision = (v: unknown): v is NamedAgentRuleDecision => typeof v === 'string' && (NAMED_AGENT_RULE_DECISIONS as readonly string[]).includes(v);

/** The category a tool-scope rule governs (validates the tool name). */
function toolCategory(tool: string): ActionCategory | null {
  return TOOL_CATEGORY[tool] ?? categorizeTool(tool);
}

/**
 * Validate ONE rule the owner is saving. Returns the normalized rule or the
 * sentence the UI shows. `makeId` mints an id for a new rule.
 */
export function validateNamedAgentRule(input: NamedAgentRuleInput, makeId: () => string): { ok: true; rule: NamedAgentRule } | { ok: false; error: string } {
  const match = String(input?.match ?? '').trim();
  const note = input?.note == null ? null : String(input.note).trim() || null;
  if (input?.decision === 'allow') return { ok: false, error: 'An agent rule can only make this agent more careful: choose Ask or Hand off. Allow rules live in Account → Approvals.' };
  if (!isTightDecision(input?.decision)) return { ok: false, error: 'Decision must be ask or handoff' };
  if (note && note.length > NAMED_AGENT_LIMITS.ruleNoteMax) return { ok: false, error: `Note must be at most ${NAMED_AGENT_LIMITS.ruleNoteMax} characters` };
  const id = typeof input.id === 'string' && /^[a-z0-9_-]{4,64}$/i.test(input.id) ? input.id : makeId();
  if (input.scope === 'category') {
    if (!isActionCategory(match)) return { ok: false, error: `Unknown action category "${match.slice(0, 60)}"` };
    if (!categoryDef(match).decisions.includes(input.decision)) return { ok: false, error: `${categoryDef(match).label} can't be set to ${input.decision}` };
    return { ok: true, rule: { id, scope: 'category', match, decision: input.decision, note } };
  }
  if (input.scope === 'tool') {
    const cat = toolCategory(match);
    if (!cat) return { ok: false, error: `"${match.slice(0, 80)}" is not an action Digby asks about` };
    return { ok: true, rule: { id, scope: 'tool', match, decision: input.decision, note } };
  }
  if (input.scope === 'custom') {
    if (!match) return { ok: false, error: 'Write the rule, for example "show me drafts before sending"' };
    if (match.length > NAMED_AGENT_LIMITS.ruleTextMax) return { ok: false, error: `A rule must be at most ${NAMED_AGENT_LIMITS.ruleTextMax} characters` };
    if (interpretCustomRule(match).loosening) return { ok: false, error: 'That rule reads as a request to ask less. An agent rule can only make this agent more careful.' };
    return { ok: true, rule: { id, scope: 'custom', match, decision: input.decision, note } };
  }
  return { ok: false, error: 'Scope must be tool, category or custom' };
}

/**
 * Validate the whole list the owner is saving: each rule, the cap, and no
 * duplicate (scope, match). Returns the normalized list or the first error.
 */
export function validateNamedAgentRules(inputs: readonly NamedAgentRuleInput[], makeId: () => string): { ok: true; rules: NamedAgentRule[] } | { ok: false; error: string } {
  if (!Array.isArray(inputs)) return { ok: false, error: 'Rules must be a list' };
  if (inputs.length > NAMED_AGENT_LIMITS.rulesMax) return { ok: false, error: `An agent can have up to ${NAMED_AGENT_LIMITS.rulesMax} rules` };
  const out: NamedAgentRule[] = [];
  const seen = new Set<string>();
  for (const input of inputs) {
    const v = validateNamedAgentRule(input, makeId);
    if (!v.ok) return v;
    const key = `${v.rule.scope}:${v.rule.scope === 'custom' ? v.rule.match.toLowerCase() : v.rule.match}`;
    if (seen.has(key)) return { ok: false, error: v.rule.scope === 'custom' ? 'That rule is listed twice.' : `There are two rules for ${v.rule.match}. Keep one.` };
    seen.add(key);
    if (out.some((r) => r.id === v.rule.id)) v.rule.id = makeId();
    out.push(v.rule);
  }
  return { ok: true, rules: out };
}

/**
 * The stored JSON, read defensively: unknown scopes, an `allow` (which no
 * write path produces) and malformed rows are DROPPED — dropping a rule can
 * only fall back to the owner's own rules, and an `allow` must never apply.
 */
export function normalizeNamedAgentRules(raw: unknown): NamedAgentRule[] {
  if (!Array.isArray(raw)) return [];
  const out: NamedAgentRule[] = [];
  for (const r of raw.slice(0, NAMED_AGENT_LIMITS.rulesMax)) {
    if (!r || typeof r !== 'object') continue;
    const x = r as Record<string, unknown>;
    if (!isScope(x.scope) || !isTightDecision(x.decision)) continue;
    const match = typeof x.match === 'string' ? x.match.trim() : '';
    if (!match) continue;
    out.push({
      id: typeof x.id === 'string' && x.id ? x.id : `r${out.length}`,
      scope: x.scope,
      match,
      decision: x.decision,
      note: typeof x.note === 'string' && x.note.trim() ? x.note.trim() : null,
    });
  }
  return out;
}

/** The SUP-1 PolicyRule shape (what the resolver and the judge read). */
export function asPolicyRule(r: NamedAgentRule): PolicyRule {
  return { id: `agent:${r.id}`, scope: r.scope, match: r.match, decision: r.decision, note: r.note };
}

/** One line naming the rule for a confirm card ("why this asked"). */
export function describeNamedAgentRule(agentName: string, r: NamedAgentRule): string {
  const who = `The agent "${agentName.replace(/\s+/g, ' ').slice(0, NAMED_AGENT_LIMITS.nameMax)}"`;
  if (r.scope === 'custom') return `${who}'s rule: "${r.match}"`;
  const what = r.scope === 'category' ? categoryDef(r.match as ActionCategory)?.label ?? r.match : r.match;
  return `${who}'s rule: ${what} → ${DECISION_LABEL[r.decision]}${r.note ? ` (${r.note})` : ''}`;
}

/**
 * Which of the agent's rules apply to this call. Tool and category rules match
 * deterministically; custom rules go through the SAME parser the owner's
 * custom rules do. A custom rule the parser cannot read is returned in
 * `unparsed` for the gate's judge call (which fails CLOSED: unanswered ⇒ the
 * rule applies). Every hit is a tightening CustomRuleHit with its own label.
 */
export function namedAgentRuleHits(
  agentName: string,
  rules: readonly NamedAgentRule[],
  call: { tool: string; category: ActionCategory; action: ActionDescriptor },
): { hits: CustomRuleHit[]; unparsed: NamedAgentRule[] } {
  const hits: CustomRuleHit[] = [];
  const unparsed: NamedAgentRule[] = [];
  for (const r of rules) {
    const label = describeNamedAgentRule(agentName, r);
    if (r.scope === 'tool') {
      if (r.match === call.tool) hits.push({ rule: asPolicyRule(r), why: 'matched', label });
      continue;
    }
    if (r.scope === 'category') {
      if (r.match === call.category) hits.push({ rule: asPolicyRule(r), why: 'matched', label });
      continue;
    }
    const parsed = parseCustomRule(r.match);
    if (parsed.loosening) continue;
    if (!parsed.understood) { unparsed.push(r); continue; }
    const m = matchCustomRule(parsed, call.action);
    if (m === 'yes') hits.push({ rule: asPolicyRule(r), why: 'matched', label });
    else if (m === 'unknown') hits.push({ rule: asPolicyRule(r), why: 'Digby could not confirm the channel, so it is asking to be safe', label });
  }
  return { hits, unparsed };
}
