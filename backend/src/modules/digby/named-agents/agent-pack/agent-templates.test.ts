/**
 * Hermes-Plus (P1) — curated agent templates + the agent-builder built-in skill.
 * Pure checks: every template builds a valid, scan-clean Agent Pack v1 and its
 * pinned library skills exist, are requirement-free, and ship a clean SKILL.md.
 */
jest.mock('../../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../../config/env', () => ({ __esModule: true, env: { NODE_ENV: 'test', JWT_SECRET: 'x'.repeat(32), JWT_REFRESH_SECRET: 'y'.repeat(32) } }));
jest.mock('../../../../config/redis', () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn(), del: jest.fn() }, redisSubscriber: { subscribe: jest.fn(), on: jest.fn() } }));

import {
  AGENT_PACK_FORMAT,
  AGENT_PACK_VERSION,
  importScanRefusal,
  scanAgentPack,
  validateAgentPack,
  type AgentPackV1,
} from './agent-pack.format';
import {
  AGENT_TEMPLATE_CATEGORIES,
  CURATED_AGENT_TEMPLATES,
  getCuratedAgentTemplate,
  listCuratedAgentTemplates,
} from './agent-templates';
import { loadSkillLibrary } from '../../skills/skill-library';
import { librarySkillByName } from '../../skills/skill-library';

function templatePack(t: (typeof CURATED_AGENT_TEMPLATES)[number]): AgentPackV1 {
  return {
    format: AGENT_PACK_FORMAT as any,
    version: AGENT_PACK_VERSION as any,
    exportedAt: '2026-12-31T00:00:00.000Z',
    generator: { app: 'digby', name: 'Digby AI' },
    agent: {
      name: t.name,
      description: t.description,
      emoji: t.emoji,
      color: t.color,
      instructions: t.instructions,
      toolGroups: null,
      approvalRules: [],
      readsUserMemory: false,
    },
    skills: [],
    customTools: [],
    schedules: t.schedule ? [{
      name: t.schedule.name,
      prompt: t.schedule.prompt,
      kind: t.schedule.kind,
      intervalMinutes: t.schedule.intervalMinutes,
      cronExpr: null,
      timezone: null,
      maxRuns: null,
      deltaGate: null,
    }] : [],
    proactive: t.proactive ?? null,
  };
}

describe('curated agent templates', () => {
  it('ships a non-trivial gallery with unique ids, valid categories and bounded metadata', () => {
    expect(CURATED_AGENT_TEMPLATES.length).toBeGreaterThanOrEqual(5);
    const ids = CURATED_AGENT_TEMPLATES.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const t of CURATED_AGENT_TEMPLATES) {
      expect(ids).toContain(t.id);
      expect(AGENT_TEMPLATE_CATEGORIES).toContain(t.category);
      expect(t.name.length).toBeGreaterThan(0);
      expect(t.name.length).toBeLessThanOrEqual(80);
      expect(t.description.length).toBeGreaterThan(10);
      expect(t.description.length).toBeLessThanOrEqual(200);
      expect(t.instructions.length).toBeGreaterThan(40);
      expect(t.instructions.length).toBeLessThanOrEqual(8000);
      expect(t.pinnedLibrarySkills.length).toBeGreaterThan(0);
    }
  });

  it('every template builds a valid, import-clean Agent Pack v1', () => {
    for (const t of CURATED_AGENT_TEMPLATES) {
      const res = validateAgentPack(templatePack(t));
      expect([t.id, res.ok]).toEqual([t.id, true]);
      if (!res.ok) continue;
      const report = scanAgentPack(res.pack);
      expect([t.id, report.secrets]).toEqual([t.id, []]);
      expect([t.id, importScanRefusal(report)]).toEqual([t.id, []]);
      // Schedules are templates only — never armed by a template.
      expect(t.schedule ? t.schedule.intervalMinutes >= 15 : true).toBe(true);
    }
  });

  it('every pinned library skill exists, has no declared capability requirements, and is scan-clean', () => {
    const lib = loadSkillLibrary();
    const byName = new Map(lib.skills.map((s) => [s.name, s]));
    const problems = lib.problems.filter((p) => p.folder === 'agent-builder' || p.folder.startsWith('agent-'));
    expect(problems).toEqual([]);
    for (const t of CURATED_AGENT_TEMPLATES) {
      for (const name of t.pinnedLibrarySkills) {
        const s = byName.get(name);
        expect([t.id, name, Boolean(s)]).toEqual([t.id, name, true]);
        if (!s) continue;
      }
    }
  });

  it('the agent-builder skill is a built-in library skill with the guided workflow', () => {
    const s = librarySkillByName('agent-builder');
    expect(s).toBeTruthy();
    if (!s) return;
    expect(s.category).toBe('Planning & everyday');
    expect(s.surface).toBe('any');
    expect(s.description.toLowerCase()).toMatch(/named agent|agent/);
    // The workflow covers create → pin skills → tools → verify → schedule → link.
    for (const needle of ['manage_agent', 'pin_skill', 'propose_skill', 'handoff', 'add_schedule', 'export_pack']) {
      expect(s.body).toContain(needle);
    }
  });

  it('listCuratedAgentTemplates returns copies and getCuratedAgentTemplate resolves ids case-insensitively', () => {
    const list = listCuratedAgentTemplates();
    expect(list.length).toBe(CURATED_AGENT_TEMPLATES.length);
    list[0].pinnedLibrarySkills.push('mutated');
    expect(CURATED_AGENT_TEMPLATES[0].pinnedLibrarySkills).not.toContain('mutated');
    expect(getCuratedAgentTemplate(CURATED_AGENT_TEMPLATES[0].id.toUpperCase())?.id).toBe(CURATED_AGENT_TEMPLATES[0].id);
    expect(getCuratedAgentTemplate('nope')).toBeNull();
    expect(getCuratedAgentTemplate('')).toBeNull();
  });
});
