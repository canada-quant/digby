/**
 * Wave 7 — Complete fr-CA continuation, action-verifier, spillover-sensor,
 * and project-sessions worktreeBranch parity invariants.
 */

const mockPrisma: any = {
  crossModelMessage: { create: jest.fn(async () => ({})), findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  crossModelChat: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []), findUnique: jest.fn(async () => null) },
  chatCodingState: { findFirst: jest.fn(async () => null) },
  chatSchedule: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  userFeatureRequest: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  projectGoal: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []), groupBy: jest.fn(async () => []) },
  projectTodo: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []), groupBy: jest.fn(async () => []) },
  ownerQuestion: { findFirst: jest.fn(async () => null) },
  runToolReceipt: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  loopMetric: { groupBy: jest.fn(async () => []) },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const mockUtilityChat = jest.fn(async (..._a: any[]) => '');
jest.mock('../../../utils/utility-llm', () => ({
  __esModule: true,
  utilityChat: (...a: any[]) => (mockUtilityChat as any)(...a),
}));
jest.mock('../feedback/feedback.service', () => ({
  __esModule: true,
  fileFeedbackTicket: jest.fn(async () => ({ deduped: false, ticket: { id: 't-1' } })),
}));
jest.mock('../platform/supervisor-state.service', () => ({
  __esModule: true,
  appendVerifierRefutation: jest.fn(async () => {}),
  getSupervisorState: jest.fn(async () => ({ directives: [], dispatches: [], projects: [], notes: '', refutations: [] })),
}));
jest.mock('../coding/run-receipts.service', () => ({
  __esModule: true,
  getRecentChatReceipts: jest.fn(async () => []),
}));

const mockBuildLaneIndex = jest.fn();
jest.mock('../platform/session-topology', () => ({
  __esModule: true,
  buildLaneIndex: (...a: any[]) => mockBuildLaneIndex(...a),
}));

import {
  CONTINUATION_LINE,
  CONTINUATION_LINE_FR,
  CONTINUATION_CAP_LINE,
  CONTINUATION_CAP_LINE_FR,
  CONTINUATION_FAILED_LINE,
  CONTINUATION_FAILED_LINE_FR,
  CONTINUATION_STOPPED_LINE,
  CONTINUATION_STOPPED_LINE_FR,
  CONTINUATION_SUPERSEDED_LINE,
  CONTINUATION_SUPERSEDED_LINE_FR,
  CONTINUATION_TASK_TITLE,
  CONTINUATION_TASK_TITLE_FR,
  RESEARCH_TASK_TITLE,
  RESEARCH_TASK_TITLE_FR,
  RESEARCH_RUNNING_NOTE,
  RESEARCH_RUNNING_NOTE_FR,
  RESEARCH_DONE_NOTE,
  RESEARCH_DONE_NOTE_FR,
  RESEARCH_FAILED_LINE,
  RESEARCH_FAILED_LINE_FR,
  BACKGROUND_RUNNING_NOTE,
  BACKGROUND_RUNNING_NOTE_FR,
  BACKGROUND_DONE_NOTE,
  BACKGROUND_DONE_NOTE_FR,
  localizedContinuationLine,
  localizedContinuationCapLine,
  localizedContinuationFailedLine,
  localizedContinuationStoppedLine,
  localizedContinuationSupersededLine,
  localizedContinuationTaskTitle,
  localizedContinuationBudgetCardNote,
  localizedContinuationWaitingNote,
  continuationCardCopy,
  armTurnContinuation,
  continuationPrompt,
  parseContinuationRound,
  recoverContinuationFromPrompt,
  unbackedRunningPromise,
} from '../chat-agent/turn-continuation';
import {
  WHOLE_HANDOFF_LINE,
  WHOLE_HANDOFF_LINE_FR,
  WHOLE_HANDOFF_STOPPED_LINE,
  WHOLE_HANDOFF_STOPPED_LINE_FR,
  CHAT_BUDGET_ANSWER_CUT_LINE,
  CHAT_BUDGET_ANSWER_CUT_LINE_FR,
  CHAT_BUDGET_QUICK_TAKE_CUT_LINE,
  CHAT_BUDGET_QUICK_TAKE_CUT_LINE_FR,
  CHAT_BUDGET_ANSWER_CUT_HELD_LINE,
  CHAT_BUDGET_ANSWER_CUT_HELD_LINE_FR,
  CHAT_BUDGET_QUICK_TAKE_CUT_HELD_LINE,
  CHAT_BUDGET_QUICK_TAKE_CUT_HELD_LINE_FR,
  CHAT_BUDGET_ANSWER_CUT_STOPPED_LINE,
  CHAT_BUDGET_ANSWER_CUT_STOPPED_LINE_FR,
  RESEARCH_HANDOFF_LINE_FR,
  wholeHandoffLine,
  localizedWholeHandoffLine,
  localizedWholeHandoffStoppedLine,
  localizedChatBudgetCutLine,
  chatBudgetContinuationLine,
} from '../chat-agent/foreground-budget';
import {
  ANSWER_FIRST_RESUME_NOTE,
  ANSWER_FIRST_RESUME_NOTE_FR,
  localizedAnswerFirstResumeNote,
} from '../chat-agent/owner-answer-first';
import { computePhantomClaims, deriveHarnessContinuationLine } from '../platform/action-verifier';
import { classifyUxFriction } from '../fleet/ux-friction-sensor';
import { listProjectSessions } from '../platform/project-sessions';

