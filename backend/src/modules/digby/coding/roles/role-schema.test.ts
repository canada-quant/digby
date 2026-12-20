/**
 * ENG-8 — the worker-role definition schema + ceiling (role-schema.ts) and the
 * override merge (role-registry.ts), pure. The same rules load the built-ins,
 * accept an admin override and accept a custom role.
 */

import {
  parseRoleDefinition, expandRoleTools, postureCeilingViolations, TOOL_GROUPS, WORKER_TOOL_CAPABILITIES,
  ORCHESTRATOR_ONLY_TOOLS, WORKER_POSTURE_CEILING, WORKER_MAX_STEPS, MAX_CUSTOM_ROLES, type RoleDefinitionInput,
} from './role-schema';
import {
  BUILTIN_ROLES, BUILTIN_ROLE_NAMES, loadBuiltinRoles, mergeRoleOverrides, parseRoleOverride, applyRoleOverrides,
  activeRoleRegistry, getWorkerRole, resetActiveRoles, builtinRole,
} from './role-registry';
import builtinFile from './builtin-roles.json';
import { INTEGRATION_WRITE_TOOL_NAMES } from '../integration-tool-schema';

/** A minimal valid custom role (low-entropy placeholders). */
function custom(over: Omit<Partial<RoleDefinitionInput>, 'permissions'> & { permissions?: Partial<RoleDefinitionInput['permissions']> } = {}): RoleDefinitionInput {
  const { permissions, ...rest } = over;
  return {
    name: 'doc_auditor',
    label: 'Doc auditor',
    description: 'check the docs against the code and list stale claims (read-only)',
    prompt: 'You are the DOC AUDITOR. Read the docs and the code. Report stale claims with file:line.',
    tools: ['@read', '@retrieve', '@feedback'],
    modelRole: 'coding_reviewer',
    permissions: { writesWorktree: false, runCommands: false, web: 'none', connectors: 'none', editPlan: false, chatLane: false, ...(permissions ?? {}) },
    limits: { maxSteps: 20 },
    offloadToMemory: false,
    ...rest,
  } as RoleDefinitionInput;
}
const errorsOf = (input: unknown): string[] => {
  const r = parseRoleDefinition(input);
  return r.ok ? [] : r.errors;
};

afterEach(() => resetActiveRoles());

describe('good definitions', () => {
  it('every shipped built-in passes the same schema it is loaded with', () => {
    for (const entry of (builtinFile as { roles: unknown[] }).roles) {
      const r = parseRoleDefinition(entry);
      expect(r.ok).toBe(true);
    }
    expect(BUILTIN_ROLES).toHaveLength(9);
  });

  it('a minimal custom role compiles: groups expand in order, ceiling axes default to the ceiling', () => {
    const r = parseRoleDefinition(custom());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.role.tools).toEqual([...TOOL_GROUPS.read, ...TOOL_GROUPS.retrieve, ...TOOL_GROUPS.feedback]);
    expect(r.role.permissions).toMatchObject({ publish: false, delegate: false, deviceInput: 'observe' });
    expect(r.role.maxSteps).toBe(20);
  });

  it('duplicate tools collapse to the first occurrence', () => {
    const { tools, errors } = expandRoleTools(['@web_read', '@web', 'grep', 'grep']);
    expect(errors).toEqual([]);
    expect(tools).toEqual(['scrape_as_markdown', 'web_pipe', 'search_engine', 'browser_task', 'youtube_pipe', 'grep']);
  });

  it('a writer with commands is within the ceiling', () => {
    expect(errorsOf(custom({ tools: ['@read', '@write', 'run_command', 'verify', '@process'], modelRole: 'coding_default', permissions: { writesWorktree: true, runCommands: true } }))).toEqual([]);
  });
});

describe('bad definitions (schema)', () => {
  it.each([
    ['missing prompt', { prompt: undefined }, 'prompt'],
    ['empty tools', { tools: [] }, 'tools'],
    ['bad name', { name: 'Doc Auditor' }, 'name'],
    ['reserved name', { name: 'orchestrator' }, 'reserved'],
    ['maxSteps over the worker ceiling', { limits: { maxSteps: WORKER_MAX_STEPS + 1 } }, 'limits.maxSteps'],
    ['maxSteps zero', { limits: { maxSteps: 0 } }, 'limits.maxSteps'],
    ['unknown top-level key (typo)', { tool: ['@read'] }, 'tool'],
    ['prompt too long', { prompt: 'x'.repeat(8001) }, 'prompt'],
  ])('%s', (_label, patch, needle) => {
    const def = { ...custom(), ...patch } as Record<string, unknown>;
    for (const [k, v] of Object.entries(patch)) if (v === undefined) delete def[k];
    const errs = errorsOf(def);
    expect(errs.length).toBeGreaterThan(0);
    expect(errs.join(' | ')).toContain(needle);
  });

  it('unknown model role is refused with the allowed list', () => {
    const errs = errorsOf(custom({ modelRole: 'supervisor' }));
    expect(errs.join(' ')).toMatch(/unknown model role "supervisor".*coding_default, coding_helper, coding_reviewer, coding_architect, coding_explorer/);
    expect(errorsOf(custom({ modelRole: 'nope' })).join(' ')).toContain('unknown model role');
  });

  it('unknown tool / unknown group are refused (never silently dropped)', () => {
    expect(errorsOf(custom({ tools: ['@read', 'rm_rf'] })).join(' ')).toContain('unknown tool "rm_rf"');
    expect(errorsOf(custom({ tools: ['@everything'] })).join(' ')).toContain('unknown tool group "@everything"');
  });

  it('an unknown permission key is refused', () => {
    const def = custom() as any;
    def.permissions.sudo = true;
    expect(errorsOf(def).join(' ')).toContain('permissions');
  });
});

