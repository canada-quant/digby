/**
 * Instance worker-role overrides (ENG-8) — the admin store behind the role
 * registry.
 *
 *   storage   the instance context store, ['instance','coding-roles'] / 'config'
 *             = { roles: RoleDefinition[], updatedAt, updatedBy }. An array, not
 *             a map: Postgres jsonb does not keep object key order, and custom
 *             roles are listed (and offered to the orchestrator) in saved order.
 *             No migration.
 *   write     strict — the SAME schema + ceiling as the built-ins
 *             (role-schema.ts parseRoleDefinition) plus the name rules
 *             (role-registry.ts parseRoleOverride); a refused save changes
 *             nothing and answers 400 with every reason.
 *   read      fail-open — the run path (agent.ts runCodingAgent) applies the
 *             stored row with a 30 s cache (one read per process per TTL);
 *             a store error keeps the last applied set (the built-ins on a cold
 *             process), an entry that no longer validates is dropped and
 *             reported, never fatal.
 *   restore   DELETE one name (a built-in returns to its shipped definition, a
 *             custom role disappears) or restore-builtins (every built-in
 *             override dropped in one action; custom roles kept).
 *
 * A role grants a worker at most WORKER_POSTURE_CEILING, and the orchestrator's
 * own permission mode still applies to every worker call on top of it.
 */

import logger from '../../../../utils/logger';
import { AppError } from '../../../../middleware/app-error';
import { storeGet, storePut } from '../../../crossmodel/memory/context-store';
import {
  applyRoleOverrides, activeRoleRegistry, isBuiltinRoleName, parseRoleOverride, BUILTIN_ROLES,
  type RejectedRole, type RoleSource,
} from './role-registry';
import {
  TOOL_GROUPS, WORKER_TOOL_CAPABILITIES, WORKER_MODEL_ROLES, WORKER_POSTURE_CEILING, WORKER_MAX_STEPS,
  MAX_CUSTOM_ROLES, ROLE_PROMPT_MAX_CHARS, ROLE_DESCRIPTION_MAX_CHARS, ROLE_LABEL_MAX_CHARS, ROLE_NAME_RE,
  type RoleDefinition, type RolePermissions, type ToolCapability, type WorkerModelRole,
} from './role-schema';

export const CODING_ROLES_STORE_NS = ['instance', 'coding-roles'];
export const CODING_ROLES_STORE_KEY = 'config';
const CACHE_TTL_MS = 30_000;

interface StoredCodingRoles { roles?: unknown; updatedAt?: unknown; updatedBy?: unknown }
interface NormalizedStore { roles: unknown[]; updatedAt: string | null; updatedBy: string | null }

function normalizeStored(row: unknown): NormalizedStore {
  const r = (row && typeof row === 'object' ? row : {}) as StoredCodingRoles;
  return {
    roles: Array.isArray(r.roles) ? r.roles : [],
    updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : null,
    updatedBy: typeof r.updatedBy === 'string' ? r.updatedBy : null,
  };
}

let cache: { at: number; stored: NormalizedStore } | null = null;
let inFlight: Promise<void> | null = null;

/** Test hook: forget the cached row (the next run re-reads the store). */
export function clearCodingRolesCache(): void {
  cache = null;
  inFlight = null;
}

async function readAndApply(): Promise<void> {
  try {
    const stored = normalizeStored(await storeGet<StoredCodingRoles>(CODING_ROLES_STORE_NS, CODING_ROLES_STORE_KEY));
    const before = activeRoleRegistry().version;
    const reg = applyRoleOverrides(stored.roles);
    if (reg.version !== before && reg.rejected.length) {
      logger.warn(`coding-roles: ${reg.rejected.length} stored role override(s) failed validation and were ignored — ${reg.rejected.map((x) => `${x.name}: ${x.errors[0]}`).join(' | ')}`);
    }
    cache = { at: Date.now(), stored };
  } catch (err: any) {
    // Fail-open: keep whatever set is active (the built-ins on a cold process).
    logger.warn(`coding-roles: override read failed (${err?.message ?? err}) — keeping the ${activeRoleRegistry().version === 0 ? 'built-in' : 'last applied'} worker roles`);
    cache = { at: Date.now(), stored: cache?.stored ?? { roles: [], updatedAt: null, updatedBy: null } };
  }
}

