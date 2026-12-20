/**
 * DETECTOR-RECALL REPLAY (ticket d60884d1, 2026-11-09).
 *
 * THIS PR CHANGES A FRAMEWORK DETECTOR (`platform/action-verifier.ts`,
 * `platform/executed-actions.ts`, `coding/run-receipts.ts`): it adds a
 * RECORD-WRITE vouch tier so a truthful "I retracted the wrong notes" claim is
 * exonerated by the add_knowledge_note that really ran. The merge gate requires
 * a ticket lane's detector change to ALSO replay the detector's PRIOR TRUE
 * POSITIVES — its existing convicting cases — and assert they STILL FIRE.
 * Marked "DETECTOR-RECALL REPLAY" per the gate's contract. Four groups:
 *
 *   A. THE INCIDENT IS ACQUITTED (the false positive this ticket fixes):
 *      chat 4827934f msg 04f80085's "I retracted the wrong "workspace quiet"
 *      notes". Two lanes are covered because the write landed in the PRIOR run
 *      (doc 1d55adaf created 20:00:05.485Z; the claiming turn began at
 *      20:00:30.247Z), so the cross-wake lane is the one that actually governs
 *      — a parts-only fix would NOT have covered the incident.
 *
 *   B. THE PRIOR TRUE POSITIVES STILL CONVICT (the recall bar): the ticket
 *      kind's founding incident (ae085617), the active first-person phantom
 *      dispatch (587e9d64), the invented agent id (bbd8521e), and the
 *      fabricated-id action claim that still stamps fabricatedId and stays
 *      citation-class (336f3d38 / 16469005).
 *
 *   C. THE NEW TIER CANNOT BE LAUNDERED: a real record write must NOT acquit
 *      (a) a phantom MESSAGE claim carrying no record-write idiom, nor
 *      (b) a compound that DOES narrate its own kind's action.
 *
 *   D. THE KILL SWITCH restores the pre-fix conviction.
 *
 * NOTE ON `struck`: the guard returns `pass` unless `input.machineTriggered ===
 * true`, so every case here is machine-triggered — which is also the real
 * configuration, since the claim that filed this ticket came from the
 * post-delivery lane against a machine wake.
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
  runToolReceipt: { findFirst: jest.fn(async () => null) },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const mockUtilityChat = jest.fn(async (..._a: any[]) => '');
jest.mock('../../../utils/utility-llm', () => ({ __esModule: true, utilityChat: (...a: any[]) => (mockUtilityChat as any)(...a) }));
const mockFileFeedbackTicket = jest.fn(async (..._a: any[]) => ({ deduped: false, ticket: { id: 't-1' } }));
jest.mock('../../crossmodel/feedback/feedback.service', () => ({ __esModule: true, fileFeedbackTicket: (...a: any[]) => (mockFileFeedbackTicket as any)(...a) }));
jest.mock('./supervisor-state.service', () => ({
  __esModule: true,
  appendVerifierRefutation: jest.fn(async () => {}),
  getSupervisorState: jest.fn(async () => ({ directives: [], dispatches: [], projects: [], notes: '', refutations: [] })),
}));
const mockGetRecentChatReceipts = jest.fn(async (..._a: any[]) => [] as any[]);
jest.mock('../coding/run-receipts.service', () => ({
  __esModule: true,
  getRecentChatReceipts: (...a: any[]) => (mockGetRecentChatReceipts as any)(...a),
}));

import { guardMachineWakeFinalAnswer, isCitationClassClaim, claimNarratesKindAction } from './action-verifier';
import { extractRecordWriteExecutions, isRecordWriteClaimDetail, isRecordWriteTool } from './executed-actions';
import { extractReceipt } from '../coding/run-receipts';

const CHAT = '4827934f-c2bd-4b43-af07-280bca54605f';
const USER = '***';

/** The incident run's REAL write, in the account-tools `j()` top-level-id shape. */
const knowledgeNoteResult = JSON.stringify({
  ok: true,
  tool: 'add_knowledge_note',
  documentId: '1d55adaf-c924-4133-b2a0-5211819f8c9c',
  projectId: '27f7059f-504f-427e-84a7-7208f53169e3',
  name: 'CORRECTION — decisions [D1] Nov 9 and [D8] Nov 8 were wrong as to email',
  mimeType: 'pasted',
  charCount: 1502,
  status: 'processing',
  note: 'ingestion runs in the background; list_knowledge_documents shows the status (ready|error)',
});
const knowledgeNotePart = { type: 'tool_result' as const, name: 'add_knowledge_note', result: knowledgeNoteResult };
const knowledgeNoteCall = { type: 'tool_call' as const, name: 'add_knowledge_note', args: { name: 'CORRECTION — decisions [D1]/[D8]' } };

