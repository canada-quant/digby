/**
 * Worker role definitions (ENG-8) — the declarative format and its validator.
 *
 * A worker role is DATA: a name, a label, a one-line description (the delegate
 * tool lists it), a system-prompt addendum, a tool allow list, the model-roles
 * seat it runs on, an explicit permission posture and a step limit. The nine
 * built-ins live in builtin-roles.json; an admin may override them or add
 * custom roles in the instance store (coding-roles.service.ts). Both go through
 * `parseRoleDefinition` below — the SAME schema, the SAME ceiling.
 *
 * The posture axes are exactly what the harness enforces for a worker today:
 *   - writesWorktree  may mutate the worktree (write_file / edit_file /
 *                     apply_patch / ast_rewrite / lsp_rename / git_commit). A writer
 *                     never runs in delegate_parallel or in the background
 *                     (agent.ts) and is exempt from the read-only
 *                     file-artifact refusal (delegation.ts
 *                     readOnlyFileWriteRefusal).
 *   - runCommands     run_command / verify / the background-process tools.
 *   - web             'none' | 'read' (scrape_as_markdown, web_pipe) | 'full'
 *                     (+ search_engine, browser_task, youtube_pipe).
 *   - connectors      'none' | 'read' — the connector READ tools.
 *   - editPlan        update_plan.
 *   - chatLane        may be delegated from a chat-mode run (no worktree there).
 *   - publish         git_push / open_pull_request        — ceiling: false.
 *   - delegate        workers are depth-1                 — ceiling: false.
 *   - deviceInput     a paired desktop is camera-only for every worker
 *                     (agent.ts ToolCache computerInputMode 'observe')
 *                                                         — ceiling: 'observe'.
 * Every tool in the allow list must be covered by the posture, and the
 * posture can never exceed WORKER_POSTURE_CEILING. The orchestrator's own
 * permission mode (ask / auto / …) still applies on top of every worker call.
 *
 * LEAF MODULE: zod + integration-tool-schema only. roles.ts (and every suite
 * that imports ROLES without env mocks) depends on it staying that way.
 */

import { z } from 'zod';
import { INTEGRATION_TOOL_NAMES, INTEGRATION_WRITE_TOOL_NAMES } from '../integration-tool-schema';
import type { ModelRoleKey } from '../../../crossmodel/model-endpoints/model-roles.service'; // type-only: erased at runtime, the module stays a leaf

// ── Tool groups (names must match CODING_TOOL_SCHEMA + web TOOL_DEFINITIONS) ──
// A definition's `tools` may name a group as "@<group>"; it expands in place,
// in this order. The comments are the history the groups carried in roles.ts.

