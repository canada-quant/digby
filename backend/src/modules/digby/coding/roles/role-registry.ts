/**
 * Worker role registry (ENG-8): the built-in roles (builtin-roles.json,
 * validated at import — an invalid built-in throws here, so boot and every
 * suite that imports coding/roles.ts fail fast) merged with the instance's
 * admin overrides.
 *
 * The ACTIVE registry is process state read synchronously by the harness
 * (agent.ts prompts / tool policy / dispatch rules, delegation.ts tiering).
 * It starts as the built-ins and only changes when coding-roles.service.ts
 * applies a stored override row (run start, TTL-cached; immediately after an
 * admin save in that process). A delegated worker captures its role at
 * dispatch, so an edit mid-run only reaches workers dispatched after it.
 *
 * Merge rules (mergeRoleOverrides):
 *   - the nine built-in NAMES always exist, in their order; an override with a
 *     built-in name replaces that definition (it may not move the role into or
 *     out of the chat lane — the chat runner dispatches cross_checker and the
 *     chat doctrine names web_researcher);
 *   - any other valid name is a custom role, listed after the built-ins in
 *     stored order, at most MAX_CUSTOM_ROLES;
 *   - an entry that fails validation is dropped and reported (the write path is
 *     strict, so that only happens to a row saved under an older, looser rule
 *     or edited by hand) — it never takes a run down.
 *
 * LEAF MODULE (role-schema + the JSON): no store, no logger, no env.
 */

import builtinRolesFile from './builtin-roles.json';
import { parseRoleDefinition, MAX_CUSTOM_ROLES, type CompiledRole } from './role-schema';

/** The nine built-in role names, in roster order. Stable: prompts, the delegate schema, telemetry and tests name them. */
export const BUILTIN_ROLE_NAMES = ['planner', 'architect', 'explorer', 'web_researcher', 'cross_checker', 'coder', 'editor', 'verifier', 'reviewer'] as const;
export type BuiltinRoleName = (typeof BUILTIN_ROLE_NAMES)[number];

/** 'repo' = a repository role (repo-roles.ts): it lives in one RUN, never in the active registry below. */
export type RoleSource = 'builtin' | 'override' | 'custom' | 'repo';
export interface ActiveRole extends CompiledRole {
  source: RoleSource;
}
export interface RejectedRole { name: string; errors: string[] }

export interface RoleRegistry {
  /** Bumped whenever the effective role set changes (schema memo key). */
  version: number;
  roles: readonly ActiveRole[];
  byName: ReadonlyMap<string, ActiveRole>;
  /** Stored entries that did not validate (dropped). */
  rejected: readonly RejectedRole[];
}

/** Validate + compile the checked-in built-ins. Throws (fail fast) on any invalid or missing definition. */
export function loadBuiltinRoles(file: unknown): CompiledRole[] {
  const list = file && typeof file === 'object' ? (file as { roles?: unknown }).roles : undefined;
  if (!Array.isArray(list)) throw new Error('Invalid built-in worker roles: builtin-roles.json has no "roles" array');
  const out: CompiledRole[] = [];
  const problems: string[] = [];
  for (const entry of list) {
    const r = parseRoleDefinition(entry);
    if (r.ok) out.push(r.role);
    else problems.push(`${r.name}: ${r.errors.join('; ')}`);
  }
  const names = out.map((r) => r.name);
  if (!problems.length && names.join(',') !== BUILTIN_ROLE_NAMES.join(',')) {
    problems.push(`expected exactly [${BUILTIN_ROLE_NAMES.join(', ')}] in that order, got [${names.join(', ')}]`);
  }
  if (problems.length) throw new Error(`Invalid built-in worker roles (coding/roles/builtin-roles.json): ${problems.join(' | ')}`);
  return out;
}

export const BUILTIN_ROLES: readonly CompiledRole[] = Object.freeze(loadBuiltinRoles(builtinRolesFile));
const BUILTIN_BY_NAME: ReadonlyMap<string, CompiledRole> = new Map(BUILTIN_ROLES.map((r) => [r.name, r]));

