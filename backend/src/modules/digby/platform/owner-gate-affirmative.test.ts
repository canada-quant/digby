/**
 * The owner-gate AFFIRMATIVE-RESOLUTION requirement at the choke point
 * (goals.service unblockOwnerGatedItems).
 *
 * The failure replayed in the first block: a three-option card
 * ("Installed" / "Not yet" / "Don't install") gated a todo that needed the
 * install. The owner did not pick an option — they typed an error report. The
 * choke point read "the question HAS an answer" as "the answer is a go-ahead":
 * the todo went blocked → pending with a note that quoted the error and still
 * said "unblocked", and the wake said "START it now".
 *
 * WHAT IS PINNED HERE
 *   1. the error-report answer: the todo STAYS blocked, blockKind 'agent', the
 *      reason quotes the answer verbatim, and NO wake says "START it now";
 *   2. a picked option that declared resolves:false (the injected console-card
 *      "Error" / "Defer") does not open the gate either;
 *   3. a resolving option pick still opens it (the normal path);
 *   4. an explicit affirmative typed over a closed-choice card opens it;
 *   5. a card that declared NO options keeps the classic release — a
 *      noun-phrase decision ("ca-central-1") is still a go-ahead;
 *   6. the HOLD arm and the asked-back arm keep their precedence;
 *   7. the row does not CLAIM an owner wait: the note carries no
 *      OWNER_WAIT_CLAIM_RE shape AND the blockKind is 'agent';
 *   8. the stored-option normalizer carries resolves:false (the console
 *      card's injected "Error" / "Defer" defaults are pinned in
 *      owner-questions.console-action.1b1c41bc.test.ts).
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

// ── Stateful fake DB with an ownerQuestion table, so the choke point's own
// card lookup is exercised for real ──────────────────────────────────────────
const todoRows: any[] = [];
const goalRows: any[] = [];
const questionRows: any[] = [];
const matchWhere = (row: any, where: any): boolean =>
  Object.entries(where ?? {}).every(([k, v]) => row[k] === v);
const pick = (row: any, select: any) => {
  if (!select) return row;
  const out: any = {};
  for (const k of Object.keys(select)) if (select[k] === true) out[k] = row[k];
  return out;
};
const table = (rows: any[]) => ({
  findMany: jest.fn(async ({ where, take }: any = {}) => {
    const m = rows.filter((r) => matchWhere(r, where));
    return take ? m.slice(0, take) : m;
  }),
  findUnique: jest.fn(async ({ where, select }: any = {}) => {
    const row = rows.find((r) => matchWhere(r, where));
    return row ? pick(row, select) : null;
  }),
  findFirst: jest.fn(async ({ where, select }: any = {}) => {
    const row = rows.find((r) => matchWhere(r, where));
    return row ? pick(row, select) : null;
  }),
  updateMany: jest.fn(async ({ where, data }: any) => {
    const m = rows.filter((r) => matchWhere(r, where));
    m.forEach((r) => Object.assign(r, data));
    return { count: m.length };
  }),
});
const mockPrisma: any = {
  projectTodo: table(todoRows),
  projectGoal: table(goalRows),
  ownerQuestion: table(questionRows),
  activity: { create: jest.fn(async () => ({})) },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));

jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { set: jest.fn(async () => 'OK'), del: jest.fn(async () => 1), get: jest.fn(async () => null) },
}));
const mockEnqueueDirectWake: jest.Mock = jest.fn(async () => ({ ok: true, hookEventId: 'he-1' }));
jest.mock('./hooks.service', () => ({
  __esModule: true,
  emitHookEventSafe: jest.fn(async () => {}),
  enqueueDirectWake: (...a: any[]) => mockEnqueueDirectWake(...a),
}));
const mockRecordLoopMetric: jest.Mock = jest.fn();
jest.mock('./loop-metrics.service', () => {
  const actual = jest.requireActual('./loop-metric-kinds');
  return {
    __esModule: true,
    recordLoopMetric: (...a: any[]) => mockRecordLoopMetric(...a),
    LOOP_METRIC_KINDS: actual.LOOP_METRIC_KINDS,
  };
});
jest.mock('../../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error {
    constructor(public statusCode: number, public message: string, public isOperational = true) {
      super(message);
      Object.setPrototypeOf(this, AppError.prototype);
    }
  },
}));
jest.mock('../../crossmodel/memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async () => null),
  storePut: jest.fn(async () => {}),
}));

import { unblockOwnerGatedItems } from './goals.service';
import logger from '../../../utils/logger';
import { OWNER_WAIT_CLAIM_RE, normalizeOwnerQuestionOptions } from './owner-questions';

const QUESTION_ID = 'oq_00000000-0000-4000-8000-000000000001';
const QUESTION = 'One short install unblocks the device task — did it complete on the workstation?';
/** An error report typed instead of picking an option. */
const ERROR_ANSWER = "Error — I'll paste the exact installer message";
/** The card's three options, as filed (no resolves flags). */
const OPTIONS = [
  { id: 'installed', label: 'Installed' },
  { id: 'not_yet', label: 'Not yet' },
  { id: 'dont_install', label: "Don't install" },
];

