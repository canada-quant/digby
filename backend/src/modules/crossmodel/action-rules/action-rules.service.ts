/**
 * SUP-1 — the user's approval rules: persistence + the run-time loaders.
 *
 * TENANCY (the CHAT-9 / ENG-6 idiom). Every read and write is keyed on the
 * caller's user id and the ownership test is part of the query itself
 * (`where: { id, userId }`), so a rule id that belongs to someone else
 * behaves exactly like one that does not exist: 404, no existence leak.
 *
 * BOUNDS (ACTION_RULE_LIMITS). The route schema validates the shapes; the
 * vocabulary checks that depend on the scope (a category's allowed
 * decisions, a known tool name, custom rules being ask / hand-off only) live
 * HERE so create and edit share them. The per-user cap is counted under a
 * per-user advisory lock (two creates racing at 99 cannot both pass).
 *
 * RUN-TIME. loadRulesForRun reads the rules + the isChild flag in ONE query
 * per consequential call (no cache: an edit applies to the very next action,
 * across the web and worker tiers). loadInstancePolicy reads the admin's
 * `action_rules_policy` system setting (60 s cache).
 */

import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import {
  ACTION_CATEGORIES,
  type ActionCategory,
  type ActionDecision,
  categorizeTool,
  categoryDef,
  CUSTOM_RULE_DECISIONS,
  isActionCategory,
  isActionDecision,
  NEVER_AUTO_APPROVABLE_CATEGORIES,
  TOOL_CATEGORY,
} from './action-categories';
import { allowBlockedReason, type InstancePolicy, type PolicyRule } from './action-policy';
import { interpretCustomRule } from './custom-rules';

export const ACTION_RULE_LIMITS = Object.freeze({
  /** Rules per user (every scope together). */
  maxPerUser: 100,
  /** Characters in a custom rule's condition. */
  customMax: 500,
  /** Characters in a note. */
  noteMax: 280,
});

export const ACTION_RULE_SCOPES = ['tool', 'category', 'custom'] as const;
export type ActionRuleScope = (typeof ACTION_RULE_SCOPES)[number];

/** The admin's instance policy key (PUT /admin/settings/action_rules_policy, JSON). */
export const ACTION_RULES_POLICY_SETTING = 'action_rules_policy';

export interface ActionRuleDto {
  id: string;
  scope: ActionRuleScope;
  match: string;
  decision: ActionDecision;
  note: string | null;
  createdAt: Date;
  updatedAt: Date;
  /** Custom rules only: how Digby reads the text. */
  interpretation?: { understood: boolean; loosening: boolean; summary: string };
}

export interface ActionRuleInput {
  scope: ActionRuleScope;
  match: string;
  decision: ActionDecision;
  note?: string | null;
}

const PUBLIC_FIELDS = { id: true, scope: true, match: true, decision: true, note: true, createdAt: true, updatedAt: true } as const;

const notFound = () => new AppError(404, 'Rule not found');

