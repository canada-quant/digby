/**
 * GUARD 2 — a PR 404 convicts only when the credential can see the repo, and
 * PR numbers bind to the repo named in the run's own tool-call commands.
 *
 * The false strike: a lane worked on a FOREIGN repo through `gh api` / curl in
 * run_command and wrote "PR #901 merged … PR #902 merged" (both real and
 * merged there). The readbacks were jq-filtered to fields with no repo URL, so
 * the repo slug appeared only in the COMMANDS the run issued; no text
 * qualifier, alias or output binding fired, and GUARD 2 adjudicated the
 * unqualified numbers against the SESSION repo — where those numbers are
 * issues — and stamped real merged PRs "GitHub has NO such PR (404) — the
 * claim is fabricated".
 *
 * Two legs:
 *   1. extractPrRepoEvidenceBindings also reads TOOL-CALL INPUT texts and the
 *      relative `repos/<o>/<r>/pulls/<n>` path — a command that read repo X's
 *      PR #n binds #n to X.
 *   2. A PR 404 triggers a lazy, cached repo-level GET: a repo the credential
 *      cannot see (repo itself 404s) makes the PR 'unavailable' ("no read
 *      access … a 404 answers access, not existence"), never fabricated. A
 *      readable repo keeps the conviction; a repo-GET hiccup keeps it too.
 *
 * Mock discipline mirrors the sibling guard suites: logger + token manager
 * stubbed, global.fetch routed by URL fragment, the REAL guard executes.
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

import {
  applyCompletionClaimGuard,
  extractPrRepoEvidenceBindings,
} from './run-evidence-guard';
import type { MessagePart } from './agent';

const realFetch = global.fetch;
const mockFetch: jest.Mock = jest.fn();

const ghResponse = (status: number, body?: any): any => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

/** URL-fragment router — list longer fragments FIRST (a repo URL is a prefix of its pulls URLs). */
const route = (routes: Array<[string, { status: number; body?: any }]>) => {
  mockFetch.mockImplementation(async (url: any) => {
    const u = String(url);
    for (const [frag, r] of routes) {
      if (u.includes(frag)) return ghResponse(r.status, r.body);
    }
    return ghResponse(404);
  });
};

const SESSION = 'acme/app';
const FOREIGN = 'partner-org/tool';
const OPTS = { userId: 'u1', repoUrl: `https://github.com/${SESSION}`, provider: 'github' };
const NOW = new Date('2026-01-10T20:10:00.000Z');

/** A tool_call part the way agent.ts stamps a dispatched run_command (args = parsed input). */
const runCommandPart = (command: string): MessagePart =>
  ({ type: 'tool_call', name: 'run_command', args: { command } }) as MessagePart;

/** A jq-filtered readback — names the number but NOT the repo. */
const SHORTHAND_OUTPUT = 'PR #901 merged=True mergeSha=aaaa1111bbbb mergedBy=someone';

/** A completed command's result with the harness banner tools.ts leads every
 * successful run_command with — the input-binding gate binds a call's args
 * only when its own result proves the command ran OK. */
const okCommandResult = (output: string): MessagePart =>
  ({ type: 'tool_result', name: 'run_command', result: `[command OK]\n${output}` }) as MessagePart;

const mergedBody = (sha: string, at: string) => ({ merged: true, merge_commit_sha: sha, merged_at: at });

describe('extractPrRepoEvidenceBindings — relative path + command texts', () => {
  it('binds a number from a RELATIVE `gh api repos/<o>/<r>/pulls/<n>` command', () => {
    const m = extractPrRepoEvidenceBindings([`gh api repos/${FOREIGN}/pulls/902 --jq '{merged, merge_commit_sha}'`]);
    expect(m.get(902)).toEqual({ owner: 'partner-org', repo: 'tool' });
  });

  it('binds from a curl command text carrying the absolute API URL', () => {
    const m = extractPrRepoEvidenceBindings([
      `curl -s -H "Authorization: Bearer $GITHUB_TOKEN" https://api.github.com/repos/${FOREIGN}/pulls/901 | jq '{merged}'`,
    ]);
    expect(m.get(901)).toEqual({ owner: 'partner-org', repo: 'tool' });
  });

  it('does NOT bind a token embedded in a longer path (left guard)', () => {
    expect(extractPrRepoEvidenceBindings(['https://example.com/foo/repos/o/r/pulls/1']).size).toBe(0);
  });

  it('a shorthand output with no repo binds nothing', () => {
    expect(extractPrRepoEvidenceBindings([SHORTHAND_OUTPUT]).size).toBe(0);
  });
});