const OWNER = 'owner-1';

beforeEach(() => {
  todoRows.length = 0;
  goalRows.length = 0;
  questionRows.length = 0;
  mockEnqueueDirectWake.mockReset().mockResolvedValue({ ok: true, hookEventId: 'he-1' });
  mockRecordLoopMetric.mockReset();
  mockPrisma.projectTodo.updateMany.mockClear();
  mockPrisma.projectGoal.updateMany.mockClear();
  mockPrisma.activity.create.mockClear();
});

const gatedTodo = (over: any = {}) => ({
  id: 'todo-1', userId: OWNER, goalId: 'g1', projectId: 'p1',
  title: 'Run the device task on the workstation',
  status: 'blocked', blockKind: 'owner', gateQuestionId: QUESTION_ID,
  blockedReason: 'Awaiting the owner: did the agent install?', progressNote: null,
  assigneeChatId: 'lane-1', ...over,
});
const answeredCard = (over: any = {}) => ({
  id: QUESTION_ID, userId: OWNER, chatId: 'c-reporter',
  question: QUESTION, status: 'answered', answer: ERROR_ANSWER,
  answeredBy: 'owner', options: OPTIONS, chosenOption: null, ...over,
});

const call = (over: any = {}) => unblockOwnerGatedItems({
  userId: OWNER,
  questionId: QUESTION_ID,
  question: QUESTION,
  answer: ERROR_ANSWER,
  source: 'owner inbox answer',
  answeredBy: 'owner',
  ...over,
});