function toDto(row: any): ActionRuleDto {
  const dto: ActionRuleDto = {
    id: row.id,
    scope: row.scope,
    match: row.match,
    decision: row.decision,
    note: row.note ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
  if (row.scope === 'custom') dto.interpretation = interpretCustomRule(row.match);
  return dto;
}

/** The category a tool-scope rule governs (validates the tool name). */
function toolCategory(tool: string): ActionCategory | null {
  if (TOOL_CATEGORY[tool]) return TOOL_CATEGORY[tool];
  return categorizeTool(tool);
}

/**
 * Scope-dependent vocabulary: the category / tool must exist and the decision
 * must be one that category offers; custom rules are ask / hand-off only.
 * Throws 400 with a sentence the UI can show. Returns the normalized input.
 */
export function validateRuleInput(input: ActionRuleInput): ActionRuleInput {
  const match = String(input.match ?? '').trim();
  const note = input.note == null ? null : String(input.note).trim() || null;
  if (!isActionDecision(input.decision)) throw new AppError(400, 'Decision must be allow, ask or handoff');
  if (note && note.length > ACTION_RULE_LIMITS.noteMax) throw new AppError(400, `Note must be at most ${ACTION_RULE_LIMITS.noteMax} characters`);
  if (input.scope === 'category') {
    if (!isActionCategory(match)) throw new AppError(400, `Unknown action category "${match.slice(0, 60)}"`);
    const def = categoryDef(match);
    if (!def.decisions.includes(input.decision)) {
      throw new AppError(400, input.decision === 'allow'
        ? `${def.label} can't be set to Allow — Digby always asks for it`
        : `${def.label} can't be set to ${input.decision}`);
    }
    return { scope: 'category', match, decision: input.decision, note };
  }
  if (input.scope === 'tool') {
    const cat = toolCategory(match);
    if (!cat) throw new AppError(400, `"${match.slice(0, 80)}" is not an action Digby asks about`);
    const def = categoryDef(cat);
    if (!def.decisions.includes(input.decision)) {
      throw new AppError(400, input.decision === 'allow'
        ? `${match} is in ${def.label.toLowerCase()} — Digby always asks for it`
        : `${match} can't be set to ${input.decision}`);
    }
    return { scope: 'tool', match, decision: input.decision, note };
  }
  if (input.scope === 'custom') {
    if (!match) throw new AppError(400, 'Write the rule, for example "show me drafts before sending"');
    if (match.length > ACTION_RULE_LIMITS.customMax) throw new AppError(400, `A rule must be at most ${ACTION_RULE_LIMITS.customMax} characters`);
    if (!(CUSTOM_RULE_DECISIONS as readonly string[]).includes(input.decision)) {
      throw new AppError(400, 'A custom rule can only make Digby more careful: choose Ask or Hand off');
    }
    return { scope: 'custom', match, decision: input.decision, note };
  }
  throw new AppError(400, 'Scope must be tool, category or custom');
}

function duplicate(input: ActionRuleInput) {
  if (input.scope === 'category') return new AppError(409, `You already have a rule for ${categoryDef(input.match as ActionCategory).label.toLowerCase()}. Edit it instead.`);
  if (input.scope === 'tool') return new AppError(409, `You already have a rule for ${input.match}. Edit it instead.`);
  return new AppError(409, 'You already have that rule.');
}

/** Every rule of this user — categories first, then tools, then custom rules (oldest first). */
export async function listActionRules(userId: string): Promise<ActionRuleDto[]> {
  const rows = await prisma.actionRule.findMany({
    where: { userId },
    orderBy: [{ createdAt: 'asc' }],
    select: PUBLIC_FIELDS,
    take: ACTION_RULE_LIMITS.maxPerUser,
  });
  const order: Record<string, number> = { category: 0, tool: 1, custom: 2 };
  return rows.map(toDto).sort((a, b) => (order[a.scope] ?? 3) - (order[b.scope] ?? 3));
}

export async function getActionRule(userId: string, id: string): Promise<ActionRuleDto> {
  const row = await prisma.actionRule.findFirst({ where: { id, userId }, select: PUBLIC_FIELDS });
  if (!row) throw notFound();
  return toDto(row);
}

/** Save a new rule. 400 on a bad vocabulary or at the cap, 409 on a duplicate. */
export async function createActionRule(userId: string, raw: ActionRuleInput): Promise<ActionRuleDto> {
  const input = validateRuleInput(raw);
  try {
    const row = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', `action_rules:${userId}`);
      const count = await tx.actionRule.count({ where: { userId } });
      if (count >= ACTION_RULE_LIMITS.maxPerUser) {
        throw new AppError(400, `You can keep up to ${ACTION_RULE_LIMITS.maxPerUser} rules. Delete one to add another.`);
      }
      return tx.actionRule.create({
        data: { userId, scope: input.scope, match: input.match, decision: input.decision, note: input.note ?? null },
        select: PUBLIC_FIELDS,
      });
    });
    return toDto(row);
  } catch (err: any) {
    if (err?.code === 'P2002') throw duplicate(input);
    throw err;
  }
}

/**
 * Edit one of this user's rules (decision, note, and — for custom rules — the
 * text). The scope never changes. Ownership is part of every WHERE.
 */
export async function updateActionRule(
  userId: string,
  id: string,
  patch: { match?: string; decision?: ActionDecision; note?: string | null },
): Promise<ActionRuleDto> {
  const current = await prisma.actionRule.findFirst({ where: { id, userId }, select: PUBLIC_FIELDS });
  if (!current) throw notFound();
  if (patch.match !== undefined && current.scope !== 'custom' && String(patch.match).trim() !== current.match) {
    throw new AppError(400, 'Only a custom rule’s text can change — delete this rule and add a new one');
  }
  const next = validateRuleInput({
    scope: current.scope as ActionRuleScope,
    match: patch.match !== undefined ? patch.match : current.match,
    decision: patch.decision ?? (current.decision as ActionDecision),
    note: patch.note !== undefined ? patch.note : current.note,
  });
  try {
    const row = await prisma.actionRule.update({
      where: { id, userId },
      data: { match: next.match, decision: next.decision, note: next.note ?? null },
      select: PUBLIC_FIELDS,
    });
    return toDto(row);
  } catch (err: any) {
    if (err?.code === 'P2025') throw notFound();
    if (err?.code === 'P2002') throw duplicate(next);
    throw err;
  }
}