beforeEach(() => {
  jest.clearAllMocks();
  mockUtilityChat.mockReset();
  mockUtilityChat.mockResolvedValue('');
});

describe('Wave 7 — fr-CA turn-continuation localization & stash marker roundtrip', () => {
  it('returns byte-identical English defaults and localized fr-CA siblings for all continuation copy', () => {
    expect(localizedContinuationLine()).toBe(CONTINUATION_LINE);
    expect(localizedContinuationLine('en-CA')).toBe(CONTINUATION_LINE);
    expect(localizedContinuationLine('fr-CA')).toBe(CONTINUATION_LINE_FR);

    expect(localizedContinuationCapLine()).toBe(CONTINUATION_CAP_LINE);
    expect(localizedContinuationCapLine('fr-CA')).toBe(CONTINUATION_CAP_LINE_FR);

    expect(localizedContinuationFailedLine()).toBe(CONTINUATION_FAILED_LINE);
    expect(localizedContinuationFailedLine('fr-CA')).toBe(CONTINUATION_FAILED_LINE_FR);

    expect(localizedContinuationStoppedLine()).toBe(CONTINUATION_STOPPED_LINE);
    expect(localizedContinuationStoppedLine('fr-CA')).toBe(CONTINUATION_STOPPED_LINE_FR);

    expect(localizedContinuationSupersededLine()).toBe(CONTINUATION_SUPERSEDED_LINE);
    expect(localizedContinuationSupersededLine('fr-CA')).toBe(CONTINUATION_SUPERSEDED_LINE_FR);

    expect(localizedContinuationTaskTitle()).toBe(CONTINUATION_TASK_TITLE);
    expect(localizedContinuationTaskTitle('fr-CA')).toBe(CONTINUATION_TASK_TITLE_FR);

    expect(localizedContinuationBudgetCardNote(3)).toBe('Continuation budget (3 rounds) used — the result so far is posted.');
    expect(localizedContinuationBudgetCardNote(3, 'fr-CA')).toContain('3 tours');

    expect(localizedContinuationWaitingNote('confirmation')).toBe('Needs your confirmation to continue.');
    expect(localizedContinuationWaitingNote('answer')).toBe('Needs your answer to continue.');
    expect(localizedContinuationWaitingNote('confirmation', 'fr-CA')).toContain('confirmation');
    expect(localizedContinuationWaitingNote('answer', 'fr-CA')).toContain('réponse');

    expect(localizedAnswerFirstResumeNote()).toBe(ANSWER_FIRST_RESUME_NOTE);
    expect(localizedAnswerFirstResumeNote('fr-CA')).toBe(ANSWER_FIRST_RESUME_NOTE_FR);
  });

  it('localizes continuationCardCopy via explicit locale or stash.locale while preserving exact English defaults', () => {
    expect(continuationCardCopy({ reason: 'unfinished_plan', round: 1, maxRounds: 3 })).toEqual({
      title: CONTINUATION_TASK_TITLE,
      running: BACKGROUND_RUNNING_NOTE,
      done: BACKGROUND_DONE_NOTE,
      failed: CONTINUATION_FAILED_LINE,
    });

    expect(continuationCardCopy({ reason: 'unfinished_plan', round: 1, maxRounds: 3, locale: 'fr-CA' })).toEqual({
      title: CONTINUATION_TASK_TITLE_FR,
      running: BACKGROUND_RUNNING_NOTE_FR,
      done: BACKGROUND_DONE_NOTE_FR,
      failed: CONTINUATION_FAILED_LINE_FR,
    });

    const frRound2 = continuationCardCopy({ reason: 'unfinished_plan', round: 2, maxRounds: 3 }, 'fr-CA');
    expect(frRound2.title).toBe(CONTINUATION_TASK_TITLE_FR);
    expect(frRound2.running).toContain('tour 2 sur 3');

    expect(continuationCardCopy({ reason: 'research_handoff' })).toEqual({
      title: RESEARCH_TASK_TITLE,
      running: RESEARCH_RUNNING_NOTE,
      done: RESEARCH_DONE_NOTE,
      failed: RESEARCH_FAILED_LINE,
    });

    expect(continuationCardCopy({ reason: 'research_handoff', locale: 'fr-CA' })).toEqual({
      title: RESEARCH_TASK_TITLE_FR,
      running: RESEARCH_RUNNING_NOTE_FR,
      done: RESEARCH_DONE_NOTE_FR,
      failed: RESEARCH_FAILED_LINE_FR,
    });
  });

  it('serializes loc=fr-CA in stashFields and recovers locale after Redis stash loss (omitting loc for en-CA)', async () => {
    const enqueued: Array<{ content: string; origin: { kind: 'schedule'; continuation: any } }> = [];
    const startedAt = new Date('2026-12-27T04:00:00.000Z');
    const stash = await armTurnContinuation(
      {
        chatId: 'chat-fr-1',
        userId: 'user-fr-1',
        mode: 'thinking',
        reason: 'answer_first_split',
        askText: 'Peux-tu comparer les prix des forfaits Internet au Québec ?',
        previousAnswer: 'Voici les premiers prix.',
        ofMessageId: 'msg-1',
        locale: 'fr-CA',
      },
      {
        enqueue: async (a) => {
          enqueued.push({ content: a.content, origin: a.origin });
          return { id: 'pending-1' };
        },
        now: () => startedAt,
      },
    );

    expect(stash?.locale).toBe('fr-CA');
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0].content).toContain('loc=fr-CA');

    const parsed = parseContinuationRound(enqueued[0].content);
    expect(parsed?.locale).toBe('fr-CA');

    const recovered = recoverContinuationFromPrompt(enqueued[0].content, { startedAt });
    expect(recovered?.locale).toBe('fr-CA');
    expect(recovered?.taskId).toBe(stash?.taskId);
    expect(continuationCardCopy(recovered).title).toBe(CONTINUATION_TASK_TITLE_FR);

    // English / unset omits loc= to keep marker format byte-identical for en-CA
    const enPrompt = continuationPrompt({
      round: 1,
      maxRounds: 3,
      reason: 'unfinished_plan',
      askText: 'Compare internet plans',
      previousAnswer: 'Starting now.',
      stash: { taskId: 't-en', ofMessageId: 'm-en', reason: 'unfinished_plan', startedAt: startedAt.toISOString(), locale: 'en-CA' },
    });
    expect(enPrompt).not.toContain('loc=');
    expect(parseContinuationRound(enPrompt)?.locale).toBeUndefined();
  });
});