// ══ 1. The error-report answer does NOT open the gate ═══════════════════════
describe('owner gate — an error answer does NOT open the gate', () => {
  it('the gated todo STAYS blocked (blockKind agent), the reason quoting the answer verbatim', async () => {
    todoRows.push(gatedTodo());
    questionRows.push(answeredCard());

    const out = await call();

    expect(out.todos).toBe(0);
    expect(out.todos + out.goals + out.heldTodos + out.heldGoals).toBe(0);
    expect(out.notAffirmativeTodos).toBe(1);
    const t = todoRows[0];
    expect(t.status).toBe('blocked');
    // NOT 'owner': with the card consumed there is no open oq_ to back an
    // owner-wait claim; 'agent' = the team's own gate now.
    expect(t.blockKind).toBe('agent');
    // The card is consumed (it IS closed — nothing may sit parked on it)…
    expect(t.gateQuestionId).toBeNull();
    // …but the block carries the answer, verbatim, and never says "unblocked".
    expect(t.blockedReason).toContain(ERROR_ANSWER);
    expect(t.progressNote).toContain(ERROR_ANSWER);
    expect(t.blockedReason).not.toMatch(/unblocked/i);
    expect(t.progressNote).not.toMatch(/unblocked/i);
    expect(mockPrisma.projectTodo.updateMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.projectTodo.updateMany.mock.calls[0][0].data).not.toHaveProperty('status');
  });

  it('the wake NEVER says "START it now" — it says the gate was answered without a go-ahead', async () => {
    todoRows.push(gatedTodo());
    questionRows.push(answeredCard());

    await call();

    expect(mockEnqueueDirectWake).toHaveBeenCalledTimes(1);
    const { prompt, meta } = mockEnqueueDirectWake.mock.calls[0][0];
    expect(String(prompt)).not.toContain('START it now');
    expect(String(prompt)).not.toContain('was just UNBLOCKED');
    expect(String(prompt)).toContain('NOT a go-ahead');
    expect(String(prompt)).toContain('STILL BLOCKED');
    expect(String(prompt)).toContain('Do NOT execute');
    expect(String(prompt)).toContain("blockKind 'agent'");
    expect(meta.trigger).toBe('owner_not_affirmative');
  });

  it('is audited and telemetered as the not-affirmative class', async () => {
    todoRows.push(gatedTodo());
    questionRows.push(answeredCard());

    await call();

    expect(mockPrisma.activity.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ action: 'todo.owner_gate_not_affirmative' }) }),
    );
    expect(mockRecordLoopMetric).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'owner_gate_not_affirmative',
      meta: expect.objectContaining({ outcome: 'non_affirmative_failure', hadOptions: true, answeredBy: 'owner' }),
    }));
  });

  it('the reason carries NO owner-wait shape and the row does not claim an owner wait', async () => {
    todoRows.push(gatedTodo());
    questionRows.push(answeredCard());
    await call();
    const row = todoRows[0];
    expect(OWNER_WAIT_CLAIM_RE.test(String(row.blockedReason))).toBe(false);
    expect(OWNER_WAIT_CLAIM_RE.test(String(row.progressNote))).toBe(false);
    // The predicate the status surfaces use for an owner wait.
    const claimsOwnerWait = row.blockKind === 'owner' || OWNER_WAIT_CLAIM_RE.test(String(row.blockedReason));
    expect(claimsOwnerWait).toBe(false);
  });

  it('a GOAL gated on the same card also stays blocked', async () => {
    goalRows.push({
      id: 'g1', userId: OWNER, projectId: 'p1', title: 'Device ingestion',
      status: 'blocked', blockKind: 'owner', gateQuestionId: QUESTION_ID,
      blockedReason: 'Awaiting the owner', progressNote: null,
    });
    questionRows.push(answeredCard());

    const out = await call();

    expect(out.goals).toBe(0);
    expect(out.notAffirmativeGoals).toBe(1);
    expect(goalRows[0].status).toBe('blocked');
    expect(goalRows[0].blockKind).toBe('agent');
    expect(goalRows[0].blockedReason).toContain(ERROR_ANSWER);
  });

  it('the same answer on a card that declared NO options is ALSO refused (a failure report never resolves)', async () => {
    questionRows.push(answeredCard({ options: null }));
    todoRows.push(gatedTodo());

    const out = await call();

    expect(out.todos).toBe(0);
    expect(out.notAffirmativeTodos).toBe(1);
    expect(todoRows[0].status).toBe('blocked');
  });

  it('options passed by the caller are used without a card read-back', async () => {
    todoRows.push(gatedTodo());
    // No ownerQuestion row at all: the caller's array decides.
    const out = await call({ answer: 'let me think about it', options: OPTIONS });
    expect(out.notAffirmativeTodos).toBe(1);
    expect(mockRecordLoopMetric).toHaveBeenCalledWith(expect.objectContaining({
      meta: expect.objectContaining({ outcome: 'non_affirmative_unmapped' }),
    }));
  });
});

