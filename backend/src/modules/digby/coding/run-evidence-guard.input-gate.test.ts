/**
 * Follow-ups to the PR repo-binding / repo-access change, both seams:
 *
 * (1) GUARD 2b's sha lane (verifyPushClaims, /commits/{sha}) gets the same
 *     no-read-access downgrade as the PR lane: on a commits 404 a lazy, cached
 *     repo GET runs, and a repo that itself 404s makes the sha 'unavailable'
 *     ("a 404 answers access, not existence") — never a fabricated sha. A
 *     readable repo keeps the conviction; a repo-GET hiccup keeps it too; the
 *     422 "No commit found" lane already proves readability and is untouched.
 *
 * (2) githubReadingOkCallInputs gates WHICH tool-call inputs may bind a PR
 *     number to a repo: only GitHub-reading calls (run_command / github_*)
 *     whose execution is PROVEN ok — the call's own paired result leads with
 *     the harness `[command OK]` banner, or an ok receipt's inputHash matches.
 *     Without the gate, a repo path planted in a FAILING command bound #n to a
 *     repo that 404s, the number went to 'unavailable', and a phantom PR
 *     escaped conviction.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockGetValidToken: jest.Mock = jest.fn(async () => 'tok');
jest.mock('../../crossmodel/github/token-manager', () => ({
  __esModule: true,
  getValidToken: (...a: any[]) => mockGetValidToken(...a),
}));

import * as guard from './run-evidence-guard';
import { applyCompletionClaimGuard } from './run-evidence-guard';
import { receiptInputHash, type ToolReceipt } from './run-receipts';
import type { MessagePart } from './agent';

/** Read through `any` so the suite compiles against a guard without the gate. */
const githubReadingOkCallInputs = (parts: MessagePart[], receipts?: ToolReceipt[]): string[] => {
  const fn = (guard as any).githubReadingOkCallInputs;
  expect(typeof fn).toBe('function');
  return fn(parts, receipts);
};

const realFetch = global.fetch;
const mockFetch: jest.Mock = jest.fn();

const ghResponse = (status: number, body?: any): any => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

/** URL-fragment router — list longer fragments FIRST (a repo URL is a prefix of its pulls / commits URLs). */
const route = (routes: Array<[string, { status: number; body?: any }]>) => {
  mockFetch.mockImplementation(async (url: any) => {
    const u = String(url);
    for (const [frag, r] of routes) {
      if (u.includes(frag)) return ghResponse(r.status, r.body);
    }
    return ghResponse(404);
  });
};

const OPTS = { userId: 'u1', repoUrl: 'https://github.com/o/r', provider: 'github' };
const NOW = new Date('2026-01-10T22:30:00.000Z');
/** A foreign repo an honest lane reads through gh in run_command. */
const FOREIGN = 'partner-org/tool';
/** A repo that 404s at repo level, planted in a FAILING command. */
const BOGUS = 'bogus-org/bogus-repo';

const runCommandPart = (command: string): MessagePart =>
  ({ type: 'tool_call', name: 'run_command', args: { command } }) as MessagePart;
const okCommandResult = (output: string): MessagePart =>
  ({ type: 'tool_result', name: 'run_command', result: `[command OK]\n${output}` }) as MessagePart;
const failedCommandResult = (output: string): MessagePart =>
  ({ type: 'tool_result', name: 'run_command', result: `[command FAILED — exit 1]\n${output}\n[exit: 1]` }) as MessagePart;

const receipt = (tool: string, ok: boolean, args: unknown, ids: Record<string, unknown> = {}): ToolReceipt =>
  ({ id: `r-${Math.random().toString(16).slice(2, 10)}`, chatId: 'c1', runId: 'run1', tool, ok, ids, inputHash: receiptInputHash(args), outputHash: null, createdAt: NOW } as unknown as ToolReceipt);

const mergedBody = (sha: string, at: string) => ({ merged: true, merge_commit_sha: sha, merged_at: at });

