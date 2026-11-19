/**
 * Replay pin for ticket 0ed068c7 — "3× tool-failure streak: update_feedback on
 * 'Fleet Supervisor · sweep' — framework or model?"
 *
 * THE INCIDENT (2026-11-14T21:25-21:27Z, run chat-825a55d7-5ff7-4651-89c5-
 * 18aa1e077a55): the Fleet Supervisor sweep lane (chat ae22e500) called
 * update_feedback (triage_ticket) three times and was refused all three with
 * reason 'evidence_required'; the failure-streak breaker filed this mishap at
 * 21:28:03Z. The three failures, newest first (verbatim from the ticket):
 *   1. ticket c85bd5bc (annotate, no status change): "This machine-triggered
 *      run may NOT mutate feedback ticket c85bd5bc: the ticket is not
 *      dispatched to this session (its context.dispatchedTo names another
 *      session), was not filed by this session (context.filedBy), and no
 *      verifiable evidence was supplied…" — the machine-MUTATION gate's
 *      dispatched_elsewhere branch (platform-tools.ts:7363): c85bd5bc is
 *      live-dispatched to lane 8b81a242, the sweep is neither dispatch-bound
 *      nor filer-bound, and no evidence was supplied.
 *   2+3. ticket 6706dd61 (status=done, ×2 identical): "No evidence supplied.
 *      Machine-triggered runs may only close a ticket to done with verifiable
 *      evidence: re-call triage_ticket with evidence: { replayTestPath?: …"
 *      — the closure-evidence done-close bar (closure-evidence.ts:396): the
 *      sweep put its justification in adminNote PROSE and omitted the
 *      structured evidence field entirely.
 *
 * VERDICT (the ticket's mandated investigation): MODEL BEHAVIOR — not a
 * framework defect. (a) The gate code at both refusal paths is unchanged and
 * already PINNED as correct by the landed 9cd8176f family pins (e578ead #28 +
 * 11ecbeb #29) and the machine-mutation-gate pins (03b13d6e, 0aecbe92,
 * d50a6300); (b) the sweep prompt (buildFleetSweepPrompt,
 * supervisor.service.ts:282) never instructs mutating foreign feedback
 * tickets — step 4 says close landed items with todo_update and READ
 * feedback-ticket status only; (c) the refusal messages name the exact remedy,
 * so the identical retry (not the refusal) was the defect. The sweep's
 * underlying substance was right (oq_0d3d2d55 IS dismissed by the owner) but
 * its procedure wasn't: the close belonged to 6706dd61's dispatched lane
 * (5e26d5a8) or required the structured evidence bar.
 *
 * THIS FILE'S SCOPE: the closure-evidence bar that tripped 2 of the 3
 * failures (the two 6706dd61 done-close refusals), replayed through the REAL
 * gate. The third failure (c85bd5bc's unbound-mutation refusal) is the
 * platform-tools dispatched_elsewhere shape, already pinned by the landed
 * mutation-gate suites named above — this file does not re-pin it.
 *
 * Mock discipline mirrors closure-evidence.tool-failure-streak.9cd8176f.test.ts:
 * prisma + logger mocked ABOVE the imports. NO NETWORK — a throwing fetchImpl
 * is injected into every call, so if the local replay-test resolution ever
 * misses (a rename, a different cwd) the gate's origin/main fallback fails
 * loudly in this suite instead of making a real token-bearing GitHub request.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockPrisma: any = {
  userFeatureRequest: { findUnique: jest.fn(), findMany: jest.fn() },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));

import { verifyMachineCloseEvidence } from './closure-evidence';

// The mishap this file pins — the gate itself verifies the citation.
const TICKET_ID = '0ed068c7-a9eb-4502-83f6-9d228aa830f1';
const PREFIX = '0ed068c7';
// This file, resolved the way the gate resolves paths from a backend cwd.
const SELF_REPLAY_PATH = 'backend/src/modules/crossmodel/feedback/closure-evidence.tool-failure-streak.0ed068c7.test.ts';

/**
 * No-network guard (same discipline as the 9cd8176f pin): the origin/main
 * fallback must never be reached from this suite — the replay test is expected
 * to resolve LOCALLY.
 */
const NO_NETWORK = jest.fn(async () => {
  throw new Error(
    'closure-evidence 0ed068c7 replay test: the origin/main fallback must never be reached — the replay test is expected to resolve LOCALLY',
  );
}) as unknown as typeof fetch;

beforeEach(() => {
  jest.clearAllMocks();
  // The ticket row the gate loads: type mishap (the incident's class).
  mockPrisma.userFeatureRequest.findUnique.mockResolvedValue({
    id: TICKET_ID,
    type: 'mishap',
    title: '3× tool-failure streak: update_feedback on "Fleet Supervisor · sweep" — framework or model?',
    userId: '10ce6289-5fc7-46ed-a8d7-d51c2129b015',
  });
});

it('REPLAY: the incident shape — a mishap-class machine close with NO evidence object is refused deterministically (evidence_required), never applied', async () => {
  // The two 6706dd61 failures carried ONLY an adminNote — no evidence field.
  const verdict = await verifyMachineCloseEvidence({
    ticketId: TICKET_ID,
    evidence: undefined,
    forClose: true,
    fetchImpl: NO_NETWORK,
  });

  expect(verdict.ok).toBe(false);
  if (!verdict.ok) {
    expect(verdict.reason).toBe('evidence_required');
    // The refusal carries the contract sentence that tells the caller EXACTLY
    // what to supply — the message the incident's two failures quoted.
    expect(verdict.message).toContain('No evidence supplied.');
    expect(verdict.message).toContain(`replayTestPath?: "<repo-relative test file that exists and contains the ticket id prefix '${PREFIX}'>"`);
    // Mishap policy is named in the contract even on the no-evidence refusal.
    expect(verdict.message).toContain('MISHAP');
  }
  // The close was NOT applied — no state was touched (the gate is pure).
  expect(verdict).not.toHaveProperty('auditNote');
});

it('REPLAY: the exact trap the sweep fell into — supporting evidence in prose/adminNote shape is not the structured field; commitSha alone still refuses a mishap close (replay_required_for_mishap)', async () => {
  const verdict = await verifyMachineCloseEvidence({
    ticketId: TICKET_ID,
    // What the sweep had: a commit/PR-shaped citation but NO replayTestPath.
    // Supporting evidence alone never satisfies a mishap close (the :399 rule).
    evidence: {
      commitSha: '11ecbeb0f4a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0',
    },
    forClose: true,
    fetchImpl: NO_NETWORK,
  });

  expect(verdict.ok).toBe(false);
  if (!verdict.ok) {
    expect(verdict.reason).toBe('replay_required_for_mishap');
    expect(verdict.message).toContain('Mishap-class ticket closed without a replay test');
  }
});

it('REPLAY: the same mishap close WITH the replay test succeeds — the guard does not over-refuse (the self-heal path this ticket closes through)', async () => {
  const verdict = await verifyMachineCloseEvidence({
    ticketId: TICKET_ID,
    // replayTestPath alone satisfies the bar (deterministically verified:
    // the file must exist under a repo root AND cite the ticket prefix —
    // THIS file does both).
    evidence: {
      replayTestPath: SELF_REPLAY_PATH,
    },
    forClose: true,
    fetchImpl: NO_NETWORK,
  });

  expect(verdict.ok).toBe(true);
  if (verdict.ok) {
    expect(verdict.verified).toContain('replayTestPath');
    expect(verdict.auditNote).toContain('replay test');
  }
});