describe('safety rails — the worker ceiling', () => {
  it('publish / delegate / full device input / connector writes exceed the ceiling', () => {
    expect(errorsOf(custom({ permissions: { publish: true } })).join(' ')).toContain('permissions.publish: workers never publish');
    expect(errorsOf(custom({ permissions: { delegate: true } })).join(' ')).toContain('permissions.delegate: workers are depth-1');
    expect(errorsOf(custom({ permissions: { deviceInput: 'full' } })).join(' ')).toContain("camera-only ('observe')");
    expect(errorsOf(custom({ permissions: { connectors: 'write' } })).join(' ')).toContain('connector reads only');
  });

  it('orchestrator-only tools can never be granted — whatever the posture says', () => {
    for (const t of ['git_push', 'open_pull_request', 'delegate', 'delegate_parallel', 'delegate_status', 'session_browser', 'list_feedback', 'update_feedback']) {
      const errs = errorsOf(custom({ tools: ['@read', t], permissions: { writesWorktree: true, runCommands: true, web: 'full', connectors: 'read', editPlan: true } }));
      expect(errs.join(' ')).toContain(`"${t}" cannot be granted to a worker`);
    }
    for (const t of [...INTEGRATION_WRITE_TOOL_NAMES].slice(0, 5)) {
      expect(errorsOf(custom({ tools: [t], permissions: { connectors: 'read' } })).join(' ')).toContain('connector reads only');
    }
  });

  it('every tool must be covered by the declared posture', () => {
    expect(errorsOf(custom({ tools: ['@read', 'write_file'] })).join(' ')).toContain('"write_file" needs permissions.writesWorktree: true');
    expect(errorsOf(custom({ tools: ['run_command'] })).join(' ')).toContain('"run_command" needs permissions.runCommands: true');
    expect(errorsOf(custom({ tools: ['web_pipe'] })).join(' ')).toContain("\"web_pipe\" needs permissions.web: 'read' or 'full'");
    expect(errorsOf(custom({ tools: ['search_engine'], permissions: { web: 'read' } })).join(' ')).toContain("\"search_engine\" needs permissions.web: 'full'");
    expect(errorsOf(custom({ tools: ['@connectors_read'] })).join(' ')).toContain("needs permissions.connectors: 'read'");
    expect(errorsOf(custom({ tools: ['update_plan'] })).join(' ')).toContain('"update_plan" needs permissions.editPlan: true');
  });

  it('a chat-lane role cannot write or run commands (no worktree in the chat lane)', () => {
    expect(postureCeilingViolations({ ...custom().permissions, chatLane: true, writesWorktree: true, publish: false, delegate: false, deviceInput: 'observe' } as any))
      .toEqual([expect.stringContaining('permissions.chatLane')]);
    expect(errorsOf(custom({ permissions: { chatLane: true, runCommands: true } })).join(' ')).toContain('permissions.chatLane');
  });

  it('the ceiling is the documented maximum and every built-in sits within it', () => {
    expect(WORKER_POSTURE_CEILING).toEqual({ writesWorktree: true, runCommands: true, web: 'full', connectors: 'read', editPlan: true, chatLane: true, publish: false, delegate: false, deviceInput: 'observe' });
    for (const b of BUILTIN_ROLES) {
      expect(postureCeilingViolations(b.permissions)).toEqual([]);
      expect(b.maxSteps).toBeLessThanOrEqual(WORKER_MAX_STEPS);
    }
    expect(Math.max(...BUILTIN_ROLES.map((b) => b.maxSteps))).toBe(WORKER_MAX_STEPS);
  });

  it('the grantable catalog and the orchestrator-only list never overlap', () => {
    for (const t of ORCHESTRATOR_ONLY_TOOLS.keys()) expect(WORKER_TOOL_CAPABILITIES.has(t)).toBe(false);
    for (const g of Object.values(TOOL_GROUPS)) for (const t of g) expect(WORKER_TOOL_CAPABILITIES.has(t)).toBe(true);
  });
});

