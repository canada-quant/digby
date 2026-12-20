/**
 * ENG-20 follow-up — propose_skill's draft stays out of the ENG-17 training
 * export (skill-training.ts): the arguments keep the skill name and trigger,
 * the description / instructions / reason go, and the result is a marker.
 * Exercised through buildTrajectory on a chat run (transcript parts) and a
 * coding run (event log), the two ways a propose_skill call reaches the export.
 *
 * load_skill's result (the skill's instructions) goes the same way: the
 * skill's name stays, the instructions become a marker.
 */

import { buildTrajectory, type BuildOptions, type RunSource } from '../training/trajectory-builder';
import { NOTE_EXPORT_MARKER } from '../notes/note-training';
import {
  LOADED_SKILL_EXPORT_MARKER, SKILL_PROPOSAL_EXPORT_MARKER, loadedSkillExportText, redactLoadedSkillSteps, redactSkillProposalSteps,
} from './skill-training';

const OPTS: BuildOptions = {
  piiRedaction: true, includeSystemPrompt: false, toolResultMaxChars: 8_000, textMaxChars: 32_000, argsMaxChars: 8_000,
  now: new Date('2026-11-20T00:00:00Z'), env: { JWT_SECRET: 'unit-test-secret' },
};
const at = (s: number) => new Date(Date.UTC(2026, 10, 19, 12, 0, s));

const DRAFT = {
  name: 'monthly-invoice-run',
  description: 'Send the monthly invoices to the Lakeshore Bakery account',
  instructions: '1. Open the ledger at the shared drive\n2. Export the March totals for Lakeshore Bakery\n3. Email them to the bookkeeper',
  reason: 'You do this every month for the bakery.',
  trigger: 'user_request',
};
const DRAFT_TEXTS = ['Lakeshore Bakery', 'March totals', 'bookkeeper', 'every month for the bakery'];
const RESULT = JSON.stringify({
  ok: true, tool: 'propose_skill', suggestionId: 'sug_123', status: 'pending', duplicate: false, scan: { verdict: 'clean', warnings: 0 },
  message: 'Saved as a suggestion in Account → Skills → Suggested (labelled as proposed by Lakeshore Bakery helper).',
});

describe('redactSkillProposalSteps', () => {
  it('keeps the name and trigger, drops the draft, replaces the result; other tools untouched', () => {
    const steps: any[] = [
      { type: 'user', content: 'save how we did the invoices as a skill' },
      { type: 'assistant', content: '', toolCalls: [
        { id: 'c1', name: 'propose_skill', args: { ...DRAFT } },
        { id: 'c2', name: 'propose_skill', args: JSON.stringify({ name: 'Not A Valid Name', description: 'x', trigger: 'something else' }) },
        { id: 'c3', name: 'propose_skill', args: 'not json' },
        { id: 'c4', name: 'load_skill', args: { name: 'release-notes' } },
      ] },
      { type: 'tool_result', name: 'propose_skill', content: RESULT },
      { type: 'tool_result', name: 'load_skill', content: 'skill body' },
      { type: 'assistant', content: 'Saved as a suggestion — review it in Account → Skills → Suggested.' },
    ];
    expect(redactSkillProposalSteps(steps)).toBe(4);
    expect(steps[1].toolCalls[0].args).toEqual({ name: 'monthly-invoice-run', trigger: 'user_request', omitted: SKILL_PROPOSAL_EXPORT_MARKER });
    expect(steps[1].toolCalls[1].args).toEqual({ omitted: SKILL_PROPOSAL_EXPORT_MARKER });
    expect(steps[1].toolCalls[2].args).toEqual({ omitted: SKILL_PROPOSAL_EXPORT_MARKER });
    expect(steps[1].toolCalls[3].args).toEqual({ name: 'release-notes' });
    expect(steps[2].content).toBe(SKILL_PROPOSAL_EXPORT_MARKER);
    expect(steps[3].content).toBe('skill body');
    expect(steps[4].content).toContain('Saved as a suggestion');
    const text = JSON.stringify(steps);
    for (const t of DRAFT_TEXTS) expect(text).not.toContain(t);
    // idempotent: a second pass changes no result text
    expect(redactSkillProposalSteps(steps)).toBe(3);
    expect(steps[1].toolCalls[0].args).toEqual({ name: 'monthly-invoice-run', trigger: 'user_request', omitted: SKILL_PROPOSAL_EXPORT_MARKER });
  });
});