export async function deleteActionRule(userId: string, id: string): Promise<void> {
  const { count } = await prisma.actionRule.deleteMany({ where: { id, userId } });
  if (count === 0) throw notFound();
}

// ── Instance policy ──────────────────────────────────────────────────────────

const POLICY_TTL_MS = 60_000;
let policyCache: { at: number; value: InstancePolicy } | null = null;

/** Parse the admin's JSON. Unknown keys / bad values are dropped (a typo never loosens anything). Pure. */
export function parseInstancePolicy(raw: unknown): InstancePolicy {
  let v: any = raw;
  if (typeof raw === 'string') {
    try { v = JSON.parse(raw); } catch { return {}; }
  }
  if (!v || typeof v !== 'object') return {};
  const out: InstancePolicy = {};
  if (v.allowRules === false) out.allowRules = false;
  if (v.floors && typeof v.floors === 'object') {
    const floors: InstancePolicy['floors'] = {};
    for (const [k, d] of Object.entries(v.floors)) {
      if (isActionCategory(k) && (d === 'ask' || d === 'handoff')) floors[k] = d;
    }
    if (Object.keys(floors).length) out.floors = floors;
  }
  return out;
}

export async function loadInstancePolicy(): Promise<InstancePolicy> {
  if (policyCache && Date.now() - policyCache.at < POLICY_TTL_MS) return policyCache.value;
  const row = await prisma.systemSetting.findUnique({ where: { key: ACTION_RULES_POLICY_SETTING } }).catch(() => null);
  const value = parseInstancePolicy(row?.value ?? null);
  policyCache = { at: Date.now(), value };
  return value;
}

export function invalidateInstancePolicyCache(): void {
  policyCache = null;
}

// ── Run-time loader ──────────────────────────────────────────────────────────

/** The rules one run applies + the child flag (kid runs ignore rules). */
export async function loadRulesForRun(userId: string): Promise<{ isChild: boolean; rules: PolicyRule[] }> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      isChild: true,
      actionRules: { select: { id: true, scope: true, match: true, decision: true, note: true }, take: ACTION_RULE_LIMITS.maxPerUser },
    },
  });
  if (!user) return { isChild: false, rules: [] };
  if (user.isChild) return { isChild: true, rules: [] };
  const rules = (user.actionRules ?? []).filter((r: any) => ACTION_RULE_SCOPES.includes(r.scope) && isActionDecision(r.decision)) as PolicyRule[];
  return { isChild: false, rules };
}

// ── The Approvals listing (categories + what each option means here) ───────

export interface ActionCategoryView {
  id: ActionCategory;
  label: string;
  description: string;
  builtin: ActionDecision;
  builtinNote: string;
  decisions: readonly ActionDecision[];
  neverAutoApprovable: boolean;
  contentCheck: boolean;
  /** Why Allow can't apply on this instance (never-auto-approvable, admin), or null. */
  allowBlocked: string | null;
  /** The admin's floor for this category, if any. */
  instanceFloor: 'ask' | 'handoff' | null;
  /** An Allow rule here also covers scheduled and automatic runs (signing in with saved logins only). */
  allowOnMachineRuns: boolean;
}

export function categoryViews(policy: InstancePolicy): ActionCategoryView[] {
  return ACTION_CATEGORIES.map((c) => ({
    id: c.id,
    label: c.label,
    description: c.description,
    builtin: c.builtin,
    builtinNote: c.builtinNote,
    decisions: c.decisions,
    neverAutoApprovable: c.neverAutoApprovable || NEVER_AUTO_APPROVABLE_CATEGORIES.has(c.id),
    contentCheck: !!c.contentCheck,
    allowBlocked: allowBlockedReason({ category: c.id, instance: policy }),
    instanceFloor: policy.floors?.[c.id] ?? null,
    allowOnMachineRuns: c.allowOnMachineRuns === true,
  }));
}
