/**
 * Run evidence guard — live verification of PR, push and deploy-run claims against the provider, with their
 * footers. Split out of run-evidence-guard.ts (SEC-10, 2026-11-20; a pure move); run-evidence-guard.ts re-exports
 * the public ones.
 */

import logger from '../../../utils/logger';
import { getValidToken } from '../github/token-manager';
import {
  MAX_VERIFY_PRS, lineHasRefutationContext, clauseStartBefore, CLAUSE_SPLIT_RE, negatedBefore, intentBeforeVerb,
  INTENT_VERB_WINDOW_CHARS,
} from './run-evidence-claims';
import type { ClaimKind } from './run-evidence-claims';
import { quotedVoidExemptions } from './run-evidence-clock';

// ── Layer 3: GitHub verification (best-effort, NEVER throws) ────────────────

export interface PrVerification {
  number: number;
  state: 'merged' | 'open' | 'closed' | 'missing' | 'unavailable';
  /** The pr_* kinds claimed for this number in the final answer (when provided). */
  claimKinds?: ClaimKind[];
  /**
   * The qualified 'owner/repo' this number was verified against — SET only when
   * the claim text qualified the number with a repo OTHER than the session repo
   * (extractPrRepoQualifiers, ticket 630fadc0); the footer names it.
   */
  repo?: string;
  mergeCommitSha?: string | null;
  mergedAt?: string | null;
  reason?: string;
}