// ══ 2. Option picks ═════════════════════════════════════════════════════════
describe('owner gate — typed options', () => {
  it('picking an option that declared resolves:false keeps the gate shut', async () => {
    questionRows.push(answeredCard({
      options: [
        { id: 'saved', label: 'Saved' },
        { id: 'error', label: 'Error', resolves: false },
        { id: 'defer', label: 'Defer', resolves: false },
      ],
      answer: 'Error', chosenOption: 'error',
    }));
    todoRows.push(gatedTodo());

    const out = await call({ answer: 'Error' });

    expect(out.notAffirmativeTodos).toBe(1);
    expect(todoRows[0].status).toBe('blocked');
    expect(String(mockEnqueueDirectWake.mock.calls[0][0].prompt)).not.toContain('START it now');
  });

  it('picking a RESOLVING option still opens the gate (the normal path, unchanged)', async () => {
    questionRows.push(answeredCard({
      options: [
        { id: 'installed', label: 'Installed' },
        { id: 'not_yet', label: 'Not yet', resolves: false },
      ],
      answer: 'Installed', chosenOption: 'installed',
    }));
    todoRows.push(gatedTodo());

    const out = await call({ answer: 'Installed' });

    expect(out.todos).toBe(1);
    expect(out.notAffirmativeTodos).toBe(0);
    expect(todoRows[0].status).toBe('pending');
    expect(todoRows[0].blockKind).toBeNull();
    expect(String(mockEnqueueDirectWake.mock.calls[0][0].prompt)).toContain('START it now');
  });

  it('an option matched by its 1-based NUMBER resolves the same way', async () => {
    questionRows.push(answeredCard({ options: OPTIONS, answer: '1', chosenOption: null }));
    todoRows.push(gatedTodo());
    const out = await call({ answer: '1' });
    expect(out.todos).toBe(1);
    expect(todoRows[0].status).toBe('pending');
  });

  it('an option whose LABEL is a refusal does not open the gate, even without the flag', async () => {
    questionRows.push(answeredCard({ options: OPTIONS, answer: '3', chosenOption: null }));
    todoRows.push(gatedTodo());
    const out = await call({ answer: '3' });
    expect(out.todos).toBe(0);
    expect(out.notAffirmativeTodos).toBe(1);
    expect(todoRows[0].status).toBe('blocked');
  });

  it('an explicit affirmative typed over a closed-choice card DOES resolve it', async () => {
    questionRows.push(answeredCard({ options: OPTIONS, answer: 'yes — it installed fine' }));
    todoRows.push(gatedTodo());
    const out = await call({ answer: 'yes — it installed fine' });
    expect(out.todos).toBe(1);
    expect(todoRows[0].status).toBe('pending');
  });
});

// ══ 3. The classic release is preserved ═════════════════════════════════════
describe('owner gate — a card with no declared options keeps the classic release', () => {
  it('a noun-phrase decision ("ca-central-1") unblocks and the wake still says START now', async () => {
    questionRows.push(answeredCard({ options: null, answer: 'ca-central-1' }));
    todoRows.push(gatedTodo());

    const out = await call({ answer: 'ca-central-1', question: 'Which region?' });

    expect(out.todos).toBe(1);
    expect(todoRows[0].status).toBe('pending');
    expect(String(mockEnqueueDirectWake.mock.calls[0][0].prompt)).toContain('START it now');
    expect(String(mockEnqueueDirectWake.mock.calls[0][0].prompt)).toContain('UNBLOCKED');
    expect(mockRecordLoopMetric).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'owner_gate_not_affirmative' }));
  });

});

