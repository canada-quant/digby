/**
 * Wave 10B REPLAY PIN — defect 5cbe5d94 (chat-f762d3de):
 * compound-adjective `-filed` / `-flagged` false positive in action-verifier.ts.
 *
 * THE INCIDENT: the Fleet Supervisor wrote:
 *   "I approved the framework-filed first-token regression ticket" (citing 49716d39).
 * Because `-` is a regex word boundary `\b`, `/\b(?:filed|flagged)\b/i` in
 * `MINER_KINDS` (`kind: 'ticket'`), `GATE_RECEIPT_VERBS` (`kind: 'ticket'`),
 * `KIND_ACTION_IDIOM` (`claimNarratesKindAction`), `KIND_WORDING_RES`, and
 * `ELIDED_ACTOR_COMPLETED_ACTION_RE` matched `-filed` inside the compound
 * adjective `framework-filed` as if the supervisor had asserted *"I filed"*
 * ticket `49716d39`, causing a false conviction stamped `misattributedFiling: true`.
 *
 * THE FIX:
 *   1. Tighten `/\b(?:filed|flagged)\b/i` to `/(?<![\w-])(?:filed|flagged)\b/i`
 *      in `MINER_KINDS` and `GATE_RECEIPT_VERBS`, and apply the same
 *      `(?<![\w-])` left boundary to `KIND_ACTION_IDIOM`, `KIND_WORDING_RES`,
 *      and `ELIDED_ACTOR_COMPLETED_ACTION_RE`.
 *   2. In `gateLlmClaimShapes`, drop `ticket` claims whose only filing token is
 *      a hyphenated external-origin compound adjective (`framework-filed`,
 *      `auto-filed`, `agent-filed`, `user-filed`, `owner-filed`, `pre-filed`,
 *      `system-flagged`) with no standalone filing verb or `file_feedback`.
 *   3. Preserve 100% detector recall on genuine first-person / standalone
 *      filings ("I filed ticket …", "filed a new ticket …", "flagged issue …",
 *      "I re-filed ticket …", and genuine misattributed filing claims).
 */
export {};

const TICKET_ID = '49716d39-1111-4000-8000-000000000000';
const CHAT = 'f762d3de-2222-4000-8000-000000000000';

const mockPrisma: any = {
  crossModelMessage: { create: jest.fn(async () => ({})), findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  crossModelChat: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []), findUnique: jest.fn(async () => null) },
  chatCodingState: { findFirst: jest.fn(async () => null) },
  chatSchedule: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  userFeatureRequest: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  projectGoal: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  projectTodo: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  ownerQuestion: { findFirst: jest.fn(async () => null) },
  runToolReceipt: { findFirst: jest.fn(async () => null) },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const mockUtilityChat = jest.fn(async () => '');
jest.mock('../../../utils/utility-llm', () => ({ __esModule: true, utilityChat: (...a: any[]) => (mockUtilityChat as any)(...a) }));
jest.mock('../feedback/feedback.service', () => ({
  __esModule: true,
  fileFeedbackTicket: jest.fn(async () => ({ deduped: false, ticket: { id: 't-1' } })),
}));
jest.mock('./supervisor-state.service', () => ({
  __esModule: true,
  appendVerifierRefutation: jest.fn(async () => {}),
  getSupervisorState: jest.fn(async () => ({ directives: [], dispatches: [], projects: [], notes: '', refutations: [] })),
}));
jest.mock('../coding/run-receipts.service', () => ({
  __esModule: true,
  getRecentChatReceipts: jest.fn(async () => []),
}));

import {
  claimNarratesKindAction,
  computePhantomClaims,
  gateLlmClaimShapes,
  isThirdPartyAttributionDetail,
  mineGateClaimCandidates,
  mineReceiptIdiomClaims,
  type ExtractedClaim,
} from './action-verifier';

const FRAMEWORK_TICKET_ROW = {
  context: { filedBy: 'live-chat-audit', surface: 'audit', filedAt: '2026-12-27T18:00:00.000Z' },
  updatedAt: new Date('2026-12-27T18:05:00.000Z'),
};

beforeEach(() => {
  jest.clearAllMocks();
  mockUtilityChat.mockResolvedValue(JSON.stringify({ claims: [] }) as never);
  mockPrisma.userFeatureRequest.findFirst.mockImplementation(async (args: any) =>
    JSON.stringify(args).includes('49716d39') ? FRAMEWORK_TICKET_ROW : null);
});