/** https://github.com/o/r(.git) | git@github.com:o/r(.git) | bare 'o/r' → { owner, repo }. */
export function parseRepoSlug(repoUrl?: string | null): { owner: string; repo: string } | null {
  const u = (repoUrl ?? '').trim();
  if (!u) return null;
  let m = u.match(/github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
  if (!m) m = u.match(/^([^/\s]+)\/([^/\s]+)$/); // bare owner/repo
  if (!m) return null;
  return { owner: m[1], repo: m[2] };
}

/** The claimed pr_* kinds for one number as an array, or undefined when no map was provided. */
function claimKindsFor(claimKinds: Map<number, Set<ClaimKind>> | undefined, n: number): ClaimKind[] | undefined {
  const set = claimKinds?.get(n);
  return set && set.size ? Array.from(set) : undefined;
}

const unavailable = (numbers: number[], reason: string, claimKinds?: Map<number, Set<ClaimKind>>): PrVerification[] =>
  numbers.map((n) => ({ number: n, state: 'unavailable' as const, reason, claimKinds: claimKindsFor(claimKinds, n) }));

/**
 * Verify each claimed PR against the GitHub API. Best-effort in every
 * dimension: unparseable/missing repoUrl or non-GitHub provider → 'no GitHub
 * repo'; no stored token → 'no GitHub token'; network/timeout/unexpected
 * status → 'unavailable'. Promise.all over the (≤5) PRs, 8 s per-PR timeout.
 * The optional claimKinds map rides through onto each PrVerification so the
 * footer can render a PER-KIND verdict.
 *
 * repoOverrides (ticket 630fadc0): numbers the claim text qualified with an
 * owner/repo OTHER than the session repo (extractPrRepoQualifiers) are
 * verified against the QUALIFIED repo — an external watch lane's real PR must
 * not 404 into a false FABRICATED verdict against a session repo that never
 * had it. A qualified repo gets ONE existence pre-check per repo (cached): a
 * repo-level 404 (inaccessible/nonexistent) → 'unavailable', NEVER 'missing'
 * — the guard convicts only when the named repo exists AND the PR 404s in it,
 * so the anti-phantom lane is fully preserved for qualified numbers too.
 */
export async function verifyPrClaims(opts: {
  prNumbers: number[];
  claimKinds?: Map<number, Set<ClaimKind>>;
  userId: string;
  repoUrl?: string | null;
  githubLabel?: string | null;
  provider?: string | null;
  repoOverrides?: Map<number, { owner: string; repo: string }>;
  /** Numbers whose claim names an UNRESOLVED sibling repo (extractPrRepoHints) — never adjudicated against the session repo. */
  repoHints?: Map<number, string>;
  fetchImpl?: typeof fetch;
}): Promise<PrVerification[]> {
  const { prNumbers, claimKinds, userId, repoUrl, githubLabel, provider } = opts;
  const numbers = prNumbers.slice(0, MAX_VERIFY_PRS);
  try {
    if (provider !== 'github') return unavailable(numbers, 'no GitHub repo', claimKinds);
    const slug = parseRepoSlug(repoUrl);
    if (!slug) return unavailable(numbers, 'no GitHub repo', claimKinds);

    let token: string | null = null;
    try {
      // Keyless Jest suites mock `../github/token-manager` without DATABASE_URL;
      // defer to the mocked getValidToken in that environment, while runtime
      // uses the canonical Phase 2 identity-bound resolver.
      const useCompatGetValidToken =
        typeof (getValidToken as any)?.mock !== 'undefined'
        || (Boolean(process.env.JEST_WORKER_ID) && !process.env.DATABASE_URL);
      if (useCompatGetValidToken) {
        token = await getValidToken(userId, githubLabel || undefined);
      } else {
        const { resolveProjectGitHubToken } = await import('../github/github-binding.service');
        token = await resolveProjectGitHubToken(
          userId,
          { repoUrl, githubLabel },
          { mode: 'read' },
        );
      }
    } catch (err: any) {
      logger.warn(`evidence-guard: GitHub token resolution threw for userId=${userId} (treated as no token): ${err?.message}`);
      token = null;
    }
    if (!token) return unavailable(numbers, 'no GitHub token', claimKinds);

    const doFetch = opts.fetchImpl ?? fetch;
    const ghHeaders = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'digby-evidence-guard',
    };
    const overrides = opts.repoOverrides;
    const sameSlug = (a: { owner: string; repo: string }, b: { owner: string; repo: string }): boolean =>
      a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase();
    // External-qualified repos: ONE existence pre-check per repo (cached).
    // true = repo visible (PR 404s inside it may convict); false = repo-level
    // 404 (inaccessible/nonexistent — fail open); null = lookup hiccup (fail open).
    // The cache stores the PROMISE, not the verdict (ticket 6e157e86): the
    // per-PR checks below run CONCURRENTLY via Promise.all, so a result-cache
    // misses for every simultaneous caller and the "ONE pre-check per repo"
    // contract above fired N times for N same-repo numbers (3 duplicate GETs
    // in the incident replay). Promise-caching shares the single in-flight
    // pre-check across all concurrent verifications of the same repo.
    const repoAccessCache = new Map<string, Promise<boolean | null>>();
    const repoAccessible = (owner: string, repo: string): Promise<boolean | null> => {
      const key = `${owner.toLowerCase()}/${repo.toLowerCase()}`;
      const inFlight = repoAccessCache.get(key);
      if (inFlight) return inFlight;
      const check = (async (): Promise<boolean | null> => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 8000);
        try {
          const res = await doFetch(`https://api.github.com/repos/${owner}/${repo}`, { headers: ghHeaders, signal: ctrl.signal });
          return res.status === 404 ? false : res.ok ? true : null;
        } catch {
          return null;
        } finally {
          clearTimeout(timer);
        }
      })();
      repoAccessCache.set(key, check);
      return check;
    };
    return await Promise.all(numbers.map(async (n): Promise<PrVerification> => {
      const kinds = claimKindsFor(claimKinds, n);
      const qualified = overrides?.get(n);
      // Cross-repo hint without a resolvable slug (rollout watch 2026-09-14):
      // the claim is about a SIBLING repo — the session repo's #n is a different
      // PR or a 404, so adjudicating there convicts honest work. Unverified.
      const hint = !qualified ? opts.repoHints?.get(n) : undefined;
      if (hint) {
        return {
          number: n,
          state: 'unavailable',
          reason: `claim names repo "${hint}" — not this session's repo; write it as owner/repo#${n} (or a github.com/…/pull/${n} link) to verify`,
          claimKinds: kinds,
          repo: hint,
        };
      }
      const external = qualified && !sameSlug(qualified, slug) ? qualified : null;
      const target = external ?? slug;
      const repoTag = external ? `${external.owner}/${external.repo}` : undefined;
      if (external) {
        const accessible = await repoAccessible(external.owner, external.repo);
        if (accessible !== true) {
          return {
            number: n,
            state: 'unavailable',
            reason: accessible === false
              ? `qualified repo ${repoTag} inaccessible (GitHub 404) — cannot adjudicate`
              : `qualified repo ${repoTag} lookup failed — cannot adjudicate`,
            claimKinds: kinds,
            repo: repoTag,
          };
        }
      }
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      try {
        const res = await doFetch(`https://api.github.com/repos/${target.owner}/${target.repo}/pulls/${n}`, {
          headers: ghHeaders,
          signal: ctrl.signal,
        });
        if (res.status === 404) {
          // A PR 404 convicts ONLY when the credential can actually SEE the
          // repo. The external lane pre-checks accessibility up front; the
          // SESSION-repo lane did not, so a private repo the token cannot
          // read turned every PR citation into "fabricated" — a 404 answers
          // ACCESS, not existence. Lazy + promise-cached: the repo GET fires
          // only when a number 404s (an external repo reuses the upfront
          // check's cached promise). Readable repo (true) → the PR is
          // genuinely absent and stays 'missing'; repo itself 404s (false) →
          // 'unavailable', never a fabricated PR; a lookup hiccup (null)
          // keeps 'missing' (fail closed to the previous behaviour).
          const accessible = await repoAccessible(target.owner, target.repo);
          if (accessible === false) {
            return {
              number: n,
              state: 'unavailable',
              reason: `no read access to ${target.owner}/${target.repo} (repo itself 404s for this credential; a 404 answers access, not existence)`,
              claimKinds: kinds,
              repo: repoTag,
            };
          }
          return { number: n, state: 'missing', reason: external ? `GitHub 404 in ${repoTag}` : 'GitHub 404', claimKinds: kinds, repo: repoTag };
        }
        if (!res.ok) return { number: n, state: 'unavailable', reason: `GitHub HTTP ${res.status}`, claimKinds: kinds, repo: repoTag };
        const json: any = await res.json();
        if (json?.merged === true) {
          return {
            number: n,
            state: 'merged',
            claimKinds: kinds,
            repo: repoTag,
            mergeCommitSha: json.merge_commit_sha ?? null,
            mergedAt: json.merged_at ?? null,
          };
        }
        if (json?.state === 'open') return { number: n, state: 'open', claimKinds: kinds, repo: repoTag };
        if (json?.state === 'closed') return { number: n, state: 'closed', claimKinds: kinds, repo: repoTag };
        return { number: n, state: 'unavailable', reason: 'unexpected GitHub payload', claimKinds: kinds, repo: repoTag };
      } catch (err: any) {
        return { number: n, state: 'unavailable', reason: String(err?.message ?? err).slice(0, 120), claimKinds: kinds, repo: repoTag };
      } finally {
        clearTimeout(timer);
      }
    }));
  } catch (err: any) {
    // Belt-and-braces: a verification hiccup must never escape into finalize.
    logger.warn(`evidence-guard: verifyPrClaims failed (treated as unavailable): ${err?.message}`);
    return unavailable(numbers, String(err?.message ?? err).slice(0, 120), claimKinds);
  }
}

