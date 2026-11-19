/**
 * Worker roles (ENG-8) — API client for the admin worker-role definitions.
 *
 *   GET    /crossmodel/admin/coding-roles                  → the effective roles, the shipped built-ins, the catalog + ceiling
 *   PUT    /crossmodel/admin/coding-roles/:name            → save a FULL definition (custom role, or a built-in override)
 *   DELETE /crossmodel/admin/coding-roles/:name            → restore that built-in / delete that custom role
 *   POST   /crossmodel/admin/coding-roles/restore-builtins → drop every built-in override (custom roles stay)
 *
 * Admin-only (403 otherwise). A refused definition is a 400 whose `error`
 * lists every reason (unknown tool, a posture past the worker ceiling, …);
 * nothing is written. Every mutation answers with the fresh view.
 */

import apiClient from '../api-client';

export type RoleSource = 'builtin' | 'override' | 'custom';
export type WorkerModelRole = 'coding_default' | 'coding_helper' | 'coding_reviewer' | 'coding_architect' | 'coding_explorer';

export interface RolePermissions {
  writesWorktree: boolean;
  runCommands: boolean;
  web: 'none' | 'read' | 'full';
  connectors: 'none' | 'read' | 'write';
  editPlan: boolean;
  chatLane: boolean;
  publish: boolean;
  delegate: boolean;
  deviceInput: 'observe' | 'full';
}

/** The definition format (builtin-roles.json): what an admin edits. */
export interface RoleDefinition {
  name: string;
  label: string;
  description: string;
  prompt: string;
  tools: string[];
  modelRole: WorkerModelRole | string;
  permissions: RolePermissions;
  limits: { maxSteps: number };
  offloadToMemory: boolean;
  notes?: string[];
}

export interface CodingRoleView {
  name: string;
  source: RoleSource;
  label: string;
  description: string;
  modelRole: WorkerModelRole;
  permissions: RolePermissions;
  maxSteps: number;
  offloadToMemory: boolean;
  /** The allow list with "@group" entries expanded. */
  tools: string[];
  definition: RoleDefinition;
}

export interface CodingRolesView {
  roles: CodingRoleView[];
  builtins: RoleDefinition[];
  rejected: Array<{ name: string; errors: string[] }>;
  updatedAt: string | null;
  updatedBy: string | null;
  catalog: {
    toolGroups: Record<string, string[]>;
    tools: Array<{ name: string; needs: string }>;
    modelRoles: WorkerModelRole[];
    ceiling: Partial<RolePermissions>;
    limits: { maxSteps: number; maxCustomRoles: number; promptChars: number; descriptionChars: number; labelChars: number; namePattern: string };
  };
}

export function isCodingRolesView(v: unknown): v is CodingRolesView {
  return !!v && typeof v === 'object' && Array.isArray((v as CodingRolesView).roles) && !!(v as CodingRolesView).catalog;
}

const view = (data: unknown): CodingRolesView => {
  if (!isCodingRolesView(data)) throw new Error('unexpected worker-roles view');
  return data;
};

export const codingRolesApi = {
  get: async (): Promise<CodingRolesView> => view((await apiClient.get('/crossmodel/admin/coding-roles')).data?.data),
  save: async (name: string, definition: unknown): Promise<CodingRolesView> =>
    view((await apiClient.put(`/crossmodel/admin/coding-roles/${encodeURIComponent(name)}`, definition)).data?.data),
  remove: async (name: string): Promise<CodingRolesView> =>
    view((await apiClient.delete(`/crossmodel/admin/coding-roles/${encodeURIComponent(name)}`)).data?.data),
  restoreBuiltins: async (): Promise<CodingRolesView> =>
    view((await apiClient.post('/crossmodel/admin/coding-roles/restore-builtins')).data?.data),
};