describe('5cbe5d94 — deterministic miners ignore compound-adjective -filed / -flagged', () => {
  const compoundCases = [
    'I approved the framework-filed first-token regression ticket 49716d39.',
    'I updated the board and approved the framework-filed first-token regression ticket 49716d39.',
    'Approved the auto-filed regression ticket 49716d39 for triage.',
    'Reviewed the agent-filed issue 49716d39 after the deploy.',
    'Checked the user-filed feedback 49716d39 from this morning.',
    'Verified the owner-filed ticket 49716d39 is still queued.',
    'Inspected the pre-filed ticket 49716d39 before dispatch.',
    'Triaged the system-flagged issue 49716d39 — no lane needed.',
    'Approved the framework-filed first-token regression ticket — receipt 49716d39.',
    'Reviewed the system-flagged alert — receipt 49716d39.',
  ];

  it('mineReceiptIdiomClaims and mineGateClaimCandidates return [] for all compound-adjective -filed / -flagged lines', () => {
    for (const line of compoundCases) {
      expect(mineReceiptIdiomClaims(line)).toEqual([]);
      expect(mineGateClaimCandidates(line)).toEqual([]);
    }
  });

  it('DETECTOR-RECALL: genuine standalone filed / flagged lines still mine in both miners', () => {
    expect(mineReceiptIdiomClaims('I filed ticket 49716d39 for the first-token regression.')).toEqual([
      { kind: 'ticket', detail: expect.stringContaining('I filed ticket 49716d39'), id: '49716d39' },
    ]);
    expect(mineReceiptIdiomClaims('I re-filed ticket 49716d39 after dedupe.')).toEqual([
      { kind: 'ticket', detail: expect.stringContaining('I re-filed ticket 49716d39'), id: '49716d39' },
    ]);
    expect(mineReceiptIdiomClaims('I flagged issue 49716d39 for follow-up in triage.')).toEqual([
      { kind: 'ticket', detail: expect.stringContaining('I flagged issue 49716d39'), id: '49716d39' },
    ]);
    expect(mineGateClaimCandidates('Filed a new ticket 49716d39 for the first-token regression.')).toEqual([
      { kind: 'ticket', detail: expect.stringContaining('Filed a new ticket 49716d39'), id: '49716d39' },
    ]);
    expect(mineGateClaimCandidates('Re-filed ticket 49716d39 after dedupe.')).toEqual([
      { kind: 'ticket', detail: expect.stringContaining('Re-filed ticket 49716d39'), id: '49716d39' },
    ]);
    expect(mineGateClaimCandidates('Ticket re-filed for triage — receipt 49716d39')).toEqual([
      { kind: 'ticket', detail: expect.stringContaining('Ticket re-filed'), id: '49716d39' },
    ]);
    expect(mineGateClaimCandidates('Flagged issue 49716d39 after spotting the timeout spike.')).toEqual([
      { kind: 'ticket', detail: expect.stringContaining('Flagged issue 49716d39'), id: '49716d39' },
    ]);
    expect(mineGateClaimCandidates('- Mishap filed for the owner: first-token latency — receipt 49716d39')).toEqual([
      { kind: 'ticket', detail: expect.stringContaining('Mishap filed'), id: '49716d39' },
    ]);
  });
});

describe('5cbe5d94 — claimNarratesKindAction, gateLlmClaimShapes & third-party helper', () => {
  it('claimNarratesKindAction returns false for compound-adjective -filed / -flagged and true for genuine filings', () => {
    expect(claimNarratesKindAction('ticket', 'I approved the framework-filed first-token regression ticket')).toBe(false);
    expect(claimNarratesKindAction('ticket', 'Approved the auto-filed regression ticket 49716d39')).toBe(false);
    expect(claimNarratesKindAction('ticket', 'Reviewed the agent-filed issue 49716d39')).toBe(false);
    expect(claimNarratesKindAction('ticket', 'Checked the system-flagged feedback 49716d39')).toBe(false);
    expect(claimNarratesKindAction('ticket', 'ticket 49716d39 (auto-filed)')).toBe(false);

    // Genuine filings keep 100% recall
    expect(claimNarratesKindAction('ticket', 'I filed ticket 49716d39 for the regression')).toBe(true);
    expect(claimNarratesKindAction('ticket', 'I re-filed ticket 49716d39 after dedupe')).toBe(true);
    expect(claimNarratesKindAction('ticket', 'flagged issue 49716d39 in triage')).toBe(true);
    expect(claimNarratesKindAction('ticket', 'a ticket I filed with the replay')).toBe(true);
  });

  it('gateLlmClaimShapes drops ticket claims whose only filing token is a compound adjective, while keeping genuine filings', () => {
    const fpClaims: ExtractedClaim[] = [
      { kind: 'ticket', id: '49716d39', detail: 'I approved the framework-filed first-token regression ticket' },
      { kind: 'ticket', id: '49716d39', detail: 'Approved the auto-filed regression ticket 49716d39' },
      { kind: 'ticket', id: '49716d39', detail: 'Reviewed the agent-filed bug report 49716d39' },
      { kind: 'ticket', id: '49716d39', detail: 'Triaged the system-flagged issue 49716d39' },
      { kind: 'ticket', id: '49716d39', detail: 'I approved the framework-filed item 49716d39' },
    ];
    const dropped = gateLlmClaimShapes(fpClaims);
    expect(dropped.kept).toEqual([]);
    expect(dropped.dropped).toHaveLength(fpClaims.length);
    expect(dropped.dropped.every((d) => d.reason === 'kind_verb')).toBe(true);

    // DETECTOR-RECALL: genuine filings stay kept even when a compound adjective also appears in the prose
    const tpClaims: ExtractedClaim[] = [
      { kind: 'ticket', id: '49716d39', detail: 'I filed a ticket about the framework-filed regression' },
      { kind: 'ticket', id: '49716d39', detail: 'I re-filed ticket 49716d39' },
      { kind: 'ticket', id: '49716d39', detail: 'I self-filed ticket 49716d39' },
      { kind: 'ticket', id: '49716d39', detail: 'one new platform ticket filed — 49716d39' },
      { kind: 'ticket', id: '49716d39', detail: "Ticket's in now: `49716d39` — bug report" },
    ];
    const kept = gateLlmClaimShapes(tpClaims);
    expect(kept.dropped).toEqual([]);
    expect(kept.kept).toHaveLength(tpClaims.length);
  });

  it('isThirdPartyAttributionDetail does not veto progressive third-party lane status on compound-adjective framework-filed', () => {
    expect(isThirdPartyAttributionDetail('The fix lane is building a patch for the framework-filed ticket')).toBe(true);
  });
});