/**
 * Bring the active registry up to date with the stored overrides. Called at
 * every top-level run start: at most ONE small store read per process per
 * 30 s (concurrent run starts share it), so a save made on another box reaches
 * new runs here within the TTL. Never throws.
 */
export async function refreshCodingRoles(): Promise<void> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return;
  if (!inFlight) inFlight = readAndApply().finally(() => { inFlight = null; });
  return inFlight;
}

// ── Admin surface ────────────────────────────────────────────────────────────

export interface CodingRoleView {
  name: string;
  source: RoleSource;
  label: string;
  description: string;
  modelRole: WorkerModelRole;
  permissions: RolePermissions;
  maxSteps: number;
  offloadToMemory: boolean;
  /** The allow list with groups expanded. */
  tools: string[];
  /** What an admin edits: the effective definition (override / custom, else the shipped one). */
  definition: RoleDefinition;
}

export interface CodingRolesAdminView {
  roles: CodingRoleView[];
  /** The shipped definitions — what "Restore" goes back to. */
  builtins: RoleDefinition[];
  /** Stored entries that no longer validate (ignored at run time). */
  rejected: RejectedRole[];
  updatedAt: string | null;
  updatedBy: string | null;
  catalog: {
    toolGroups: Record<string, string[]>;
    tools: Array<{ name: string; needs: ToolCapability }>;
    modelRoles: WorkerModelRole[];
    ceiling: typeof WORKER_POSTURE_CEILING;
    limits: { maxSteps: number; maxCustomRoles: number; promptChars: number; descriptionChars: number; labelChars: number; namePattern: string };
  };
}

function catalog(): CodingRolesAdminView['catalog'] {
  return {
    toolGroups: Object.fromEntries(Object.entries(TOOL_GROUPS).map(([g, t]) => [g, [...t]])),
    tools: [...WORKER_TOOL_CAPABILITIES.entries()].map(([name, needs]) => ({ name, needs })),
    modelRoles: [...WORKER_MODEL_ROLES],
    ceiling: WORKER_POSTURE_CEILING,
    limits: {
      maxSteps: WORKER_MAX_STEPS,
      maxCustomRoles: MAX_CUSTOM_ROLES,
      promptChars: ROLE_PROMPT_MAX_CHARS,
      descriptionChars: ROLE_DESCRIPTION_MAX_CHARS,
      labelChars: ROLE_LABEL_MAX_CHARS,
      namePattern: ROLE_NAME_RE.source,
    },
  };
}

async function readStoredStrict(): Promise<NormalizedStore> {
  return normalizeStored(await storeGet<StoredCodingRoles>(CODING_ROLES_STORE_NS, CODING_ROLES_STORE_KEY));
}

function viewFrom(stored: NormalizedStore): CodingRolesAdminView {
  const reg = applyRoleOverrides(stored.roles);
  cache = { at: Date.now(), stored };
  return {
    roles: reg.roles.map((r) => ({
      name: r.name,
      source: r.source,
      label: r.label,
      description: r.description,
      modelRole: r.modelRole,
      permissions: r.permissions,
      maxSteps: r.maxSteps,
      offloadToMemory: r.offloadToMemory,
      tools: [...r.tools],
      definition: r.definition,
    })),
    builtins: BUILTIN_ROLES.map((b) => b.definition),
    rejected: [...reg.rejected],
    updatedAt: stored.updatedAt,
    updatedBy: stored.updatedBy,
    catalog: catalog(),
  };
}