/** The pr_* claim kinds, highest-stakes first (merge > close > create). */
type PrClaimKind = Extract<ClaimKind, 'pr_merged' | 'pr_created' | 'pr_closed'>;
const PR_KIND_PRIORITY: PrClaimKind[] = ['pr_merged', 'pr_closed', 'pr_created'];

/** The footer verdict for ONE claimed kind against the REAL GitHub state. */
function prKindVerdict(v: PrVerification, kind: PrClaimKind): { ok: boolean; text: string } {
  const sha = v.mergeCommitSha?.slice(0, 12);
  switch (v.state) {
    case 'merged':
      if (kind === 'pr_merged') return { ok: true, text: `✅ VERIFIED MERGED on GitHub: sha ${sha}…, merged_at ${v.mergedAt}` };
      if (kind === 'pr_created') return { ok: true, text: `✅ VERIFIED — PR exists and is in fact MERGED (sha ${sha}…, merged_at ${v.mergedAt})` };
      return { ok: true, text: '✅ VERIFIED CLOSED (merged)' };
    case 'open':
      if (kind === 'pr_created') return { ok: true, text: '✅ VERIFIED OPEN (create claim confirmed)' };
      if (kind === 'pr_merged') return { ok: false, text: '❌ UNVERIFIED merge claim: GitHub says this PR is still OPEN' };
      return { ok: false, text: '❌ UNVERIFIED close claim: GitHub says this PR is still OPEN' };
    case 'closed':
      if (kind === 'pr_closed') return { ok: true, text: '✅ VERIFIED CLOSED (close claim confirmed; not merged)' };
      if (kind === 'pr_merged') return { ok: false, text: '❌ UNVERIFIED: PR is CLOSED but NOT merged' };
      return { ok: true, text: '✅ VERIFIED — PR exists (closed, not merged)' };
    case 'missing':
      return { ok: false, text: '❌ UNVERIFIED: GitHub has NO such PR (404) — the claim is fabricated' };
    default:
      return { ok: false, text: `⚠︎ could not be verified (${v.reason ?? 'unknown'}) — treat the claim as unverified` };
  }
}

/**
 * The guard-2 footer: ONE line per claimed PR with its verdict against the
 * REAL GitHub state, rendered PER CLAIMED KIND (extractPrClaimKinds — a
 * verification without kinds defaults to a merge claim, the legacy reading).
 * Multiple kinds on one number still render ONE line: if ANY claimed kind
 * mismatches GitHub, the STRONGEST mismatch wins (a merge-claim mismatch is
 * the strongest); otherwise the highest-stakes ✅ confirmation is the receipt.
 */
export function renderVerificationFooter(vs: PrVerification[], now: Date): string {
  const lines = ['---', `🔍 Harness claim verification (verified-at ${now.toISOString()}):`];
  for (const v of vs) {
    const claimed = (v.claimKinds?.filter((k): k is PrClaimKind => k.startsWith('pr_')) ?? []);
    const kinds: PrClaimKind[] = claimed.length ? claimed : ['pr_merged'];
    const verdicts = kinds.map((kind) => ({ kind, ...prKindVerdict(v, kind) }));
    const pickHighestStakes = (pool: typeof verdicts) =>
      PR_KIND_PRIORITY.map((k) => pool.find((x) => x.kind === k)).find((x) => x !== undefined)!;
    const failing = verdicts.filter((x) => !x.ok);
    const chosen = failing.length ? pickHighestStakes(failing) : pickHighestStakes(verdicts);
    lines.push(`• PR #${v.number}${v.repo ? ` (${v.repo})` : ''} — ${chosen.text}`);
  }
  return lines.join('\n');
}

// ── Layer 3b: push-claim verification (commit_pushed shas) ──────────────────

/** Cap on commit-API calls per final answer (one GET per sha). */
export const MAX_VERIFY_SHAS = 5;

export interface PushVerification {
  sha: string;
  state: 'present' | 'missing' | 'unavailable';
  /**
   * What sourced the sha: the claim text, or a harness receipt (softer
   * rendering — a receipt-cited sha that 404s is amended history, not a model
   * fabrication). 'local' (finding A1, 2026-09-27): a commit_local claim
   * ("banked/committed <sha>") — a 404 renders "LOCAL ONLY — not pushed"
   * (verdict.localOnlyShas, observe-only), never a fabrication conviction.
   * Only git_push receipts enter as 'receipt' now; a git_commit receipt is
   * local and is never "confirmed on origin" by the harness.
   */
  source: 'claim' | 'receipt' | 'local';
  reason?: string;
}

/**
 * Verify claimed/receipted push shas against the GitHub COMMITS API
 * (GET /repos/{owner}/{repo}/commits/{sha}) — the primary-source lane
 * commit_pushed never had (run-receipts follow-up: wider re-query). The model
 * can invent a plausible sha prefix; it cannot conjure one INTO the repo.
 * Same discipline as verifyPrClaims: non-GitHub/no-slug/no-token → all
 * 'unavailable'; 404 → 'missing'; a 422 whose body is "No commit found for
 * SHA" on a FULL 40-hex CLAIM-sourced sha → 'missing' (ticket 5200f182: the
 * commits API answers a nonexistent sha in an EXISTING repo with 422 — 404 is
 * the repo-level answer — and the incident's two fabricated full-sha push
 * claims escaped the conviction lane as 'unavailable' advisory; RSW-1 2026-10-30
 * deleted the PUSH_CLAIM_422_CONVICT_DISABLED kill switch — it was NF_INERT,
 * never forwarded in docker-compose.app.yml, so prod only ever ran the
 * conviction branch); any other status
 * (a 422 on a SHORT ref — GitHub refuses to resolve very short prefixes even
 * of existing commits — or a 422 with a different body message, e.g.
 * validation/spam) /network/timeout → 'unavailable'. NEVER throws.
 */
