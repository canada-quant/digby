/**
 * Hermes-Plus (P1) mobile client pins — the 9 named-agents template / pack /
 * pinned-skill routes (paths, methods, bodies, envelope unwrap), the raw pack
 * export (no envelope), the error-message extractor and the summary lines.
 * Uses a fake client so no network is touched.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  agentPackErrorMessage,
  agentPackFilename,
  agentPacksApi,
  packSummaryLines,
  type AgentPackImportSummary,
} from './agent-packs';

type Call = { path: string; method: string; body: unknown };

function makeClient(responses: Record<string, unknown>) {
  const calls: Call[] = [];
  const client = {
    request: async (path: string, init?: { method?: string; body?: unknown }) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ path, method, body: init?.body });
      const exact = responses[`${method} ${path}`];
      if (exact !== undefined) return exact;
      return responses[path] ?? { success: true, data: {} };
    },
  };
  return { client: client as never, calls };
}

const BASE = '/api/digby/named-agents';

test('templates + useTemplate hit the curated template routes', async () => {
  const gallery = { templates: [{ id: 'research-brief', name: 'Research brief', emoji: '🔎', color: 'blue', category: 'Research', description: 'Weekly brief', instructions: 'x', pinnedLibrarySkills: ['research-brief'], schedule: null, proactive: null }], categories: ['Research'] };
  const used = { agent: { id: 'a1', name: 'Research brief', emoji: '🔎', homeChatId: 'chat-1' }, template: gallery.templates[0], imported: {} };
  const { client, calls } = makeClient({
    [`GET ${BASE}/templates`]: { success: true, data: gallery },
    [`POST ${BASE}/templates/research%20brief/use`]: { success: true, data: used },
  });
  const api = agentPacksApi(client);
  assert.deepEqual(await api.templates(), gallery);
  assert.deepEqual(await api.useTemplate('research brief'), used);
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), [
    `GET ${BASE}/templates`,
    `POST ${BASE}/templates/research%20brief/use`,
  ]);
});

test('importPack + clone POST and unwrap the result', async () => {
  const imported = { agent: { id: 'a2', name: 'Inbox triage', emoji: null, homeChatId: 'chat-2' }, imported: { skills: [], skillsSkipped: [], customTools: [], customToolsPendingCredentials: [], customToolsSkipped: [], schedules: [], proactive: null }, warnings: ['w'] };
  const { client, calls } = makeClient({
    [`POST ${BASE}/import`]: { success: true, data: imported },
    [`POST ${BASE}/a%201/clone`]: { success: true, data: imported },
  });
  const api = agentPacksApi(client);
  assert.deepEqual(await api.importPack('{"format":"digby-agent-pack"}'), imported);
  assert.deepEqual(await api.clone('a 1'), imported);
  assert.deepEqual(calls[0], { path: `${BASE}/import`, method: 'POST', body: { pack: '{"format":"digby-agent-pack"}' } });
  assert.deepEqual(calls[1], { path: `${BASE}/a%201/clone`, method: 'POST', body: undefined });
});

test('exportPack reads the RAW pack (no envelope), pretty-prints it and names it from the pack agent', async () => {
  const pack = { format: 'digby-agent-pack', version: 1, agent: { name: 'Research Desk!', emoji: '🔎' }, skills: [] };
  const { client, calls } = makeClient({ [`${BASE}/a1/pack`]: pack });
  const api = agentPacksApi(client);
  const res = await api.exportPack('a1', 'Fallback');
  assert.deepEqual(res.pack, pack);
  assert.equal(res.text, JSON.stringify(pack, null, 2));
  assert.equal(res.filename, 'research-desk.agent-pack.json');
  assert.deepEqual(calls[0], { path: `${BASE}/a1/pack`, method: 'GET', body: undefined });
});

test('pinned skill routes: list, pin (3 body shapes), patch and delete', async () => {
  const skill = { id: 's1', agentId: 'a1', name: 'research-brief', description: 'd', body: 'b', skillMd: 'm', createdAt: 'c', updatedAt: 'u' };
  const result = { skill, scan: { verdict: 'clean', warnings: 0, blocks: 0, summary: '' } };
  const { client, calls } = makeClient({
    [`GET ${BASE}/a1/skills`]: { success: true, data: { skills: [skill], limit: 20 } },
    [`POST ${BASE}/a1/skills`]: { success: true, data: result },
    [`PATCH ${BASE}/a1/skills/my%20skill`]: { success: true, data: result },
    [`DELETE ${BASE}/a1/skills/my%20skill`]: { success: true, data: { removed: true, name: 'my skill' } },
  });
  const api = agentPacksApi(client);
  assert.deepEqual(await api.skills('a1'), { skills: [skill], limit: 20 });
  assert.deepEqual(await api.pinSkill('a1', { librarySkill: 'research-brief' }), result);
  assert.deepEqual(await api.pinSkill('a1', { skillMd: '---\nname: x\n---' }), result);
  assert.deepEqual(await api.pinSkill('a1', { name: 'x', description: 'd', body: 'b' }), result);
  assert.deepEqual(await api.updateSkill('a1', 'my skill', { description: 'new' }), result);
  assert.deepEqual(await api.unpinSkill('a1', 'my skill'), { removed: true, name: 'my skill' });
  assert.deepEqual(calls, [
    { path: `${BASE}/a1/skills`, method: 'GET', body: undefined },
    { path: `${BASE}/a1/skills`, method: 'POST', body: { librarySkill: 'research-brief' } },
    { path: `${BASE}/a1/skills`, method: 'POST', body: { skillMd: '---\nname: x\n---' } },
    { path: `${BASE}/a1/skills`, method: 'POST', body: { name: 'x', description: 'd', body: 'b' } },
    { path: `${BASE}/a1/skills/my%20skill`, method: 'PATCH', body: { description: 'new' } },
    { path: `${BASE}/a1/skills/my%20skill`, method: 'DELETE', body: undefined },
  ]);
});

test('agentPackFilename slugs and the error extractor reads the server sentence', () => {
  assert.equal(agentPackFilename('Morning Billing Desk'), 'morning-billing-desk.agent-pack.json');
  assert.equal(agentPackFilename(null), 'agent.agent-pack.json');
  assert.equal(agentPackErrorMessage(new Error('{"error":"Refused by the safety scan."}'), 'fallback'), 'Refused by the safety scan.');
  assert.equal(agentPackErrorMessage(new Error('plain text'), 'fallback'), 'fallback');
  assert.equal(agentPackErrorMessage('not an error', 'fallback'), 'fallback');
});

test('packSummaryLines surfaces skipped skills, pending credentials, schedule warnings, the proactive note and paused', () => {
  const summary: AgentPackImportSummary = {
    skills: ['inbox-triage'],
    skillsSkipped: [{ name: 'evil', reason: 'blocked' }],
    customTools: ['crm'],
    customToolsPendingCredentials: [{ name: 'crm', placeholders: [{ target: 'header', envKey: 'CRM_API_KEY' }] }],
    customToolsSkipped: [{ name: 'bad', reason: 'machine write' }],
    schedules: [{ id: 's1', name: 'Morning', enabled: false, warning: 'runs paused' }],
    proactive: { applied: true, enabled: false, note: 'Watch starts paused' },
  };
  const lines = packSummaryLines(summary, ['one rule dropped']);
  assert.deepEqual(lines, [
    { key: 'packSummarySkills', params: { skills: 'inbox-triage' } },
    { key: 'packSummarySkipped', params: { items: 'evil (blocked)' } },
    { key: 'packSummaryTools', params: { tools: 'crm' } },
    { key: 'packSummaryPendingCredentials', params: { items: 'crm (CRM_API_KEY)' } },
    { key: 'packSummaryToolsSkipped', params: { items: 'bad (machine write)' } },
    { key: 'packSummarySchedules', params: { names: 'Morning' } },
    { key: 'packSummaryScheduleWarning', params: { name: 'Morning', warning: 'runs paused' } },
    { key: 'packSummaryProactiveNote', params: { note: 'Watch starts paused' } },
    { key: 'packSummaryWarnings', params: { items: 'one rule dropped' } },
    { key: 'packSummaryPaused' },
  ]);
  const empty: AgentPackImportSummary = { skills: [], skillsSkipped: [], customTools: [], customToolsPendingCredentials: [], customToolsSkipped: [], schedules: [], proactive: null };
  assert.deepEqual(packSummaryLines(empty), []);
});