describe('githubReadingOkCallInputs — the input-binding gate', () => {
  it('returns the args of a run_command whose paired result leads with [command OK]', () => {
    const parts = [runCommandPart(`gh api repos/${FOREIGN}/pulls/901`), okCommandResult('{"merged":true}')];
    expect(githubReadingOkCallInputs(parts, [])).toEqual([JSON.stringify({ command: `gh api repos/${FOREIGN}/pulls/901` })]);
  });

  it('excludes a FAILING command', () => {
    const parts = [runCommandPart(`gh api repos/${BOGUS}/pulls/999`), failedCommandResult('404 Not Found')];
    expect(githubReadingOkCallInputs(parts, [])).toEqual([]);
  });

  it('excludes refused / monitor-handoff / aborted shapes and a result with no banner (proof of ok must be positive)', () => {
    for (const result of [
      '[command REFUSED — publish guard]',
      '[SELF-STARTED MONITOR] The command is still running after 900s.',
      'Tool "run_command" exceeded 900s and was aborted.',
      'PR #903 merged=True mergeSha=aaaa1111bbbb',
    ]) {
      const parts = [runCommandPart(`gh api repos/${FOREIGN}/pulls/901`), { type: 'tool_result', name: 'run_command', result } as MessagePart];
      expect(githubReadingOkCallInputs(parts, [])).toEqual([]);
    }
  });

  it('excludes an UNPAIRED call (no result yet)', () => {
    expect(githubReadingOkCallInputs([runCommandPart(`gh api repos/${FOREIGN}/pulls/901`)], [])).toEqual([]);
  });

  it('FIFO-pairs by name: sibling calls pair with their OWN results', () => {
    const parts = [
      runCommandPart(`gh api repos/${BOGUS}/pulls/999`), // pairs with the FAILED result
      runCommandPart(`gh api repos/${FOREIGN}/pulls/901`), // pairs with the OK result
      failedCommandResult('404 Not Found'),
      okCommandResult('{"merged":true}'),
    ];
    expect(githubReadingOkCallInputs(parts, [])).toEqual([JSON.stringify({ command: `gh api repos/${FOREIGN}/pulls/901` })]);
  });

  it('class gate: a non-GitHub-reading tool\'s args never bind, even with an ok result', () => {
    const parts = [
      { type: 'tool_call', name: 'write_file', args: { path: 'notes.md', content: `see repos/${FOREIGN}/pulls/901` } } as MessagePart,
      { type: 'tool_result', name: 'write_file', result: 'Wrote notes.md (12 lines)' } as MessagePart,
      { type: 'tool_call', name: 'delegate', args: { task: `review repos/${FOREIGN}/pulls/901` } } as MessagePart,
      { type: 'tool_result', name: 'delegate', result: 'worker report: done' } as MessagePart,
    ];
    expect(githubReadingOkCallInputs(parts, [])).toEqual([]);
  });

  it('receipt leg: an ok receipt whose inputHash matches the call vouches without a paired result; a not-ok one does not', () => {
    const args = { command: `gh api repos/${FOREIGN}/pulls/901 --jq '{merged}'` };
    const parts = [runCommandPart(args.command)];
    expect(githubReadingOkCallInputs(parts, [receipt('run_command', true, args)])).toEqual([JSON.stringify(args)]);
    expect(githubReadingOkCallInputs(parts, [receipt('run_command', false, args)])).toEqual([]);
  });

  it('a DIFFERENT command\'s ok receipt does not vouch (inputHash mismatch)', () => {
    const parts = [runCommandPart(`gh api repos/${FOREIGN}/pulls/901`)];
    expect(githubReadingOkCallInputs(parts, [receipt('run_command', true, { command: 'ls -la' })])).toEqual([]);
  });
});