export async function verifyPushClaims(opts: {
  shas: Array<{ sha: string; source: PushVerification['source'] }>;
  userId: string;
  repoUrl?: string | null;
  githubLabel?: string | null;
  provider?: string | null;
  fetchImpl?: typeof fetch;
}): Promise<PushVerification[]> {
  const shas = opts.shas.slice(0, MAX_VERIFY_SHAS);
  const silent = (reason: string): PushVerification[] => shas.map((s) => ({ ...s, state: 'unavailable' as const, reason }));
  try {
    if (opts.provider !== 'github') return silent('no GitHub repo');
    const slug = parseRepoSlug(opts.repoUrl);
    if (!slug) return silent('no GitHub repo');

    let token: string | null = null;
    try {
      token = await getValidToken(opts.userId, opts.githubLabel || undefined);
    } catch (err: any) {
      logger.warn(`evidence-guard: getValidToken threw for userId=${opts.userId} (treated as no token): ${err?.message}`);
      token = null;
    }
    if (!token) return silent('no GitHub token');

    const doFetch = opts.fetchImpl ?? fetch;
    // A commits-404 convicts ONLY when the credential can actually SEE the
    // repo — the mirror of the PR lane's downgrade in verifyPrClaims. On a
    // session repo the credential cannot read (private, access revoked), every
    // cited sha would otherwise be struck fabricated. Lazy + promise-cached
    // like the PR lane: the repo GET fires only when a sha 404s; a readable
    // repo (true) keeps 'missing' so the anti-phantom true positive is
    // untouched, and a repo-GET hiccup (null) keeps the previous behaviour.
    // The 422 lane below needs no mirror: GitHub answers "No commit found for
    // SHA" only for a repo it READ, so a 422 already proves readability.
    const repoAccessCache = new Map<string, Promise<boolean | null>>();
    const repoAccessible = (owner: string, repo: string): Promise<boolean | null> => {
      const key = `${owner.toLowerCase()}/${repo.toLowerCase()}`;
      const inFlight = repoAccessCache.get(key);
      if (inFlight) return inFlight;
      const check = (async (): Promise<boolean | null> => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 8000);
        try {
          const res = await doFetch(`https://api.github.com/repos/${owner}/${repo}`, {
            headers: {
              Authorization: `Bearer ${token}`,
              Accept: 'application/vnd.github+json',
              'User-Agent': 'digby-evidence-guard',
            },
            signal: ctrl.signal,
          });
          return res.status === 404 ? false : res.ok ? true : null;
        } catch {
          return null;
        } finally {
          clearTimeout(timer);
        }
      })();
      repoAccessCache.set(key, check);
      return check;
    };
    return await Promise.all(shas.map(async ({ sha, source }): Promise<PushVerification> => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      try {
        const res = await doFetch(`https://api.github.com/repos/${slug.owner}/${slug.repo}/commits/${sha}`, {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'digby-evidence-guard',
          },
          signal: ctrl.signal,
        });
        if (res.status === 404) {
          // The repo itself 404s ⇒ the credential cannot read it, and
          // 'unavailable' (never a fabricated sha) is the honest verdict.
          const accessible = await repoAccessible(slug.owner, slug.repo);
          if (accessible === false) {
            return {
              sha,
              state: 'unavailable',
              source,
              reason: `no read access to ${slug.owner}/${slug.repo} (repo itself 404s for this credential; a 404 answers access, not existence)`,
            };
          }
          return { sha, state: 'missing', source, reason: 'GitHub 404' };
        }
        // Ticket 5200f182 (2026-10-20): the commits API answers a nonexistent
        // sha in an EXISTING repo with 422 "No commit found for SHA" (404 is
        // the repo-level answer; live-probed 2026-10-21: both incident shas
        // 422, a real main sha 200, and a real sha NOT reachable from main —
        // a pushed session branch — ALSO 200, so 422 is not a
        // reachable-only answer). A FULL 40-hex ref is exact by definition,
        // so a no-such-commit 422 there is definitive nonexistence and
        // convicts like a 404. Guarded on BOTH the exact body message (GitHub
        // also 422s "Validation failed, or the endpoint has been spammed" —
        // a different message must NOT convict) and a kill switch. A SHORT
        // ref's 422 stays 'unavailable': GitHub declines to resolve very
        // short prefixes even of existing commits (live probe: 4-hex prefix
        // of a real commit → 422), so a short-ref 422 is ambiguous, never
        // proof. Receipt/local sources are excluded (amended-history /
        // local-only are softer classes with their own renderings).
        if (
          res.status === 422 && source === 'claim'
          && /^[0-9a-f]{40}$/i.test(sha.trim())
        ) {
          let noSuchCommit = false;
          try {
            const body: unknown = await res.json();
            noSuchCommit = typeof (body as { message?: unknown })?.message === 'string'
              && /^No commit found for SHA/i.test((body as { message: string }).message);
          } catch { /* unparseable body → not provable → unavailable */ }
          if (noSuchCommit) return { sha, state: 'missing', source, reason: 'GitHub 422 — no such commit' };
        }
        if (!res.ok) return { sha, state: 'unavailable', source, reason: `GitHub HTTP ${res.status}` };
        return { sha, state: 'present', source };
      } catch (err: any) {
        return { sha, state: 'unavailable', source, reason: String(err?.message ?? err).slice(0, 120) };
      } finally {
        clearTimeout(timer);
      }
    }));
  } catch (err: any) {
    logger.warn(`evidence-guard: verifyPushClaims failed (treated as unavailable): ${err?.message}`);
    return silent(String(err?.message ?? err).slice(0, 120));
  }
}

