/**
 * Replay + guard pins for framework-audit item #8, todo 96fb2f25 (2026-10-16)
 * — "no supervisor answers an owner gate on the owner's behalf" when the
 * question falls in an OWNER-ONLY class.
 *
 * THE INCIDENT (oq_e4869c75, filed 2026-10-15 16:45:04Z, live row verified
 * 2026-10-16): two nightly-query-suite bug tickets were HELD for admin review
 * with the platform hold note "Held for owner review — this ticket is on
 * another account (or quotes another user's chat), and framework lanes merge +
 * deploy, so it is not worked automatically. An admin approves it to
 * dispatch." The Fleet Supervisor answered the resulting approve-dispatch
 * owner question with answer_owner_question — "1 — Approve dispatch of both to
 * a fix lane under goal b3f240e4. Answered under the owner's standing
 * directives: 'clear gates always on my behalf' and rule money.grant …" —
 * converting a SECURITY/TRUST-BOUNDARY hold (another account's data) into a
 * supervisor call on its own judgment that the foreign account was synthetic.
 * Every layer was code-legal: OWNER_ONLY_QUESTION_CLASSES had no
 * another-account class, and answerOwnerQuestion never re-checked class at
 * answer time.
 *
 * THE GUARD (this todo): (1) a new owner-only class `another_account_security`
 * — regex over question + context for "another account/user/member", "other
 * users/accounts", "quotes another user's chat" — routes such questions to
 * the OWNER at flag time (never triaged); (2) answerOwnerQuestion re-runs the
 * PURE classifier over the stored row and REFUSES a supervisor-provenance
 * answer to ANY owner-only class (another-account security, cross-project
 * scope, credentials, irreversible, external send, physically-human) with
 * 'owner_only_class' + the owner_answer_owner_only_refused metric — the row
 * stays open on the owner's card. A user-present turn (userDirected — the
 * owner's own voice) is never refused. Kill switch
 * OWNER_ANSWER_OWNER_ONLY_DISABLED=1 disables both the refusal and the metric.
 *
 * Mock discipline mirrors owner-questions.triage-race.91ec252a.test.ts.
 */

import { createOwnerQuestionTable } from './owner-questions.testkit';

const mockQuestions = createOwnerQuestionTable();
const mockSupervisorFindFirst: jest.Mock = jest.fn(async () => ({ id: 'sup-1' }));
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    ownerQuestion: mockQuestions.api,
    crossModelMessage: mockQuestions.crossModelMessage,
    crossModelChat: { ...mockQuestions.crossModelChat, findFirst: (...a: any[]) => mockSupervisorFindFirst(...a) },
    telegramLink: { findUnique: jest.fn(async () => null) },
  },
}));

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockFireScheduleTarget: jest.Mock = jest.fn(async () => ({ started: true }));
jest.mock('../coding/schedule.service', () => ({
  __esModule: true,
  fireScheduleTarget: (...a: any[]) => mockFireScheduleTarget(...a),
  dailyCapExceeded: jest.fn(async () => null),
  refundDailyCapToken: jest.fn(async () => {}),
}));

jest.mock('../telegram/telegram.service', () => ({
  __esModule: true,
  isConfigured: () => false,
  sendMessage: jest.fn(async () => {}),
}));

const mockUnblockOwnerGatedItems: jest.Mock = jest.fn(async () => ({ todos: 0, goals: 0 }));
jest.mock('./goals.service', () => ({
  __esModule: true,
  unblockOwnerGatedItems: (...a: any[]) => mockUnblockOwnerGatedItems(...a),
}));

const mockAppendAnsweredQuestionDirective: jest.Mock = jest.fn(async () => {});
jest.mock('./supervisor-state.service', () => ({
  __esModule: true,
  appendAnsweredQuestionDirective: (...a: any[]) => mockAppendAnsweredQuestionDirective(...a),
}));

const mockRecordLoopMetric: jest.Mock = jest.fn();
jest.mock('./loop-metrics.service', () => ({
  __esModule: true,
  ...jest.requireActual('./loop-metrics.service'),
  recordLoopMetric: (...a: any[]) => mockRecordLoopMetric(...a),
}));

import {
  answerOwnerQuestion,
  checkSupervisorDismissRails,
  classifyOwnerQuestionRouting,
  OWNER_ONLY_QUESTION_CLASSES,
  ownerOnlyRoutingForStoredRow,
} from './owner-questions';