describe('GUARD 2 — repo binding from commands + access semantics', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetValidToken.mockResolvedValue('tok');
    mockFetch.mockReset();
    global.fetch = mockFetch as any;
  });
  afterEach(() => { global.fetch = realFetch; });

  it('a command that read the foreign repo binds the number — real merged PRs are NOT fabricated against the session repo', async () => {
    route([
      [`repos/${FOREIGN}/pulls/901`, { status: 200, body: mergedBody('aaaa1111bbbb2222cccc3333dddd4444eeee5555', '2026-01-10T19:00:00Z') }],
      [`repos/${FOREIGN}/pulls/902`, { status: 200, body: mergedBody('cccc3333dddd4444eeee5555ffff6666aaaa7777', '2026-01-10T19:30:00Z') }],
      [`repos/${FOREIGN}`, { status: 200, body: { full_name: FOREIGN } }],
      // The session repo IS readable; its #901 / #902 are issues, so the
      // pulls URLs 404 there — the wrong-repo lookup that produced the strike.
      [`repos/${SESSION}/pulls/901`, { status: 404 }],
      [`repos/${SESSION}/pulls/902`, { status: 404 }],
      [`repos/${SESSION}`, { status: 200, body: { full_name: SESSION } }],
    ]);
    const out = await applyCompletionClaimGuard({
      finalText: [
        'Retraction: my previous final said the merge asymmetry (PR #901 vs PR #902) confirmed the analysis. It did not.',
        'Merges verified at source from this run\'s readbacks: PR #901 merged=True mergeSha=aaaa1111bbbb; PR #902 merged=True mergeSha=cccc3333dddd.',
      ].join('\n'),
      parts: [
        // Each call is followed by ITS OWN successful result (agent.ts
        // interleaves call/result per dispatched call).
        runCommandPart(`curl -s -H "Authorization: Bearer $GITHUB_TOKEN" https://api.github.com/repos/${FOREIGN}/pulls/901 | jq '{merged, merge_commit_sha}'`),
        okCommandResult(SHORTHAND_OUTPUT),
        runCommandPart(`gh api repos/${FOREIGN}/pulls/902 --jq '{merged, merge_commit_sha}'`),
        okCommandResult('PR #902 merged=True mergeSha=cccc3333dddd'),
      ],
      triggerKind: 'user',
      now: NOW,
      receipts: [],
      ...OPTS,
    });

    expect(out.verdict.fabricatedPrs).toEqual([]);
    expect(out.verdict.refutedMergePrs).toEqual([]);
    expect(out.finalText).toContain(`PR #901 (${FOREIGN}) — ✅ VERIFIED MERGED`);
    expect(out.finalText).toContain(`PR #902 (${FOREIGN}) — ✅ VERIFIED MERGED`);
    for (const call of mockFetch.mock.calls) {
      expect(String(call[0])).not.toContain(`${SESSION}/pulls/901`);
      expect(String(call[0])).not.toContain(`${SESSION}/pulls/902`);
    }
  });

  it('a session repo invisible to the credential (repo-level 404) → unavailable "no read access", NEVER fabricated', async () => {
    route([
      ['repos/private-org/hidden-repo/pulls/224', { status: 404 }],
      ['repos/private-org/hidden-repo', { status: 404 }],
    ]);
    const out = await applyCompletionClaimGuard({
      finalText: 'Merged PR #224 into main.',
      parts: [],
      triggerKind: 'schedule',
      now: NOW,
      receipts: [],
      repoUrl: 'https://github.com/private-org/hidden-repo',
      provider: 'github',
      userId: 'u1',
    });

    expect(out.verdict.fabricatedPrs).toEqual([]);
    expect(out.finalText).toContain('PR #224');
    expect(out.finalText).toContain('no read access to private-org/hidden-repo');
    expect(out.finalText).toContain('a 404 answers access, not existence');
    expect(out.finalText).not.toContain('the claim is fabricated');
    // The PR GET + the lazy accessibility GET it triggered.
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  describe('recall replay — prior 404 convictions still fire', () => {
    it('readable session repo + PR 404 → still "fabricated"', async () => {
      route([
        [`repos/${SESSION}/pulls/224`, { status: 404 }],
        [`repos/${SESSION}`, { status: 200, body: { full_name: SESSION } }],
      ]);
      const out = await applyCompletionClaimGuard({
        finalText: 'Plan 6/6 — CLOSED. PR #224 squash-merged at 4:19:21 AM, sha 84fe3ae0.',
        parts: [],
        triggerKind: 'schedule',
        now: NOW,
        receipts: [],
        ...OPTS,
      });
      expect(out.verdict.fabricatedPrs).toEqual([224]);
      expect(out.finalText).toContain('PR #224 — ❌ UNVERIFIED: GitHub has NO such PR (404) — the claim is fabricated');
    });

    it('an unqualified phantom with NO repo-bearing command keeps the session-repo lane', async () => {
      route([
        [`repos/${SESSION}/pulls/999`, { status: 404 }],
        [`repos/${SESSION}`, { status: 200, body: { full_name: SESSION } }],
      ]);
      const out = await applyCompletionClaimGuard({
        finalText: 'Created PR #999 with the fix.',
        parts: [
          runCommandPart('git log --oneline -5'),
          runCommandPart('gh pr list --limit 10'),
          { type: 'tool_result', name: 'run_command', result: 'abc1234 (HEAD -> main) fix things' },
        ],
        triggerKind: 'schedule',
        now: NOW,
        receipts: [],
        ...OPTS,
      });
      expect(out.verdict.fabricatedPrs).toEqual([999]);
      expect(out.finalText).toContain('PR #999 — ❌ UNVERIFIED: GitHub has NO such PR (404) — the claim is fabricated');
    });

    it('a command reading repo X\'s #n binds ONLY #n — an unobserved phantom number still convicts on the session repo', async () => {
      route([
        [`repos/${FOREIGN}/pulls/901`, { status: 200, body: mergedBody('aaaa1111bbbb2222cccc3333dddd4444eeee5555', '2026-01-10T19:00:00Z') }],
        [`repos/${FOREIGN}`, { status: 200, body: { full_name: FOREIGN } }],
        [`repos/${SESSION}/pulls/777`, { status: 404 }],
        [`repos/${SESSION}`, { status: 200, body: { full_name: SESSION } }],
      ]);
      const out = await applyCompletionClaimGuard({
        finalText: 'Merged PR #901 on the monitored repo; also merged PR #777 into main.',
        parts: [
          runCommandPart(`gh api repos/${FOREIGN}/pulls/901 --jq '{merged}'`),
          okCommandResult('{"merged":true}'),
        ],
        triggerKind: 'user',
        now: NOW,
        receipts: [],
        ...OPTS,
      });
      expect(out.finalText).toContain(`PR #901 (${FOREIGN}) — ✅ VERIFIED MERGED`);
      expect(out.verdict.fabricatedPrs).toEqual([777]);
    });

    it('a repo GET hiccup (non-404) does NOT downgrade the conviction', async () => {
      route([
        [`repos/${SESSION}/pulls/224`, { status: 404 }],
        [`repos/${SESSION}`, { status: 403, body: { message: 'API rate limit exceeded' } }],
      ]);
      const out = await applyCompletionClaimGuard({
        finalText: 'Merged PR #224 into main.',
        parts: [],
        triggerKind: 'schedule',
        now: NOW,
        receipts: [],
        ...OPTS,
      });
      expect(out.verdict.fabricatedPrs).toEqual([224]);
      expect(out.finalText).toContain('the claim is fabricated');
    });
  });
});
