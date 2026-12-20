/**
 * REPLAY PIN — tool-failure-streak, ticket 165051a4 (2026-12-19, session
 * 410a1eaa-28bc-4776-96e1-7ff999a09bf8, tool load_tools ×3).
 *
 * THE FILED STREAK (newest first; every call was load_tools):
 *   1. {"query":"mcp"}           → ok:false, reason:"no_match",
 *      "No tool matches \"mcp\". Call list_tool_groups for the groups."
 *   2. {"group":"connector_mcp"} → ok:false, reason:"empty_group",
 *      "Group \"connector_mcp\" carries no tools in this run."
 *   3. {"query":"github mcp"}    → ok:false, reason:"no_match",
 *      "Every tool matching \"github mcp\" is already in your tool list."
 *
 * ADJUDICATION — FRAMEWORK DEFECT: the run's own MCP doctrine advertised a
 * tool group the run did NOT carry.
 *
 * The user's MCP servers were ALL unhealthy at filing time (user_mcp_health
 * rows 13:52:56Z / 13:54:22Z / 13:55:02Z: slugs github, github2, github3 →
 * "unhealthy", errorClass "auth"; the mishap was filed 14:00:59Z).
 * loadUserMcpRunTools therefore emitted ZERO mcp_* tools, so the run's
 * ToolGroupSession had an EMPTY connector_mcp group. But buildUserMcpDoctrine
 * appended the sentence
 *   'If they are not in your tool list, load_tools({group:"connector_mcp"}) …'
 * UNCONDITIONALLY (whenever groupsHint is on — loadUserMcpRunTools never
 * turns it off), even while every server line right above it read "its tools
 * are NOT offered this run". The model obeyed the doctrine hint →
 * load('connector_mcp') ⇒ empty_group; then load_tools({query:"mcp"}) ⇒
 * no_match (available() skips empty groups, so the connector_mcp description
 * is never keyword-searched); then load_tools({query:"github mcp"}) matched
 * only already-visible github tools ⇒ "already in your tool list". Three
 * failure-shaped envelopes in a row tripped the derail breaker and auto-filed
 * this mishap.
 *
 * THE FIX (user-mcp-tools.ts, buildUserMcpDoctrine): append the groupsHint
 * sentence ONLY when at least one server actually offers tools this run
 * (anyOffered). The omitted-server lines already tell the model whose tools
 * are absent and what the user can do about it (Account → Integrations → MCP
 * servers); pointing at an empty group is the lie that fed the streak.
 *
 * These pins lock both directions: the fix (no hint when every server is
 * omitted; hint kept when any server offers tools) and the DETECTOR-RECALL
 * REPLAY — the three filed envelopes (verbatim) must STILL count as tool
 * failures to looksLikeToolFailure, and the session's answers for the three
 * calls remain truthful (empty_group / no_match / already-in-list), so a
 * future "soften the refusal" or "re-advertise the empty group" change reds
 * here first.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/env', () => ({
  __esModule: true,
  env: { NODE_ENV: 'test', JWT_SECRET: 'x'.repeat(32), JWT_REFRESH_SECRET: 'y'.repeat(32) },
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
  redisSubscriber: { subscribe: jest.fn(), on: jest.fn() },
}));
jest.mock('../platform/platform.service', () => ({ __esModule: true }));
jest.mock('../../../middleware/agent-auth', () => ({
  __esModule: true,
  AGENT_TOKEN_SCOPES: ['chats:read', 'chats:write', 'folders:read', 'folders:write', 'schedules:write', 'code:run'] as const,
}));
jest.mock('../../crossmodel/feedback/feedback.service', () => ({
  __esModule: true,
  FEEDBACK_TYPES: ['feature_request', 'bug_report', 'general_feedback', 'mishap', 'enhancement', 'research_idea'],
}));
jest.mock('../../crossmodel/memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async () => null),
  storePut: jest.fn(async () => {}),
}));
// learnings-index.service imports unified-memory.service for its nudger path
// (never exercised here — looksLikeToolFailure is a pure regex test).
jest.mock('../../crossmodel/memory/unified-memory.service', () => ({
  __esModule: true,
  memReplaceRef: jest.fn(async () => {}),
  memSearch: jest.fn(async () => []),
}));
jest.mock('./coding-retrieval.service', () => ({
  __esModule: true,
  searchMemory: jest.fn(async () => []),
  storeFindings: jest.fn(async () => 0),
  clearSessionMemory: jest.fn(async () => {}),
  buildSessionMemoryInventory: jest.fn(async () => ''),
}));
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  LOOP_METRIC_KINDS: { DECISION_GATE: 'decision_gate' },
  recordLoopMetric: jest.fn(async () => {}),
}));

import { buildUserMcpDoctrine } from '../../crossmodel/user-mcp/user-mcp-tools';
import { ToolGroupSession, CORE_TOOL_NAMES } from './tool-groups';
import { looksLikeToolFailure } from './learnings-index.service';

// ── the exact filed failure texts (verbatim, newest first) ─────────────────

const FILED_LOAD_CONNECTOR_MCP = String.raw`{
 "ok": false,
 "tool": "load_tools",
 "group": "connector_mcp",
 "loaded": [],
 "evicted": [],
 "reason": "empty_group",
 "inView": 212,
 "cap": null,
 "message": "Group \"connector_mcp\" carries no tools in this run."
}`;

const FILED_QUERY_MCP = String.raw`{
 "ok": false,
 "tool": "load_tools",
 "loaded": [],
 "evicted": [],
 "reason": "no_match",
 "inView": 212,
 "cap": null,
 "message": "No tool matches \"mcp\". Call list_tool_groups for the groups."
}`;

const FILED_QUERY_GITHUB_MCP = String.raw`{
 "ok": false,
 "tool": "load_tools",
 "loaded": [],
 "evicted": [],
 "reason": "no_match",
 "inView": 212,
 "cap": null,
 "message": "Every tool matching \"github mcp\" is already in your tool list."
}`;

// ── the filing lane's MCP servers: all three unhealthy(auth) at 13:52–13:55Z ─

const ALL_OMITTED = [
  { name: 'github', slug: 'github', status: 'unhealthy' as const, toolNames: [] as string[], omittedReason: 'UNHEALTHY (auth: HTTP 401)' },
  { name: 'github2', slug: 'github2', status: 'unhealthy' as const, toolNames: [] as string[], omittedReason: 'UNHEALTHY (auth: HTTP 401)' },
  { name: 'github3', slug: 'github3', status: 'unhealthy' as const, toolNames: [] as string[], omittedReason: 'UNHEALTHY (auth: HTTP 401)' },
];

describe('ticket 165051a4 — the MCP doctrine must not advertise connector_mcp when the run carries no MCP tools', () => {
  it('all servers omitted (the filing state) ⇒ NO load_tools({group:"connector_mcp"}) hint; the omission lines stay', () => {
    const d = buildUserMcpDoctrine(ALL_OMITTED, { machine: false, groupsHint: true });
    expect(d).toMatch(/## Your MCP servers/);
    expect(d).toMatch(/- github: UNHEALTHY \(auth: HTTP 401\) — its tools are NOT offered this run/);
    expect(d).toMatch(/Account → Integrations → MCP servers/);
    // The lie that fed the streak: pointing the model at an EMPTY group.
    expect(d).not.toContain('load_tools({group:"connector_mcp"})');
    expect(d).not.toContain('just call one by name');
  });

  it('one omitted + one tool-carrying server ⇒ the hint is kept (the group is NOT empty)', () => {
    const d = buildUserMcpDoctrine(
      [...ALL_OMITTED, { name: 'Linear', slug: 'linear', status: 'healthy' as const, toolNames: ['mcp_linear_list_issues'] }],
      { machine: false, groupsHint: true },
    );
    expect(d).toContain('load_tools({group:"connector_mcp"})');
    expect(d).toMatch(/- Linear — 1 tool\(s\): mcp_linear_list_issues/);
    expect(d).toMatch(/- github: UNHEALTHY \(auth: HTTP 401\)/);
  });

  it('groupsHint:false still omits the hint; a server whose tools were all withheld is not "offering"', () => {
    const healthy = [{ name: 'Linear', slug: 'linear', status: 'healthy' as const, toolNames: ['mcp_linear_list_issues'] }];
    expect(buildUserMcpDoctrine(healthy, { machine: false, groupsHint: false })).not.toContain('load_tools({group:"connector_mcp"})');
    // machine run where every tool was withheld as a write: omittedReason set, toolNames empty ⇒ no hint.
    const withheld = [{ name: 'Linear', slug: 'linear', status: 'healthy' as const, toolNames: [] as string[], omittedReason: 'no read-only tools (its tools change data — withheld on this unattended run)' }];
    expect(buildUserMcpDoctrine(withheld, { machine: true, groupsHint: true })).not.toContain('load_tools({group:"connector_mcp"})');
  });
});

describe('ticket 165051a4 — the three filed load_tools calls, replayed against a session with no mcp_* tools', () => {
  // The filing lane had connector_github tools in view (the third call says so);
  // its run carried NO mcp_* tools because every MCP server was unhealthy.
  const session = () => {
    const s = new ToolGroupSession([...CORE_TOOL_NAMES, 'github_list_prs', 'github_search_code'], undefined);
    s.load('connector_github');
    return s;
  };

  it('load({group:"connector_mcp"}) → empty_group, message byte-identical to the filed text', () => {
    const s = session();
    const r = s.load('connector_mcp');
    expect(r).toMatchObject({ ok: false, group: 'connector_mcp', loaded: [], evicted: [], reason: 'empty_group' });
    expect(r.message).toBe('Group "connector_mcp" carries no tools in this run.');
    // list_tool_groups does NOT list the empty group — the model never saw it
    expect(s.listing().groups.find((g) => g.group === 'connector_mcp')).toBeUndefined();
  });

  it('loadQuery("mcp") → no_match (empty groups are never keyword-searched), byte-identical to the filed text', () => {
    const s = session();
    const r = s.loadQuery('mcp');
    expect(r).toMatchObject({ ok: false, loaded: [], evicted: [], reason: 'no_match' });
    expect(r.message).toBe('No tool matches "mcp". Call list_tool_groups for the groups.');
  });

  it('loadQuery("github mcp") → matches only already-visible github tools, byte-identical to the filed text', () => {
    const s = session();
    const r = s.loadQuery('github mcp');
    expect(r).toMatchObject({ ok: false, loaded: [], evicted: [], reason: 'no_match' });
    expect(r.message).toBe('Every tool matching "github mcp" is already in your tool list.');
  });

  it('counterfactual: a run that DOES carry an mcp_* tool answers load({group:"connector_mcp"}) ok', () => {
    const s = new ToolGroupSession([...CORE_TOOL_NAMES, 'mcp_linear_list_issues'], undefined);
    const r = s.load('connector_mcp');
    expect(r).toMatchObject({ ok: true, group: 'connector_mcp', loaded: ['mcp_linear_list_issues'] });
  });
});

describe('ticket 165051a4 — DETECTOR-RECALL REPLAY: the three filed envelopes still count as tool failures', () => {
  it('every filed envelope (verbatim) reads as a failure to looksLikeToolFailure — the breaker fired correctly on what it was shown', () => {
    for (const t of [FILED_QUERY_MCP, FILED_LOAD_CONNECTOR_MCP, FILED_QUERY_GITHUB_MCP]) {
      expect(t.startsWith('{\n "ok": false')).toBe(true);
      expect(looksLikeToolFailure(t)).toBe(true);
    }
    // and the three carry THREE distinct reasons — not one repeated call
    expect(new Set([FILED_QUERY_MCP, FILED_LOAD_CONNECTOR_MCP, FILED_QUERY_GITHUB_MCP]).size).toBe(3);
  });
});
