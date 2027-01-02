/**
 * Hermes-Plus (P1) named-agents client pins — the 9 template / Agent Pack /
 * pinned-skill routes (paths, bodies, envelope unwrap), the raw text download
 * (responseType text, Content-Disposition filename, text-mode 422 error parse)
 * and the filename fallback. Uses a mocked apiClient so no network is touched.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const client = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
}));
vi.mock('../api-client', () => ({ default: client }));

import { agentPackFilename, namedAgentsApi } from './named-agents';

const data = <T,>(value: T) => ({ data: { success: true, data: value } });

beforeEach(() => {
  vi.clearAllMocks();
});

describe('namedAgentsApi — curated templates', () => {
  it('GETs the gallery and unwraps the envelope', async () => {
    const gallery = {
      templates: [{ id: 'research-brief', name: 'Research brief', emoji: '🔎', color: 'blue', category: 'Research', description: 'Weekly brief', instructions: 'Do research', pinnedLibrarySkills: ['research-brief'], schedule: { name: 'Weekly', prompt: 'Brief me', intervalMinutes: 10080 }, proactive: null }],
      categories: ['Research'],
    };
    client.get.mockResolvedValue(data(gallery));
    await expect(namedAgentsApi.templates()).resolves.toEqual(gallery);
    expect(client.get).toHaveBeenCalledWith('/digby/named-agents/templates');
  });

  it('POSTs use for a template id (encoded path)', async () => {
    const result = { agent: { id: 'a1' }, template: { id: 'research brief' }, imported: { skills: [], skillsSkipped: [], customTools: [], customToolsPendingCredentials: [], customToolsSkipped: [], schedules: [], proactive: null } };
    client.post.mockResolvedValue(data(result));
    await expect(namedAgentsApi.useTemplate('research brief')).resolves.toEqual(result);
    expect(client.post).toHaveBeenCalledWith('/digby/named-agents/templates/research%20brief/use');
  });
});

describe('namedAgentsApi — Agent Packs', () => {
  it('POSTs import with the pack as { pack } (raw text or object)', async () => {
    const result = { agent: { id: 'a1' }, imported: {}, warnings: [] };
    client.post.mockResolvedValue(data(result));
    const packText = '{"format":"digby-agent-pack","version":1}';
    await expect(namedAgentsApi.importPack(packText)).resolves.toEqual(result);
    expect(client.post).toHaveBeenCalledWith('/digby/named-agents/import', { pack: packText });
    const packObj = { format: 'digby-agent-pack', version: 1 };
    await namedAgentsApi.importPack(packObj);
    expect(client.post).toHaveBeenLastCalledWith('/digby/named-agents/import', { pack: packObj });
  });

  it('POSTs clone on the agent path', async () => {
    const result = { agent: { id: 'copy-1' }, imported: {}, warnings: ['x'] };
    client.post.mockResolvedValue(data(result));
    await expect(namedAgentsApi.clone('a b')).resolves.toEqual(result);
    expect(client.post).toHaveBeenCalledWith('/digby/named-agents/a%20b/clone');
  });

  it('downloadPack fetches raw text with responseType text, using the Content-Disposition filename and version header', async () => {
    const packText = '{"format":"digby-agent-pack","version":1,"agent":{"name":"Research"}}';
    client.get.mockResolvedValue({
      data: packText,
      headers: {
        'content-disposition': 'attachment; filename="research-desk.agent-pack.json"',
        'x-digby-agent-pack': 'v1',
      },
    });
    await expect(namedAgentsApi.downloadPack('a1', 'Ignored name')).resolves.toEqual({
      text: packText,
      filename: 'research-desk.agent-pack.json',
      version: 'v1',
    });
    expect(client.get).toHaveBeenCalledWith('/digby/named-agents/a1/pack', { responseType: 'text' });
  });

  it('downloadPack falls back to <slug>.agent-pack.json and parses a text-mode JSON error so callers read .error', async () => {
    client.get.mockResolvedValueOnce({ data: '{}', headers: {} });
    const fallback = await namedAgentsApi.downloadPack('a1', 'Research Desk!');
    expect(fallback.filename).toBe('research-desk.agent-pack.json');
    expect(fallback.version).toBeNull();

    const err: { response: { status: number; data: unknown } } = { response: { status: 422, data: '{"error":"Refused by the safety scan."}' } };
    client.get.mockRejectedValueOnce(err);
    await expect(namedAgentsApi.downloadPack('a1')).rejects.toBe(err);
    expect(err.response.data).toEqual({ error: 'Refused by the safety scan.' });
  });

  it('agentPackFilename slugs a name and defaults to agent', () => {
    expect(agentPackFilename('Morning Billing Desk')).toBe('morning-billing-desk.agent-pack.json');
    expect(agentPackFilename(null)).toBe('agent.agent-pack.json');
    expect(agentPackFilename('  !!  ')).toBe('agent.agent-pack.json');
  });
});

describe('namedAgentsApi — pinned skills', () => {
  it('GETs the agent skills and limit', async () => {
    const payload = { skills: [{ id: 's1', agentId: 'a1', name: 'research-brief', description: 'd', body: 'b', skillMd: 'm', createdAt: 'c', updatedAt: 'u' }], limit: 20 };
    client.get.mockResolvedValue(data(payload));
    await expect(namedAgentsApi.skills('a1')).resolves.toEqual(payload);
    expect(client.get).toHaveBeenCalledWith('/digby/named-agents/a1/skills');
  });

  it('POSTs a pin with one of the three bodies (library skill / SKILL.md / manual)', async () => {
    const result = { skill: { name: 'x' }, scan: { verdict: 'clean', warnings: 0, blocks: 0, summary: '' } };
    client.post.mockResolvedValue(data(result));
    await expect(namedAgentsApi.pinSkill('a1', { librarySkill: 'research-brief' })).resolves.toEqual(result);
    expect(client.post).toHaveBeenLastCalledWith('/digby/named-agents/a1/skills', { librarySkill: 'research-brief' });
    await namedAgentsApi.pinSkill('a1', { skillMd: '---\nname: x\n---' });
    expect(client.post).toHaveBeenLastCalledWith('/digby/named-agents/a1/skills', { skillMd: '---\nname: x\n---' });
    await namedAgentsApi.pinSkill('a1', { name: 'x', description: 'd', body: 'b' });
    expect(client.post).toHaveBeenLastCalledWith('/digby/named-agents/a1/skills', { name: 'x', description: 'd', body: 'b' });
  });

  it('PATCHes description/body and DELETEs by encoded skill name', async () => {
    const result = { skill: { name: 'my skill' }, scan: { verdict: 'warn', warnings: 1, blocks: 0, summary: '1 warning' } };
    client.patch.mockResolvedValue(data(result));
    await expect(namedAgentsApi.updateSkill('a1', 'my skill', { description: 'new', body: 'text' })).resolves.toEqual(result);
    expect(client.patch).toHaveBeenCalledWith('/digby/named-agents/a1/skills/my%20skill', { description: 'new', body: 'text' });

    client.delete.mockResolvedValue(data({ removed: true, name: 'my skill' }));
    await expect(namedAgentsApi.unpinSkill('a1', 'my skill')).resolves.toEqual({ removed: true, name: 'my skill' });
    expect(client.delete).toHaveBeenCalledWith('/digby/named-agents/a1/skills/my%20skill');
  });
});