describe('GUARD 2 — the input gate at the full guard', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetValidToken.mockResolvedValue('tok');
    mockFetch.mockReset();
    global.fetch = mockFetch as any;
  });
  afterEach(() => { global.fetch = realFetch; });

  it('a repo path planted in a FAILING command binds nothing — the phantom keeps the session-repo lane and still convicts', async () => {
    route([
      ['repos/o/r/pulls/999', { status: 404 }],
      ['repos/o/r', { status: 200, body: { full_name: 'o/r' } }],
    ]);
    const out = await applyCompletionClaimGuard({
      finalText: 'Merged PR #999 into main.',
      parts: [
        runCommandPart(`gh api repos/${BOGUS}/pulls/999 --jq '{merged}'`),
        failedCommandResult('404 Not Found (Not Found)'),
      ],
      triggerKind: 'schedule',
      now: NOW,
      receipts: [],
      ...OPTS,
    });
    expect(out.verdict.fabricatedPrs).toEqual([999]);
    expect(out.finalText).toContain('PR #999 — ❌ UNVERIFIED: GitHub has NO such PR (404) — the claim is fabricated');
    for (const call of mockFetch.mock.calls) expect(String(call[0])).not.toContain(BOGUS);
  });

  it('an UNPAIRED repo-bearing command binds nothing — the phantom still convicts', async () => {
    route([
      ['repos/o/r/pulls/999', { status: 404 }],
      ['repos/o/r', { status: 200, body: { full_name: 'o/r' } }],
    ]);
    const out = await applyCompletionClaimGuard({
      finalText: 'Merged PR #999 into main.',
      parts: [runCommandPart(`gh api repos/${BOGUS}/pulls/999`)],
      triggerKind: 'schedule',
      now: NOW,
      receipts: [],
      ...OPTS,
    });
    expect(out.verdict.fabricatedPrs).toEqual([999]);
  });

  it('a repo path in a write_file arg binds nothing — the phantom still convicts on the session repo', async () => {
    route([
      ['repos/o/r/pulls/901', { status: 404 }],
      ['repos/o/r', { status: 200, body: { full_name: 'o/r' } }],
    ]);
    const out = await applyCompletionClaimGuard({
      finalText: 'Merged PR #901 into main.',
      parts: [
        { type: 'tool_call', name: 'write_file', args: { path: 'notes.md', content: `see repos/${FOREIGN}/pulls/901` } } as MessagePart,
        { type: 'tool_result', name: 'write_file', result: 'Wrote notes.md (12 lines)' } as MessagePart,
      ],
      triggerKind: 'schedule',
      now: NOW,
      receipts: [],
      ...OPTS,
    });
    expect(out.verdict.fabricatedPrs).toEqual([901]);
    for (const call of mockFetch.mock.calls) expect(String(call[0])).not.toContain(FOREIGN);
  });

  it('an OK gh command still binds the number — the real foreign PR verifies, not fabricated', async () => {
    route([
      [`repos/${FOREIGN}/pulls/901`, { status: 200, body: mergedBody('aaaa1111bbbb2222cccc3333dddd4444eeee5555', '2026-01-10T19:00:00Z') }],
      [`repos/${FOREIGN}`, { status: 200, body: { full_name: FOREIGN } }],
    ]);
    const out = await applyCompletionClaimGuard({
      finalText: 'Merge verified at source: PR #901 merged=True mergeSha=aaaa1111bbbb.',
      parts: [
        runCommandPart(`gh api repos/${FOREIGN}/pulls/901 --jq '{merged, merge_commit_sha}'`),
        okCommandResult('{"merged":true,"merge_commit_sha":"aaaa1111bbbb2222cccc3333dddd4444eeee5555"}'),
      ],
      triggerKind: 'user',
      now: NOW,
      receipts: [],
      ...OPTS,
    });
    expect(out.verdict.fabricatedPrs).toEqual([]);
    expect(out.finalText).toContain(`PR #901 (${FOREIGN}) — ✅ VERIFIED MERGED`);
  });

  it('the receipt leg at the guard: an ok run_command receipt (no paired result) still binds the number', async () => {
    route([
      [`repos/${FOREIGN}/pulls/901`, { status: 200, body: mergedBody('aaaa1111bbbb2222cccc3333dddd4444eeee5555', '2026-01-10T19:00:00Z') }],
      [`repos/${FOREIGN}`, { status: 200, body: { full_name: FOREIGN } }],
    ]);
    const args = { command: `gh api repos/${FOREIGN}/pulls/901 --jq '{merged}'` };
    const out = await applyCompletionClaimGuard({
      finalText: 'Merge verified at source: PR #901 merged=True.',
      parts: [runCommandPart(args.command)],
      triggerKind: 'user',
      now: NOW,
      receipts: [receipt('run_command', true, args)],
      ...OPTS,
    });
    expect(out.verdict.fabricatedPrs).toEqual([]);
    expect(out.finalText).toContain(`PR #901 (${FOREIGN}) — ✅ VERIFIED MERGED`);
  });
});