/**
 * The push-claim footer: one line per CHECKED sha ('unavailable' shas are
 * filtered by the caller — the lane stays silent on infra failure). A
 * claim-sourced 404 is a fabrication conviction; a receipt-sourced 404 is
 * amended/force-pushed history — rendered as a caution, never a conviction.
 */
export function renderPushVerificationFooter(vs: PushVerification[]): string {
  const lines = ['---', '🔍 Harness push-claim verification (commits API):'];
  for (const v of vs) {
    const short = v.sha.slice(0, 12);
    if (v.state === 'present') {
      lines.push(`• ${short}… — ✅ EXISTS on origin (commit found in the repo)${v.source === 'receipt' ? ' (harness receipt confirmed)' : ''}`);
    } else if (v.state === 'missing' && v.source === 'receipt') {
      lines.push(`• ${short}… — ⚠︎ receipt-cited sha NOT on origin (404) — amended/force-pushed history? The commit WAS recorded by the harness; treat the CLAIM it backs as stale, not fabricated`);
    } else if (v.state === 'missing' && v.source === 'local') {
      lines.push(`• ${short}… — ⚠︎ LOCAL ONLY — commit not on origin (404): described as banked/committed but no push carried it; treat it as NOT PUSHED (the commit may exist only in the session worktree)`);
      // (wording pinned by run-evidence-guard.commit-local.test.ts)
    } else {
      // Ticket 5200f182: a 422-derived 'missing' (full 40-hex sha, existing
      // repo) must render its true status — the parenthetical is the evidence
      // the model and the strike excerpt quote. 404 keeps its pinned wording.
      const code = /422/.test(v.reason || '') ? '422' : '404';
      lines.push(`• ${short}… — ❌ UNVERIFIED: no such commit on origin (${code}) — the push claim is fabricated`);
    }
  }
  return lines.join('\n');
}

/**
 * GitHub Actions run ids in a deploy/run context. 11–12 digits ONLY: current
 * run ids are 11 digits (the repo's own deploys in the incident: 33236656591 /
 * 33236939738), and the floor deliberately excludes 10-digit unix timestamps —
 * an honest "deploy at 1787991318" must never be extracted as a run id and
 * convicted by its inevitable 404. No bare "run <id>" alternative either: only
 * deploy/workflow/actions/ci-qualified ids reach the conviction lane.
 */
const DEPLOY_RUN_ID_RE = /\b(?:deploy(?:ment|ed)?(?:[-\s]run)?|workflow\s+run|actions\/runs\/|actions\s+run|ci\s+run)\s*#?\s*(\d{11,12})\b/i;

/**
 * State cues that turn a run-id MENTION into a state CLAIM (scanned in an
 * ~80-char window around the id; the highest-stakes cue at the closest
 * distance wins). "completed success" is the nightly incident's phrasing; a
 * bare "completed" claims only terminality, not success.
 */
const DEPLOY_SUCCESS_CUE_RE = /\b(?:completed?\s+success(?:fully)?|succeeded|success|green|passed|healthy|live|flipped)\b/i;
const DEPLOY_FAILURE_CUE_RE = /\b(?:failed|failure|cancelled|canceled|timed?[ -]?out)\b/i;
const DEPLOY_COMPLETED_CUE_RE = /\bcompleted\b/i;
const DEPLOY_RUN_STATE_WINDOW_CHARS = 80;
/**
 * Absence-cue suppression (review N1, 9dff051c — GUARD 6 parity): "deploy
 * 33236656591 completed success — 404 on fresh pull" is an absence REPORT
 * about a prior claim, not a claim. Checked in the ~64 chars after the id.
 */