/** GET /admin/coding-roles — the effective roles, the shipped built-ins, the catalog and the ceiling. */
export async function getCodingRolesAdminView(): Promise<CodingRolesAdminView> {
  return viewFrom(await readStoredStrict());
}

async function writeStored(roles: unknown[], updatedBy: string | null): Promise<CodingRolesAdminView> {
  const next: NormalizedStore = { roles, updatedAt: new Date().toISOString(), updatedBy };
  await storePut(CODING_ROLES_STORE_NS, CODING_ROLES_STORE_KEY, next as unknown as Record<string, unknown>);
  return viewFrom(next);
}

function entryName(e: unknown): string | null {
  return e && typeof e === 'object' && typeof (e as any).name === 'string' ? (e as any).name : null;
}

/**
 * PUT /admin/coding-roles/:name — create a custom role or override a built-in.
 * The body is a FULL role definition (the same format as builtin-roles.json);
 * its name must match the path. Strict: a refused definition changes nothing.
 */
export async function saveCodingRole(name: string, body: unknown, updatedBy: string | null): Promise<CodingRolesAdminView> {
  const def = body && typeof body === 'object' ? { ...(body as Record<string, unknown>) } : body;
  if (def && typeof def === 'object' && (def as any).name === undefined) (def as any).name = name;
  if (entryName(def) !== name) throw new AppError(400, `The definition's name ("${entryName(def) ?? ''}") must match the path ("${name}").`);
  const parsed = parseRoleOverride(def);
  if (!parsed.ok) throw new AppError(400, `Invalid worker role "${parsed.name}": ${parsed.errors.join('; ')}`);
  const stored = await readStoredStrict();
  const others = stored.roles.filter((e) => entryName(e) !== name);
  if (parsed.source === 'custom') {
    const customCount = others.filter((e) => { const n = entryName(e); return n !== null && !isBuiltinRoleName(n); }).length;
    if (customCount >= MAX_CUSTOM_ROLES) throw new AppError(400, `At most ${MAX_CUSTOM_ROLES} custom worker roles — delete one first.`);
  }
  // Keep the entry's position when it already exists (custom roles are listed in saved order).
  const idx = stored.roles.findIndex((e) => entryName(e) === name);
  const roles = idx >= 0
    ? stored.roles.map((e, i) => (i === idx ? parsed.role.definition : e))
    : [...others, parsed.role.definition];
  logger.info(`coding-roles: ${parsed.source === 'override' ? 'built-in override' : 'custom role'} "${name}" saved by ${updatedBy ?? 'unknown'}`);
  return writeStored(roles, updatedBy);
}

/** DELETE /admin/coding-roles/:name — restore a built-in to its shipped definition, or remove a custom role. 404 when nothing is stored under the name. */
export async function deleteCodingRole(name: string, updatedBy: string | null): Promise<CodingRolesAdminView> {
  const stored = await readStoredStrict();
  const roles = stored.roles.filter((e) => entryName(e) !== name);
  if (roles.length === stored.roles.length) {
    throw new AppError(404, isBuiltinRoleName(name)
      ? `The built-in "${name}" is not overridden — nothing to restore.`
      : `No custom worker role named "${name}".`);
  }
  logger.info(`coding-roles: ${isBuiltinRoleName(name) ? `built-in "${name}" restored` : `custom role "${name}" deleted`} by ${updatedBy ?? 'unknown'}`);
  return writeStored(roles, updatedBy);
}

/** POST /admin/coding-roles/restore-builtins — drop every built-in override in one action (custom roles are kept). */
export async function restoreBuiltinCodingRoles(updatedBy: string | null): Promise<CodingRolesAdminView> {
  const stored = await readStoredStrict();
  const roles = stored.roles.filter((e) => { const n = entryName(e); return n !== null && !isBuiltinRoleName(n); });
  logger.info(`coding-roles: built-in roles restored (${stored.roles.length - roles.length} override(s) dropped) by ${updatedBy ?? 'unknown'}`);
  return writeStored(roles, updatedBy);
}
