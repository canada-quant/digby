/**
 * ENG-8 parity: the nine built-in worker roles, now loaded from
 * builtin-roles.json through the schema, are IDENTICAL to the hard-coded values
 * they replaced. __fixtures__/pre-eng8-roles.snapshot.json was captured from the
 * pre-refactor code (b9dda22) by importing ROLES / ROLE_TOOLS / WORKER_ROLE_SEATS
 * and transcribing agent.ts's OFFLOAD_ROLES and chat-mode role list — before any
 * file here changed. Every harness-facing surface is compared field by field:
 * prompt, label, description (purpose), step limit, writer flag, helper tier,
 * tool allow list (exact ORDER — the worker's "you may only use" refusal lists
 * it), model seat, memory offload and chat-lane availability.
 *
 * The only tolerated difference is the connector READ group growing (it is the
 * full connector surface by design): the fixture records the connector list at
 * capture time, and a newer list is substituted at the same position before
 * comparing — any other drift fails.
 *
 * A DELIBERATE built-in change updates builtin-roles.json and the fixture in
 * the same commit and lists every field that moved under the fixture's
 * `deliberateChanges` (ENG-14: coder / editor `tools` gained apply_patch after
 * edit_file, and their `prompt` names it — nothing else moved; ENG-13: every
 * role on @read gained lsp_diagnostics / lsp_definition / lsp_references after
 * git_show, and coder / editor gained lsp_rename after ast_rewrite — the group
 * edit lives in role-schema.ts, so builtin-roles.json itself is unchanged).
 */

jest.mock('../../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

import fixture from './__fixtures__/pre-eng8-roles.snapshot.json';
import { BUILTIN_ROLES, BUILTIN_ROLE_NAMES, resetActiveRoles } from './role-registry';
import { TOOL_GROUPS, isHelperTier, seatKeyOf } from './role-schema';
import {
  ROLES, ROLE_TOOLS, toolsForRole, isCodingRole, isWriterRole, isOffloadRole, isChatLaneRole, isHelperTierRole,
  roleSeatKey, orchestratorRoleGuidance, activeRoleNames,
} from '../roles';
import { WORKER_ROLE_SEATS, resolveWorkerModel } from '../delegation';

interface FixtureRole {
  role: string; label: string; purpose: string; prompt: string; maxSteps: number; writes: boolean;
  helperTier: boolean; tools: string[]; seat: string | null; offload: boolean; chatLane: boolean;
}
const ROLES_BEFORE = fixture.roles as FixtureRole[];
const CONNECTORS_AT_CAPTURE = fixture.connectorReadTools as string[];
const CONNECTORS_NOW = [...TOOL_GROUPS.connectors_read];

/** A captured tool list with the capture-time connector run replaced by today's connector group. */
function withCurrentConnectors(tools: string[]): string[] {
  const at = tools.indexOf(CONNECTORS_AT_CAPTURE[0]);
  if (at < 0) return tools;
  expect(tools.slice(at, at + CONNECTORS_AT_CAPTURE.length)).toEqual(CONNECTORS_AT_CAPTURE);
  return [...tools.slice(0, at), ...CONNECTORS_NOW, ...tools.slice(at + CONNECTORS_AT_CAPTURE.length)];
}

beforeEach(() => resetActiveRoles());

describe('ENG-8 parity — built-in roles vs the pre-refactor hard-coded values', () => {
  it('the fixture is the nine roles, in roster order', () => {
    expect(ROLES_BEFORE.map((r) => r.role)).toEqual([...BUILTIN_ROLE_NAMES]);
    expect(BUILTIN_ROLES.map((r) => r.name)).toEqual([...BUILTIN_ROLE_NAMES]);
    expect(activeRoleNames()).toEqual([...BUILTIN_ROLE_NAMES]);
  });

  it.each(ROLES_BEFORE.map((r) => [r.role, r] as const))('%s: every field is identical', (name, before) => {
    const loaded = BUILTIN_ROLES.find((r) => r.name === name)!;
    expect(loaded).toBeDefined();
    // the legacy RoleDef record (agent.ts / tests read it)
    expect(ROLES[name as keyof typeof ROLES]).toEqual({
      role: before.role, label: before.label, purpose: before.purpose, prompt: before.prompt,
      maxSteps: before.maxSteps, writes: before.writes, ...(before.helperTier ? { helperTier: true } : {}),
    });
    // byte-for-byte prompt (no trimming / normalisation anywhere in the loader)
    expect(loaded.prompt).toBe(before.prompt);
    expect(Buffer.from(loaded.prompt, 'utf8').equals(Buffer.from(before.prompt, 'utf8'))).toBe(true);
    expect(loaded.label).toBe(before.label);
    expect(loaded.description).toBe(before.purpose);
    expect(loaded.maxSteps).toBe(before.maxSteps);
    // tools: exact order
    const expectedTools = withCurrentConnectors(before.tools);
    expect(loaded.tools).toEqual(expectedTools);
    expect(ROLE_TOOLS[name as keyof typeof ROLE_TOOLS]).toEqual(expectedTools);
    // permissions / model seat / behaviour flags
    expect(loaded.permissions.writesWorktree).toBe(before.writes);
    expect(isWriterRole(name)).toBe(before.writes);
    expect(isHelperTier(loaded)).toBe(before.helperTier);
    expect(isHelperTierRole(name)).toBe(before.helperTier);
    expect(seatKeyOf(loaded) ?? null).toBe(before.seat);
    expect(roleSeatKey(name) ?? null).toBe(before.seat);
    expect((WORKER_ROLE_SEATS as Record<string, string | undefined>)[name] ?? null).toBe(before.seat);
    expect(loaded.offloadToMemory).toBe(before.offload);
    expect(isOffloadRole(name)).toBe(before.offload);
    expect(loaded.permissions.chatLane).toBe(before.chatLane);
    expect(isChatLaneRole(name)).toBe(before.chatLane);
    expect(isCodingRole(name)).toBe(true);
    // the ceiling axes every built-in shares
    expect(loaded.permissions).toMatchObject({ publish: false, delegate: false, deviceInput: 'observe' });
  });

  it('WORKER_ROLE_SEATS is exactly the pre-refactor map', () => {
    expect(WORKER_ROLE_SEATS).toEqual(Object.fromEntries(ROLES_BEFORE.filter((r) => r.seat).map((r) => [r.role, r.seat])));
  });

  it('model tiering resolves exactly as before for every role (no explicit tier, no seat model)', () => {
    for (const r of ROLES_BEFORE) {
      expect(resolveWorkerModel(r.role, undefined, 'orch-model', 'helper-model')).toBe(r.helperTier ? 'helper-model' : 'orch-model');
    }
  });

  it('toolsForRole filters a schema list to exactly the captured allow list', () => {
    const all = Array.from(new Set(ROLES_BEFORE.flatMap((r) => withCurrentConnectors(r.tools))).values()).concat(['git_push', 'open_pull_request', 'delegate'])
      .map((name) => ({ function: { name } }));
    for (const r of ROLES_BEFORE) {
      const got = toolsForRole(r.role, all).map((t) => t.function.name);
      expect(new Set(got)).toEqual(new Set(withCurrentConnectors(r.tools)));
    }
  });

  it('the orchestrator roster lists the roles exactly as the old code rendered them', () => {
    const roster = `Available roles:\n${ROLES_BEFORE.map((r) => `  - ${r.role}: ${r.purpose}`).join('\n')}`;
    expect(orchestratorRoleGuidance().endsWith(roster)).toBe(true);
  });
});