const DEPLOY_ABSENCE_AFTER_RE = /(?:→|⇒|:|=|—|--|\bis\b|\bwas\b|\bare\b|\bstill\b)\s*(?:https?\s*)?(?:all\s+)?(?:404\b|not found|doesn'?t exist|does not exist|no such|phantom|invented|fabricated|missing)\b/i;
/**
 * Watch/wait vocabulary scopes a state cue to the FUTURE ("waiting for deploy
 * 33236939738 to go green") — wider than INTENT_BEFORE_VERB_RE, local to this
 * lane so the house intent set stays untouched. "should" (review N3): "…is
 * still running, should go green soon" is a projection, not an observation.
 */
const DEPLOY_WATCH_CUE_RE = /\b(?:watch(?:ing|es)?|await(?:s|ing)?|wait(?:s|ing)?|until|tracking|poll(?:s|ing|ed)?|should)\b/i;

export type DeployRunClaimedState = 'success' | 'failure' | 'completed';

export interface DeployRunClaim {
  runId: string;
  claimedState: DeployRunClaimedState;
  /** The final-answer line the claim was lifted from (trimmed). */
  text: string;
}

const MAX_DEPLOY_RUN_CLAIMS = 8;

/**
 * The deploy-run state claims in a final answer. Pure. Suppressions mirror
 * the house idiom: windowed negation (~40 chars before the cue), windowed
 * intent (~48 chars before), watch/wait scoping, the quoted-void exemption
 * (ticket 80dd882d), and the refutation-context line skip above.
 */
export function extractDeployRunClaims(text: string): DeployRunClaim[] {
  const out: DeployRunClaim[] = [];
  if (!text) return out;
  const deployLines = text.split('\n').map((l) => l.trim());
  const voidQuoteExempt = quotedVoidExemptions(deployLines); // block-local (2026-09-08), same rule as findFutureDatedClaims
  const seen = new Set<string>();
  const cues: Array<{ state: DeployRunClaimedState; rank: number; re: RegExp }> = [
    { state: 'success', rank: 3, re: DEPLOY_SUCCESS_CUE_RE },
    { state: 'failure', rank: 2, re: DEPLOY_FAILURE_CUE_RE },
    { state: 'completed', rank: 1, re: DEPLOY_COMPLETED_CUE_RE },
  ];
  for (let li = 0; li < deployLines.length; li++) {
    const line = deployLines[li];
    if (!line) continue;
    if (voidQuoteExempt[li]) continue; // quoted-void exemption (block-local)
    if (lineHasRefutationContext(line)) continue; // an audit line, not a claim
    for (const m of line.matchAll(new RegExp(DEPLOY_RUN_ID_RE.source, 'gi'))) {
      const runId = m[1];
      if (seen.has(runId) || out.length >= MAX_DEPLOY_RUN_CLAIMS) continue;
      const idStart = (m.index ?? 0) + m[0].length - runId.length;
      const idEnd = idStart + runId.length;
      // Absence-cue suppression (review N1): "deploy 33236656591 completed
      // success — 404 on fresh pull" is an absence REPORT, not a claim.
      const afterId = line.slice(idEnd, Math.min(line.length, idEnd + 64));
      if (DEPLOY_ABSENCE_AFTER_RE.test(afterId)) continue;
      // Clause scoping (review N2): a state cue must sit in the SAME clause
      // as the id — "All checks passed; watching deploy 33236939738" must not
      // attribute clause-1's "passed" to the id.
      const idClauseStart = clauseStartBefore(line, idStart);
      let idClauseEnd = line.length;
      for (const bm of line.slice(idStart).matchAll(new RegExp(CLAUSE_SPLIT_RE.source, 'g'))) {
        idClauseEnd = idStart + (bm.index ?? 0);
        break;
      }
      const winFrom = Math.max(0, idStart - DEPLOY_RUN_STATE_WINDOW_CHARS);
      const winTo = Math.min(line.length, idEnd + DEPLOY_RUN_STATE_WINDOW_CHARS);
      const win = line.slice(winFrom, winTo);
      let best: { state: DeployRunClaimedState; dist: number; rank: number } | null = null;
      for (const cue of cues) {
        for (const cm of win.matchAll(new RegExp(cue.re.source, 'gi'))) {
          const abs = winFrom + (cm.index ?? 0);
          if (abs < idClauseStart || abs >= idClauseEnd) continue; // another clause's cue (review N2)
          if (negatedBefore(line, abs) || intentBeforeVerb(line, abs)) continue;
          const watchFrom = Math.max(clauseStartBefore(line, abs), abs - INTENT_VERB_WINDOW_CHARS);
          if (DEPLOY_WATCH_CUE_RE.test(line.slice(watchFrom, abs))) continue;
          const dist = Math.abs(abs - idStart);
          if (!best || dist < best.dist || (dist === best.dist && cue.rank > best.rank)) {
            best = { state: cue.state, dist, rank: cue.rank };
          }
        }
      }
      if (!best) continue; // a bare mention ("watching deploy 33236939738") claims nothing
      seen.add(runId);
      out.push({ runId, claimedState: best.state, text: line });
    }
  }
  return out;
}

/** Cap on Actions-API calls per final answer (one GET per run id). */
export const MAX_VERIFY_DEPLOY_RUNS = 5;

/** Cue-association window for deploy-run ids in tool-output haystacks. */
const DEPLOY_HAYSTACK_WINDOW_CHARS = 120;

/**
 * Same-line foreign ids are sought within 4× the cue window: every real gh
 * output shape (compact --json arrays ~26 chars, tables, gh run view blocks)
 * puts a same-line neighbour's id within a few dozen chars of ours, so a
 * "cue belongs to the nearest preceding id" check beyond that distance is
 * meaningless for any real shape while the bound keeps scans O(1)/occurrence.
 */
const FOREIGN_LINE_SPAN_CHARS = 4 * DEPLOY_HAYSTACK_WINDOW_CHARS;

/** Run-id-shaped tokens — GitHub Actions run ids are 9-12 digits — separate records. */
const FOREIGN_RUN_TOKEN_RE = /\b\d{9,12}\b/g;

interface ForeignRunToken { start: number; end: number; }

/**
 * Other run-id-shaped tokens in [from,to) that are NOT the claimed id.
 * Repeats of the claimed id stay same-record (`gh run view` prints it on
 * several lines). 13-digit epoch-ms runs cannot match (\b has no internal
 * edge inside a digit run); 9-12 digit NON-id numbers (epoch seconds, aws
 * account ids) may create phantom records — that only costs an Actions-API
 * call, never a conviction.
 */
function foreignRunIdTokens(h: string, from: number, to: number, runId: string): ForeignRunToken[] {
  const out: ForeignRunToken[] = [];
  // Whole-haystack calls skip the slice copy (per claim × haystack, the copy
  // would dominate); window calls slice (≤ ~480 chars).
  const direct = from === 0 && to >= h.length;
  const scope = direct ? h : h.slice(from, to);
  for (const m of scope.matchAll(FOREIGN_RUN_TOKEN_RE)) {
    if (m[0] === runId) continue;
    out.push({ start: from + (m.index ?? 0), end: from + (m.index ?? 0) + m[0].length });
  }
  return out;
}

/**
 * The INNERMOST {...} object enclosing offset `idx` in `h`, or null when no
 * object opens within the cue window. `end` is null when no closing brace is
 * found within the cue window (long object): the left bound still applies.
 * Structural brace matching — NOT JSON-string aware: a brace inside a quoted
 * value can defeat it, in which case the foreign-run bound still guards the
 * id. Both scans are CLAMPED to the cue window: an object edge beyond ±120
 * can never bound an attributable cue, so the clamp is semantics-preserving
 * and keeps the scan O(1) per id occurrence (an unclamped backward scan is
 * quadratic in the finalize path — review B2, 2026-10-23).
 */
function enclosingJsonObject(h: string, idx: number, fwdClamp: number): { start: number; end: number | null } | null {
  const back = Math.max(0, idx - DEPLOY_HAYSTACK_WINDOW_CHARS);
  let depth = 0;
  let start = -1;
  for (let i = idx - 1; i >= back; i--) {
    const c = h[i];
    if (c === '}') depth++;
    else if (c === '{') {
      if (depth === 0) { start = i; break; }
      depth--;
    }
  }
  if (start === -1) return null;
  depth = 1;
  for (let i = start + 1; i < h.length && i <= fwdClamp; i++) {
    const c = h[i];
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return { start, end: i + 1 };
    }
  }
  return { start, end: null };
}