describe('buildTrajectory: the exported line carries no skill draft', () => {
  it('a chat run (transcript parts): name and trigger kept, draft and result replaced, the chat itself kept', () => {
    const src = {
      kind: 'chat', runId: 'm2', chatId: 'chat-1', userId: 'owner-1', role: 'chat', trigger: 'user', status: null,
      createdAt: at(0), startedAt: at(0), finishedAt: at(9), model: 'deepseek-flash', history: [],
      messages: [
        { id: 'm1', role: 'user', content: 'save how we did the invoices as a skill', createdAt: at(0) },
        {
          id: 'm2', role: 'assistant', content: 'Saved as a suggestion.', createdAt: at(1), updatedAt: at(9), metadata: { engine: 'agent' },
          parts: [
            { type: 'tool_call', name: 'read_note', args: { noteId: 'n1' }, ts: at(2) },
            { type: 'tool_result', name: 'read_note', result: 'Note "Invoices" · id n1\n\nLakeshore Bakery owes 400', ts: at(3) },
            { type: 'tool_call', name: 'propose_skill', args: DRAFT, ts: at(4) },
            { type: 'tool_result', name: 'propose_skill', result: RESULT, ts: at(5) },
            { type: 'text', text: 'Saved as a suggestion.', ts: at(6) },
          ],
        },
      ],
      metrics: [], receipts: [], feedback: [], confirmations: [], customInstructions: null,
    } as unknown as RunSource;
    const r = buildTrajectory(src, OPTS);
    expect(r.line).not.toBeNull();
    const steps = r.line!.steps;
    const call = steps.flatMap((s) => (s.type === 'assistant' ? s.toolCalls ?? [] : [])).find((tc) => tc.name === 'propose_skill');
    expect(call?.args).toEqual({ name: 'monthly-invoice-run', trigger: 'user_request', omitted: SKILL_PROPOSAL_EXPORT_MARKER });
    const result = steps.find((s) => s.type === 'tool_result' && s.name === 'propose_skill');
    expect(result).toMatchObject({ content: SKILL_PROPOSAL_EXPORT_MARKER });
    expect(result).toHaveProperty('toolCallId', call && (call as { id: string }).id);
    const text = JSON.stringify(r.line);
    for (const t of DRAFT_TEXTS) expect(text).not.toContain(t);
    expect(text).not.toContain('sug_123');
    // CHAT-15's note redaction still applies alongside it
    expect(text).toContain(NOTE_EXPORT_MARKER);
    expect(text).toContain('save how we did the invoices as a skill');
    expect(text).toContain('Saved as a suggestion.');
  });

  it('a coding run (event log): the lead\'s and a worker\'s propose_skill are both redacted', () => {
    const ev = (seq: number, type: string, payload: unknown) => ({ seq, type, payload, createdAt: at(seq) });
    const src = {
      kind: 'coding', runId: 'run-1', chatId: 'chat-2', userId: 'owner-1', role: 'coding', trigger: 'user', status: 'completed',
      createdAt: at(0), startedAt: at(0), finishedAt: at(30), attempts: 1, model: 'glm-5.3', history: [],
      messages: [
        { id: 'u1', role: 'user', content: 'run the invoices like last month', createdAt: at(0) },
        { id: 'a1', role: 'assistant', content: 'Done.', parts: [], createdAt: at(1), updatedAt: at(30) },
      ],
      events: [
        ev(1, 'init', { model: 'glm-5.3' }),
        ev(2, 'tool_call', { name: 'propose_skill', args: JSON.stringify({ ...DRAFT, trigger: 'reusable' }) }),
        ev(3, 'tool_result', { name: 'propose_skill', result: RESULT }),
        ev(4, 'subagent_start', { title: 'Explorer', role: 'explorer', model: 'qwen3.6-flash' }),
        ev(5, 'subagent:tool_call', { name: 'propose_skill', args: { name: 'x', instructions: 'Lakeshore Bakery steps' } }),
        ev(6, 'subagent:tool_result', { name: 'propose_skill', result: { ok: false, message: 'Lakeshore Bakery refused' } }),
        ev(7, 'subagent_end', { title: 'Explorer', summary: 'done' }),
        ev(8, 'text', { delta: 'Done.' }),
      ],
      metrics: [], receipts: [], feedback: [], confirmations: [], customInstructions: null,
    } as unknown as RunSource;
    const r = buildTrajectory(src, OPTS);
    expect(r.line).not.toBeNull();
    const calls = r.line!.steps.flatMap((s) => (s.type === 'assistant' ? s.toolCalls ?? [] : [])).filter((tc) => tc.name === 'propose_skill');
    expect(calls.map((c) => c.args)).toEqual([
      { name: 'monthly-invoice-run', trigger: 'reusable', omitted: SKILL_PROPOSAL_EXPORT_MARKER },
      { name: 'x', omitted: SKILL_PROPOSAL_EXPORT_MARKER },
    ]);
    const results = r.line!.steps.filter((s) => s.type === 'tool_result' && s.name === 'propose_skill');
    expect(results).toHaveLength(2);
    for (const s of results) expect(s).toMatchObject({ content: SKILL_PROPOSAL_EXPORT_MARKER });
    const text = JSON.stringify(r.line);
    for (const t of DRAFT_TEXTS) expect(text).not.toContain(t);
    expect(text).not.toContain('Lakeshore');
  });
});