// ══ 3b. The card read-back FAILS CLOSED ═════════════════════════════════════
describe('owner gate — a card that cannot be read back never releases the gate', () => {
  const expectFailedClosed = (out: any) => {
    expect(out.todos).toBe(0);
    expect(out.notAffirmativeTodos).toBe(1);
    expect(todoRows[0].status).toBe('blocked');
    expect(todoRows[0].blockKind).toBe('agent');
    expect(todoRows[0].blockedReason).toContain('could not be read back');
    expect(String(mockEnqueueDirectWake.mock.calls[0][0].prompt)).not.toContain('START it now');
    expect(mockRecordLoopMetric).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'owner_gate_not_affirmative',
      meta: expect.objectContaining({ outcome: 'non_affirmative_card_unreadable', cardUnreadable: true }),
    }));
  };

  it.each(['Use the staging bucket', 'the installer hung', 'it timed out', 'I got a 500'])(
    'a REJECTED read keeps %p from releasing, and the warn actually fires',
    async (answer) => {
      (logger.warn as jest.Mock).mockClear();
      mockPrisma.ownerQuestion.findFirst.mockRejectedValueOnce(new Error('db down'));
      todoRows.push(gatedTodo());
      expectFailedClosed(await call({ answer }));
      const warned = (logger.warn as jest.Mock).mock.calls.map((c: any[]) => String(c[0]));
      expect(warned.some((w) => w.includes('could not be read back') && w.includes('db down'))).toBe(true);
    },
  );

  it('non-array options fail closed (never classified as an option-less card)', async () => {
    questionRows.push(answeredCard({ options: 'Installed, Not yet', answer: 'sounds right' }));
    todoRows.push(gatedTodo());
    expectFailedClosed(await call({ answer: 'sounds right' }));
  });

  it('an options array with a malformed entry fails closed', async () => {
    questionRows.push(answeredCard({ options: [{ label: 'Installed' }, 'Not yet'], answer: 'sounds right' }));
    todoRows.push(gatedTodo());
    expectFailedClosed(await call({ answer: 'sounds right' }));
  });

  it('a card row that is not found fails closed', async () => {
    todoRows.push(gatedTodo());
    expectFailedClosed(await call({ answer: 'Use the staging bucket' }));
  });

  it('the hold and asked-back arms keep their precedence over an unreadable card', async () => {
    mockPrisma.ownerQuestion.findFirst.mockRejectedValue(new Error('db down'));
    try {
      todoRows.push(gatedTodo());
      const held = await call({ answer: 'Not yet — hold the store wave' });
      expect(held.heldTodos).toBe(1);
      expect(todoRows[0].blockKind).toBe('owner');
      todoRows.length = 0;
      todoRows.push(gatedTodo());
      const asked = await call({ answer: 'did the installer change?', counterQuestion: true });
      expect(asked.notAffirmativeTodos).toBe(0);
      expect(String(mockEnqueueDirectWake.mock.calls.at(-1)[0].prompt)).toContain('WITH A QUESTION');
    } finally {
      mockPrisma.ownerQuestion.findFirst.mockReset().mockImplementation(async ({ where, select }: any = {}) => {
        const row = questionRows.find((r) => matchWhere(r, where));
        return row ? pick(row, select) : null;
      });
    }
  });
});

// ══ 3c. Loose yes-words and refusal labels on a closed card ═════════════════
describe('owner gate — closed card: only a bare yes or a resolving option opens it', () => {
  it.each(['go away', 'done? I have not started', 'sure, after you fix the bug', 'ok so nothing happened'])(
    '%p keeps the gate shut',
    async (answer) => {
      questionRows.push(answeredCard({ options: OPTIONS, answer }));
      todoRows.push(gatedTodo());
      const out = await call({ answer });
      expect(out.todos).toBe(0);
      expect(out.notAffirmativeTodos).toBe(1);
      expect(todoRows[0].status).toBe('blocked');
    },
  );

  it.each(['yes', 'approved', 'go ahead', 'Installed', '1'])('%p opens it', async (answer) => {
    questionRows.push(answeredCard({ options: OPTIONS, answer }));
    todoRows.push(gatedTodo());
    const out = await call({ answer });
    expect(out.todos).toBe(1);
    expect(todoRows[0].status).toBe('pending');
  });

  it('an option labelled "Blocked on IT" does not open the gate by number', async () => {
    const opts = [{ id: 'done', label: 'Installed' }, { id: 'it', label: 'Blocked on IT' }];
    questionRows.push(answeredCard({ options: opts, answer: '2' }));
    todoRows.push(gatedTodo());
    const out = await call({ answer: '2' });
    expect(out.notAffirmativeTodos).toBe(1);
    expect(todoRows[0].status).toBe('blocked');
  });

  // Second review round: a typeset label / answer and the plain approvals.
  it.each([
    ['a typeset "Don’t install" label tapped', 'Don’t install', 'dont', 'Don’t install'],
    ['the same label picked by number', '3', null, 'Don’t install'],
    ['an iOS-typed failure report', 'It didn’t install', null, 'Don’t install'],
    ['a refusal label tapped', 'Uninstall', 'remove', 'Uninstall'],
  ])('%s keeps the gate shut', async (_what, answer, chosenOption, thirdLabel) => {
    const opts = [{ id: 'installed', label: 'Installed' }, { id: 'not_yet', label: 'Not yet' }, { id: chosenOption ?? 'dont', label: thirdLabel }];
    questionRows.push(answeredCard({ options: opts, answer, chosenOption }));
    todoRows.push(gatedTodo());
    const out = await call({ answer, chosenOption });
    expect(out.todos).toBe(0);
    expect(out.notAffirmativeTodos).toBe(1);
    expect(todoRows[0].status).toBe('blocked');
  });

  it.each(['Yes, go ahead and install it', 'sounds good', 'LGTM', '\u{1F44D}', 'yes, no problem'])('the plain approval %p opens it', async (answer) => {
    questionRows.push(answeredCard({ options: OPTIONS, answer }));
    todoRows.push(gatedTodo());
    const out = await call({ answer });
    expect(out.todos).toBe(1);
    expect(todoRows[0].status).toBe('pending');
  });
});