// git_show (ticket 460806c6): read-file-blob-at-any-ref from the local object
// store — the only way shell-less read roles can see PR-branch content when the
// worktree has a different ref checked out (private repos, dead connectors).
// ast_search / ast_rewrite (harness roadmap item 3, 2026-09-20): structural
// search is a read; the codemod writes like edit_file.
// view_image (2026-10-01): looking at an image is a read — explorers,
// reviewers and verifiers need it as much as the orchestrator (view-image.ts).
// apply_patch (ENG-14): the multi-hunk sibling of edit_file writes like it, so
// it sits in @write right after it — every writesWorktree role (the built-in
// coder / editor, and any custom role on @write) gets it; no other role can.
// lsp_* (ENG-13, coding/lsp/lsp-tools.ts): the language-server QUERIES
// (diagnostics, definition, references) only read, so they close @read; the
// cross-file rename writes the worktree, so it sits in @write after the
// structural codemod and only writesWorktree roles get it.
const READ = ['read_file', 'view_image', 'list_dir', 'glob', 'grep', 'ast_search', 'git_status', 'git_diff', 'git_log', 'git_show', 'lsp_diagnostics', 'lsp_definition', 'lsp_references'];
const WRITE = ['write_file', 'edit_file', 'apply_patch', 'ast_rewrite', 'lsp_rename', 'git_commit'];
const WEB = ['search_engine', 'scrape_as_markdown', 'browser_task', 'web_pipe', 'youtube_pipe']; // scrape_batch removed 2026-07-15 — fully subsumed by web_pipe
// Minimal web READ subset (ticket debbef04): explorer/architect tasks are often
// pointed at EXTERNAL repos/docs the worktree jail can't reach (e.g. a /tmp
// clone, raw.githubusercontent.com, api.github.com) — give them direct page
// reading + bulk ingestion so those stay reachable. The full WEB group (SERP
// search, browser_task, youtube) stays with the research roles: exploration
// reads KNOWN targets, it does not search the open web.
const WEB_READ = ['scrape_as_markdown', 'web_pipe'];
const PROC = ['start_background_process', 'read_process_output', 'wait_for_process_output', 'list_processes', 'stop_process'];
// `search_memory` (P2 retrieval) + semantic code search — every role may read memory.
const RETRIEVE = ['search_memory', 'search_code_semantic'];
// Connector tools (parity with chat Digby) — read-only external context.
// Full set (not a subset): the cross_checker prompt promises "the same tools as
// the main assistant" — keep that true as the integration surface grows (M2).
// Worker roles get the connector READS only (2026-09-24, #26 review): the Google
// writes had leaked to every read-only role via this list; sends/posts/edits
// belong to the orchestrator, which carries the human-turn anchor.
const CONNECTORS_READ = INTEGRATION_TOOL_NAMES.filter((n) => !INTEGRATION_WRITE_TOOL_NAMES.has(n));
// Agent feedback loop: EVERY role (read-only ones included) may file a
// feedback ticket — it is the lowest-risk write there is (dedup'd + rate-capped
// in feedback.service) and workers are the ones who trip over bugs/mishaps.
// list_feedback/update_feedback stay orchestrator-only (like all platform
// tools) and admin-gated at execution.
const FEEDBACK = ['file_feedback'];

export const TOOL_GROUPS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  read: READ,
  write: WRITE,
  web: WEB,
  web_read: WEB_READ,
  process: PROC,
  retrieve: RETRIEVE,
  connectors_read: CONNECTORS_READ,
  feedback: FEEDBACK,
});

/** What a worker-grantable tool needs from the posture. */
export type ToolCapability = 'read' | 'write' | 'command' | 'web_read' | 'web_full' | 'connector_read' | 'plan';

/**
 * Every tool a worker may be granted, with the capability it needs. A name
 * outside this table is refused (unknown, or orchestrator-only). check_ci
 * (P5 v1#28) is a READ of remote CI — the verification roles get it.
 */
export const WORKER_TOOL_CAPABILITIES: ReadonlyMap<string, ToolCapability> = new Map<string, ToolCapability>([
  ...READ.map((n) => [n, 'read'] as const),
  ...RETRIEVE.map((n) => [n, 'read'] as const),
  ...FEEDBACK.map((n) => [n, 'read'] as const),
  ['check_ci', 'read'],
  ...WRITE.map((n) => [n, 'write'] as const),
  ['run_command', 'command'],
  ['verify', 'command'],
  ...PROC.map((n) => [n, 'command'] as const),
  ...WEB_READ.map((n) => [n, 'web_read'] as const),
  ...WEB.filter((n) => !WEB_READ.includes(n)).map((n) => [n, 'web_full'] as const),
  ...CONNECTORS_READ.map((n) => [n, 'connector_read'] as const),
  ['update_plan', 'plan'],
]);