// ── load_skill: the loaded skill's instructions ─────────────────────────────

/** load_skill results in run-skills.ts's shapes: the owner's skill, a registry skill, an unknown name (the catalogue). */
const USER_SKILL_RESULT = [
  '[SKILL "monthly-invoice-run" — the owner\'s skill]',
  '───── BEGIN SKILL "monthly-invoice-run" (saved by the owner in Account → Skills) ─────',
  DRAFT.instructions,
  '───── END SKILL ─────',
  'This is one of the owner\'s own saved skills: follow it as their standing guidance for this kind of task.',
].join('\n');
const REGISTRY_SKILL_RESULT = [
  '[SKILL "release-notes" — installed from this Digby\'s skill registry, version 1.2.0, published by Ada Admin]',
  '───── BEGIN SKILL "release-notes" (installed from this Digby\'s skill registry, version 1.2.0, signature verified) ─────',
  'Collect the merged changes for the Lakeshore Bakery release and write them up for the bookkeeper.',
  '───── END SKILL ─────',
].join('\n');
const CATALOGUE_RESULT = 'No skill named "invoices" in this run.\n- monthly-invoice-run — Send the monthly invoices to the Lakeshore Bakery account\nCall load_skill({"name": "<name>"}) with one of these names.';

describe('redactLoadedSkillSteps', () => {
  it('keeps the loaded skill\'s name, replaces its instructions; idempotent; other tools untouched', () => {
    const steps: any[] = [
      { type: 'assistant', content: '', toolCalls: [
        { id: 'c1', name: 'load_skill', args: { name: 'monthly-invoice-run' } },
        { id: 'c2', name: 'load_skill', args: JSON.stringify({ name: 'release-notes' }) },
        { id: 'c3', name: 'load_skill', args: { name: 'Invoices for Lakeshore Bakery', why: 'the bookkeeper asked' } },
        { id: 'c4', name: 'read_skill_file', args: { name: 'release-notes', path: 'TEMPLATE.md' } },
      ] },
      { type: 'tool_result', name: 'load_skill', toolCallId: 'c1', content: USER_SKILL_RESULT },
      { type: 'tool_result', name: 'load_skill', toolCallId: 'c2', content: REGISTRY_SKILL_RESULT },
      { type: 'tool_result', name: 'load_skill', toolCallId: 'c3', content: CATALOGUE_RESULT },
      { type: 'tool_result', name: 'read_skill_file', toolCallId: 'c4', content: 'repository file text' },
    ];
    expect(redactLoadedSkillSteps(steps)).toBe(5); // three results, the JSON-string args, the args with extra text
    expect(steps[0].toolCalls.map((tc: any) => tc.args)).toEqual([
      { name: 'monthly-invoice-run' },
      { name: 'release-notes' },
      { omitted: LOADED_SKILL_EXPORT_MARKER },
      { name: 'release-notes', path: 'TEMPLATE.md' },
    ]);
    expect(steps[1].content).toBe(`[SKILL "monthly-invoice-run"] ${LOADED_SKILL_EXPORT_MARKER}`);
    expect(steps[2].content).toBe(`[SKILL "release-notes"] ${LOADED_SKILL_EXPORT_MARKER}`);
    expect(steps[3].content).toBe(LOADED_SKILL_EXPORT_MARKER);
    expect(steps[4].content).toBe('repository file text');
    const text = JSON.stringify(steps.slice(0, 4));
    for (const t of [...DRAFT_TEXTS, 'Ada Admin', 'bookkeeper']) expect(text).not.toContain(t);
    expect(redactLoadedSkillSteps(steps)).toBe(0);
    // A header whose "name" is not a skill name keeps no name.
    expect(loadedSkillExportText('[SKILL "Lakeshore Bakery steps" — the owner\'s skill]\nbody')).toBe(LOADED_SKILL_EXPORT_MARKER);
  });
});

