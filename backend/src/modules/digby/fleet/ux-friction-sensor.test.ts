/**
 * Unit tests for User Experience & Conversation Friction Sensor (`ux-friction-sensor.ts`).
 */

const mockPrisma: any = {
  crossModelChat: { findMany: jest.fn(async () => []) },
  crossModelMessage: { findMany: jest.fn(async () => []) },
  messageFeedback: { findMany: jest.fn(async () => []) },
  agentRun: { findMany: jest.fn(async () => []) },
  runToolReceipt: { findMany: jest.fn(async () => []) },
  loopMetric: { findMany: jest.fn(async () => []) },
  $queryRawUnsafe: jest.fn(async () => []),
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));

import {
  classifyUxFriction,
  diagnoseUxFrictionChatsWithLlm,
  isUserFacingCodingSubSession,
  parseUxLlmDiagnosis,
  renderUxFrictionAlert,
  scanUxFriction,
  scrubUxSnippet,
  uxFrictionToEvolutionFindings,
} from './ux-friction-sensor';
import {
  CHAT_BUDGET_ANSWER_CUT_LINE_FR,
  CHAT_BUDGET_ANSWER_CUT_HELD_LINE_FR,
  CHAT_BUDGET_ANSWER_CUT_STOPPED_LINE_FR,
  CHAT_BUDGET_QUICK_TAKE_CUT_LINE_FR,
  CHAT_BUDGET_QUICK_TAKE_CUT_HELD_LINE_FR,
  WHOLE_HANDOFF_LINE_FR,
  WHOLE_HANDOFF_STOPPED_LINE_FR,
  localizedWholeHandoffLine,
} from '../chat-agent/foreground-budget';

const T0 = new Date('2026-12-20T12:00:00Z');