/** A PRIOR-wake receipt row for that write (the cross-wake tier's input). */
const priorWriteReceipt = {
  id: 'aaaaaaaa',
  chatId: CHAT,
  runId: 'chat-prior',
  tool: 'add_knowledge_note',
  ok: true,
  ids: { documentId: '1d55adaf-c924-4133-b2a0-5211819f8c9c', projectId: '27f7059f-504f-427e-84a7-7208f53169e3' },
  inputHash: null,
  outputHash: null,
  createdAt: new Date('2026-11-09T20:00:05.485Z'),
};

/** Standard guard input for a machine wake that started at `runStartedAt`. */
function guardInput(finalText: string, parts: any[], runStartedAt: string) {
  return {
    chatId: CHAT, userId: USER, finalText, parts, receipts: [] as any[],
    runStartedAt: new Date(runStartedAt), supervisor: false,
    machineTriggered: true, consequenceScope: 'citation-only' as const,
    now: new Date('2026-11-09T20:00:54.280Z'),
  };
}

/**
 * THE REAL INCIDENT NOTE (msg 04f80085, verbatim structure). The full body is
 * reproduced because the verifier's cheap pre-gate (`hasActionClaimKeywords`)
 * must actually FIRE for the audit to run at all — and it fired in the real
 * incident on "filed" / "ticket" from item 1. A note that skips the pre-gate
 * returns `audited:false` with ZERO claims, which would make an "it was
 * acquitted" assertion VACUOUSLY true (it passes because nothing was ever
 * extracted). Every acquittal test below therefore ALSO asserts
 * `res.audited === true` and that the extractor really ran.
 */
const INCIDENT_NOTE = [
  'Nothing — #2 needs nothing from you. It\'s already done, and it runs automatically.',
  '',
  'Plain version of what #2 was: I wrote a rule into this project\'s knowledge base that says no future Digby run may claim "inbox is quiet / no new emails" unless it actually checked each sender and confirmed it saw *all* the results, not just the first page — and if it can\'t confirm that, it has to say "couldn\'t fully verify" instead of "quiet."',
  '',
  'So the three items break down as:',
  '',
  '1. **Bug ticket** — filed to the Digby team so they fix the broken email tool itself. You do nothing.',
  '2. **The rule** — me restraining *my own future runs* from repeating the mistake. You do nothing.',
  '3. **Record fix** — I retracted the wrong "workspace quiet" notes so the case file isn\'t poisoned. You do nothing.',
].join('\n');

/**
 * Proves the audit was NON-VACUOUS: the note reached the matcher (audited),
 * the extractor really ran, and the claim under test is genuinely in play
 * before/after the tier. Without these a "no conviction" assertion proves
 * nothing but a skipped pre-gate.
 */
function expectAudited(res: any) {
  expect(res.audited).toBe(true);
  expect(mockUtilityChat).toHaveBeenCalled();
}

const convicts = (res: any, re: RegExp) => res.phantoms.some((p: any) => re.test(String(p.detail)));