// ══ 4. Hold / asked-back precedence preserved ═══════════════════════════════
describe('owner gate — the hold and asked-back arms keep their precedence', () => {
  it('a typeset hold ("Don’t start yet") on a card with NO options routes to the hold arm, never a release', async () => {
    const answer = 'Don’t start yet';
    questionRows.push(answeredCard({ options: null, answer }));
    todoRows.push(gatedTodo());
    const out = await call({ answer });
    expect(out.heldTodos).toBe(1);
    expect(todoRows[0].status).toBe('blocked');
    expect(todoRows[0].blockKind).toBe('owner');
  });

  it('a HOLD answer still routes to the owner-hold arm (blocked, blockKind owner, hold wake)', async () => {
    questionRows.push(answeredCard({ options: OPTIONS, answer: 'Not yet — hold the store wave' }));
    todoRows.push(gatedTodo());
    const out = await call({ answer: 'Not yet — hold the store wave' });
    expect(out.heldTodos).toBe(1);
    expect(out.notAffirmativeTodos).toBe(0);
    expect(todoRows[0].status).toBe('blocked');
    expect(todoRows[0].blockKind).toBe('owner');
    const prompt = String(mockEnqueueDirectWake.mock.calls[0][0].prompt);
    expect(prompt).toContain('HELD');
    expect(prompt).not.toContain('START it now');
  });

  it('an asked-back reply still routes to the agent-gate arm', async () => {
    questionRows.push(answeredCard({ options: OPTIONS, answer: "well didn't the installer change?" }));
    todoRows.push(gatedTodo());
    const out = await call({ answer: "well didn't the installer change?", counterQuestion: true });
    // The asked-back arm counts as an ACTED row in the exit tally (the
    // pre-existing contract), but the row stays BLOCKED as the team's own
    // gate: it is neither a hold nor the not-affirmative class.
    expect(out.todos).toBe(1);
    expect(out.heldTodos).toBe(0);
    expect(out.notAffirmativeTodos).toBe(0);
    expect(todoRows[0].status).toBe('blocked');
    expect(todoRows[0].blockKind).toBe('agent');
    expect(String(mockEnqueueDirectWake.mock.calls[0][0].prompt)).toContain('WITH A QUESTION');
  });
});

// ══ 5. Stored options carry the flag ════════════════════════════════════════
describe('owner question options — resolves:false survives normalization', () => {
  it('only a literal false is stamped; absent/true keep the legacy shape', () => {
    const out = normalizeOwnerQuestionOptions([
      { id: 'go', label: 'Go' },
      { id: 'later', label: 'Later', resolves: false },
      { id: 'yes', label: 'Yes', resolves: true },
      { id: 'odd', label: 'Odd', resolves: 'false' },
    ]);
    expect(out).toEqual([
      { id: 'go', label: 'Go' },
      { id: 'later', label: 'Later', resolves: false },
      { id: 'yes', label: 'Yes' },
      { id: 'odd', label: 'Odd' },
    ]);
  });
});