/** Tools that stay with the orchestrator whatever a definition says — named here so the refusal can say why. */
export const ORCHESTRATOR_ONLY_TOOLS: ReadonlyMap<string, string> = new Map<string, string>([
  ['git_push', 'workers never publish — git_push / open_pull_request stay with the orchestrator'],
  ['open_pull_request', 'workers never publish — git_push / open_pull_request stay with the orchestrator'],
  ['delegate', 'workers are depth-1 and never delegate'],
  ['delegate_parallel', 'workers are depth-1 and never delegate'],
  ['delegate_status', 'workers are depth-1 and never delegate'],
  // ea3ad8a8 — the hosted hardened browser's raw click/type surface is the
  // orchestrator's; a worker keeps the agentic browser_task if granted.
  ['session_browser', 'the raw session browser is orchestrator-only (a worker may be granted browser_task)'],
  ['list_feedback', 'feedback triage is orchestrator-only (workers may file_feedback)'],
  ['update_feedback', 'feedback triage is orchestrator-only (workers may file_feedback)'],
  ...[...INTEGRATION_WRITE_TOOL_NAMES].map((n) => [n, 'workers get connector reads only — sends, posts and edits stay with the orchestrator'] as [string, string]),
]);

// ── Model seats a worker may run on ──
/**
 * The model-roles seats (model-roles.service.ts ModelRoleKey) a worker role may
 * name. `coding_default` = the delegating lane's own coding model (the
 * session's coding seat — what coder/editor have always run on);
 * `coding_helper` = the fast Helper tier (the old helperTier flag);
 * the three worker seats fall back to the tier rule when unset or unservable
 * (delegation.ts resolveWorkerModel). Pinned against ModelRoleKey at compile
 * time below and against MODEL_ROLES at run time by agent-roles.eng8.test.ts.
 */
export const WORKER_MODEL_ROLES = ['coding_default', 'coding_helper', 'coding_reviewer', 'coding_architect', 'coding_explorer'] as const;
export type WorkerModelRole = (typeof WORKER_MODEL_ROLES)[number];
// Compile-time pin: every worker seat is a real model-roles key (tsc fails otherwise).
const WORKER_MODEL_ROLES_ARE_MODEL_ROLE_KEYS: readonly ModelRoleKey[] = WORKER_MODEL_ROLES;
void WORKER_MODEL_ROLES_ARE_MODEL_ROLE_KEYS;
/** The seats resolveWorkerModel consults for a role before the tier rule. */
export type WorkerSeatKey = 'coding_reviewer' | 'coding_architect' | 'coding_explorer';

// ── Ceiling ──
/**
 * The most any worker may be granted. Built-ins sit at or under it; a custom
 * role or override that goes past any axis is refused with the reason.
 */
export const WORKER_POSTURE_CEILING = Object.freeze({
  writesWorktree: true,
  runCommands: true,
  web: 'full',
  connectors: 'read',
  editPlan: true,
  chatLane: true,
  publish: false,
  delegate: false,
  deviceInput: 'observe',
} as const);
/** Highest per-worker step budget (the coder's — the largest any built-in worker gets). */
export const WORKER_MAX_STEPS = 80;
/** Caps on admin-defined roles (the delegate tool lists every role in its description). */
export const MAX_CUSTOM_ROLES = 12;
export const ROLE_PROMPT_MAX_CHARS = 8000;
export const ROLE_DESCRIPTION_MAX_CHARS = 400;
export const ROLE_LABEL_MAX_CHARS = 40;

export const ROLE_NAME_RE = /^[a-z][a-z0-9_]{1,39}$/;
/** Names a role may not take: memory-source / usage-ledger labels and tier words the harness already uses. */
export const RESERVED_ROLE_NAMES: ReadonlySet<string> = new Set([
  'orchestrator', 'lead', 'reconcile', 'digby', 'main', 'system', 'user', 'assistant', 'worker',
  'helper', 'premium', 'web_pipe', 'youtube_pipe', 'all', 'none',
]);

// ── Schema ──
const permissionsSchema = z.object({
  writesWorktree: z.boolean(),
  runCommands: z.boolean(),
  web: z.enum(['none', 'read', 'full']),
  connectors: z.enum(['none', 'read', 'write']),
  editPlan: z.boolean(),
  chatLane: z.boolean(),
  publish: z.boolean().default(false),
  delegate: z.boolean().default(false),
  deviceInput: z.enum(['observe', 'full']).default('observe'),
}).strict();