describe('ux-friction-sensor', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('detects raw HTML leaks, language mismatch, thumbs-down, repair friction, and slow user coding', () => {
    const res = classifyUxFriction({
      windowHours: 24,
      messages: [
        { chatId: '11111111-aaaa-bbbb-cccc-111111111111', role: 'user', content: 'Build my landing page', createdAt: T0 },
        { chatId: '11111111-aaaa-bbbb-cccc-111111111111', role: 'assistant', content: 'Here is the layout <div class="hero"><h1>Hi</h1></div>', createdAt: T0 },
        { chatId: '11111111-aaaa-bbbb-cccc-111111111111', role: 'assistant', content: 'Updated <section id="faq"><p>Details</p></section>', createdAt: T0 },
        { chatId: '22222222-aaaa-bbbb-cccc-222222222222', role: 'user', content: 'Describe the attached image.', createdAt: T0 },
        { chatId: '22222222-aaaa-bbbb-cccc-222222222222', role: 'assistant', content: 'Salon de lavage dans un sous-sol non fini', createdAt: T0 },
        { chatId: '22222222-aaaa-bbbb-cccc-222222222222', role: 'user', content: 'Can you explain that all in English again please', createdAt: T0 },
        { chatId: '33333333-aaaa-bbbb-cccc-333333333333', role: 'user', content: 'Build my page', createdAt: T0 },
        { chatId: '33333333-aaaa-bbbb-cccc-333333333333', role: 'assistant', content: 'Here is your page.', createdAt: T0 },
        { chatId: '33333333-aaaa-bbbb-cccc-333333333333', role: 'user', content: 'where is it all?', createdAt: T0 },
        { chatId: '44444444-aaaa-bbbb-cccc-444444444444', role: 'user', content: 'Write the intro', createdAt: T0 },
        { chatId: '44444444-aaaa-bbbb-cccc-444444444444', role: 'assistant', content: 'Here is the intro.', createdAt: T0 },
        { chatId: '44444444-aaaa-bbbb-cccc-444444444444', role: 'user', content: 'i am really not sure why do you keep going off about that', createdAt: T0 },
      ],
      thumbsDown: [
        { chatId: '33333333-aaaa-bbbb-cccc-333333333333', type: 'thumbs_down', comment: 'missed what I asked for', createdAt: T0 },
      ],
      slowCoding: [
        { chatId: '55555555-aaaa-bbbb-cccc-555555555555', title: 'Page generator', durationSec: 4200, createdAt: T0 },
      ],
    });

    expect(res.activeHumanChats).toBe(4);
    const kinds = res.findings.map((f) => f.kind);
    expect(kinds).toEqual(expect.arrayContaining(['raw_html_leak', 'language_mismatch', 'thumbs_down', 'user_repair_friction', 'slow_user_coding']));
    expect(renderUxFrictionAlert(res, T0)).toContain('[PRODUCT ALERT — user UX friction]');
    expect(uxFrictionToEvolutionFindings(res).every((e) => e.category === 'ux_friction')).toBe(true);
    expect(scrubUxSnippet(`email user@example.test token ${['sk', 'live', 'abcdefghijklmnopqrstuvwxyz123456'].join('_')}`)).toBe('email <email> token <tok>');
    expect(isUserFacingCodingSubSession({ parentIsSupervisor: true })).toBe(false);
    expect(isUserFacingCodingSubSession({ parentIsSupervisor: false, repoBacked: false, machineOrigin: false })).toBe(true);
  });

  it('parses LLM diagnosis and enforces fail-closed Ghost & child privacy across classify, LLM judge, and DB scan', async () => {
    expect(parseUxLlmDiagnosis('abcd1234-0000-0000-0000-000000000000', 'CLASS: tool_blindness\nSEVERITY: 5\nSUMMARY: Repeated blind retries.')).toEqual({
      chatId: 'abcd1234',
      failureClass: 'tool_blindness',
      severity: 5,
      summary: 'Repeated blind retries.',
    });

    const ghostChat = 'ghost111-aaaa-bbbb-cccc-111111111111';
    const childChat = 'child222-aaaa-bbbb-cccc-222222222222';
    const guestChat = 'guest333-aaaa-bbbb-cccc-333333333333';
    const msgs = [
      { chatId: ghostChat, role: 'user', content: 'Private ghost prompt', ghostMode: true, createdAt: T0 },
      { chatId: ghostChat, role: 'assistant', content: '<div>raw ghost html 1</div><div>2</div>', ghostMode: true, createdAt: T0 },
      { chatId: childChat, role: 'user', content: 'Child prompt', isChild: true, createdAt: T0 },
      { chatId: childChat, role: 'assistant', content: '<div>raw child html 1</div><div>2</div>', isChild: true, createdAt: T0 },
      { chatId: guestChat, role: 'user', content: 'Guest prompt', createdAt: T0 },
      { chatId: guestChat, role: 'assistant', content: '<div>raw guest html 1</div>', createdAt: T0 },
      { chatId: guestChat, role: 'assistant', content: '<section>raw guest html 2</section>', createdAt: T0 },
    ];
    const classified = classifyUxFriction({ windowHours: 24, messages: msgs, thumbsDown: [] });
    expect(classified.activeHumanChats).toBe(1);
    expect(classified.counts.raw_html_leak).toBe(2);

    const llmCalls: string[] = [];
    await diagnoseUxFrictionChatsWithLlm(
      {
        windowHours: 24,
        activeHumanChats: 2,
        counts: {
          raw_html_leak: 0, language_mismatch: 0, thumbs_down: 0, user_repair_friction: 2,
          empty_spillover_storm: 0, slow_user_coding: 0, slow_user_chat: 0, conversation_thrash: 0, reply_clutter_drift: 0,
        },
        findings: [{
          kind: 'user_repair_friction',
          priority: 2,
          count: 2,
          affectedChats: 2,
          summary: 'test',
          action: 'test',
          samples: [
            { chatId: 'ghost111', at: T0.toISOString(), snippet: 'x' },
            { chatId: 'child222', at: T0.toISOString(), snippet: 'y' },
          ],
        }],
      },
      msgs,
      { callLlm: async (_sys, prompt) => { llmCalls.push(prompt); return 'CLASS: ui_noise\nSEVERITY: 3\nSUMMARY: test'; } },
    );
    expect(llmCalls).toEqual([]);

    await scanUxFriction(new Date('2026-12-20T00:00:00Z'), T0);
    const plainCall = mockPrisma.crossModelChat.findMany.mock.calls.find((c: any[]) => c[0]?.where?.isSupervisor === false);
    expect(plainCall?.[0]?.where?.ghostMode).toBe(false);
    expect(JSON.stringify(plainCall?.[0]?.where)).toContain('"isChild":false');
    const fbCall = mockPrisma.messageFeedback.findMany.mock.calls[0]?.[0];
    expect(JSON.stringify(fbCall?.where)).toContain('"userId":null');
    expect(JSON.stringify(fbCall?.where)).toContain('"isChild":false');
    expect(JSON.stringify(fbCall?.where)).toContain('"ghostMode":false');
  });

  it('blocks messageId:null Ghost feedback prose, userId:null Child feedback prose, and unflagged Ghost/Child ux_ttft rows while preserving adult + guest anon-* rows', async () => {
    const adultChat = 'adult111-aaaa-bbbb-cccc-111111111111';
    const ghostChat = 'ghost222-aaaa-bbbb-cccc-222222222222';
    const childChat = 'child333-aaaa-bbbb-cccc-333333333333';
    const guestSession = 'anon-guest444-bbbb-cccc-444444444444';

    mockPrisma.crossModelChat.findMany.mockImplementation(async (args: any) => {
      if (Array.isArray(args?.where?.id?.in)) {
        return args.where.id.in.includes(adultChat) ? [{ id: adultChat }] : [];
      }
      return [];
    });
    mockPrisma.messageFeedback.findMany.mockResolvedValue([
      { chatId: ghostChat, type: 'thumbs_down', reason: 'wrong', comment: 'Private ghost medical summary was inaccurate', createdAt: T0 },
      { chatId: childChat, type: 'thumbs_down', reason: 'harmful', comment: 'Child homework answer was scary and confusing', createdAt: T0 },
      { chatId: 'unknown-chat-999', type: 'thumbs_down', reason: 'other', comment: 'Orphan feedback comment', createdAt: T0 },
      { chatId: adultChat, type: 'thumbs_down', reason: 'slow', comment: 'Adult answer was slow', createdAt: T0 },
      { chatId: adultChat, type: 'thumbs_down', reason: 'wrong', comment: 'Adult answer missed details', createdAt: T0 },
    ]);
    mockPrisma.loopMetric.findMany.mockResolvedValue([
      { sessionId: ghostChat, value: 260_000, meta: { completionMs: 260_000, ttftMs: 4000, guest: false, synthetic: false }, createdAt: T0 },
      { sessionId: childChat, value: 280_000, meta: { completionMs: 280_000, ttftMs: 4000, guest: false, synthetic: false }, createdAt: T0 },
      { sessionId: 'anon-ghost-999', value: 290_000, meta: { completionMs: 290_000, ghost: true, guest: true, synthetic: false }, createdAt: T0 },
      { sessionId: adultChat, value: 240_000, meta: { completionMs: 240_000, ttftMs: 3000, guest: false, synthetic: false }, createdAt: T0 },
      { sessionId: guestSession, value: 250_000, meta: { completionMs: 250_000, ttftMs: 3000, guest: true, synthetic: false }, createdAt: T0 },
    ]);

    const summary = await scanUxFriction(new Date(T0.getTime() - 3600_000), T0);
    const tdFinding = summary.findings.find((f) => f.kind === 'thumbs_down');
    expect(summary.counts.thumbs_down).toBe(2);
    expect(tdFinding?.samples.map((s) => s.chatId)).toEqual(['adult111', 'adult111']);
    expect(JSON.stringify(summary)).not.toContain('Private ghost medical');
    expect(JSON.stringify(summary)).not.toContain('Child homework');
    expect(JSON.stringify(summary)).not.toContain('ghost222');
    expect(JSON.stringify(summary)).not.toContain('child333');
    expect(JSON.stringify(summary)).not.toContain('anon-gho');

    const slowFinding = summary.findings.find((f) => f.kind === 'slow_user_chat');
    expect(summary.counts.slow_user_chat).toBe(2);
    expect(slowFinding?.samples.map((s) => s.chatId).sort()).toEqual(['adult111', 'anon-gue']);
  });

  it('tracks localized fr-CA handoff and chat-budget cut lines as spillover boilerplate', () => {
    const frLines = [
      localizedWholeHandoffLine(['web_pipe', 'scrape_as_markdown'], 'fr-CA'),
      localizedWholeHandoffLine([], 'fr-CA'),
      WHOLE_HANDOFF_LINE_FR,
      WHOLE_HANDOFF_STOPPED_LINE_FR,
      CHAT_BUDGET_ANSWER_CUT_LINE_FR,
      CHAT_BUDGET_QUICK_TAKE_CUT_LINE_FR,
      CHAT_BUDGET_ANSWER_CUT_HELD_LINE_FR,
      CHAT_BUDGET_QUICK_TAKE_CUT_HELD_LINE_FR,
      CHAT_BUDGET_ANSWER_CUT_STOPPED_LINE_FR,
    ];
    const messages = frLines.flatMap((line, i) => {
      const chatId = `fr${String(i).padStart(6, '0')}-aaaa-bbbb-cccc-111111111111`;
      return [
        { chatId, role: 'user' as const, content: 'Peux-tu vérifier ceci ?', createdAt: T0 },
        { chatId, role: 'assistant' as const, content: line, createdAt: T0 },
      ];
    });
    const res = classifyUxFriction({ windowHours: 24, messages, thumbsDown: [] });
    expect(res.counts.empty_spillover_storm).toBe(frLines.length);
  });
});
