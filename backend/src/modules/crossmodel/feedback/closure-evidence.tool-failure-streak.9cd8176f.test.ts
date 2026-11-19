/**
 * Replay pin for ticket 9cd8176f — "3× tool-failure streak: update_feedback on
 * 'family log-signal: 5 tickets (lead aa786…' — framework or model?"
 *
 * THE INCIDENT (2026-11-13T18:30:59Z, run fa463bb0): a machine-triggered lane
 * called triage_ticket with status=done and ONLY an adminNote on three log-signal
 * tickets (aa78609f, b568e1df, 81078e54) — no evidence object. The gate refused
 * all three with reason 'evidence_required', the failure-streak breaker filed
 * this mishap, and the same lane retried 11 minutes later WITH evidence and
 * closed all three cleanly (commit 28508cf8, PR #4).
 *
 * VERDICT UNDER TEST — the refusal is DETERMINISTIC FRAMEWORK behavior, not a
 * guard defect. The bar, stated exactly (two distinct refusals):
 *   - closure-evidence.ts:396 → 'evidence_required' when NO evidence field at
 *     all was supplied. This is the incident's shape: the three failing calls
 *     carried only an adminNote.
 *   - closure-evidence.ts:399 → 'replay_required_for_mishap' when SOME evidence
 *     was supplied on a mishap-class close but no replayTestPath (supporting
 *     commitSha/prUrl alone never satisfy a mishap close).
 * The same close with full evidence succeeds. These tests replay ALL of it
 * through the REAL gate: (1) the incident's exact shape → 'evidence_required',
 * (2) a mishap close with supporting-but-no-replay evidence → the :399
 * refusal, (3) an all-blank evidence object → 'evidence_required', and
 * (4) the full-evidence close pointing at THIS file (which cites the ticket
 * prefix) → ok:true.
 * Mock discipline mirrors closure-evidence.012d3aa2.test.ts: prisma + logger
 * mocked ABOVE the imports. NO NETWORK — and not merely by circumstance: a
 * throwing fetchImpl is injected into every call, so if the local replay-test
 * resolution ever misses (a rename, a different cwd) the gate's origin/main
 * fallback fails loudly in this suite instead of making a real token-bearing
 * GitHub request (review finding F1).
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
const TICKET_ID = '9cd8176f-b8f7-4cbf-9c32-1d08526624bb';
const PREFIX = '9cd8176f';
// This file, resolved the way the gate resolves paths from a backend cwd.
const SELF_REPLAY_PATH = 'backend/src/modules/crossmodel/feedback/closure-evidence.tool-failure-streak.9cd8176f.test.ts';

/**
 * F1 (independent review): pin "no network" rather than relying on the local
 * replay-test resolution happening to succeed. Every call below injects this,
 * so the gate's origin/main fallback (closure-evidence.ts:422) can never make a
 * real token-bearing GitHub request from this suite — a file rename or a
 * different cwd now fails LOUDLY here instead of silently going out to the
 * network.
 */
const NO_NETWORK = jest.fn(async () => {
  throw new Error(
    'closure-evidence 9cd8176f replay test: the origin/main fallback must never be reached — the replay test is expected to resolve LOCALLY',
  );
}) as unknown as typeof fetch;

beforeEach(() => {
  jest.clearAllMocks();
  // The ticket row the gate loads: type mishap (the incident's class).
  mockPrisma.userFeatureRequest.findUnique.mockResolvedValue({
    id: TICKET_ID,
    type: 'mishap',
    title: '3× tool-failure streak: update_feedback on "family log-signal: 5 tickets (lead aa786" — framework or model?',
    userId: '10ce6289-5fc7-46ed-a8d7-d51c2129b015',
  });
});

it('REPLAY: the incident shape — a mishap-class machine close with NO evidence object is refused deterministically (evidence_required), never applied', async () => {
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
    // what to supply — the message the incident's three failures quoted.
    expect(verdict.message).toContain('No evidence supplied.');
    expect(verdict.message).toContain(`replayTestPath?: "<repo-relative test file that exists and contains the ticket id prefix '${PREFIX}'>"`);
    // Mishap policy is named in the contract even on the no-evidence refusal.
    expect(verdict.message).toContain('MISHAP');
  }
  // The close was NOT applied — no state was touched (the gate is pure).
  expect(verdict).not.toHaveProperty('auditNote');
});

it('REPLAY: the same mishap close WITH valid evidence succeeds — the guard does not over-refuse (the self-heal path the incident lane eventually took)', async () => {
  const verdict = await verifyMachineCloseEvidence({
    ticketId: TICKET_ID,
    // The evidence shape the retry used: a replay test that exists and cites
    // the ticket prefix (THIS file), plus the supporting commit/PR/repo.
    evidence: {
      replayTestPath: SELF_REPLAY_PATH,
      commitSha: '28508cf823b60f50c2ceb6ec713f7d3c3431b7d3',
      prUrl: 'https://github.com/example-org/digby-selfhost-lab/pull/4',
      repo: 'example-org/digby-selfhost-lab',
    },
    forClose: true,
    fetchImpl: NO_NETWORK,
  });

  expect(verdict.ok).toBe(true);
  if (verdict.ok) {
    expect(verdict.verified).toContain('replayTestPath');
    expect(verdict.verified).toContain('commitSha');
    expect(verdict.auditNote).toContain('replay test');
    expect(verdict.auditNote).toContain('28508cf');
  }
});

it('REPLAY: a mishap close with SUPPORTING evidence but no replayTestPath is refused (replay_required_for_mishap, closure-evidence.ts:399) — supporting evidence never satisfies a mishap close', async () => {
  const verdict = await verifyMachineCloseEvidence({
    ticketId: TICKET_ID,
    // A commitSha alone would satisfy a non-mishap close; on a mishap-class
    // ticket it must NOT (the mishap policy is CLOSE-time and replay-only).
    evidence: { commitSha: '28508cf823b60f50c2ceb6ec713f7d3c3431b7d3' },
    forClose: true,
    fetchImpl: NO_NETWORK,
  });

  expect(verdict.ok).toBe(false);
  if (!verdict.ok) {
    expect(verdict.reason).toBe('replay_required_for_mishap');
    expect(verdict.message).toContain('Mishap-class ticket closed without a replay test.');
  }
  // Same ticket, same evidence, a NON-close mutation: the mishap policy is
  // close-time only, so the artifact bar alone applies and the commit carries it.
  const notAClose = await verifyMachineCloseEvidence({
    ticketId: TICKET_ID,
    evidence: { commitSha: '28508cf823b60f50c2ceb6ec713f7d3c3431b7d3' },
    forClose: false,
    fetchImpl: NO_NETWORK,
  });
  expect(notAClose.ok).toBe(true);
});

it('REPLAY: an empty evidence OBJECT (all fields blank) is refused identically — the guard keys on supplied fields, not object presence', async () => {
  const verdict = await verifyMachineCloseEvidence({
    ticketId: TICKET_ID,
    evidence: { commitSha: '', prUrl: '', deployRunId: '', replayTestPath: '' },
    forClose: true,
    fetchImpl: NO_NETWORK,
  });

  expect(verdict.ok).toBe(false);
  if (!verdict.ok) expect(verdict.reason).toBe('evidence_required');
});