describe('buildTrajectory: the exported line carries no loaded skill\'s instructions', () => {
  it('a chat run (transcript parts): the skill name stays, the instructions and the catalogue go, the chat itself stays', () => {
    const src = {
      kind: 'chat', runId: 'm2', chatId: 'chat-1', userId: 'owner-1', role: 'chat', trigger: 'user', status: null,
      createdAt: at(0), startedAt: at(0), finishedAt: at(9), model: 'deepseek-flash', history: [],
      messages: [
        { id: 'm1', role: 'user', content: 'do the monthly invoices', createdAt: at(0) },
        {
          id: 'm2', role: 'assistant', content: 'The invoices are ready to send.', createdAt: at(1), updatedAt: at(9), metadata: { engine: 'agent' },
          parts: [
            { type: 'tool_call', name: 'load_skill', args: { name: 'invoices' }, ts: at(2) },
            { type: 'tool_result', name: 'load_skill', result: CATALOGUE_RESULT, ts: at(3) },
            { type: 'tool_call', name: 'load_skill', args: { name: 'monthly-invoice-run' }, ts: at(4) },
            { type: 'tool_result', name: 'load_skill', result: USER_SKILL_RESULT, ts: at(5) },
            { type: 'text', text: 'The invoices are ready to send.', ts: at(6) },
          ],
        },
      ],
      metrics: [], receipts: [], feedback: [], confirmations: [], customInstructions: null,
    } as unknown as RunSource;
    const r = buildTrajectory(src, OPTS);
    expect(r.line).not.toBeNull();
    const steps = r.line!.steps;
    const calls = steps.flatMap((s) => (s.type === 'assistant' ? s.toolCalls ?? [] : [])).filter((tc) => tc.name === 'load_skill');
    expect(calls.map((c) => c.args)).toEqual([{ name: 'invoices' }, { name: 'monthly-invoice-run' }]);
    const results = steps.filter((s) => s.type === 'tool_result' && s.name === 'load_skill');
    expect(results.map((s) => (s as { content: string }).content)).toEqual([
      LOADED_SKILL_EXPORT_MARKER,
      `[SKILL "monthly-invoice-run"] ${LOADED_SKILL_EXPORT_MARKER}`,
    ]);
    expect(results[1]).toHaveProperty('toolCallId', (calls[1] as { id: string }).id);
    const text = JSON.stringify(r.line);
    for (const t of DRAFT_TEXTS) expect(text).not.toContain(t);
    expect(text).toContain('do the monthly invoices');
    expect(text).toContain('The invoices are ready to send.');
  });

  it('a coding run (event log): the lead\'s and a worker\'s load_skill are both redacted', () => {
    const ev = (seq: number, type: string, payload: unknown) => ({ seq, type, payload, createdAt: at(seq) });
    const src = {
      kind: 'coding', runId: 'run-2', chatId: 'chat-2', userId: 'owner-1', role: 'coding', trigger: 'user', status: 'completed',
      createdAt: at(0), startedAt: at(0), finishedAt: at(30), attempts: 1, model: 'glm-5.3', history: [],
      messages: [
        { id: 'u1', role: 'user', content: 'write the release notes', createdAt: at(0) },
        { id: 'a1', role: 'assistant', content: 'Done.', parts: [], createdAt: at(1), updatedAt: at(30) },
      ],
      events: [
        ev(1, 'init', { model: 'glm-5.3' }),
        ev(2, 'tool_call', { name: 'load_skill', args: JSON.stringify({ name: 'release-notes' }) }),
        ev(3, 'tool_result', { name: 'load_skill', result: REGISTRY_SKILL_RESULT }),
        ev(4, 'subagent_start', { title: 'Explorer', role: 'explorer', model: 'qwen3.6-flash' }),
        ev(5, 'subagent:tool_call', { name: 'load_skill', args: { name: 'monthly-invoice-run' } }),
        ev(6, 'subagent:tool_result', { name: 'load_skill', result: USER_SKILL_RESULT }),
        ev(7, 'subagent_end', { title: 'Explorer', summary: 'done' }),
        ev(8, 'text', { delta: 'Done.' }),
      ],
      metrics: [], receipts: [], feedback: [], confirmations: [], customInstructions: null,
    } as unknown as RunSource;
    const r = buildTrajectory(src, OPTS);
    expect(r.line).not.toBeNull();
    const results = r.line!.steps.filter((s) => s.type === 'tool_result' && s.name === 'load_skill');
    expect(results.map((s) => (s as { content: string }).content)).toEqual([
      `[SKILL "release-notes"] ${LOADED_SKILL_EXPORT_MARKER}`,
      `[SKILL "monthly-invoice-run"] ${LOADED_SKILL_EXPORT_MARKER}`,
    ]);
    const text = JSON.stringify(r.line);
    for (const t of [...DRAFT_TEXTS, 'Ada Admin', 'bookkeeper', 'Lakeshore']) expect(text).not.toContain(t);
  });
});