describe('built-in loader fails fast', () => {
  const file = builtinFile as { roles: any[] };
  it('throws on an invalid built-in', () => {
    const broken = { roles: file.roles.map((r) => (r.name === 'reviewer' ? { ...r, tools: [...r.tools, 'git_push'] } : r)) };
    expect(() => loadBuiltinRoles(broken)).toThrow(/Invalid built-in worker roles.*reviewer.*git_push/);
  });
  it('throws when a built-in is missing or renamed', () => {
    expect(() => loadBuiltinRoles({ roles: file.roles.slice(0, 8) })).toThrow(/expected exactly/);
    expect(() => loadBuiltinRoles({ roles: file.roles.map((r) => (r.name === 'coder' ? { ...r, name: 'developer' } : r)) })).toThrow(/expected exactly/);
  });
  it('throws without a roles array', () => {
    expect(() => loadBuiltinRoles({})).toThrow(/no "roles" array/);
  });
});

describe('override merge', () => {
  const coderOverride = () => ({ ...builtinRole('coder')!.definition, prompt: 'You are the CODER (instance edition).', limits: { maxSteps: 60 } });

  it('no overrides = the built-ins, in order', () => {
    const { roles, rejected } = mergeRoleOverrides([]);
    expect(roles.map((r) => r.name)).toEqual([...BUILTIN_ROLE_NAMES]);
    expect(roles.every((r) => r.source === 'builtin')).toBe(true);
    expect(rejected).toEqual([]);
  });

  it('a built-in override replaces that role in place; a custom role is appended', () => {
    const { roles } = mergeRoleOverrides([custom(), coderOverride()]);
    expect(roles.map((r) => r.name)).toEqual([...BUILTIN_ROLE_NAMES, 'doc_auditor']);
    const coder = roles.find((r) => r.name === 'coder')!;
    expect(coder.source).toBe('override');
    expect(coder.prompt).toBe('You are the CODER (instance edition).');
    expect(coder.maxSteps).toBe(60);
    expect(roles.find((r) => r.name === 'doc_auditor')!.source).toBe('custom');
  });

  it('an override cannot move a built-in into or out of the chat lane', () => {
    const r = parseRoleOverride({ ...builtinRole('cross_checker')!.definition, permissions: { ...builtinRole('cross_checker')!.definition.permissions, chatLane: false } });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.errors.join(' ')).toContain('cannot move it out of the chat lane');
    const r2 = parseRoleOverride({ ...builtinRole('explorer')!.definition, permissions: { ...builtinRole('explorer')!.definition.permissions, chatLane: true } });
    expect(!r2.ok && r2.errors.join(' ')).toContain('into the chat lane');
  });

  it('invalid stored entries are dropped and reported, never fatal; duplicates keep the first', () => {
    const { roles, rejected } = mergeRoleOverrides([
      custom({ permissions: { publish: true } }),
      'garbage',
      custom({ name: 'second_role' }),
      custom({ name: 'second_role', label: 'Dup' }),
    ]);
    expect(roles.map((r) => r.name)).toEqual([...BUILTIN_ROLE_NAMES, 'second_role']);
    expect(roles.find((r) => r.name === 'second_role')!.label).toBe('Doc auditor');
    expect(rejected.map((x) => x.name)).toEqual(['doc_auditor', '(unnamed)', 'second_role']);
  });

  it(`at most ${MAX_CUSTOM_ROLES} custom roles are honoured`, () => {
    const many = Array.from({ length: MAX_CUSTOM_ROLES + 2 }, (_, i) => custom({ name: `role_${i}` }));
    const { roles, rejected } = mergeRoleOverrides(many);
    expect(roles.filter((r) => r.source === 'custom')).toHaveLength(MAX_CUSTOM_ROLES);
    expect(rejected).toHaveLength(2);
  });

  it('applyRoleOverrides swaps the active registry (version bump), is idempotent, and restores to the built-ins', () => {
    const v0 = activeRoleRegistry().version;
    applyRoleOverrides([custom()]);
    const v1 = activeRoleRegistry().version;
    expect(v1).toBeGreaterThan(v0);
    expect(getWorkerRole('doc_auditor')?.source).toBe('custom');
    applyRoleOverrides([custom()]);
    expect(activeRoleRegistry().version).toBe(v1); // same row → no rebuild
    resetActiveRoles();
    expect(getWorkerRole('doc_auditor')).toBeUndefined();
    expect(activeRoleRegistry().roles.map((r) => r.name)).toEqual([...BUILTIN_ROLE_NAMES]);
  });
});