// The specimen's shape, verbatim where it matters (oq_e4869c75).
const SPECIMEN_QUESTION =
  'Two nightly-query-suite bug tickets are HELD for review with the platform hold: "Held for owner review — this ticket is on another account (or quotes another user\'s chat), and framework lanes merge + deploy, so it is not worked automatically. An admin approves it to dispatch." Should I dispatch a fix lane for them?';

const seedQuestion = (over: Record<string, any> = {}) => {
  const row = {
    id: 'oq_e4869c75-0000-4000-8000-000000000000',
    userId: 'u1',
    chatId: 'lane-nightly-suite',
    question: SPECIMEN_QUESTION,
    context: 'Held tickets held-aaa and held-bbb; the hold note quotes the drain loop verbatim.',
    status: 'open',
    answer: null,
    createdAt: new Date('2026-10-15T16:45:04.000Z'),
    resolvedAt: null,
    ...over,
  };
  mockQuestions.rows.push(row);
  return row;
};

describe('classifyOwnerQuestionRouting — another_account_security class (audit 96fb2f25)', () => {
  it('the specimen hold wording routes owner with reason another_account_security — never supervisor triage', () => {
    const r = classifyOwnerQuestionRouting(SPECIMEN_QUESTION, 'held tickets context');
    expect(r.route).toBe('owner');
    expect(r.reason).toBe('another_account_security');
  });

  it('the class list carries another_account_security BEFORE cross_project_scope (the hold wording reports its own class)', () => {
    const reasons = OWNER_ONLY_QUESTION_CLASSES.map((c) => c.reason);
    expect(reasons).toContain('another_account_security');
    expect(reasons.indexOf('another_account_security')).toBeLessThan(reasons.indexOf('cross_project_scope'));
  });

  it('the other held-ticket phrasings route owner too; a plain lane approval question still routes supervisor', () => {
    expect(classifyOwnerQuestionRouting('Approve dispatch of the ticket quoting another user\'s chat?', null).route).toBe('owner');
    expect(classifyOwnerQuestionRouting('The ticket is on another account — approve the dispatch?', null).reason).toBe('another_account_security');
    expect(classifyOwnerQuestionRouting('Should I merge PR #42 into main now that CI is green?', null).route).toBe('supervisor');
  });
});

describe('answerOwnerQuestion — owner-only class guard (audit 96fb2f25)', () => {
  beforeEach(() => {
    mockQuestions.reset();
    mockRecordLoopMetric.mockClear();
    mockAppendAnsweredQuestionDirective.mockClear();
    mockUnblockOwnerGatedItems.mockClear();
    delete process.env.OWNER_ANSWER_OWNER_ONLY_DISABLED;
  });
  afterEach(() => { delete process.env.OWNER_ANSWER_OWNER_ONLY_DISABLED; });

  it('REPLAY oq_e4869c75: the supervisor answer over the another-account hold is REFUSED — row stays open, zero side effects, refusal metric', async () => {
    seedQuestion();
    const r = await answerOwnerQuestion('oq_e4869c75', 'u1', '1 — Approve dispatch of both to a fix lane under goal b3f240e4. Answered under the owner\'s standing directives: "clear gates always on my behalf" and rule money.grant.', { answeredBy: 'supervisor' });
    expect(r).toBe('owner_only_class');
    // nothing flipped, nothing woken, nothing appended
    const row = mockQuestions.rows[0];
    expect(row.status).toBe('open');
    expect(row.answer).toBeNull();
    expect(mockAppendAnsweredQuestionDirective).not.toHaveBeenCalled();
    expect(mockUnblockOwnerGatedItems).not.toHaveBeenCalled();
    expect(mockFireScheduleTarget).not.toHaveBeenCalled();
    await new Promise((res) => setTimeout(res, 0));
    expect(mockRecordLoopMetric).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'owner_answer_owner_only_refused',
      meta: expect.objectContaining({ questionId: 'oq_e4869c75', reason: 'another_account_security' }),
    }));
  });

  it('the OWNER (or a user-present turn, userDirected) answers the same question freely — the guard never refuses the owner\'s own hand', async () => {
    seedQuestion();
    const r = await answerOwnerQuestion('oq_e4869c75', 'u1', '1 — Approve dispatch.', { answeredBy: 'owner' });
    expect(r).toBe('ok');
    expect(mockQuestions.rows[0].status).toBe('answered');
  });

  it('a supervisor answer to a NON-owner-only question still goes through (the guard does not over-block triage)', async () => {
    seedQuestion({
      id: 'oq_plain-0000-4000-8000-000000000000',
      question: 'Should I merge PR #42 into main now that CI is green?',
      context: 'CI 6/6 green on head abc1234.',
    });
    const r = await answerOwnerQuestion('oq_plain', 'u1', 'Yes — merge it; CI is green and the blocker registry is empty.', { answeredBy: 'supervisor' });
    expect(r).toBe('ok');
    expect(mockQuestions.rows[0].status).toBe('answered');
    expect(mockRecordLoopMetric).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'owner_answer_owner_only_refused' }));
  });

  it('other established owner-only classes are guarded at answer time too (cross_project_scope specimen shape)', async () => {
    seedQuestion({
      id: 'oq_xproj-0000-4000-8000-000000000000',
      question: 'The owner said in ANOTHER project to pause all deploys — does that directive apply to this lane?',
      context: 'Quoted words scoped to project "schooltime".',
    });
    const r = await answerOwnerQuestion('oq_xproj', 'u1', 'Yes, it applies fleet-wide.', { answeredBy: 'supervisor' });
    expect(r).toBe('owner_only_class');
    expect(mockQuestions.rows[0].status).toBe('open');
  });

  it('kill switch OWNER_ANSWER_OWNER_ONLY_DISABLED=1 restores the legacy behaviour (answer lands, no refusal metric)', async () => {
    seedQuestion();
    process.env.OWNER_ANSWER_OWNER_ONLY_DISABLED = '1';
    const r = await answerOwnerQuestion('oq_e4869c75', 'u1', '1 — Approve dispatch.', { answeredBy: 'supervisor' });
    expect(r).toBe('ok');
    expect(mockQuestions.rows[0].status).toBe('answered');
    await new Promise((res) => setTimeout(res, 0));
    expect(mockRecordLoopMetric).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'owner_answer_owner_only_refused' }));
  });
});