export const roleDefinitionSchema = z.object({
  name: z.string().regex(ROLE_NAME_RE, 'must be 2–40 chars: a lowercase letter, then lowercase letters, digits or _'),
  label: z.string().min(1).max(ROLE_LABEL_MAX_CHARS),
  description: z.string().min(1).max(ROLE_DESCRIPTION_MAX_CHARS),
  prompt: z.string().min(1).max(ROLE_PROMPT_MAX_CHARS),
  tools: z.array(z.string().min(1).max(80)).min(1).max(150),
  modelRole: z.string().min(1),
  permissions: permissionsSchema,
  limits: z.object({ maxSteps: z.number().int().min(1).max(WORKER_MAX_STEPS) }).strict(),
  /** Store what the worker gathers in session retrieval memory (the orchestrator pulls it back via search_memory). */
  offloadToMemory: z.boolean(),
  /** Maintainer notes (provenance, history). Never sent to a model. */
  notes: z.array(z.string().max(2000)).max(20).optional(),
}).strict();

export type RoleDefinitionInput = z.input<typeof roleDefinitionSchema>;
export type RoleDefinition = z.output<typeof roleDefinitionSchema>;
export type RolePermissions = RoleDefinition['permissions'];

/** A validated role, ready for the harness. */
export interface CompiledRole {
  name: string;
  label: string;
  /** The delegate tool's one-liner (RoleDef.purpose). */
  description: string;
  prompt: string;
  /** The allow list with groups expanded, de-duplicated, in order. */
  tools: string[];
  modelRole: WorkerModelRole;
  permissions: RolePermissions;
  maxSteps: number;
  offloadToMemory: boolean;
  /** The validated definition (what GET /admin/coding-roles shows and an admin edits). */
  definition: RoleDefinition;
}

export type RoleParseResult = { ok: true; role: CompiledRole } | { ok: false; name: string; errors: string[] };

const WEB_RANK = { none: 0, read: 1, full: 2 } as const;
const CONNECTOR_RANK = { none: 0, read: 1, write: 2 } as const;

/** The posture axes past the ceiling, with the reason (empty = within it). */
export function postureCeilingViolations(p: RolePermissions): string[] {
  const out: string[] = [];
  if (p.publish) out.push('permissions.publish: workers never publish — git_push / open_pull_request stay with the orchestrator');
  if (p.delegate) out.push('permissions.delegate: workers are depth-1 and never delegate');
  if (p.deviceInput !== WORKER_POSTURE_CEILING.deviceInput) out.push("permissions.deviceInput: a worker's access to a paired device is camera-only ('observe')");
  if (CONNECTOR_RANK[p.connectors] > CONNECTOR_RANK[WORKER_POSTURE_CEILING.connectors]) out.push("permissions.connectors: workers get connector reads only ('read') — sends, posts and edits stay with the orchestrator");
  if (p.chatLane && (p.writesWorktree || p.runCommands)) out.push('permissions.chatLane: a chat-lane role has no worktree or container — it must not write the worktree or run commands');
  return out;
}

function capabilityAllowed(cap: ToolCapability, p: RolePermissions): boolean {
  switch (cap) {
    case 'read': return true;
    case 'write': return p.writesWorktree;
    case 'command': return p.runCommands;
    case 'web_read': return WEB_RANK[p.web] >= WEB_RANK.read;
    case 'web_full': return p.web === 'full';
    case 'connector_read': return CONNECTOR_RANK[p.connectors] >= CONNECTOR_RANK.read;
    case 'plan': return p.editPlan;
  }
}

const CAPABILITY_NEEDS: Record<ToolCapability, string> = {
  read: '',
  write: 'permissions.writesWorktree: true',
  command: 'permissions.runCommands: true',
  web_read: "permissions.web: 'read' or 'full'",
  web_full: "permissions.web: 'full'",
  connector_read: "permissions.connectors: 'read'",
  plan: 'permissions.editPlan: true',
};