describe('Wave 7 — fr-CA foreground-budget copy, unbacked-promise guard, and spillover sensor', () => {
  it('localizes whole-handoff and all 5 chat-budget cut lines with exact English parity and <260 char bounds', () => {
    expect(localizedWholeHandoffLine([])).toBe(WHOLE_HANDOFF_LINE);
    expect(localizedWholeHandoffLine(['web_pipe', 'scrape_as_markdown'], 'en-CA')).toBe(wholeHandoffLine(['web_pipe', 'scrape_as_markdown']));
    expect(localizedWholeHandoffLine([], 'fr-CA')).toBe(WHOLE_HANDOFF_LINE_FR);

    const frNamed = localizedWholeHandoffLine(['web_pipe', 'scrape_as_markdown', 'gmail_search'], 'fr-CA');
    expect(frNamed).toContain('la recherche Web');
    expect(frNamed).toContain('la lecture de page');
    expect(frNamed).toContain('1 autre recherche');
    expect(frNamed.length).toBeLessThan(260);

    expect(localizedWholeHandoffStoppedLine()).toBe(WHOLE_HANDOFF_STOPPED_LINE);
    expect(localizedWholeHandoffStoppedLine('fr-CA')).toBe(WHOLE_HANDOFF_STOPPED_LINE_FR);

    expect(localizedChatBudgetCutLine('answer')).toBe(CHAT_BUDGET_ANSWER_CUT_LINE);
    expect(localizedChatBudgetCutLine('answer', 'fr-CA')).toBe(CHAT_BUDGET_ANSWER_CUT_LINE_FR);
    expect(localizedChatBudgetCutLine('quick_take')).toBe(CHAT_BUDGET_QUICK_TAKE_CUT_LINE);
    expect(localizedChatBudgetCutLine('quick_take', 'fr-CA')).toBe(CHAT_BUDGET_QUICK_TAKE_CUT_LINE_FR);
    expect(localizedChatBudgetCutLine('answer_held')).toBe(CHAT_BUDGET_ANSWER_CUT_HELD_LINE);
    expect(localizedChatBudgetCutLine('answer_held', 'fr-CA')).toBe(CHAT_BUDGET_ANSWER_CUT_HELD_LINE_FR);
    expect(localizedChatBudgetCutLine('quick_take_held')).toBe(CHAT_BUDGET_QUICK_TAKE_CUT_HELD_LINE);
    expect(localizedChatBudgetCutLine('quick_take_held', 'fr-CA')).toBe(CHAT_BUDGET_QUICK_TAKE_CUT_HELD_LINE_FR);
    expect(localizedChatBudgetCutLine('answer_stopped')).toBe(CHAT_BUDGET_ANSWER_CUT_STOPPED_LINE);
    expect(localizedChatBudgetCutLine('answer_stopped', 'fr-CA')).toBe(CHAT_BUDGET_ANSWER_CUT_STOPPED_LINE_FR);
  });

  it('never misclassifies localized fr-CA harness lines as phantom unbacked running-work promises', () => {
    const frHarnessLines = [
      WHOLE_HANDOFF_LINE_FR,
      localizedWholeHandoffLine(['web_pipe'], 'fr-CA'),
      WHOLE_HANDOFF_STOPPED_LINE_FR,
      CHAT_BUDGET_ANSWER_CUT_LINE_FR,
      CHAT_BUDGET_QUICK_TAKE_CUT_LINE_FR,
      CHAT_BUDGET_ANSWER_CUT_HELD_LINE_FR,
      CHAT_BUDGET_QUICK_TAKE_CUT_HELD_LINE_FR,
      CHAT_BUDGET_ANSWER_CUT_STOPPED_LINE_FR,
      RESEARCH_HANDOFF_LINE_FR,
      CONTINUATION_LINE_FR,
      chatBudgetContinuationLine('vérifier les tarifs officiels', 'fr-CA'),
    ];
    for (const line of frHarnessLines) {
      expect([line, unbackedRunningPromise(`Voici un premier résumé.\n\n${line}`)]).toEqual([line, null]);
    }
  });

  it('SPILLOVER_BOILERPLATE_RE counts French whole-handoff and chat-budget cut lines as empty spillovers', () => {
    const t0 = new Date('2026-12-27T04:00:00Z');
    const frLines = [
      WHOLE_HANDOFF_LINE_FR,
      localizedWholeHandoffLine(['web_pipe'], 'fr-CA'),
      WHOLE_HANDOFF_STOPPED_LINE_FR,
      CHAT_BUDGET_ANSWER_CUT_LINE_FR,
      CHAT_BUDGET_QUICK_TAKE_CUT_LINE_FR,
      CHAT_BUDGET_ANSWER_CUT_HELD_LINE_FR,
      CHAT_BUDGET_QUICK_TAKE_CUT_HELD_LINE_FR,
      CHAT_BUDGET_ANSWER_CUT_STOPPED_LINE_FR,
    ];
    const messages = frLines.flatMap((content, idx) => [
      { chatId: `frspill${idx}-aaaa-bbbb-cccc-111111111111`, role: 'user', content: 'Peux-tu vérifier ceci ?', createdAt: t0 },
      { chatId: `frspill${idx}-aaaa-bbbb-cccc-111111111111`, role: 'assistant', content, createdAt: t0 },
    ]);
    const res = classifyUxFriction({ windowHours: 24, messages, thumbsDown: [] });
    expect(res.counts.empty_spillover_storm).toBe(frLines.length);
  });
});

