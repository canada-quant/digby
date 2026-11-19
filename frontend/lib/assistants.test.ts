/**
 * CHAT-11 — the builder's pure helpers (lib/assistants.ts): bounds mirror the
 * server, starters are cleaned the way the server stores them, and a request
 * body NEVER carries `model` for a non-admin (owner decision 2026-11-19) nor
 * `knowledgeDocumentIds` for someone editing an assistant they don't own.
 */
import { describe, expect, it } from 'vitest';
import {
  ASSISTANT_LIMITS,
  cleanStarters,
  draftFromAssistant,
  draftToInput,
  emptyDraft,
  toolsSummary,
  validateAssistantDraft,
} from './assistants';
import type { Assistant } from './api/assistants';

const A: Assistant = {
  id: 'a1', name: 'Tax helper', description: 'Answers tax questions', emoji: '🧾', instructions: 'Cite the section.',
  starters: ['What can I deduct?'], visibility: 'shared', knowledgeCount: 1, toolGroups: ['web'],
  owner: { id: 'u1', name: 'You' }, isOwner: true, canEdit: true, updatedAt: '', createdAt: '',
  knowledge: [{ id: 'd1', name: 'Tax code.pdf', mimeType: 'pdf', status: 'ready' }], model: 'kimi-k3', organizationId: null,
};

describe('lib/assistants', () => {
  it('mirrors the server bounds', () => {
    expect(ASSISTANT_LIMITS).toMatchObject({ maxPerUser: 50, nameMax: 80, descriptionMax: 300, instructionsMax: 8000, startersMax: 4, knowledgeMax: 20 });
  });

  it('a blank draft has four starter slots, all tools, private', () => {
    expect(emptyDraft()).toMatchObject({ starters: ['', '', '', ''], toolGroups: null, visibility: 'private', model: '' });
  });

  it('validates the bounds field by field', () => {
    const d = emptyDraft();
    expect(validateAssistantDraft(d).name).toMatch(/name/);
    expect(validateAssistantDraft({ ...d, name: 'x'.repeat(81) }).name).toMatch(/80/);
    expect(validateAssistantDraft({ ...d, name: 'ok', description: 'x'.repeat(301) }).description).toMatch(/300/);
    expect(validateAssistantDraft({ ...d, name: 'ok', instructions: 'x'.repeat(8001) }).instructions).toMatch(/8,000/);
    expect(validateAssistantDraft({ ...d, name: 'ok', starters: ['x'.repeat(201), '', '', ''] }).starters).toMatch(/200/);
    expect(validateAssistantDraft({ ...d, name: 'ok', knowledgeDocumentIds: Array.from({ length: 21 }, (_, i) => `d${i}`) }).knowledge).toMatch(/20/);
    expect(validateAssistantDraft({ ...d, name: 'ok', instructions: 'x'.repeat(8000) })).toEqual({});
  });

  it('cleans starters: trimmed, non-blank, de-duplicated, at most four', () => {
    expect(cleanStarters([' a ', '', 'b', 'a', 'c', 'd', 'e'])).toEqual(['a', 'b', 'c', 'd']);
  });

  it('a NON-ADMIN body never carries `model`; an admin\'s does (blank = the instance default)', () => {
    const d = draftFromAssistant(A);
    expect('model' in draftToInput(d, { isAdmin: false, isOwner: true })).toBe(false);
    expect(draftToInput(d, { isAdmin: true, isOwner: true }).model).toBe('kimi-k3');
    expect(draftToInput({ ...d, model: '  ' }, { isAdmin: true, isOwner: true }).model).toBeNull();
  });

  it('knowledge is sent only by the owner (an admin editing someone else\'s assistant cannot change it)', () => {
    const d = draftFromAssistant(A);
    expect(draftToInput(d, { isAdmin: true, isOwner: true }).knowledgeDocumentIds).toEqual(['d1']);
    expect('knowledgeDocumentIds' in draftToInput(d, { isAdmin: true, isOwner: false })).toBe(false);
  });

  it('the org workspace rides only an org assistant', () => {
    const d = { ...emptyDraft(), name: 'Pub', visibility: 'org' as const, organizationId: 'w1' };
    expect(draftToInput(d, { isAdmin: false, isOwner: true }).organizationId).toBe('w1');
    expect('organizationId' in draftToInput({ ...d, visibility: 'shared' }, { isAdmin: false, isOwner: true })).toBe(false);
  });

  it('summarizes tools for the card / preview', () => {
    const labels = new Map([['web', 'Web search'], ['memory', 'Memory'], ['images', 'Images']]);
    expect(toolsSummary(null, labels)).toBe('All tools');
    expect(toolsSummary([], labels)).toBe('Basics only');
    expect(toolsSummary(['web', 'memory'], labels)).toBe('Web search, Memory');
    expect(toolsSummary(['web', 'memory', 'images'], labels)).toBe('Web search, Memory +1');
  });
});
