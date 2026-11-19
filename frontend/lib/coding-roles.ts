/**
 * Worker roles (ENG-8) — pure helpers for Admin → Settings → Worker roles.
 * The backend validates every save with the same schema that loads the
 * built-ins; these only shape what the panel shows and catch a JSON typo
 * before the round trip.
 */

import type { CodingRoleView, CodingRolesView, RoleDefinition, RolePermissions, RoleSource } from './api/coding-roles';

export const SOURCE_LABEL: Record<RoleSource, string> = {
  builtin: 'Built-in',
  override: 'Overridden',
  custom: 'Custom',
};

/** One line: what a worker in this role may do. */
export function postureSummary(p: RolePermissions): string {
  const parts = [p.writesWorktree ? 'writes files' : 'read-only'];
  if (p.runCommands) parts.push('runs commands');
  if (p.web !== 'none') parts.push(p.web === 'full' ? 'web search + reading' : 'web reading');
  if (p.connectors !== 'none') parts.push('connector reads');
  if (p.editPlan) parts.push('edits the plan');
  if (p.chatLane) parts.push('chat lane');
  return parts.join(' · ');
}

export const SEAT_LABEL: Record<string, string> = {
  coding_default: 'Coding model',
  coding_helper: 'Helper',
  coding_reviewer: 'Reviewer seat',
  coding_architect: 'Architect seat',
  coding_explorer: 'Explorer seat',
};

/** The JSON an admin starts a new custom role from: a read-only reviewer-style role. */
export function newRoleTemplate(view: Pick<CodingRolesView, 'roles'>): RoleDefinition {
  const taken = new Set(view.roles.map((r) => r.name));
  let name = 'custom_role';
  for (let i = 2; taken.has(name); i++) name = `custom_role_${i}`;
  return {
    name,
    label: 'Custom role',
    description: 'one line the orchestrator reads to decide when to delegate to this role',
    prompt: 'You are the CUSTOM ROLE. Describe what this worker does, what it must not do, and what to report back.',
    tools: ['@read', '@retrieve', '@feedback'],
    modelRole: 'coding_default',
    permissions: { writesWorktree: false, runCommands: false, web: 'none', connectors: 'none', editPlan: false, chatLane: false, publish: false, delegate: false, deviceInput: 'observe' },
    limits: { maxSteps: 30 },
    offloadToMemory: false,
  };
}

/** The definition shown in the editor for a role (pretty JSON). */
export function definitionText(role: Pick<CodingRoleView, 'definition'> | RoleDefinition): string {
  const def = 'definition' in role ? role.definition : role;
  return JSON.stringify(def, null, 2);
}

/** Parse the editor text: the definition object, or a human error (bad JSON / not an object / no name). */
export function parseRoleJson(text: string, fixedName: string | null): { ok: true; definition: Record<string, unknown>; name: string } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return { ok: false, error: `Not valid JSON: ${(e as Error).message}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, error: 'The definition must be one JSON object.' };
  const def = parsed as Record<string, unknown>;
  const name = fixedName ?? (typeof def.name === 'string' ? def.name : '');
  if (!name) return { ok: false, error: 'Give the role a "name".' };
  if (fixedName && def.name !== undefined && def.name !== fixedName) return { ok: false, error: `This editor saves "${fixedName}" — keep "name": "${fixedName}" (add a new custom role to use another name).` };
  return { ok: true, definition: def, name };
}

/** True when any built-in is overridden (the "Restore built-ins" action has something to do). */
export function hasBuiltinOverrides(view: Pick<CodingRolesView, 'roles'>): boolean {
  return view.roles.some((r) => r.source === 'override');
}