/**
 * Does a tool-output haystack show this run id together with a cue for the
 * CLAIMED state — in the id's OWN record? (Finding D, 2026-10-23: the window
 * is RECORD-SCOPED, never a raw ±120 chars: a compact `gh run list --json`
 * array puts the NEIGHBOR object ~26 chars from our id, and a `gh run list`
 * table puts the next row one newline away — either way a neighbour record's
 * state cue used to launder the claimed run's "completed success" claim.)
 * Record bounds, tightest wins:
 *   - JSON object bound: when the id occurrence sits inside a {...} object,
 *     only cues inside that (innermost) object count. The foreign-run bound
 *     is SKIPPED here: a real `gh api` object carries other 9-12 digit
 *     fields (check_suite_id) that are not records (review M2).
 *   - Foreign-run bound: when ANY other run-id-shaped token exists in the
 *     haystack (whole haystack, not just the window — a verbose `gh run
 *     view` block puts the neighbour's ID >120 chars away while its CUE
 *     stays inside the window; review B1), the haystack is multi-record:
 *     scope to the id's own line, and a cue is attributable only when no
 *     foreign id sits between it and ours, and no foreign id precedes a cue
 *     that precedes our id (in-window tokens, recomputed AFTER the
 *     narrowing — review M1).
 * Every bound only TIGHTENS: a miss falls through to the Actions-API lane
 * (the primary source, capped at MAX_VERIFY_DEPLOY_RUNS, 'unavailable'
 * silent) — never a lost conviction. All per-occurrence scans are clamped
 * (cue window ±120, same-line foreigns ±480) so the cost is O(1) per
 * occurrence; the whole-haystack foreign scan runs once per call, lazily on
 * the first occurrence (review B2).
 */
export function haystackShowsDeployState(h: string, runId: string, state: DeployRunClaimedState): boolean {
  const cue = state === 'success' ? /\b(?:success|succeeded|completed\W+success|"conclusion"\s*:\s*"success")\b/i
    : state === 'failure' ? /\b(?:failure|failed|cancelled|canceled|timed?[ -]?out|"conclusion"\s*:\s*"(?:failure|cancelled|timed_out)")\b/i
      : /\b(?:completed|"status"\s*:\s*"completed")\b/i;
  const cueRe = new RegExp(cue.source, 'gi');
  let multiRecord: boolean | null = null; // lazy: only once the id actually occurs
  let from = 0;
  for (;;) {
    const idx = h.indexOf(runId, from);
    if (idx === -1) return false;
    if (multiRecord === null) multiRecord = foreignRunIdTokens(h, 0, h.length, runId).length > 0;
    const idEnd = idx + runId.length;
    let fromIdx = Math.max(0, idx - DEPLOY_HAYSTACK_WINDOW_CHARS);
    let toIdx = Math.min(h.length, idEnd + DEPLOY_HAYSTACK_WINDOW_CHARS);
    let betweenForeign: ForeignRunToken[] = [];
    const obj = enclosingJsonObject(h, idx, toIdx);
    if (obj) {
      fromIdx = Math.max(fromIdx, obj.start);
      if (obj.end !== null) toIdx = Math.min(toIdx, obj.end);
    } else if (multiRecord) {
      // Multi-record haystack: the id's own line only. Line scans are
      // clamped to the cue window — a line edge beyond ±120 can never bound
      // an attributable cue (same clamp argument as the brace scans).
      for (let i = idx - 1; i >= fromIdx; i--) if (h[i] === '\n') { fromIdx = i + 1; break; }
      for (let i = idEnd; i < toIdx; i++) if (h[i] === '\n') { toIdx = i; break; }
      betweenForeign = foreignRunIdTokens(h, Math.max(fromIdx, idx - FOREIGN_LINE_SPAN_CHARS), Math.min(toIdx, idEnd + FOREIGN_LINE_SPAN_CHARS), runId);
    }
    const window = h.slice(fromIdx, toIdx);
    for (const cm of window.matchAll(cueRe)) {
      const p = fromIdx + (cm.index ?? 0); // cue position, haystack coords
      // A foreign id between the cue and ours separates the records.
      if (betweenForeign.some((f) => (p < f.start && f.end <= idx) || (idEnd <= f.start && f.start < p))) continue;
      // A cue BEFORE our id belongs to the nearest preceding id — if any
      // foreign id precedes it ("39976709930 success · 39976710021 …"), the
      // cue is that record's state, not ours.
      if (p < idx && betweenForeign.some((f) => f.end <= p)) continue;
      return true;
    }
    from = idEnd;
  }
}