describe('Wave 7 — action-verifier fr-CA continuation trailer derivation & anti-laundering', () => {
  const CHAT = '802d53cc-9f5d-469e-931f-6edc13aae244';
  const USER = 'u-fr';

  it('deriveHarnessContinuationLine matches both bare and with-items French trailers', () => {
    const bareFr = CONTINUATION_LINE_FR;
    const withItemsFr = chatBudgetContinuationLine('vérifier les frais de livraison; comparer les délais', 'fr-CA');

    expect(deriveHarnessContinuationLine(`Voici les premiers éléments.\n\n${bareFr}`)).toBe(bareFr);
    expect(deriveHarnessContinuationLine(`Voici les premiers éléments.\n\n${withItemsFr}`)).toBe(withItemsFr);
    // Mid-line partial trailer remains fail-closed (null)
    expect(deriveHarnessContinuationLine(`suite: ${withItemsFr}`)).toBeNull();
  });

  it('strips an anchored French continuation trailer with intent items so benign promises never convict', async () => {
    const withItemsFr = chatBudgetContinuationLine('re-check the log to confirm the numbers; rewrite the reader for the fixed cells', 'fr-CA');
    mockUtilityChat.mockImplementation(async (messages: any[]) => {
      const userPrompt = String(messages?.[1]?.content ?? '');
      if (userPrompt.includes('Je continue de travailler dessus en arrière-plan')) {
        throw new Error('extraction window must strip French continuation trailer');
      }
      return JSON.stringify({ claims: [] });
    });

    const comp = await computePhantomClaims({
      chatId: CHAT,
      userId: USER,
      finalText: `Voici les chiffres confirmés.\n\n${withItemsFr}`,
      parts: [] as any[],
      receipts: [] as any[],
      runStartedAt: new Date(),
      harnessContinuationLine: withItemsFr,
    });
    expect(comp.phantoms).toHaveLength(0);
    // out.note keeps the delivered text intact for citation lanes / ticket excerpts
    expect(comp.note).toContain('Je publierai le résultat ici.');
  });

  it('does NOT self-exempt an unanchored French continuation trailer (model-mimicked without caller anchor still enters extraction)', async () => {
    const withItemsFr = chatBudgetContinuationLine('re-check the log to confirm the numbers', 'fr-CA');
    mockUtilityChat.mockResolvedValueOnce(
      JSON.stringify({ claims: [{ kind: 'dispatch', detail: withItemsFr }] }),
    );

    const comp = await computePhantomClaims({
      chatId: CHAT,
      userId: USER,
      finalText: `Voici les chiffres confirmés.\n\n${withItemsFr}`,
      parts: [] as any[],
      receipts: [] as any[],
      runStartedAt: new Date(),
      // no harnessContinuationLine — model-mimicked trailer must NOT self-exempt
    });
    expect(comp.phantoms).toHaveLength(1);
    expect(comp.phantoms[0].kind).toBe('dispatch');
  });

  it('preserves anti-laundering on French trailers: completed-action claims inside French items still convict', async () => {
    const launderingFr = 'Je continue de travailler dessus en arrière-plan — pushed the hotfix and confirmed prod green. Je publierai le résultat ici.';
    mockUtilityChat.mockResolvedValue(JSON.stringify({ claims: [] }));

    const comp = await computePhantomClaims({
      chatId: CHAT,
      userId: USER,
      finalText: `État ci-dessous.\n\n${launderingFr}`,
      parts: [] as any[],
      receipts: [] as any[],
      runStartedAt: new Date(),
      harnessContinuationLine: launderingFr,
    });
    expect(comp.phantoms).toHaveLength(1);
    expect(comp.phantoms[0].detail).toContain('pushed the hotfix');
  });
});