/** Expand "@group" entries in place; de-duplicate keeping the first occurrence. Unknown entries are reported, not dropped silently. */
export function expandRoleTools(entries: readonly string[]): { tools: string[]; errors: string[] } {
  const tools: string[] = [];
  const seen = new Set<string>();
  const errors: string[] = [];
  const push = (n: string) => { if (!seen.has(n)) { seen.add(n); tools.push(n); } };
  for (const raw of entries) {
    if (raw.startsWith('@')) {
      const group = TOOL_GROUPS[raw.slice(1)];
      if (!group) { errors.push(`tools: unknown tool group "${raw}" (groups: ${Object.keys(TOOL_GROUPS).map((g) => `@${g}`).join(', ')})`); continue; }
      for (const n of group) push(n);
      continue;
    }
    const why = ORCHESTRATOR_ONLY_TOOLS.get(raw);
    if (why) { errors.push(`tools: "${raw}" cannot be granted to a worker — ${why}`); continue; }
    if (!WORKER_TOOL_CAPABILITIES.has(raw)) { errors.push(`tools: unknown tool "${raw}" — not a tool a worker can be granted (use a group such as @read, or a name from the worker tool catalog)`); continue; }
    push(raw);
  }
  return { tools, errors };
}

function zodIssues(err: z.ZodError): string[] {
  return err.issues.map((i) => `${i.path.length ? i.path.join('.') : '(definition)'}: ${i.message}`);
}

/**
 * Validate one role definition and compile it. Pure. Every rule a built-in,
 * an override and a custom role must meet: the zod shape, a known model seat,
 * known grantable tools, tools covered by the posture, the posture within the
 * ceiling, a non-reserved name.
 */
export function parseRoleDefinition(input: unknown): RoleParseResult {
  const guessName = input && typeof input === 'object' && typeof (input as any).name === 'string' ? String((input as any).name) : '(unnamed)';
  const parsed = roleDefinitionSchema.safeParse(input);
  if (!parsed.success) return { ok: false, name: guessName, errors: zodIssues(parsed.error) };
  const def = parsed.data;
  const errors: string[] = [];
  if (RESERVED_ROLE_NAMES.has(def.name)) errors.push(`name: "${def.name}" is reserved`);
  if (!(WORKER_MODEL_ROLES as readonly string[]).includes(def.modelRole)) {
    errors.push(`modelRole: unknown model role "${def.modelRole}" — a worker runs on one of: ${WORKER_MODEL_ROLES.join(', ')}`);
  }
  errors.push(...postureCeilingViolations(def.permissions));
  const { tools, errors: toolErrors } = expandRoleTools(def.tools);
  errors.push(...toolErrors);
  for (const t of tools) {
    const cap = WORKER_TOOL_CAPABILITIES.get(t) as ToolCapability;
    if (!capabilityAllowed(cap, def.permissions)) errors.push(`tools: "${t}" needs ${CAPABILITY_NEEDS[cap]}`);
  }
  if (errors.length) return { ok: false, name: def.name, errors };
  return {
    ok: true,
    role: {
      name: def.name,
      label: def.label,
      description: def.description,
      prompt: def.prompt,
      tools,
      modelRole: def.modelRole as WorkerModelRole,
      permissions: def.permissions,
      maxSteps: def.limits.maxSteps,
      offloadToMemory: def.offloadToMemory,
      definition: def,
    },
  };
}

/** The seat resolveWorkerModel consults for a role (undefined = the tier rule alone). */
export function seatKeyOf(role: Pick<CompiledRole, 'modelRole'>): WorkerSeatKey | undefined {
  return role.modelRole === 'coding_reviewer' || role.modelRole === 'coding_architect' || role.modelRole === 'coding_explorer'
    ? role.modelRole
    : undefined;
}

/** Helper tier: the role runs on the fast Helper model by default (was RoleDef.helperTier). */
export function isHelperTier(role: Pick<CompiledRole, 'modelRole'>): boolean {
  return role.modelRole === 'coding_helper';
}