export function isBuiltinRoleName(name: string): name is BuiltinRoleName {
  return BUILTIN_BY_NAME.has(name);
}

/** The shipped definition of a built-in (never an override). */
export function builtinRole(name: string): CompiledRole | undefined {
  return BUILTIN_BY_NAME.get(name);
}

/**
 * Validate one override against the merge rules on top of the schema — the
 * rules that depend on WHICH name it takes. Pure; the admin write path and the
 * read-side merge both call it.
 */
export function parseRoleOverride(input: unknown): { ok: true; role: CompiledRole; source: 'override' | 'custom' } | { ok: false; name: string; errors: string[] } {
  const r = parseRoleDefinition(input);
  if (!r.ok) return r;
  const builtin = BUILTIN_BY_NAME.get(r.role.name);
  if (builtin && builtin.permissions.chatLane !== r.role.permissions.chatLane) {
    return {
      ok: false,
      name: r.role.name,
      errors: [`permissions.chatLane: the built-in "${builtin.name}" is ${builtin.permissions.chatLane ? 'a chat-lane role' : 'coding-only'} — an override cannot move it ${builtin.permissions.chatLane ? 'out of' : 'into'} the chat lane`],
    };
  }
  return { ok: true, role: r.role, source: builtin ? 'override' : 'custom' };
}

/** Pure: the stored override entries → the effective role list (+ what was dropped). */
export function mergeRoleOverrides(entries: readonly unknown[]): { roles: ActiveRole[]; rejected: RejectedRole[] } {
  const overrides = new Map<string, CompiledRole>();
  const customs: CompiledRole[] = [];
  const rejected: RejectedRole[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const r = parseRoleOverride(entry);
    if (!r.ok) { rejected.push({ name: r.name, errors: r.errors }); continue; }
    if (seen.has(r.role.name)) { rejected.push({ name: r.role.name, errors: ['duplicate entry — the first one wins'] }); continue; }
    seen.add(r.role.name);
    if (r.source === 'override') { overrides.set(r.role.name, r.role); continue; }
    if (customs.length >= MAX_CUSTOM_ROLES) { rejected.push({ name: r.role.name, errors: [`more than ${MAX_CUSTOM_ROLES} custom roles`] }); continue; }
    customs.push(r.role);
  }
  const roles: ActiveRole[] = BUILTIN_ROLES.map((b) => {
    const o = overrides.get(b.name);
    return o ? { ...o, source: 'override' as const } : { ...b, source: 'builtin' as const };
  });
  for (const c of customs) roles.push({ ...c, source: 'custom' });
  return { roles, rejected };
}

function buildRegistry(roles: ActiveRole[], rejected: RejectedRole[], version: number): RoleRegistry {
  return Object.freeze({
    version,
    roles: Object.freeze(roles),
    byName: new Map(roles.map((r) => [r.name, r])),
    rejected: Object.freeze(rejected),
  });
}

let active: RoleRegistry = buildRegistry(BUILTIN_ROLES.map((b) => ({ ...b, source: 'builtin' as const })), [], 0);
let activeSignature = '[]';

/** The registry the harness reads right now. */
export function activeRoleRegistry(): RoleRegistry {
  return active;
}

/**
 * Apply a stored override list as the active registry (no-op when it is the
 * one already applied). Returns the registry now active.
 */
export function applyRoleOverrides(entries: readonly unknown[]): RoleRegistry {
  const signature = JSON.stringify(entries ?? []);
  if (signature === activeSignature) return active;
  const { roles, rejected } = mergeRoleOverrides(entries ?? []);
  active = buildRegistry(roles, rejected, active.version + 1);
  activeSignature = signature;
  return active;
}

/** Test hook: back to the shipped built-ins. */
export function resetActiveRoles(): void {
  applyRoleOverrides([]);
}

/** A role by name in the active registry (built-in, override or custom). */
export function getWorkerRole(name: string): ActiveRole | undefined {
  return active.byName.get(name);
}

/** Every delegable role name, in roster order. */
export function workerRoleNames(): string[] {
  return active.roles.map((r) => r.name);
}