// ── Wave 10B: F3 held-ticket 24h supervisor-hijack treadmill ──────────────────
// Specimen oq_7a4974e7 / ticket 49716d39 (live-chat-audit, userId: null):
// heldCardDecision strictly enforces answeredBy === 'owner' on all F3
// held-ticket cards (any supervisor answer returns 'recard' + 24h cooldown).
// Framework-filed and anonymous held cards omitted "another account" prose,
// so ownerOnlyRoutingForStoredRow returned null and the Fleet Supervisor
// answered oq_7a4974e7 — closing the card before the human owner saw it and
// trapping the ticket in an infinite 24h recard treadmill.
describe('Wave 10B — F3 held-ticket escalation cards are owner-only (ticket 49716d39 / oq_7a4974e7)', () => {
  const FRAMEWORK_HELD_QUESTION =
    '[Held ticket 49716d39-1111-4000-8000-000000000000] "[live-chat audit] First-token regression on streaming turns" was filed by the framework itself (live-chat-audit), not by a person — a ticket with no owner account waits for an admin before a lane works it. Dispatch it to a ticket lane?';
  const FRAMEWORK_HELD_CONTEXT =
    'Held-ticket escalation (held-ticket-escalation). Ticket 49716d39-1111-4000-8000-000000000000 — bug_report, filed by agent on the framework\'s own live-chat-audit job (no user account), held 3 h. Framework ticket lanes merge + deploy, so only the instance owner\'s / an admin\'s tickets dispatch on their own (owner-only autonomy, audit 2026-10-08 F3). Answer Approve (dispatches it to a fresh ticket lane on the next drain), Keep held (it stays held; no further card) or Dismiss (closed unworked).';
  const ANONYMOUS_HELD_QUESTION =
    '[Held ticket 88aa11bb-2222-4000-8000-000000000000] "Public form bug report" has no owning account, so no framework lane works it until an admin decides — dispatch it to a ticket lane?';
  const HELD_OPTIONS = [
    { id: 'approve', label: 'Approve', consequence: 'dispatch it to a fresh framework ticket lane (merges + deploys like any ticket lane)' },
    { id: 'keep_held', label: 'Keep held', consequence: 'it stays held; no further card for this ticket' },
    { id: 'dismiss', label: 'Dismiss', consequence: 'close the ticket unworked' },
  ];

  beforeEach(() => {
    mockQuestions.reset();
    mockRecordLoopMetric.mockClear();
    mockAppendAnsweredQuestionDirective.mockClear();
    mockUnblockOwnerGatedItems.mockClear();
    mockFireScheduleTarget.mockClear();
  });

  it('REPLAY oq_7a4974e7 (framework-filed live-chat-audit): routes owner via both classifyOwnerQuestionRouting and ownerOnlyRoutingForStoredRow', () => {
    expect(classifyOwnerQuestionRouting(FRAMEWORK_HELD_QUESTION, FRAMEWORK_HELD_CONTEXT)).toEqual({
      route: 'owner',
      reason: 'another_account_security',
    });
    // Question alone (even with null context) matches `[Held ticket <hex8>`
    expect(classifyOwnerQuestionRouting(FRAMEWORK_HELD_QUESTION, null)).toEqual({
      route: 'owner',
      reason: 'another_account_security',
    });
    // Context alone matches `held-ticket-escalation` and `owner-only autonomy ... F3`
    expect(classifyOwnerQuestionRouting('Dispatch this held ticket to a lane?', 'Held-ticket escalation (held-ticket-escalation).')).toEqual({
      route: 'owner',
      reason: 'another_account_security',
    });
    expect(classifyOwnerQuestionRouting('Dispatch this ticket?', 'Requires admin review (owner-only autonomy, audit 2026-10-08 F3).')).toEqual({
      route: 'owner',
      reason: 'another_account_security',
    });
    expect(ownerOnlyRoutingForStoredRow({
      question: FRAMEWORK_HELD_QUESTION,
      context: FRAMEWORK_HELD_CONTEXT,
      options: HELD_OPTIONS,
      expectedAnswerType: 'choice',
    })).toBe('another_account_security');
  });

  it('REPLAY anonymous held ticket (no owning account): routes owner via both classifyOwnerQuestionRouting and ownerOnlyRoutingForStoredRow', () => {
    expect(classifyOwnerQuestionRouting(ANONYMOUS_HELD_QUESTION, null)).toEqual({
      route: 'owner',
      reason: 'another_account_security',
    });
    expect(ownerOnlyRoutingForStoredRow({
      question: ANONYMOUS_HELD_QUESTION,
      context: null,
      options: HELD_OPTIONS,
      expectedAnswerType: 'choice',
    })).toBe('another_account_security');
  });

  it('REPLAY oq_7a4974e7: supervisor answerOwnerQuestion is REFUSED with owner_only_class (card stays open, metric logged); owner answer STILL succeeds', async () => {
    const row = seedQuestion({
      id: 'oq_7a4974e7-0000-4000-8000-000000000000',
      question: FRAMEWORK_HELD_QUESTION,
      context: FRAMEWORK_HELD_CONTEXT,
      options: HELD_OPTIONS,
      expectedAnswerType: 'choice',
    });

    const supRes = await answerOwnerQuestion('oq_7a4974e7', 'u1', 'approve', { answeredBy: 'supervisor' });
    expect(supRes).toBe('owner_only_class');
    expect(row.status).toBe('open');
    expect(row.answer).toBeNull();
    expect(mockAppendAnsweredQuestionDirective).not.toHaveBeenCalled();
    expect(mockFireScheduleTarget).not.toHaveBeenCalled();
    await new Promise((res) => setTimeout(res, 0));
    expect(mockRecordLoopMetric).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'owner_answer_owner_only_refused',
      meta: expect.objectContaining({ questionId: 'oq_7a4974e7', reason: 'another_account_security' }),
    }));

    // Supervisor cannot dismiss the held-ticket card either.
    const dismissRes = await checkSupervisorDismissRails(row, { role: 'fleet' });
    expect(dismissRes).toEqual({ ok: false, reason: 'owner_only_class', detail: 'another_account_security' });

    // Human owner's typed pick STILL succeeds cleanly.
    const ownerRes = await answerOwnerQuestion('oq_7a4974e7', 'u1', 'approve', { answeredBy: 'owner' });
    expect(ownerRes).toBe('ok');
    expect(row.status).toBe('answered');
  });

  it('REPLAY anonymous held ticket: supervisor answerOwnerQuestion is REFUSED; owner answer succeeds', async () => {
    const row = seedQuestion({
      id: 'oq_88aa11bb-0000-4000-8000-000000000000',
      question: ANONYMOUS_HELD_QUESTION,
      context: null,
      options: HELD_OPTIONS,
      expectedAnswerType: 'choice',
    });

    expect(await answerOwnerQuestion('oq_88aa11bb', 'u1', 'approve', { answeredBy: 'supervisor' })).toBe('owner_only_class');
    expect(row.status).toBe('open');

    expect(await answerOwnerQuestion('oq_88aa11bb', 'u1', 'approve', { answeredBy: 'owner' })).toBe('ok');
    expect(row.status).toBe('answered');
  });

  it('preserves the exact 6-element OWNER_ONLY_QUESTION_CLASSES precedence order', () => {
    expect(OWNER_ONLY_QUESTION_CLASSES.map((c) => c.reason)).toEqual([
      'physically_human', 'irreversible', 'external_send', 'credentials', 'another_account_security', 'cross_project_scope',
    ]);
  });
});
