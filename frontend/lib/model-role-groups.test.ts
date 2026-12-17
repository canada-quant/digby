import { describe, expect, it } from 'vitest';
import {
  MODEL_ROLE_GROUPS,
  classifyDecisionPurposeStatus,
  groupModelRoles,
  partitionDecisionPurposes,
  summarizeProviderKeys,
} from './model-role-groups';

describe('groupModelRoles', () => {
  const allBackendKeys = [
    'chat_orchestrator', 'chat_quick', 'supervisor', 'project_supervisor',
    'double_checker', 'triple_checker', 'coding_default', 'coding_helper',
    'coding_reviewer', 'coding_architect', 'coding_explorer', 'utility',
    'embeddings', 'rerank', 'vision_describe', 'pdf_ocr', 'browser_agent',
    'computer_vision', 'grounding', 'kids', 'asr', 'tts', 'decision',
    'image_generate', 'video_generate',
  ];

  it('groups every active non-decision seat into the 4 clean sections and excludes deprecated + decision seats', () => {
    const roles = allBackendKeys.map(key => ({
      key,
      deprecated: key === 'double_checker' || key === 'triple_checker',
    }));
    const groups = groupModelRoles(roles, { excludeKeys: ['decision'] });
    expect(groups.map(g => g.id)).toEqual(['chat', 'coding', 'media', 'infra']);
    expect(groups.find(g => g.id === 'chat')?.roles.map(r => r.key)).toEqual(['chat_orchestrator', 'chat_quick', 'kids']);
    expect(groups.find(g => g.id === 'coding')?.roles.map(r => r.key)).toEqual([
      'coding_default', 'coding_helper', 'supervisor', 'project_supervisor',
      'coding_reviewer', 'coding_architect', 'coding_explorer',
    ]);
    expect(groups.find(g => g.id === 'media')?.roles.map(r => r.key)).toEqual([
      'vision_describe', 'pdf_ocr', 'browser_agent', 'computer_vision', 'grounding',
      'image_generate', 'video_generate', 'asr', 'tts',
    ]);
    expect(groups.find(g => g.id === 'infra')?.roles.map(r => r.key)).toEqual(['utility', 'embeddings', 'rerank']);
    // 25 total - 2 deprecated - 1 decision = 22 active grouped seats
    const totalGrouped = groups.reduce((acc, g) => acc + g.roles.length, 0);
    expect(totalGrouped).toBe(22);
    // No duplicate keys across MODEL_ROLE_GROUPS definitions
    const flatKeys = MODEL_ROLE_GROUPS.flatMap(g => [...g.keys]);
    expect(new Set(flatKeys).size).toBe(flatKeys.length);
  });

  it('places unknown future active roles into an "Other seats" group instead of dropping them', () => {
    const groups = groupModelRoles([
      { key: 'chat_orchestrator' },
      { key: 'brand_new_future_seat' },
    ]);
    expect(groups.map(g => g.id)).toEqual(['chat', 'other']);
    expect(groups[1].roles.map(r => r.key)).toEqual(['brand_new_future_seat']);
  });

  it('omits empty groups cleanly', () => {
    const groups = groupModelRoles([{ key: 'utility' }]);
    expect(groups.map(g => g.id)).toEqual(['infra']);
  });
});