describe('Wave 7 — project-sessions additive worktreeBranch', () => {
  it('exposes worktreeBranch when present on a lane and omits it when null', async () => {
    const now = new Date('2026-12-27T04:00:00.000Z');
    mockBuildLaneIndex.mockResolvedValueOnce({
      lanes: [
        {
          laneId: 'c-code',
          title: 'Ship Wave 7 · verifying tests',
          running: true,
          enabledSchedules: 0,
          lastMutatingReceiptAgeSec: 120,
          charterGoalId: null,
          charterTodoIds: [],
          runs14d: 2,
          isSupervisor: false,
          worktreeBranch: 'feat/wave7-unified-project-and-fr-parity',
        },
        {
          laneId: 'c-plain',
          title: 'Quick question',
          running: false,
          enabledSchedules: 0,
          lastMutatingReceiptAgeSec: null,
          charterGoalId: null,
          charterTodoIds: [],
          runs14d: 0,
          isSupervisor: false,
          worktreeBranch: null,
        },
      ],
      goalTitles: {},
      partial: false,
    });
    mockPrisma.crossModelChat.findMany.mockResolvedValueOnce([
      { id: 'c-code', titlePinned: false, updatedAt: now, archivedAt: null },
      { id: 'c-plain', titlePinned: false, updatedAt: now, archivedAt: null },
    ]);
    mockPrisma.loopMetric.groupBy.mockResolvedValueOnce([]);

    const out = await listProjectSessions('proj-1', 'u-1', { now });
    expect(out.partial).toBe(false);
    const codeRow = out.sessions.find((s) => s.chatId === 'c-code');
    const plainRow = out.sessions.find((s) => s.chatId === 'c-plain');
    expect(codeRow?.hasWorkspaceState).toBe(true);
    expect(codeRow?.worktreeBranch).toBe('feat/wave7-unified-project-and-fr-parity');
    expect(plainRow?.hasWorkspaceState).toBe(false);
    expect(plainRow?.worktreeBranch).toBeUndefined();
  });
});