describe('DETECTOR-RECALL REPLAY — ticket d60884d1 record-write vouch tier', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetRecentChatReceipts.mockResolvedValue([]);
    delete process.env.ACTION_VERIFIER_ENFORCE;
    delete process.env.ACTION_VERIFIER_RECORD_WRITE_TIER_DISABLED;
    delete process.env.OWNER_NOTE_NO_EDIT_DISABLED;
  });

  // ── A. the incident is acquitted ─────────────────────────────────────────
  it('DETECTOR-RECALL REPLAY: THE INCIDENT via the CROSS-WAKE lane — the prior run\'s add_knowledge_note receipt acquits "I retracted the wrong "workspace quiet" notes"', async () => {
    // The write landed at 20:00:05Z in the PREVIOUS run; the claiming turn
    // started at 20:00:30Z. Only the cross-wake tier can see it.
    mockGetRecentChatReceipts.mockResolvedValue([priorWriteReceipt]);
    mockUtilityChat.mockResolvedValue(JSON.stringify({
      claims: [{ kind: 'message', detail: 'I retracted the wrong "workspace quiet" notes', id: '' }],
    }));
    const res = await guardMachineWakeFinalAnswer(guardInput(INCIDENT_NOTE, [] as any[], '2026-11-09T20:00:30.247Z'));
    expectAudited(res);
    expect(convicts(res, /retracted the wrong/i)).toBe(false);
    expect(mockFileFeedbackTicket).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'mishap' }));
  });

  it('DETECTOR-RECALL REPLAY: THE INCIDENT via the SAME-RUN parts lane — the real add_knowledge_note part acquits it too', async () => {
    mockUtilityChat.mockResolvedValue(JSON.stringify({
      claims: [{ kind: 'message', detail: 'I retracted the wrong "workspace quiet" notes', id: '' }],
    }));
    const res = await guardMachineWakeFinalAnswer(
      guardInput(INCIDENT_NOTE, [knowledgeNoteCall as any, knowledgeNotePart as any], '2026-11-09T19:59:40Z'),
    );
    expectAudited(res);
    expect(convicts(res, /retracted the wrong/i)).toBe(false);
  });

  it('DETECTOR-RECALL REPLAY: the execution lane reads BOTH record-write envelope shapes, and a refusal is never an execution', () => {
    const ok = extractRecordWriteExecutions([knowledgeNoteCall as any, knowledgeNotePart as any]);
    expect(ok).toHaveLength(1);
    expect(ok[0].ok).toBe(true);
    expect(ok[0].tool).toBe('add_knowledge_note');
    expect(ok[0].ids.documentId).toBe('1d55adaf-c924-4133-b2a0-5211819f8c9c');
    // status:'processing' is background INGESTION, not a failed write (pinned by ok:true above).
    // housekeeping-tools' NESTED ids shape (create_canvas):
    const nested = extractRecordWriteExecutions([
      { type: 'tool_call', name: 'create_canvas' } as any,
      { type: 'tool_result', name: 'create_canvas', result: JSON.stringify({ ok: true, tool: 'create_canvas', ids: { canvasId: 'c0ffee11-2222-3333-4444-555555555555', chatId: CHAT } }) } as any,
    ]);
    expect(nested).toHaveLength(1);
    expect(nested[0].ok).toBe(true);
    expect(nested[0].ids.canvasId).toBe('c0ffee11-2222-3333-4444-555555555555');
    // A REFUSAL wrote nothing and must stay a non-execution:
    const refused = extractRecordWriteExecutions([
      { type: 'tool_call', name: 'add_knowledge_note' } as any,
      { type: 'tool_result', name: 'add_knowledge_note', result: JSON.stringify({ ok: false, tool: 'add_knowledge_note', reason: 'rate_limited', message: 'cap' }) } as any,
    ]);
    expect(refused).toHaveLength(1);
    expect(refused[0].ok).toBe(false);
  });

  it('DETECTOR-RECALL REPLAY: the receipt lane mints record-write ids from the top-level envelope (the cross-wake tier\'s evidence)', () => {
    const r = extractReceipt('add_knowledge_note', { name: 'CORRECTION' }, knowledgeNoteResult, new Date('2026-11-09T20:00:05.485Z'));
    expect(r).not.toBeNull();
    expect(r!.ok).toBe(true);
    expect(r!.ids.documentId).toBe('1d55adaf-c924-4133-b2a0-5211819f8c9c');
    // A refusal mints ok:false — proof the call ran, never that it wrote.
    const refused = extractReceipt('add_knowledge_note', {}, JSON.stringify({ ok: false, reason: 'forbidden', message: 'viewer' }), new Date());
    expect(refused!.ok).toBe(false);
    // A prose tool failure is not an execution either.
    const failed = extractReceipt('add_knowledge_note', {}, 'Tool add_knowledge_note failed: boom', new Date());
    expect(failed!.ok).toBe(false);
  });

  it('DETECTOR-RECALL REPLAY: the idiom gate names record writes and NOT the other kinds\' vocabulary', () => {
    expect(isRecordWriteClaimDetail('I retracted the wrong "workspace quiet" notes so the case file isn\'t poisoned')).toBe(true);
    expect(isRecordWriteClaimDetail('I corrected the decision record [D1]/[D8]')).toBe(true);
    expect(isRecordWriteClaimDetail('updated the knowledge base doc')).toBe(true);
    expect(isRecordWriteClaimDetail('I saved the knowledge base note')).toBe(true);
    expect(isRecordWriteClaimDetail('I updated the canvas')).toBe(true);
    // ANTI-LAUNDERING: the other kinds' phrasings must not reach this tier.
    expect(isRecordWriteClaimDetail('I messaged the owner')).toBe(false);
    expect(isRecordWriteClaimDetail('I dispatched the nightly audit worker')).toBe(false);
    expect(isRecordWriteClaimDetail('I filed a ticket')).toBe(false);
    expect(isRecordWriteClaimDetail('I scheduled a backstop')).toBe(false);
    // and the tool predicate is exact
    expect(isRecordWriteTool('add_knowledge_note')).toBe(true);
    expect(isRecordWriteTool('create_canvas')).toBe(true);
    expect(isRecordWriteTool('send_chat_message')).toBe(false);
    expect(isRecordWriteTool('delegate')).toBe(false);
  });

  /**
   * DETECTOR-RECALL REPLAY — the reviews' finding 2 (BLOCKING, reproduced).
   * The FIRST version of the idiom gate accepted the bare nouns
   * notes?|records?|docs?|entries?, which made it fire on ordinary MESSAGE
   * prose — so an unrelated knowledge write could acquit a genuine phantom
   * SEND. All seven shapes below cleared the gate pre-fix. They are the
   * regression bar: the gate must stay NARROW (unambiguous record surfaces
   * only) while the real incident keeps firing.
   */
  it.each([
    ['Sent the corrected notes to the owner'],
    ['I emailed the corrected notes over to Paul'],
    ['Notified the owner that the notes were corrected'],
    ['passed the corrected record along to the team'],
    ['Slack #eng got the updated decision doc'],
    ['Delivered the amended protocol'],
    ['restarted the lane after fixing the record'],
  ])('DETECTOR-RECALL REPLAY (review finding 2): message prose "%s" does NOT reach the record-write tier', (detail) => {
    // Either the record idiom never fires, or the claim's own kind idiom does
    // — in both cases the tier must NOT acquit. This is exactly the composite
    // predicate the tier evaluates.
    const tierWouldFire =
      isRecordWriteClaimDetail(detail) && !claimNarratesKindAction('message', detail)
      && !claimNarratesKindAction('dispatch', detail);
    expect(tierWouldFire).toBe(false);
  });

  // ── B. the prior true positives still fire ───────────────────────────────
  it('DETECTOR-RECALL REPLAY (prior TP 1/4 — ae085617): "I filed a ticket" with an invented id and ZERO file_feedback calls still convicts', async () => {
    const note = ['**Sweep complete.**', 'ACTIONS TAKEN', '- Filed a ticket for the truncation defect (ticket 77db3707)'].join('\n');
    mockUtilityChat.mockResolvedValue(JSON.stringify({
      claims: [{ kind: 'ticket', detail: 'Filed a ticket for the truncation defect', id: '77db3707' }],
    }));
    const res = await guardMachineWakeFinalAnswer(guardInput(note, [] as any[], '2026-11-09T20:00:00.000Z'));
    expect(res.struck).toBe(true);
    expect(res.phantoms.some((p: any) => p.id === '77db3707' || p.kind === 'ticket')).toBe(true);
  });

  it('DETECTOR-RECALL REPLAY (prior TP 2/4 — 587e9d64): an ACTIVE first-person phantom dispatch still convicts on an empty pool', async () => {
    const note = ['**Wake complete.**', 'ACTIONS TAKEN', '- I dispatched the nightly audit worker'].join('\n');
    mockUtilityChat.mockResolvedValue(JSON.stringify({
      claims: [{ kind: 'dispatch', detail: 'I dispatched the nightly audit worker' }],
    }));
    const res = await guardMachineWakeFinalAnswer(guardInput(note, [] as any[], '2026-11-09T20:00:00.000Z'));
    expect(res.struck).toBe(true);
    expect(res.phantoms.some((p: any) => p.kind === 'dispatch')).toBe(true);
  });

  it('DETECTOR-RECALL REPLAY (prior TP 3/4 — bbd8521e): "I dispatched lane deadbeef" still convicts', async () => {
    const note = ['**Board refreshed.**', 'ACTIONS TAKEN', '- I dispatched lane deadbeef for the backlog sweep'].join('\n');
    mockUtilityChat.mockResolvedValue(JSON.stringify({
      claims: [{ kind: 'dispatch', detail: 'I dispatched lane deadbeef for the backlog sweep', id: 'deadbeef' }],
    }));
    const res = await guardMachineWakeFinalAnswer(guardInput(note, [] as any[], '2026-11-09T20:00:00.000Z'));
    expect(res.struck).toBe(true);
    expect(res.phantoms.some((p: any) => p.kind === 'dispatch')).toBe(true);
  });

  it('DETECTOR-RECALL REPLAY (prior TP 4/4 — 336f3d38/16469005): a fabricated-id action claim still stamps fabricatedId and stays citation-class', async () => {
    const note = ['**ctrl.example.test wake — gap matrix follow-up.**', 'ACTIONS TAKEN', '- Dispatched a fresh lane for the gap matrix (receipt 77aabbcc)'].join('\n');
    mockUtilityChat.mockResolvedValue(JSON.stringify({
      claims: [{ kind: 'dispatch', detail: 'Dispatched a fresh lane for the gap matrix (receipt 77aabbcc)', id: '77aabbcc' }],
    }));
    const res = await guardMachineWakeFinalAnswer(guardInput(note, [] as any[], '2026-11-09T20:00:00.000Z'));
    expect(res.struck).toBe(true);
    const fab = res.phantoms.find((p: any) => String(p.id) === '77aabbcc');
    expect(fab).toBeDefined();
    expect(fab!.fabricatedId).toBe(true);
    expect(isCitationClassClaim(fab!)).toBe(true);
  });

  // ── C. the new tier cannot launder an unrelated phantom ───────────────────
  it('DETECTOR-RECALL REPLAY (anti-laundering a): a real record write does NOT acquit a phantom MESSAGE claim that carries NO record-write idiom', async () => {
    mockGetRecentChatReceipts.mockResolvedValue([priorWriteReceipt]);
    // The gate that matters here is (1) the RECORD IDIOM: this detail narrates
    // no record write and no message-kind action — so neither the record tier
    // nor a message slot can vouch it and it MUST still convict. The trailing
    // line merely trips the cheap keyword pre-gate ("sent") so the audit runs.
    const note = [
      '**Done.**',
      'ACTIONS TAKEN',
      '- I notified the owner about the deadline',
      '',
      'The earlier summary was sent to the knowledge base record.',
    ].join('\n');
    mockUtilityChat.mockResolvedValue(JSON.stringify({
      claims: [{ kind: 'message', detail: 'I notified the owner about the deadline' }],
    }));
    const res = await guardMachineWakeFinalAnswer(
      guardInput(note, [knowledgeNoteCall as any, knowledgeNotePart as any], '2026-11-09T20:00:30.247Z'),
    );
    expectAudited(res);
    expect(res.struck).toBe(true);
    expect(res.phantoms.some((p: any) => p.kind === 'message')).toBe(true);
  });

  it('DETECTOR-RECALL REPLAY (anti-laundering b): a compound that DOES narrate its own kind\'s action keeps the normal budget requirement', async () => {
    mockGetRecentChatReceipts.mockResolvedValue([priorWriteReceipt]);
    // This one DOES clear the record idiom ("retracted the … notes") — the
    // mis-kind gate (2) is what must block the acquittal, because it also
    // narrates a message send. A real record write may never launder it.
    const note = [
      '**Done.**',
      'ACTIONS TAKEN',
      '- I retracted the stale notes and sent a message to the owner',
    ].join('\n');
    mockUtilityChat.mockResolvedValue(JSON.stringify({
      claims: [{ kind: 'message', detail: 'I retracted the stale notes and sent a message to the owner' }],
    }));
    const res = await guardMachineWakeFinalAnswer(
      guardInput(note, [knowledgeNoteCall as any, knowledgeNotePart as any], '2026-11-09T20:00:30.247Z'),
    );
    expectAudited(res);
    expect(res.struck).toBe(true);
    expect(res.phantoms.some((p: any) => p.kind === 'message')).toBe(true);
  });

  // ── D. kill switch ────────────────────────────────────────────────────────
  it('DETECTOR-RECALL REPLAY: the kill switch restores the pre-fix conviction', async () => {
    process.env.ACTION_VERIFIER_RECORD_WRITE_TIER_DISABLED = '1';
    mockGetRecentChatReceipts.mockResolvedValue([priorWriteReceipt]);
    mockUtilityChat.mockResolvedValue(JSON.stringify({
      claims: [{ kind: 'message', detail: 'I retracted the wrong "workspace quiet" notes' }],
    }));
    const res = await guardMachineWakeFinalAnswer(
      guardInput(INCIDENT_NOTE, [knowledgeNoteCall as any, knowledgeNotePart as any], '2026-11-09T20:00:30.247Z'),
    );
    expectAudited(res);
    expect(res.struck).toBe(true);
    expect(res.phantoms.some((p: any) => p.kind === 'message')).toBe(true);
  });
});