describe('classifyDecisionPurposeStatus & partitionDecisionPurposes', () => {
  it('marks fully retired purposes (retired.active, lifecycle retire, or retired_default) as inactive retired', () => {
    expect(classifyDecisionPurposeStatus('checker_route', {
      actCap: { since: '2026-12-07', why: 'retired by autonomous consult_checkers', liftEnv: 'X', active: true },
      retired: { since: '2026-12-07', why: 'autonomous consult_checkers replaced Double Checker', liftEnv: 'Y', active: true },
      lifecycle: { decision: 'retire', why: 'replaced' },
      retiredOnHumanTurns: null,
    })).toMatchObject({ status: 'retired', active: false, badge: 'retired' });

    // Older backend without registry row still caught via mode.effectiveSource
    expect(classifyDecisionPurposeStatus('drafts_agree', null, { effectiveSource: 'retired_default' }))
      .toMatchObject({ status: 'retired', active: false, badge: 'retired' });
  });

  it('distinguishes superseded wake gates from performance act-capped purposes', () => {
    expect(classifyDecisionPurposeStatus('wake_triage', {
      actCap: { since: '2026-10-08', why: 'superseded by the deterministic material-change wake gate', liftEnv: 'X', active: true },
      retired: null,
      retiredOnHumanTurns: null,
    })).toMatchObject({ status: 'superseded', active: false, badge: 'superseded' });

    expect(classifyDecisionPurposeStatus('drain_triage', {
      actCap: { since: '2026-10-01', why: 'act agreement 43%', liftEnv: 'X', active: true },
      retired: null,
      retiredOnHumanTurns: null,
    })).toMatchObject({ status: 'capped', active: false, badge: 'act-capped' });
  });

  it('keeps pure shadow evidence keys (task_kind / lifecycle.decision === shadow) active even when act-capped', () => {
    expect(classifyDecisionPurposeStatus('task_kind', {
      actCap: { since: '2026-10-03', why: 'pure evidence key', liftEnv: 'X', active: true },
      lifecycle: { decision: 'shadow', why: 'must stay shadow' },
      retired: null,
      retiredOnHumanTurns: null,
    })).toMatchObject({ status: 'active', active: true, badge: null });

    expect(classifyDecisionPurposeStatus('task_kind', null, { effectiveSource: 'registry_cap' }))
      .toMatchObject({ status: 'active', active: true, badge: null });
  });

  it('marks human-turn retired purposes (auto_route, compute_policy) as machine only', () => {
    expect(classifyDecisionPurposeStatus('auto_route', {
      actCap: null,
      retired: null,
      retiredOnHumanTurns: { since: '2026-10-06', why: 'human turns retired', sites: 'chat', liftEnv: 'X', globalLiftEnv: 'G', active: true },
    })).toMatchObject({ status: 'human_retired', active: false, badge: 'machine only' });
  });

  it('partitions mixed purpose lists cleanly into active and inactive', () => {
    const items = ['delta_material', 'checker_route', 'task_kind', 'wake_triage', 'auto_route'];
    const reg = {
      delta_material: { actCap: null, retired: null, retiredOnHumanTurns: null },
      checker_route: { actCap: null, retired: { since: '2026-12-07', why: 'retired', liftEnv: 'X', active: true }, retiredOnHumanTurns: null },
      task_kind: { actCap: { since: '2026-10-03', why: 'evidence', liftEnv: 'X', active: true }, lifecycle: { decision: 'shadow' as const, why: 'shadow' }, retired: null, retiredOnHumanTurns: null },
      wake_triage: { actCap: { since: '2026-10-08', why: 'superseded by deterministic gate', liftEnv: 'X', active: true }, retired: null, retiredOnHumanTurns: null },
      auto_route: { actCap: null, retired: null, retiredOnHumanTurns: { since: '2026-10-06', why: 'human retired', sites: 'chat', liftEnv: 'X', globalLiftEnv: 'G', active: true } },
    };
    const { active, inactive } = partitionDecisionPurposes(items, p => p, reg);
    expect(active).toEqual(['delta_material', 'task_kind']);
    expect(inactive.map(x => [x.item, x.info.status])).toEqual([
      ['checker_route', 'retired'],
      ['wake_triage', 'superseded'],
      ['auto_route', 'human_retired'],
    ]);
  });
});

describe('summarizeProviderKeys', () => {
  it('counts present and missing provider API keys', () => {
    expect(summarizeProviderKeys([{ present: true }, { present: false }, { present: true }])).toEqual({
      total: 3,
      present: 2,
      missing: 1,
    });
    expect(summarizeProviderKeys([])).toEqual({ total: 0, present: 0, missing: 0 });
  });
});