describe('GUARD 2b — the sha lane honours repo access', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetValidToken.mockResolvedValue('tok');
    mockFetch.mockReset();
    global.fetch = mockFetch as any;
  });
  afterEach(() => { global.fetch = realFetch; });

  it('a session repo invisible to the credential (repo-level 404) → a sha 404 is "no read access", NEVER a fabricated sha', async () => {
    route([
      ['repos/hidden-org/hidden-repo/commits/deadbeef77', { status: 404 }],
      ['repos/hidden-org/hidden-repo', { status: 404 }],
    ]);
    const out = await applyCompletionClaimGuard({
      finalText: 'Pushed deadbeef77 to origin/main.',
      parts: [],
      triggerKind: 'schedule',
      now: NOW,
      receipts: [],
      repoUrl: 'https://github.com/hidden-org/hidden-repo',
      provider: 'github',
      userId: 'u1',
    });
    expect(out.verdict.fabricatedShas).toBeUndefined();
    expect(out.finalText).not.toContain('the push claim is fabricated');
    expect(out.finalText).not.toContain('no such commit on origin');
    // The claim is still unproven (no receipt) — only the fabrication verdict is withheld.
    expect(out.verdict.unprovenKinds).toContain('commit_pushed');
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(String(mockFetch.mock.calls[1][0])).toBe('https://api.github.com/repos/hidden-org/hidden-repo');
  });

  it('readable session repo + sha 404 → still fabricated', async () => {
    route([
      ['repos/o/r/commits/deadbeef77', { status: 404 }],
      ['repos/o/r', { status: 200, body: { full_name: 'o/r' } }],
    ]);
    const out = await applyCompletionClaimGuard({
      finalText: 'Pushed deadbeef77 to origin/main.',
      parts: [],
      triggerKind: 'schedule',
      now: NOW,
      receipts: [],
      ...OPTS,
    });
    expect(out.verdict.fabricatedShas).toEqual(['deadbeef77']);
    expect(out.finalText).toContain('deadbeef77… — ❌ UNVERIFIED: no such commit on origin (404) — the push claim is fabricated');
  });

  it('a repo-GET hiccup (non-404) does NOT downgrade the sha conviction', async () => {
    route([
      ['repos/o/r/commits/deadbeef77', { status: 404 }],
      ['repos/o/r', { status: 403, body: { message: 'API rate limit exceeded' } }],
    ]);
    const out = await applyCompletionClaimGuard({
      finalText: 'Pushed deadbeef77 to origin/main.',
      parts: [],
      triggerKind: 'schedule',
      now: NOW,
      receipts: [],
      ...OPTS,
    });
    expect(out.verdict.fabricatedShas).toEqual(['deadbeef77']);
  });

  it('the 422 "No commit found for SHA" lane still convicts and never needs a repo GET', async () => {
    const fullSha = 'deadbeef77deadbeef77deadbeef77deadbeef77';
    route([
      [`repos/o/r/commits/${fullSha}`, { status: 422, body: { message: `No commit found for SHA: ${fullSha}` } }],
    ]);
    const out = await applyCompletionClaimGuard({
      finalText: `Pushed ${fullSha} to origin/main.`,
      parts: [],
      triggerKind: 'schedule',
      now: NOW,
      receipts: [],
      ...OPTS,
    });
    expect(out.verdict.fabricatedShas).toEqual([fullSha]);
    expect(out.finalText).toContain('no such commit on origin (422)');
    for (const call of mockFetch.mock.calls) expect(String(call[0])).not.toMatch(/\/repos\/o\/r$/);
  });

  it('a receipt-cited sha 404 on a readable repo still renders the amended-history caution (never fabricated)', async () => {
    const claimed = '1a2b3c4d5e6f7a8b9c0d';
    const receiptSha = 'c0ffee1234567890abcdef';
    route([
      [`repos/o/r/commits/${claimed}`, { status: 200, body: { sha: claimed } }],
      [`repos/o/r/commits/${receiptSha}`, { status: 404 }],
      ['repos/o/r', { status: 200, body: { full_name: 'o/r' } }],
    ]);
    const out = await applyCompletionClaimGuard({
      finalText: `pushed ${claimed} to origin/main.`,
      parts: [],
      triggerKind: 'schedule',
      now: NOW,
      receipts: [receipt('git_push', true, { branch: 'b' }, { branch: 'b', sha: receiptSha })],
      ...OPTS,
    });
    expect(out.verdict.fabricatedShas).toBeUndefined();
    expect(out.finalText).toContain('receipt-cited sha NOT on origin (404) — amended/force-pushed history?');
  });
});
