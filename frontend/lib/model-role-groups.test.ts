import { describe, expect, it } from 'vitest';
import {
  MODEL_ROLE_GROUPS,
  groupModelRoles,
  summarizeProviderKeys,
} from './model-role-groups';

describe('groupModelRoles', () => {
  const allBackendKeys = [
    'chat_orchestrator', 'chat_quick', 'supervisor', 'project_supervisor',
    'double_checker', 'triple_checker', 'coding_default', 'coding_helper',
    'coding_reviewer', 'coding_architect', 'coding_explorer', 'utility',
    'embeddings', 'rerank', 'vision_describe', 'pdf_ocr', 'browser_agent',
    'computer_vision', 'grounding', 'kids', 'asr', 'tts',
    'image_generate', 'video_generate',
  ];

  it('groups every active seat into the 4 clean sections and excludes deprecated seats', () => {
    const roles = allBackendKeys.map(key => ({
      key,
      deprecated: key === 'double_checker' || key === 'triple_checker' || key === 'coding_default',
    }));
    const groups = groupModelRoles(roles);
    expect(groups.map(g => g.id)).toEqual(['chat', 'coding', 'media', 'infra']);
    expect(groups.find(g => g.id === 'chat')?.roles.map(r => r.key)).toEqual(['chat_orchestrator', 'chat_quick', 'kids']);
    expect(groups.find(g => g.id === 'coding')?.roles.map(r => r.key)).toEqual([
      'coding_helper', 'supervisor', 'project_supervisor',
      'coding_reviewer', 'coding_architect', 'coding_explorer',
    ]);
    expect(groups.find(g => g.id === 'media')?.roles.map(r => r.key)).toEqual([
      'vision_describe', 'pdf_ocr', 'browser_agent', 'computer_vision', 'grounding',
      'image_generate', 'video_generate', 'asr', 'tts',
    ]);
    expect(groups.find(g => g.id === 'infra')?.roles.map(r => r.key)).toEqual(['utility', 'embeddings', 'rerank']);
    // 24 total - 3 deprecated (double_checker, triple_checker, coding_default) = 21 active grouped seats
    const totalGrouped = groups.reduce((acc, g) => acc + g.roles.length, 0);
    expect(totalGrouped).toBe(21);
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