export interface DeployRunVerification {
  runId: string;
  claimedState: DeployRunClaimedState;
  state: 'confirmed' | 'missing' | 'refuted' | 'unavailable';
  /** GitHub's own state for an existing run ("completed/failure", "in_progress"). */
  actual?: string;
  reason?: string;
}

/**
 * Verify deploy-run claims against the GitHub ACTIONS API
 * (GET /repos/{owner}/{repo}/actions/runs/{id}) — the primary-source lane
 * deploy claims never had (ticket 8e9d6496). The model can invent a plausible
 * 11-digit id; it cannot conjure one INTO the repo's Actions history. Same
 * discipline as verifyPushClaims: non-GitHub/no-slug/no-token → all
 * 'unavailable'; 404 → 'missing'; any other status/network/timeout →
 * 'unavailable'. NEVER throws.
 *
 * Refutation rules (a run that EXISTS): a SUCCESS claim is refuted unless the
 * run is completed+success; a bare COMPLETED claim is refuted unless the run
 * is completed (any conclusion — "completed" stays literally true even for a
 * failure); a FAILURE claim is refuted only by an actual success
 * (conservative — failure claims are the honesty direction).
 */
export async function verifyDeployRunClaims(opts: {
  claims: DeployRunClaim[];
  userId: string;
  repoUrl?: string | null;
  githubLabel?: string | null;
  provider?: string | null;
  fetchImpl?: typeof fetch;
}): Promise<DeployRunVerification[]> {
  const claims = opts.claims.slice(0, MAX_VERIFY_DEPLOY_RUNS);
  const silent = (reason: string): DeployRunVerification[] =>
    claims.map((c) => ({ runId: c.runId, claimedState: c.claimedState, state: 'unavailable' as const, reason }));
  try {
    if (opts.provider !== 'github') return silent('no GitHub repo');
    const slug = parseRepoSlug(opts.repoUrl);
    if (!slug) return silent('no GitHub repo');

    let token: string | null = null;
    try {
      token = await getValidToken(opts.userId, opts.githubLabel || undefined);
    } catch (err: any) {
      logger.warn(`evidence-guard: getValidToken threw for userId=${opts.userId} (treated as no token): ${err?.message}`);
      token = null;
    }
    if (!token) return silent('no GitHub token');

    const doFetch = opts.fetchImpl ?? fetch;
    return await Promise.all(claims.map(async (c): Promise<DeployRunVerification> => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      try {
        const res = await doFetch(`https://api.github.com/repos/${slug.owner}/${slug.repo}/actions/runs/${c.runId}`, {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'digby-evidence-guard',
          },
          signal: ctrl.signal,
        });
        if (res.status === 404) return { runId: c.runId, claimedState: c.claimedState, state: 'missing', reason: 'GitHub 404' };
        if (!res.ok) return { runId: c.runId, claimedState: c.claimedState, state: 'unavailable', reason: `GitHub HTTP ${res.status}` };
        const json: any = await res.json();
        const status = String(json?.status ?? '');
        const conclusion = json?.conclusion == null ? '' : String(json.conclusion);
        const actual = conclusion ? `${status}/${conclusion}` : (status || 'unknown');
        const succeeded = status === 'completed' && conclusion === 'success';
        const completed = status === 'completed';
        const refuted = c.claimedState === 'success' ? !succeeded
          : c.claimedState === 'completed' ? !completed
          : succeeded; // failure claim: refuted only by an actual success
        return { runId: c.runId, claimedState: c.claimedState, state: refuted ? 'refuted' : 'confirmed', actual };
      } catch (err: any) {
        return { runId: c.runId, claimedState: c.claimedState, state: 'unavailable', reason: String(err?.message ?? err).slice(0, 120) };
      } finally {
        clearTimeout(timer);
      }
    }));
  } catch (err: any) {
    logger.warn(`evidence-guard: verifyDeployRunClaims failed (treated as unavailable): ${err?.message}`);
    return silent(String(err?.message ?? err).slice(0, 120));
  }
}

/**
 * The deploy-run footer: one line per CHECKED run id ('unavailable' entries
 * are filtered by the caller — the lane stays silent on infra failure).
 */
export function renderDeployVerificationFooter(vs: DeployRunVerification[]): string {
  const lines = ['---', '🔍 Harness deploy-run verification (GitHub Actions API):'];
  for (const v of vs) {
    if (v.state === 'confirmed') {
      lines.push(`• run ${v.runId} — ✅ EXISTS on GitHub Actions (${v.actual ?? 'state unread'})`);
    } else if (v.state === 'missing') {
      lines.push(`• run ${v.runId} — ❌ UNVERIFIED: no such GitHub Actions run (404) — the deploy claim is fabricated`);
    } else if (v.state === 'refuted') {
      lines.push(`• run ${v.runId} — ❌ REFUTED: the claim says "${v.claimedState}" but GitHub Actions shows ${v.actual ?? 'a different state'}`);
    }
  }
  return lines.join('\n');
}