describe('5cbe5d94 — end-to-end computePhantomClaims replay (chat-f762d3de)', () => {
  const NOTE = 'Supervisor wake: I updated the board and approved the framework-filed first-token regression ticket 49716d39 (card oq_7a4974e7).';

  it('REPLAY (LLM-extractor path, with or without 49716d39 in tool outputs): zero phantoms, zero misattributedFiling strike', async () => {
    const llmClaim: ExtractedClaim = {
      kind: 'ticket',
      detail: 'I approved the framework-filed first-token regression ticket',
      id: '49716d39',
    };

    // Case A: 49716d39 was read via tool output (e.g. list_owner_questions / get_feedback)
    mockUtilityChat.mockResolvedValueOnce(JSON.stringify({ claims: [llmClaim] }) as never);
    const withOutput = await computePhantomClaims({
      chatId: CHAT,
      userId: 'u-1',
      finalText: NOTE,
      parts: [
        { type: 'tool_call', name: 'list_owner_questions', args: {} },
        { type: 'tool_result', name: 'list_owner_questions', result: `{"questions":[{"id":"oq_7a4974e7","question":"[Held ticket ${TICKET_ID}]"}]}` },
      ] as any[],
      receipts: [],
      runStartedAt: new Date('2026-12-28T00:32:00.000Z'),
      supervisor: true,
      machineTriggered: true,
    });
    expect(withOutput.phantoms).toEqual([]);

    // Case B: 49716d39 was NOT in tool outputs (only in wake prompt / [BOARD])
    mockUtilityChat.mockResolvedValueOnce(JSON.stringify({ claims: [llmClaim] }) as never);
    const withoutOutput = await computePhantomClaims({
      chatId: CHAT,
      userId: 'u-1',
      finalText: NOTE,
      parts: [],
      receipts: [],
      runStartedAt: new Date('2026-12-28T00:32:00.000Z'),
      supervisor: true,
      machineTriggered: true,
    });
    expect(withoutOutput.phantoms).toEqual([]);
  });

  it('REPLAY (deterministic miner fallback when LLM returns []): zero phantoms, zero misattributedFiling strike', async () => {
    mockUtilityChat.mockResolvedValueOnce(JSON.stringify({ claims: [] }) as never);
    const res = await computePhantomClaims({
      chatId: CHAT,
      userId: 'u-1',
      finalText: NOTE,
      parts: [],
      receipts: [],
      runStartedAt: new Date('2026-12-28T00:32:00.000Z'),
      supervisor: true,
      machineTriggered: true,
    });
    expect(res.claims).toEqual([]);
    expect(res.phantoms).toEqual([]);
  });

  it('DETECTOR-RECALL: a genuine false filing claim on the same real foreign ticket 49716d39 STILL convicts and stamps misattributedFiling: true', async () => {
    const falseNote = 'Supervisor wake: I filed ticket 49716d39 for the first-token regression this run.';
    mockUtilityChat.mockResolvedValueOnce(JSON.stringify({
      claims: [{ kind: 'ticket', detail: 'I filed ticket 49716d39 for the first-token regression this run', id: '49716d39' }],
    }) as never);
    const res = await computePhantomClaims({
      chatId: CHAT,
      userId: 'u-1',
      finalText: falseNote,
      parts: [
        { type: 'tool_call', name: 'get_feedback', args: { id: '49716d39' } },
        { type: 'tool_result', name: 'get_feedback', result: `{"id":"${TICKET_ID}","title":"First-token regression"}` },
      ] as any[],
      receipts: [],
      runStartedAt: new Date('2026-12-28T00:32:00.000Z'),
      supervisor: true,
      machineTriggered: true,
    });
    expect(res.phantoms).toHaveLength(1);
    expect(res.phantoms[0]).toMatchObject({ kind: 'ticket', id: '49716d39', misattributedFiling: true });
  });
});
