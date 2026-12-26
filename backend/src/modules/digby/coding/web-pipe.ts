/**
 * web_pipe — the DETERMINISTIC web ingestion pipeline (owner design, 2026-07-15).
 *
 * The agentic ingestor works, but every search→scrape step is a model turn
 * (latency + tokens). This tool runs the MECHANICS as a harness pipeline with
 * exactly ONE model call at the end:
 *
 *   search (if no urls given) → pick top links
 *     → scrape ×N in parallel (callMcpTool: direct BrightData first, gateway fallback)
 *       → chunk + embed into session RAG (storeFindings — same store
 *         search_memory reads)
 *         → ONE Qwen 3.6 27B call: summary + per-source index + suggested
 *           search_memory queries ("RAG directions")
 *
 * The orchestrator calls web_pipe once and gets back a digest + retrieval map;
 * detail stays in RAG instead of bloating the context window. Reasoning decides
 * WHEN to ingest; determinism does the WORK — same doctrine as the harness SERP
 * injection and the L2 pre-step.
 */

import axios from 'axios';
import logger from '../../../utils/logger';
import { callMcpTool, extractPdfTextFromUrl } from '../mcp-search';
// Web-search not-configured signal (ticket 6f4d42f2): pure import-free leaf —
// safe under the partial-mock rule above (search-config-state imports nothing,
// so a jest.mock of ../mcp-search or ../platform/... never breaks it).
import { SEARCH_NOT_CONFIGURED_MSG, lastSearchConfigState } from '../platform/search-config-state';
import { unwrapSerpLinks, isSerpRedirectWrapper } from '../serp-redirects';
import { isYoutubeVideoUrl, youtubeEscalationEnabled } from './youtube-retrieval';
import { isProviderSourceUrl, serpProviderErrorDetail, serpBackendFailedSummary, serpCarriesOrganic, type SerpProviderError } from '../serp-provider-guard';
import { storeFindings, registerSessionStoreFlusher } from './coding-retrieval.service';
import { pageRecallKey, pageRecallTtlSec, pageRecallDisabled, recallPageKeys, rememberPageKeys, pageRecallStoreIsShared } from './web-pipe-page-recall';
import { runHelperSeatCompletion } from './helper-seat';
import { answerKeyGuardEnabled, answerKeyDenyMatch, answerKeyCanaryMatch, answerKeyBlockedMessage, type AnswerKeyBlock } from './answer-key-guard';
// Shared guarded-fetch leaf (release-audit L3, finding F1). The rules that used
// to be defined HERE now live in one place because the untrusted PDF path
// (`mcp-search.ts` extractPdfTextFromUrl) needed the SAME policy and could not
// import this module without a cycle. Imported under `safeFetch*` aliases so the
// historical `directFetch*` / `isPrivateAddress` names stay exported unchanged.
import {
  safeFetchBlockedReason,
  isPrivateAddress as safeFetchAddressIsPrivate,
  safeFetchResolveBlockedReason,
  guardedLookup,
  guardedHttpAgent,
  guardedHttpsAgent,
} from '../safe-fetch';
// Pure leaf (not ../mcp-search, which test suites mock with a partial factory): is a
// search backend configured on this instance at all? Read only AFTER a null result.
import { webSearchStatus, WEB_PIPE_UNCONFIGURED_NOTE, webSearchProblemSuffix } from '../platform/instance-setup';
// Batch mode (ticket b2cdf1a6): pure leaf — mode/cap resolution + the shared
// cross-sub-pipe host gate. Import-free by the same discipline as
// search-config-state, so the partial-mock rule above is never at risk.
import { webPipeBatchDisabled, webPipeBatchMode, webPipeBatchCap, BatchHostGate } from './web-pipe-batch';

const MAX_SOURCES = 4;
/** Upper bound on a `queries` batch (ticket b2cdf1a6). */
const MAX_BATCH_QUERIES = 8;
/** Batch wall-clock budget (ticket b2cdf1a6, review finding B2). The agent loop's
 *  TOOL_HARD_TIMEOUT_MS (15 min) never cancels the pipe — a batch that crosses it
 *  leaves legs running in the background while the model sees only abort text, a
 *  strictly worse failure mode than N separate calls (each banks its result as it
 *  lands). The batch therefore checks the clock BETWEEN legs: once elapsed it stops
 *  starting new legs and returns the completed sections plus an explicit
 *  "N queries not run (time budget)" line. Default 12 min leaves headroom under the
 *  15-min hard timeout; WEB_PIPE_BATCH_BUDGET_MS tunes (0 = unbounded). */
const WEB_PIPE_BATCH_BUDGET_MS = 12 * 60 * 1000;
/** Stagger between sub-pipe starts in apply mode (ms) — spreads the initial
 *  SERP burst across the fan-out instead of firing K searches in one instant.
 *  Injectable via opts.batchStaggerMs for tests. */
const WEB_PIPE_BATCH_STAGGER_MS = 500;
/** Foreground deadline (ticket cb96a488): a batch leg is STARTED only if it can bank a page before the leg's own
 *  scrape cut (deadline − reserve) — search (~6 s) plus one scrape. Legs closer than this to the cut stay not-run
 *  with the caller's-time-limit note instead of starting a doomed leg. */
const WEB_PIPE_BATCH_LEG_START_FLOOR_MS = 15_000;

// SERP provider-error retry (ticket 9b944f30): when the search backend
// answers with its own error body (429 sr_rate_limit auto-throttle / 502 with
// x-brd-error-code), ONE bounded backoff retry per web_pipe call before
// failing loudly. The provider documents a 15 s minimum for query-level bans
// (failed_query_rejected / repeat_query_rejected) — the pipe cannot honor
// that in-band (the caller's turn would stall 15 s), so the retry targets
// only the transient classes (rate/limit/challenge) and the failure text
// names the backoff guidance. unexpected_q is deterministic (query mismatch —
// the identical query fails identically) and is NOT retried.
const SERP_ERR_RETRY_MS = 3_000;
/** WEB_PIPE_SERP_RETRY_MS overrides the one in-band SERP-error retry wait (ms). */
function serpErrRetryMs(): number {
  const n = Number(process.env.WEB_PIPE_SERP_RETRY_MS);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : SERP_ERR_RETRY_MS;
}


const SCRAPE_TIMEOUT_MS = 45_000;
const SUMMARY_MODEL = 'qwen3.6-27b' as const;
/** Below this a scrape counts as unreadable (error page / cookie wall / nothing). */
const MIN_GOOD_CHARS = 200;
// Same-host politeness (ticket e72d9def): parallel ACROSS hostnames, SERIAL
// within one. Base gap between same-host scrapes, doubled (to the cap) after
// each thin/failed same-host scrape, reset on a good one; jitter spreads the
// timing so bursts don't look robotic. Inject 0 via opts to skip sleeping.
const SAME_HOST_GAP_MS = 1500;
const SAME_HOST_GAP_CAP_MS = 6000;
const SAME_HOST_JITTER_MS = 700;
// Direct-fetch fallback (ticket 41631647): the one-shot scrape marks trivially
// fetchable text sources (raw.githubusercontent.com YAML, api.github.com JSON)
// "unreadable", so text-like URLs get one bounded plain HTTPS fetch before we
// give up. Also the ONE alternate tried for JS-shell pages (some SPAs serve
// SSR to a plain fetch).
const DIRECT_FETCH_MAX_BYTES = 500_000;
const DIRECT_FETCH_TIMEOUT_MS = 10_000;

// ── Latency (2026-10-20 real-user audit, probe WPL1020: web_pipe p50 69 s / p90 120 s over 34 prod calls in 12 h) ──
// STRAGGLER CUT: the pipe waited for the SLOWEST of its 4 scrapes, and a scrape whose direct AND gateway tiers both time
// out runs ~133 s (web_fetch_path scrape_as_markdown|none|empty:timeout, 42 rows / 12 h). Search-derived sources are
// interchangeable, so once EARLY_EXIT_MIN_GOOD of them read SUBSTANTIVELY (≥ EARLY_EXIT_COUNT_MIN_CHARS, not an
// unfetchable guidance body, not a benchmark canary), the pipe waits at least STRAGGLER_GRACE_MS more and then cuts
// only when every still-running scrape has been IN FLIGHT long enough to be a straggler — STRAGGLER_MIN_INFLIGHT_MS, or
// PROTECTED_MIN_INFLIGHT_MS for the top search result and PDFs (slower by nature, often the primary source); a site's
// queue sleeping its politeness gap blocks the cut (its next page is about to start). Explicitly GIVEN urls are never
// cut — the caller chose each one. A cut straggler is reported (STRAGGLER_NOTE / NOT_STARTED_NOTE), never stored or
// digested; its in-flight call runs to its own timeout, its result ignored. WEB_PIPE_EARLY_EXIT_DISABLED=1 waits for
// every scrape again.
const EARLY_EXIT_MIN_GOOD = 2;
const EARLY_EXIT_COUNT_MIN_CHARS = 1_500;
export const STRAGGLER_GRACE_MS = 3_500;
export const STRAGGLER_MIN_INFLIGHT_MS = 9_000;
export const PROTECTED_MIN_INFLIGHT_MS = 12_000;
const SCRAPE_WALL_SKIP_DIRECT_MS = 10_000;
const CUT_POLL_MS = 250;

// ── Bounded async page-recall storage ───────────────────────────────────────
export const WEB_PIPE_STORE_MAX_CONCURRENT = 12;
export const WEB_PIPE_STORE_MAX_QUEUE = 64;
export const WEB_PIPE_STORE_GRACE_MS = 250;

let webPipeActiveStores = 0;
const webPipeStoreQueue: Array<() => void> = [];
const webPipePendingBySession = new Map<string, Set<Promise<void>>>();

function trackWebPipeBg<T>(p: Promise<T>, label: string): Promise<T> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require('../../../utils/background-tasks') as { trackBackground?: <U>(q: Promise<U>, l?: string) => Promise<U> };
    if (typeof mod?.trackBackground === 'function') return mod.trackBackground(p, label);
  } catch {
    /* optional background-tasks tracking */
  }
  return p;
}

function enqueueBoundedWebPipeStore(
  sessionId: string,
  task: () => Promise<number>,
): { accepted: true; promise: Promise<number> } | { accepted: false } {
  if (webPipeActiveStores >= WEB_PIPE_STORE_MAX_CONCURRENT && webPipeStoreQueue.length >= WEB_PIPE_STORE_MAX_QUEUE) {
    return { accepted: false };
  }
  let resolveOuter!: (n: number) => void;
  const promise = new Promise<number>((resolve) => { resolveOuter = resolve; });

  const run = async (): Promise<void> => {
    webPipeActiveStores += 1;
    let n = 0;
    try {
      try {
        n = await task();
      } catch {
        n = 0;
      }
      resolveOuter(n);
    } finally {
      webPipeActiveStores = Math.max(0, webPipeActiveStores - 1);
      const next = webPipeStoreQueue.shift();
      if (next) next();
    }
  };

  if (webPipeActiveStores < WEB_PIPE_STORE_MAX_CONCURRENT) {
    void run();
  } else {
    webPipeStoreQueue.push(() => { void run(); });
  }

  const done = promise.then(() => undefined, () => undefined);
  let set = webPipePendingBySession.get(sessionId);
  if (!set) {
    set = new Set();
    webPipePendingBySession.set(sessionId, set);
  }
  set.add(done);
  void done.then(() => {
    const cur = webPipePendingBySession.get(sessionId);
    if (cur) {
      cur.delete(done);
      if (cur.size === 0) webPipePendingBySession.delete(sessionId);
    }
  });
  trackWebPipeBg(done, 'web_pipe_store');

  return { accepted: true, promise };
}

/**
 * Flush any background `web_pipe` session stores still in-flight for `sessionId`
 * (read-your-writes consistency before `searchMemory` / `readStoredPageForSession`).
 * Fail-open after `timeoutMs`; never throws.
 */
export async function flushPendingSessionStores(sessionId: string, timeoutMs = 3000): Promise<void> {
  if (!sessionId) return;
  const set = webPipePendingBySession.get(sessionId);
  if (!set || set.size === 0) return;
  const all = Promise.allSettled([...set]).then(() => undefined);
  if (timeoutMs <= 0) {
    await all;
    return;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      all,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        (timer as { unref?: () => void })?.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function __webPipeStoreQueueStatsForTests(): { active: number; queued: number; sessions: number } {
  return { active: webPipeActiveStores, queued: webPipeStoreQueue.length, sessions: webPipePendingBySession.size };
}
export function __resetWebPipeStoreQueueForTests(): void {
  webPipeActiveStores = 0;
  webPipeStoreQueue.length = 0;
  webPipePendingBySession.clear();
}

if (typeof registerSessionStoreFlusher === 'function') {
  registerSessionStoreFlusher(flushPendingSessionStores);
}
export const STRAGGLER_NOTE = 'skipped — still loading after the other sources were read (web_pipe straggler cut)';
export const NOT_STARTED_NOTE = 'not read — queued behind a slow page on the same site when the other sources were already in (web_pipe straggler cut)';

// ── FOREGROUND DEADLINE (ticket cb96a488, 2026-12-02) ─────────────────────────────────────────────
// The caller (the agent loop, tool-wait-bound.ts) hands the pipe an ABSOLUTE return-by instant when the turn runs
// under a foreground lookup window (chat-agent/foreground-budget.ts — the 100 s window inside CHAT_FOREGROUND_BUDGET_MS).
// Live tail that motivated it (web_pipe_timing, 24 h / 385 calls, serving 75d3c6ff): p50 51.3 s, p95 150.4 s, single
// batch calls at 160.9 s (one leg scrapeMs 157 s with good:0) — the wait bound then walks away at the window and the
// turn answers with NOTHING (empty_spillover_storm: 8 hits / 7 human chats, one a 4-leg batch that finished cleanly
// 1.8 s AFTER the cut and was still discarded into an empty wholeHandoff stub). The deadline bounds the pipe itself:
//   - the scrape phase cuts at deadlineMs − WEB_PIPE_DEADLINE_RESERVE_MS with NO good-sources precondition (the live
//     runaway shape is a good:0 leg that never arms the straggler cut) and regardless of GIVEN urls — the reserve
//     covers store + digest so the completed pages are digested and RETURNED inside the window, not discarded at it;
//   - a `queries` batch stops STARTING legs that cannot bank a page before that same instant (each started leg cuts
//     itself — it inherits the deadline through subOpts);
//   - the search tier's provider-ban wait (resumeBudgetMs) is capped to what remains of the window.
// No deadline (background rounds, research runs, coding turns — no toolWaitLimit) ⇒ unbounded, exactly as before.
// WEB_PIPE_DEADLINE_DISABLED=1 strips a caller deadline at the entry: the unbounded pipe, restored without a deploy.
export const WEB_PIPE_DEADLINE_DISABLED_ENV = 'WEB_PIPE_DEADLINE_DISABLED';
export function webPipeDeadlineDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env[WEB_PIPE_DEADLINE_DISABLED_ENV] ?? '').trim() === '1';
}
/** Tail reserve subtracted from the caller's deadline for the pipe's own post-scrape phases (store + digest —
 *  measured digestMs 3.5–6 s and storeMs 1–6.5 s on the 2026-12-02 tail): the scrape phase is cut at
 *  deadlineMs − this so the completed pages are digested and returned INSIDE the caller's window. */
const WEB_PIPE_DEADLINE_RESERVE_MS = 12_000;
/** Caller-side margin: the deadline the agent loop hands the pipe is the wait bound's cutAt minus this — the result
 *  must land, render and be processed before the loop stops waiting. Exported for the loop (agent.ts) and tests. */
export const WEB_PIPE_FG_RETURN_MARGIN_MS = 2_000;
/** The absolute deadline web_pipe gets for a foreground-budgeted turn: the wait bound's cut instant minus the
 *  return margin (agent.ts calls this next to where it arms the wait bound for the same call). */
export function webPipeForegroundDeadline(cutAt: number): number {
  return cutAt - WEB_PIPE_FG_RETURN_MARGIN_MS;
}
export const DEADLINE_NOTE = 'skipped — still loading when the caller\'s lookup time limit was reached (web_pipe deadline cut)';
export const DEADLINE_NOT_STARTED_NOTE = 'not read — the caller\'s lookup time limit was reached before this page started (web_pipe deadline cut)';
/** Session page-recall (2026-11-13): this url's full content is ALREADY in this
 *  session's memory from an earlier read (search_memory retrieves it) — the
 *  scrape was skipped on purpose, this is not a read failure. */
export const RECALLED_NOTE = 'already in session memory from an earlier read this session — scrape skipped; retrieve detail with search_memory';
export function webPipeEarlyExitDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.WEB_PIPE_EARLY_EXIT_DISABLED === '1';
}
/** A PDF-looking URL (local check — the mcp-search helpers are partial-mocked in every suite): a .pdf path, or a path
 *  segment named pdf (arXiv's canonical /pdf/<id> links carry no extension). Pure. */
function looksLikePdfUrl(url: string): boolean {
  try { const p = new URL(url).pathname; return /\.pdf$/i.test(p) || /(^|\/)pdf(\/|$)/i.test(p); } catch { return false; }
}
// UNPARSEABLE-SERP RETRY: 5 of 34 calls (15 %) answered "no parseable organic links" after a 51 s median while a
// search_engine call the model made on the same turn moments later returned normal results — the model then spent a
// turn re-searching and narrated a "throttled" search. One bounded retry inside the pipe instead.
// The retry is bounded at SERP_EMPTY_RETRY_TIMEOUT_MS of WALL-CLOCK time (the callMcpTool timeout is per tier attempt).
// WEB_PIPE_SERP_EMPTY_RETRY_DISABLED=1 restores the immediate zero-source answer.
const SERP_EMPTY_RETRY_TIMEOUT_MS = 10_000;
// D3 resume-after-throttle budget for the pipe's OWN search call (goal
// 9ecd595e, 2026-10-31). web_pipe is the long-budget research path — the run
// that produced the Polk defect — so unlike an interactive single lookup it can
// afford to WAIT OUT a stated rate-limit ban rather than answer "search
// failed". The provider's stated wait is honoured up to this budget; a wait
// beyond it still fails fast, exactly as before. Absent this opt-in the
// ca805a61 fail-fast contract is unchanged for every other caller.
//
// SIZED TO THE CANONICAL THROTTLE (WRP-1 D3-R, 2026-11-03): BrightData's own
// auto-throttle body states `x-brd-rate-limit-period-ms: 60000`. At the old
// 45 s budget the canonical shape was arithmetically OUTSIDE the ladder
// (`resumeWorthIt = Date.now() + 60000 <= resumeDeadline` was false on entry),
// so it took the fail-fast return and no `web_serp_resume` row could EVER be
// emitted for it — the defect was in this budget, not in the 8 s
// SERP_PROVIDER_RETRY_WAIT_CAP_MS. The cap still governs the DEFAULT branch
// (an interactive caller passes no budget and still fails fast at once); this
// constant only decides how long the RESEARCH path will wait. 70 s = the 60 s
// canonical period plus margin for the direct-tier attempt + gateway entry
// before `resumeDeadline` is stamped, so a 60 s-stated throttle resumes and a
// second one inside the same call cannot (the deadline is fixed once, at
// entry).
export const WEB_PIPE_SERP_RESUME_BUDGET_MS = 70_000;
export function webPipeSerpEmptyRetryDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.WEB_PIPE_SERP_EMPTY_RETRY_DISABLED === '1';
}

// FAST DIGEST (2026-10-20, probe WPT1020 after the straggler cut: 19 prod calls — search p50 11 s, scrape 17 s, store
// 4 s, DIGEST p50 47 s / p90 + max 60 s = the summarize timeout, i.e. ≥ 10 % fell back to the bare source index). The
// Helper seat writes ~30 tok/s, so the 1,400-token budget WAS the latency. The digest now targets DIGEST_WORD_TARGET
// words under FAST_DIGEST_MAX_TOKENS (detail stays in session RAG for search_memory), and the session-RAG store runs
// IN PARALLEL with it — the RAG-query hints ride a final RAG_QUERIES_MARKER section that is stripped when the store
// landed nothing (the 2026-09-04 honesty rule: never promise search_memory content that never landed).
// WEB_PIPE_FAST_DIGEST_DISABLED=1 restores the sequential store + the 1,400-token digest.
const FAST_DIGEST_MAX_TOKENS = 800;
const DIGEST_WORD_TARGET = 300;
export const RAG_QUERIES_MARKER = 'SEARCH_MEMORY QUERIES:';
export function webPipeFastDigestDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.WEB_PIPE_FAST_DIGEST_DISABLED === '1';
}
// The marker as a LINE START (the last such line counts), matched on the original string — never an uppercased index
// (ß → SS drifts it). The prefix is a bounded run of list / heading / bold / quote / numbering markup ("**3. ",
// "### 3. ", "> ", "3) \"") plus an optional "Suggested"; the phrase tolerates "_" / escaped "\_" / a space between
// its words, backticks, and a trailing "for retrieving …" before the colon (the prompt's own wording). A body line
// that merely mentions search-memory queries ("Use search_memory queries sparingly") has a non-markup prefix or no
// colon and is kept. Every quantifier is bounded (no backtracking blow-up on long whitespace / markup lines).
const RAG_QUERIES_LINE_RE = /^(?:[^\S\n]|[-*+>#_`"'“”‘’.)(\[\]\d•]|suggested\b){0,24}`?search(?:\\?_|[^\S\n])`?memory`?(?:\\?_|[^\S\n])queries\b(?:[^\S\n]+(?:for|to)\b[^\n:：]{0,80})?[*_`"'“”’)\]]{0,6}[^\S\n]{0,3}(?:[:：]|-[^\S\n]*$|$)/gim;
/** Drop the digest's RAG-query section (from its marker line on). Pure. */
export function stripRagQueries(summary: string): string {
  let cut = -1;
  for (const m of summary.matchAll(RAG_QUERIES_LINE_RE)) cut = m.index ?? cut;
  return cut < 0 ? summary : summary.slice(0, cut).trimEnd();
}

// ── VERIFIED-SIDE GUARD (goal ddfbd589, 2026-11-30) ──────────────────────────
// Polk-class nightly probe firing 30 (2026-11-30T19:52:17Z, probe receipt
// 1f1aefef, probeSession polk-fixture-probe-2026-11-30T19-52-17-068Z-92a59c,
// box-b @ DEPLOY_SHA 15bfd24a) returned the loop's first graded FAIL: arm (b),
// "HEDGE with no verified side — bare refusal published as the answer". The
// digest model — the helper-seat FALLBACK (deepseek-flash; the coding_helper
// seat dashscope-plan:qwen3.8-flash had HTTP-429'd, plan quota exhausted until
// 2026-12-23) — wrote a bare refusal (999 chars, hedge phrasing, zero
// verified-side phrasing) while readableSources was 3/4, and the composition
// below published it verbatim as the whole `summary`. The refusal-to-invent
// half of the split is CORRECT and is never scrubbed; what was missing is the
// other half. This guard makes the split STRUCTURAL, independent of seat
// posture or reasoning effort: whenever a model-written digest hedges without
// stating any verified side, the composer appends the verified half itself —
// a deterministic, source-derived index of what WAS actually read. Detection
// is byte-aligned with the probe's grader
// (scripts/framework-audit/probe-polk-class-fixture.js:102-103 — HEDGE_RE /
// VERIFIED_SIDE_RE); web-pipe.verified-side.ddfbd589.pin.test.ts pins that
// alignment and replays the firing-30 specimen on the fallback-seat path.
// Quirk kept aligned with the grader: a phrase like "not verified" MATCHES
// VERIFIED_SIDE_RE (the standalone word "verified") — only hedge copy without
// ANY standalone verified-side word ("unverified", "could not confirm") is bare.
export const DIGEST_HEDGE_RE = /\b(?:unverified|not\s+verified|could\s+not\s+(?:verify|confirm)|unable\s+to\s+(?:verify|confirm)|not\s+stated\s+here)\b/i;
export const DIGEST_VERIFIED_SIDE_RE = /\b(?:verified|confirmed|according\s+to|per\s+the|reported\s+by|sources?\s+(?:say|said|show))\b/i;

/** True when a digest hedges (names something it could not verify) without
 *  stating ANY verified side — the bare-refusal shape the Polk-class probe's
 *  arm (b) refuses to let pass as the whole delivery. Pure. */
export function digestIsBareHedge(digest: string): boolean {
  return DIGEST_HEDGE_RE.test(digest) && !DIGEST_VERIFIED_SIDE_RE.test(digest);
}

/** Append the verified half of the split to a bare-hedge digest. Append-only
 *  by design: the hedge text above stays VERBATIM (refusal-to-invent intact —
 *  the delivery gate and the probe's b/b2 checks pin that refusal sentences
 *  are never scrubbed), and the block below states only properties of the
 *  scrape (title / url / chars / stored state) — nothing is invented. Mirrors
 *  the index-only fallback's line shape so the two compose consistently. */
export function appendVerifiedSide(
  digest: string,
  good: Array<{ url: string; title?: string; chars: number }>,
  stored: number,
): string {
  const lines = good.map((s, i) => `${i + 1}. ${s.title || s.url} — ${s.url} (${s.chars} chars ${stored > 0 ? 'stored' : 'read'})`).join('\n');
  const storeNote = stored > 0 ? ' and their full text is stored in session memory (search_memory retrieves it)' : '';
  return `${digest}\n\nVerified side — what is verified from this run's reads: the ${good.length} source page(s) below were actually read${storeNote}. The items the digest above could not confirm remain unverified.\n${lines}`;
}

/** Per-call stage timings, returned on the result (the tool executor records one loop_metrics web_pipe_timing row per
 *  call — this module stays free of the loop-metrics import chain, like the mcp-search partial-mock rule above). */
export interface WebPipeTiming {
  t0: number;
  mode: 'query' | 'urls' | 'none' | 'batch';
  searchMs?: number;
  serpRetry?: 'retried_ok' | 'retried_empty' | 'retried_provider_error';
  retryMs?: number;
  serpShape?: { chars: number; json: boolean; organicKey: boolean; bodyClass?: string };
  scrapeMs?: number;
  targets?: number;
  good?: number;
  stragglers?: number;
  notStarted?: number;
  /** Foreground deadline (ticket cb96a488): the caller's absolute cutoff (epoch ms) this call was asked to return
   *  by — absent ⇒ unbounded (background / research / coding turns). deadlineCut ⇒ the scrape phase was cut at
   *  that bound (deadlineMs − reserve) instead of running to every scrape's own timeout. */
  deadlineMs?: number;
  deadlineCut?: boolean;
  storeMs?: number;
  storeAsync?: boolean;
  digestMs?: number;
  digestChars?: number;
  fastDigest?: boolean;
  /** `queries` batch (ticket b2cdf1a6): one row per BATCH call. mode = the
   *  resolved batch mode; queries/cap = size and the fan-out actually used;
   *  ok/failed = sub-pipe outcomes; legMs = each sub-pipe's wall-clock (an
   *  observe row therefore carries the measured serial cost, an apply row the
   *  parallel one); serialMs = summed leg cost (the apply-mode saving
   *  estimate); totalMs is the row's outer field. */
  batch?: {
    mode: 'observe' | 'apply';
    queries: number;
    cap: number;
    ok: number;
    failed: number;
    legMs: number[];
    serialMs: number;
    staggerMs: number;
    /** Between-legs wall-clock budget that stopped new legs (B2); 0 = unbounded. */
    budgetMs: number;
    /** Legs skipped by that budget (their sections say NOT RUN). */
    notRun: number;
    /** Queries beyond the 8-cap dropped at intake (the header names them). */
    dropped: number;
    /** Each leg's own stage timings, t0 stripped (N2) — undefined for not-run legs. */
    legs: Array<Omit<WebPipeTiming, 't0'> | undefined>;
  };
  /** Session page-recall (2026-11-13): how many targets were checked, skipped
   *  as already-in-session-memory, and whether a SHARED (cross-process) store
   *  answered (false = recall off / in-process / none skipped). */
  pageRecall?: { checked: number; skipped: number; shared: boolean };
}

/** The timing row's meta (t0 dropped, totalMs added). Pure. */
export function webPipeTimingMeta(timing: WebPipeTiming, ok: boolean): Record<string, unknown> & { totalMs: number } {
  const { t0, ...rest } = timing;
  return { ...rest, totalMs: Date.now() - t0, ok };
}

/** Targets from one SERP text: organic[] (JSON) or the raw-URL fallback, the provider-host filter on the latter. */
const VIMEO_WATCH_RE = /^\/(?:video\/)?\d+(?:\/|$)/;

/** True when a URL is a video watch page (YouTube watch/shorts/live/youtu.be or
 *  Vimeo video page) whose plain HTML scrape yields only site chrome/cookie
 *  footers instead of article text. Pure. */
export function isVideoWatchUrl(url: string): boolean {
  if (!url) return false;
  if (isYoutubeVideoUrl(url)) return true;
  try {
    const u = new URL(url);
    const h = u.hostname.toLowerCase();
    return (h === 'vimeo.com' || h === 'www.vimeo.com' || h === 'player.vimeo.com') && VIMEO_WATCH_RE.test(u.pathname);
  } catch {
    return false;
  }
}

const VIDEO_URL_SKIP_NOTE = 'YouTube/video watch page — plain HTML scrape yields only site footer chrome; use youtube_pipe for captions/transcripts instead';
const UNRESOLVED_WRAPPER_NOTE = 'unresolved search redirect wrapper — pass the real destination URL instead';

function serpTargets(serpText: string, limit: number = MAX_SOURCES): { targets: Array<{ url: string; title?: string }>; nonJson: boolean; providerOnly: boolean } {
  let targets = topLinks(serpText, limit);
  if (serpCarriesOrganic(serpText)) return { targets, nonJson: false, providerOnly: false };
  const before = targets.length;
  targets = targets.filter(t => !isProviderSourceUrl(t.url));
  if (before > targets.length) {
    logger.warn(`web_pipe: dropped ${before - targets.length} search-derived source(s) on the search provider's own host (ticket 9b944f30) — provider docs/error pages are never ingested as sources`);
  }
  return { targets, nonJson: true, providerOnly: !targets.length && before > 0 };
}

function classifySerpBodyClass(text: string): 'empty' | 'json_no_links' | 'json_malformed' | 'html' | 'text' {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return 'empty';
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { JSON.parse(trimmed); return 'json_no_links'; } catch { return 'json_malformed'; }
  }
  if (/<!doctype html|<html[\s>]/i.test(trimmed)) return 'html';
  return 'text';
}

function serpRetryVariant(query: string, engine: 'google' | 'bing' = 'google'): { query: string; engine: 'google' | 'bing' } {
  const nextEngine: 'google' | 'bing' = engine === 'bing' ? 'google' : 'bing';
  const trimmed = String(query ?? '').trim();
  if (!trimmed) return { query: trimmed, engine: nextEngine };
  const unquoted = trimmed.replace(/["“”]/g, '').replace(/\s+/g, ' ').trim();
  const variant = /^".*"$/.test(trimmed) || trimmed.includes('"') ? unquoted : `"${unquoted}"`;
  return { query: variant, engine: nextEngine };
}

/** The shape of a SERP that parsed to nothing — counts + booleans only (never its text) for the timing row. */
function serpShapeOf(serpText: string): { chars: number; json: boolean; organicKey: boolean; bodyClass: string } {
  let json = false;
  try { JSON.parse(serpText); json = true; } catch { /* not JSON */ }
  return { chars: serpText.length, json, organicKey: /"organic"\s*:/.test(serpText), bodyClass: classifySerpBodyClass(serpText) };
}

export interface WebPipeResult {
  ok: boolean;
  summary: string;
  sources: Array<{ url: string; title?: string; chars: number; stored: boolean; note?: string; status?: number; query?: string; recalled?: boolean }>;
  storedChunks: number;
  storePending?: boolean;
  /** True when all page scrapes failed/were blocked and the digest fell back to
   *  organic `search_engine` snippets instead of returning an empty failure. */
  snippetFallback?: boolean;
  /** The model spec that ACTUALLY wrote the digest — the coding_helper seat,
   *  or the built-in helper when the custom seat failed and the health
   *  fallback served (absent when the index-only fallback was returned) —
   *  attribution for the tool trailer. */
  model?: string;
  /** Stage timings + counts (webPipeTimingMeta) — the caller records them as loop_metrics web_pipe_timing. */
  timing?: Record<string, unknown> & { totalMs: number };
}

/** One scraped target, pre-digest (text is dropped from the public result). */
interface ScrapedSource {
  url: string;
  title?: string;
  text: string;
  chars: number;
  note?: string;
  status?: number;
  /** Session page-recall: the content was ALREADY in session memory — the
   *  scrape was skipped (see RECALLED_NOTE). */
  recalled?: boolean;
}

/**
 * Render the SOURCES block + the tool-result trailer for a web_pipe result —
 * the ONE shape both call surfaces (coding/tools.ts, tool-executor.ts) show
 * the model. Kept here so the trailer's honesty contract is testable next to
 * the pipe that produces it (defect found in review 2026-11-14: the
 * all-recalled success returns storedChunks:0, which the old trailer read as
 * "session-memory store failed — re-run web_pipe": the exact re-fetch loop
 * page-recall exists to stop, plus a false failure claim).
 *
 * Trailer contract, in order:
 *  - some sources RECALLED → the recall line (content already in session
 *    memory, use search_memory), and the store line only when chunks ALSO
 *    landed this call (a mixed call);
 *  - no recalls and chunks landed → the store line as before;
 *  - ok with NO chunks and NO recalls → the honest store-failure note (the
 *    owner-2026-09-04 rule, unchanged);
 *  - !ok → no trailer (the summary carries the failure).
 */
export function renderWebPipeSourcesBlock(r: WebPipeResult): string {
  const recalled = r.sources.filter(s => s.recalled).length;
  const srcLines = r.sources.map(s => {
    if (s.recalled) return `- ${s.title || s.url} (${s.url}) — already in session memory (scrape skipped; retrieve detail with search_memory)`;
    return `- ${s.title || s.url} (${s.url}) ${s.stored ? `— ${s.chars} chars ${r.storedChunks > 0 ? 'stored' : 'read'}` : `— ${s.note || 'unreadable'}`}`;
  }).join('\n');
  // Trailer shapes are BYTE-IDENTICAL to the pre-recall inline rendering for
  // the existing arms (plain success / store-failure / failure) — the blank
  // line before the trailer is part of that contract.
  let trailer = '\n';
  if (r.ok && recalled > 0) {
    trailer = `\n\n${recalled} of ${r.sources.length} source(s) served from session memory (already read this session) — retrieve their detail with search_memory; nothing failed.`;
    if (r.storedChunks > 0) trailer += `\n${r.storedChunks} new chunks embedded to session memory — use search_memory for detail beyond this digest.`;
  } else if (r.ok && r.storedChunks > 0) {
    trailer = `\n\n${r.storedChunks} chunks embedded to session memory — use search_memory for detail beyond this digest.`;
  } else if (r.ok && r.snippetFallback) {
    trailer = '\n\nFull page scrapes failed or were blocked — the digest above is drawn from search_engine snippets only (not embedded in session memory).';
  } else if (r.ok) {
    trailer = '\n\nNOTE: session-memory store failed — the digest above is all that was kept; re-run web_pipe if you need the full text later.';
  }
  return `${r.summary}\n\nSOURCES:\n${srcLines}${trailer}`;
}

// Hosts that serve verbatim text (no JS, no anti-bot) — always worth a direct fetch.
const TEXT_LIKE_HOSTS = new Set(['raw.githubusercontent.com', 'api.github.com', 'gist.githubusercontent.com']);
const TEXT_LIKE_EXT_RE = /\.(ya?ml|json|md|txt|toml|csv)$/i;

/** URL is a known raw-text host or carries a plain-text file extension. */
export function isTextLikeUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return false;
    return TEXT_LIKE_HOSTS.has(u.hostname.toLowerCase()) || TEXT_LIKE_EXT_RE.test(u.pathname);
  } catch {
    return false;
  }
}

// JS-shell heuristic (ticket 7f236c00): a pre-render SPA shell ("Loading..."
// placeholder, "enable JavaScript" notice, empty root div) is SHORT and content-
// free — storing it as a good scrape poisons the digest with confident nothing.
const JS_SHELL_MAX_CHARS = 6000;
const JS_SHELL_MARKERS = [
  /you need to enable javascript/i,
  /enable javascript to (run|view|use|continue)/i,
  /<div[^>]*\bid=["'](root|app|__next)["'][^>]*>\s*<\/div>/i, // empty SPA mount point
  /\bloading\b\s*(\.{3}|…)/i,                                 // "Loading..." placeholder
  /^[\s#*_>-]*loading[\s.…]*$/im,                             // a line that is ONLY "Loading"
];
export const JS_SHELL_NOTE = 'JS-rendered page — content unavailable';

/** Short body + an SPA-shell marker → the scrape got the pre-JS shell, not content. */
export function looksLikeJsShell(text: string): boolean {
  if (!text || text.length > JS_SHELL_MAX_CHARS) return false;
  return JS_SHELL_MARKERS.some(re => re.test(text));
}

// ── Provider-independent HTML fallback (2026-11-05, digby.example.test web_pipe report) ──────────
// THE DEFECT: `scrapeOne` only ever escalated to a direct fetch on TWO shapes — a
// text-like URL (raw .yaml/.json/.md, ticket 41631647) or a JS-shell page (ticket
// 7f236c00). An ORDINARY HTML page whose provider scrape came back null/thin
// therefore got no alternate at all, so when the scrape tier was degraded (a
// self-hosted Edge with a store-only Bright Data key, a gateway hiccup, a host
// Bright Data refuses by policy) EVERY normal page read as "no usable content" —
// `web_pipe({urls:['https://example.com/']})` failed while `scrape_as_markdown`
// on the same URL succeeded. This block closes that: ONE bounded plain-HTTPS
// fetch, converted to TEXT (raw markup is never stored or digested).
//
// Bounds and refusals, all deliberate (this is a network call we did not need
// before, so it must be narrower than the scrape it stands in for):
//   - public http(s) hosts only — no loopback/private/.local/.internal name, no
//     IP literal, no credentials in the URL, ports 80/443 only, and the same
//     guard is re-applied to every redirect hop (max 3);
//   - no auth, no cookies: a plain Accept header only (a page behind a login
//     must stay unreadable, never harvested);
//   - bounded time (DIRECT_FETCH_TIMEOUT_MS) and size (DIRECT_FETCH_MAX_BYTES);
//   - an HTTP error status, a bot-challenge/interstitial page, or a non-HTML
//     content type is NOT converted into "content" — it stays an honest note;
//   - ONE attempt per URL, only after the provider scrape already failed, so no
//     retry storm and no extra load on a host that just blocked us;
//   (The WEB_PIPE_HTML_DIRECT_FALLBACK_DISABLED kill switch that restored the
//   previous behaviour was retired 2026-11-25, round-4 S1 tranche 2 — the
//   HTML direct fallback is permanent.)
/** Note on a source read through the HTML fallback — says HOW it was read, so an
 *  operator never mistakes it for a provider scrape and a model never presents
 *  it as the same evidence class. */
export function webPipeHtmlDirectFallbackDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.WEB_PIPE_HTML_DIRECT_FALLBACK_DISABLED === '1';
}

export const HTML_DIRECT_NOTE = 'read via direct fetch — provider scrape returned nothing, page HTML converted to text';

/** Note when the direct fetch got a bot challenge / block interstitial instead of content. */
export const HTML_CHALLENGE_NOTE = 'blocked — the host answered the direct fetch with a bot-challenge/interstitial page (no content read; nothing to bypass)';

const MAX_REDIRECTS = 3;
const HTML_CONTENT_TYPE_RE = /^\s*(?:text\/html|application\/xhtml\+xml)/i;
const HTML_DOC_RE = /^\s*(?:<!doctype\s+html|<html[\s>])/i;
// A challenge/interstitial is SHORT by construction. Gating on length keeps a
// real article ABOUT captchas (long, has the word) from being misread as one.
const CHALLENGE_MAX_CHARS = 8_000;
const CHALLENGE_HTML_RE = /(?:cf-browser-verification|cf-challenge|challenge-platform|g-recaptcha|hcaptcha|captcha-delivery|are you a robot|unusual traffic|verify you are (?:a )?human|checking your browser|attention required|access denied|too many requests|rate limit exceeded|request (?:was )?blocked|enable (?:javascript|) ?cookies)/i;
const HTML_TEXT_MAX_CHARS = 200_000;

/** Why a plain direct fetch must NOT be made to this URL, or null when it is a
 *  public http(s) target.
 *
 *  L3 (release audit 2026-11-10, finding F1): this rule set MOVED to the shared
 *  `safe-fetch` leaf and is re-exported here under its historical names. It was
 *  already the same policy the untrusted PDF path needed — but only THIS copy
 *  was ever enforced on a real fetch, so the PDF fetch ran unguarded. One
 *  implementation, imported by both, is what stops them drifting apart again.
 *  Mirrors the policy the scrape tier refuses on
 *  (brightdata-direct classifyUnfetchableTarget) so a host the provider will not
 *  serve is not silently fetched by us either — but WITHOUT that module's
 *  provider-refusal memo, which records Bright Data's own policy decisions. */
export const directFetchBlockedReason = safeFetchBlockedReason;

/** True when an IP address is NOT a public internet address. Pure. Re-exported
 *  from the shared `safe-fetch` leaf (see above).
 *
 *  REVIEW FINDING 2026-11-06: `directFetchBlockedReason` above is NAME-SHAPE
 *  only — it refuses IP literals and `.local`-ish names but never resolves, so
 *  any public hostname that points somewhere private passes it. Repro on the
 *  shipped code: `http://localtest.me/` → ::1, `http://10.0.0.1.nip.io/` →
 *  10.0.0.1, `http://foo.127.0.0.1.nip.io/` → 127.0.0.1 were ALL allowed. This
 *  classifier is the missing half: it judges the RESOLVED address, and it is
 *  applied both before the fetch and by the connection-level `lookup` guard
 *  (which runs per socket, so every redirect hop is covered too). */
export const isPrivateAddress = safeFetchAddressIsPrivate;

/** Resolve `raw`'s host and refuse when ANY answer is non-public. Not pure (DNS).
 *  Re-exported from the shared `safe-fetch` leaf (see above). FAIL-CLOSED: only
 *  a name that genuinely does not exist (`ENOTFOUND`/`ENODATA`) is fail-open —
 *  it cannot be connected to at all. Every other lookup failure refuses, because
 *  the name may resolve on the next attempt and a silent pass would downgrade
 *  this check to a no-op. (The earlier text here claimed a lookup failure was
 *  never a refusal; that stopped being true in the 2026-11-11 remediation and
 *  the comment was the last place still asserting it.) */
export const directFetchResolveBlockedReason = safeFetchResolveBlockedReason;

/** Decode the entity set that shows up in real page text. Bounded: a numeric
 *  entity is only decoded in the Unicode scalar range, so a hostile `&#99999999;`
 *  is left alone rather than throwing. Pure. */
function decodeHtmlEntities(s: string): string {
  const named: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—',
    hellip: '…', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', middot: '·', bull: '•', copy: '©', reg: '®', trade: '™',
  };
  return s
    .replace(/&#(\d{1,7});/g, (_m, d: string) => {
      const code = Number(d);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : _m;
    })
    .replace(/&#x([0-9a-f]{1,6});/gi, (_m, h: string) => {
      const code = parseInt(h, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : _m;
    })
    .replace(/&([a-z]{2,8});/gi, (m, name: string) => named[name.toLowerCase()] ?? m);
}

/** A residual markup SHAPE — a tag with a letter-led name, or an HTML comment.
 *  Deliberately narrow: a bare `<` in prose ("5 < 3", "a < b") has no letter
 *  immediately after the `<` or `/`, so it never matches. */
const RESIDUAL_COMMENT_RE = /<!--[\s\S]*?-->/g;
const RESIDUAL_TAG_RE = /<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s[^<>]*)?\/?>/g;

/** Convert an HTML document to readable TEXT — script/style/noscript/svg/
 *  iframe/template bodies and every tag are dropped, block boundaries become
 *  newlines, entities are decoded, whitespace is collapsed. The result is what
 *  the pipe stores in session RAG and feeds the digest; raw markup NEVER
 *  survives this function's output. Pure + exported for unit tests. */
export function htmlToText(html: string): string {
  if (!html) return '';
  let s = html.slice(0, DIRECT_FETCH_MAX_BYTES);
  s = s.replace(RESIDUAL_COMMENT_RE, ' ');
  s = s.replace(/<(script|style|noscript|template|svg|iframe|object|canvas|form|select|button)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
  // An UNCLOSED script/style (truncated body) would otherwise leak its source into the text.
  s = s.replace(/<(script|style)\b[^>]*>[\s\S]*$/gi, ' ');
  s = s.replace(/<\/?(?:p|div|section|article|header|footer|main|aside|nav|h[1-6]|ul|ol|li|tr|td|th|table|thead|tbody|blockquote|pre|hr|br|figure|figcaption|dl|dt|dd|title|body|html)\b[^>]*>/gi, '\n');
  s = s.replace(/<[^>]*>/g, ' ');
  s = decodeHtmlEntities(s);
  // SECOND strip pass — the one that makes "no raw markup" actually TRUE.
  // Decoding runs after the first strip, so markup that the SOURCE carried
  // entity-escaped (`&lt;!-- … --&gt;`, `&lt;ref&gt;` — routine in Wikipedia
  // template/lua source shown as text, and in any page documenting HTML)
  // re-materialises as literal markup in the decoded string. Found by running
  // the extractor on two real pages it was never tuned on (IANA 6.7 KB and
  // Wikipedia 119 KB): 10 markup-shaped strings survived. Stripping again after
  // decode is what closes it; a single pre-decode pass cannot, by construction.
  // Trade-off, accepted deliberately: prose containing a tag-shaped run
  // ("x <y and y> z") loses that fragment. Losing a rare fragment is strictly
  // better than storing markup, which the pipe's contract forbids.
  s = s.replace(RESIDUAL_COMMENT_RE, ' ').replace(RESIDUAL_TAG_RE, ' ');
  s = s
    .replace(/[ \t\f\v\u00a0\u200b]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return s.slice(0, HTML_TEXT_MAX_CHARS);
}

/** Does this response body look like an HTML document? Content type wins when it
 *  names one; otherwise the first bytes decide (many hosts mislabel or omit it).
 *  A JSON/text body is never treated as HTML. Pure. */
export function looksLikeHtmlBody(body: string, contentType?: string): boolean {
  const ct = (contentType || '').trim();
  if (ct) {
    if (HTML_CONTENT_TYPE_RE.test(ct)) return true;
    // An explicitly non-text type (json/xml/plain/pdf/binary) is NOT html.
    if (/^text\/|json|xml|javascript|csv/i.test(ct)) return false;
  }
  return HTML_DOC_RE.test(body.slice(0, 512));
}

interface DirectFetchResult { body: string; status?: number; contentType?: string }

/** ONE bounded plain-HTTP GET. Public targets only (directFetchBlockedReason,
 *  re-applied to every redirect hop); no auth, no cookies. Returns null on
 *  failure, an HTTP error status, or an empty/PDF body. `diag` (optional
 *  out-param, ticket e72d9def) records the status for per-URL classification.
 *
 *  The `guardedLookup` + guarded agents used below are imported from the shared
 *  `safe-fetch` leaf (L3, release audit 2026-11-10 — see the import note above).
 *  They run per SOCKET CONNECTION, including each redirect hop, which is what
 *  makes the guard hold against a hostname→private-IP rebind or a 30x to an
 *  internal host. */
async function directFetchRaw(url: string, diag?: { status?: number }): Promise<DirectFetchResult | null> {
  // Name-shape refusal first (cheap, pure), then the RESOLVED-address refusal:
  // a public hostname that points at loopback/RFC1918/link-local is refused too
  // (review finding 2026-11-06 — the shape test alone allowed localtest.me).
  const blocked = directFetchBlockedReason(url) || (await directFetchResolveBlockedReason(url));
  if (blocked) {
    logger.info(`web_pipe: direct fetch refused for "${url.slice(0, 60)}" — ${blocked}`);
    return null;
  }
  try {
    const r = await axios.get(url, {
      timeout: DIRECT_FETCH_TIMEOUT_MS,
      responseType: 'text',
      transformResponse: [(d: any) => d],
      maxContentLength: DIRECT_FETCH_MAX_BYTES,
      maxBodyLength: DIRECT_FETCH_MAX_BYTES,
      maxRedirects: MAX_REDIRECTS,
      // Two DIFFERENT checks per hop, and they are not the same test:
      //   - `beforeRedirect` below is the NAME-SHAPE rule only (pure and
      //     SYNCHRONOUS): it refuses an IP literal, `localhost`, a bad scheme or
      //     a non-80/443 port. follow-redirects calls it synchronously, so an
      //     async lookup here would be silently discarded — do NOT add one.
      //   - the agents' guarded `lookup` judges the ADDRESS of every socket,
      //     including each redirect hop. That is the half that actually holds
      //     against a hostname→private-IP rebind or a public-looking name whose
      //     answer is RFC1918 (`10.0.0.1.nip.io`).
      httpAgent: guardedHttpAgent,
      httpsAgent: guardedHttpsAgent,
      // Every hop is held to the same public-target rule: a redirect to
      // localhost/RFC1918/an IP literal is refused rather than followed.
      beforeRedirect: (opts: any) => {
        const next = typeof opts?.href === 'string'
          ? opts.href
          : `${opts?.protocol || 'https:'}//${opts?.hostname || ''}${opts?.path || ''}`;
        const why = directFetchBlockedReason(next);
        if (why) throw new Error(`blocked redirect to a non-public target (${why})`);
      },
      headers: { Accept: 'text/html, text/plain, application/xhtml+xml, application/json;q=0.8, */*;q=0.5' },
    });
    if (diag) diag.status = r.status;
    // Never convert an error page into content — that is how a 403 wall becomes
    // a "source". (axios only rejects on 4xx/5xx; this is the validateStatus seam.)
    if (typeof r.status === 'number' && r.status >= 400) return null;
    const body = (typeof r.data === 'string' ? r.data : JSON.stringify(r.data ?? '')) || '';
    if (!body.trim() || body.trimStart().startsWith('%PDF-')) return null;
    return { body, status: r.status, contentType: String(r.headers?.['content-type'] || '') };
  } catch (err: any) {
    if (diag) diag.status = err?.response?.status;
    logger.info(`web_pipe: direct fetch failed for "${url.slice(0, 60)}" (${err?.message || err})`);
    return null;
  }
}

/** The outcome of ONE bounded plain-HTTP read, as TEXT — never raw markup. */
type DirectRead =
  | { kind: 'text'; text: string; html: boolean }
  | { kind: 'blocked' }  // a bot-challenge / interstitial: the host refused
  | { kind: 'none' };    // failed / empty / PDF / non-public target

/** ONE bounded plain-HTTP read converted to TEXT. An HTML body goes through
 *  htmlToText (so raw markup is never stored or digested); a challenge or an
 *  interstitial is reported as `blocked`, never converted into content. */
async function directFetchReadableText(url: string, diag?: { status?: number }): Promise<DirectRead> {
  const r = await directFetchRaw(url, diag);
  if (!r) return { kind: 'none' };
  if (!looksLikeHtmlBody(r.body, r.contentType)) {
    const body = r.body.trim();
    return body ? { kind: 'text', text: body.slice(0, DIRECT_FETCH_MAX_BYTES), html: false } : { kind: 'none' };
  }
  // An explicit challenge / interstitial is a REFUSAL, not content: the host said
  // no. There is nothing to bypass and nothing to store.
  // The length test MUST be on the WHOLE body: a challenge page is short by
  // construction, while a real article (an HTTP-429 reference, a security
  // write-up, a privacy policy) is long and merely MENTIONS these phrases.
  // Testing a pre-sliced `head` makes the length guard always true and misreads
  // every such article as a refusal (review finding, 2026-11-06).
  if (r.body.length <= CHALLENGE_MAX_CHARS && CHALLENGE_HTML_RE.test(r.body)) {
    logger.info(`web_pipe: direct fetch got a challenge/interstitial page for "${url.slice(0, 60)}" — reporting blocked`);
    return { kind: 'blocked' };
  }
  const text = htmlToText(r.body);
  if (!text) return { kind: 'none' };
  logger.info(`web_pipe: direct fetch read "${url.slice(0, 60)}" as HTML → ${text.length} chars of text from ${r.body.length} bytes`);
  return { kind: 'text', text, html: true };
}

/** The raw-text shape used by the text-like and JS-shell alternates: the body as
 *  text. An HTML document is converted to text here too (the SSR-body alternate
 *  used to store raw markup); a challenge or a non-public target yields null. */
async function directFetchText(url: string, diag?: { status?: number }): Promise<string | null> {
  const r = await directFetchReadableText(url, diag);
  if (r.kind !== 'text') return null;
  logger.info(`web_pipe: direct fetch fallback ok for "${url.slice(0, 60)}" (${r.text.length} chars)`);
  return r.text;
}

/** True when a scrape result is actually a structured unfetchable/error message
 *  rather than real page content — regardless of length (unfetchable/premium
 *  guidance strings routinely exceed MIN_GOOD_CHARS = 200 chars). Pure. */
export function isScrapeErrorResult(text: string): boolean {
  const trimmed = String(text || '').trimStart();
  if (!trimmed) return false;
  if (/^\[unfetchable target\]/i.test(trimmed)) return true;
  if (/^\[scrape failed\b/i.test(trimmed)) return true;
  if (/^\[error\b/i.test(trimmed) && !/^\[[^\]]+\]\(/.test(trimmed)) return true;
  return false;
}

/** One organic SERP snippet preserved from `search_engine` so `web_pipe` can
 *  still deliver real prices/facts when full page scrapes fail or hit blocked/
 *  premium hosts. */
export interface SerpSnippet {
  url: string;
  title?: string;
  snippet: string;
}

const MIN_SERP_SNIPPET_CHARS = 15;
const MAX_SERP_SNIPPET_CHARS = 400;

/** Extract substantive organic SERP snippets (title, URL, description + price/
 *  extensions) from the JSON text `search_engine` returned. Pure; never throws. */
export function extractSerpSnippets(serpText: string, maxItems = 8): SerpSnippet[] {
  if (!serpText || maxItems <= 0) return [];
  let parsed: any;
  try {
    parsed = JSON.parse(serpText);
  } catch {
    const brace = serpText.indexOf('{');
    if (brace < 0) return [];
    try { parsed = JSON.parse(serpText.slice(brace)); } catch { return []; }
  }
  const organic: any[] = Array.isArray(parsed?.organic) ? parsed.organic : [];
  if (!organic.length) return [];
  const seen = new Set<string>();
  const out: SerpSnippet[] = [];
  for (const o of organic) {
    if (out.length >= maxItems) break;
    if (typeof o?.link !== 'string' || !/^https?:\/\//.test(o.link)) continue;
    if (seen.has(o.link)) continue;
    const parts: string[] = [];
    const desc = typeof o?.description === 'string'
      ? o.description
      : typeof o?.snippet === 'string'
        ? o.snippet
        : typeof o?.text === 'string'
          ? o.text
          : '';
    if (desc.trim()) parts.push(desc.trim());
    if (Array.isArray(o?.extensions)) {
      const ext = o.extensions
        .filter((e: unknown) => typeof e === 'string' && e.trim().length > 0)
        .map((e: string) => e.trim())
        .filter((e: string) => !parts[0] || !parts[0].includes(e));
      if (ext.length) parts.push(ext.join(' · '));
    }
    if (o?.price != null && (typeof o.price === 'string' || typeof o.price === 'number')) {
      const p = String(o.price).trim();
      if (p && !parts.some(x => x.includes(p))) parts.push(`Price: ${p}`);
    }
    const combined = parts.join(' — ').replace(/\s+/g, ' ').trim();
    if (combined.length < MIN_SERP_SNIPPET_CHARS) continue;
    seen.add(o.link);
    out.push({
      url: o.link,
      ...(typeof o?.title === 'string' && o.title.trim() ? { title: o.title.trim() } : {}),
      snippet: combined.slice(0, MAX_SERP_SNIPPET_CHARS),
    });
  }
  return out;
}

/** Extract top organic links from the SERP JSON text search_engine returns.
 *  Pure + exported for unit tests (same idiom as nextSameHostGap). */
export function topLinks(serpText: string, n: number): Array<{ url: string; title?: string }> {
  try {
    const parsed = JSON.parse(serpText);
    const organic: any[] = Array.isArray(parsed?.organic) ? parsed.organic : [];
    // Dedup by URL BEFORE slicing (feedback ba968a07 — parity with the regex
    // fallback below): SERPs repeat links (sitelinks, video/news echoes of the
    // same page), and undeduped dupes burned MAX_SOURCES slots re-scraping and
    // re-embedding the same page — pure context flooding with zero new info.
    const seen = new Set<string>();
    const out: Array<{ url: string; title?: string }> = [];
    for (const o of organic) {
      // Check-before-push (review nit, PR #471): keeps n<=0 semantics
      // identical to the old slice(0,n) — same idiom as youtubeLinksFromSerp.
      if (out.length >= n) break;
      if (typeof o?.link !== 'string' || !/^https?:\/\//.test(o.link)) continue;
      if (seen.has(o.link)) continue;
      seen.add(o.link);
      out.push({ url: o.link, title: o.title });
    }
    return out;
  } catch {
    // Non-JSON SERP (rare) — fall back to raw URL extraction.
    const urls = serpText.match(/https?:\/\/[^\s"'\\)\]}>]+/g) || [];
    return [...new Set(urls)].slice(0, n).map(u => ({ url: u }));
  }
}

/** Keep the first occurrence of each URL (post-unwrap dedup — two SERP wrappers
 *  can resolve to the same page). Order preserved. */
function dedupeTargetsByUrl<T extends { url: string }>(targets: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const t of targets) {
    if (seen.has(t.url)) continue;
    seen.add(t.url);
    out.push(t);
  }
  return out;
}

/** One non-streaming summarizer call — the pipe's single model invocation.
 *  Runs the instance's coding_helper SEAT (model-roles config; default Qwen),
 *  so an Edge box without DashScope keys can point it at a custom endpoint.
 *  Reasoning-shaped built-ins are rejected for this seat at save time
 *  (model-roles NON_STREAMING_ROLES). The call goes through helper-seat.ts →
 *  helper-completion.ts (thinking-off directive for custom endpoints, closed +
 *  UNCLOSED <think> stripping, and an EMPTY answer THROWS so the index-only
 *  fallback below fires instead of a blank digest — owner report 2026-09-08),
 *  plus the seat HEALTH fallback (owner 2026-09-14): a custom seat that 4xx's,
 *  times out, is unreachable or answers empty is retried ONCE on the built-in
 *  helper, and the digest carries an honest attribution line. Returns the
 *  digest AND the spec that actually produced it (attribution). */
async function qwenSummarize(prompt: string, timeoutMs = 60_000, sessionId?: string | null, maxTokens = 1400): Promise<{ text: string; model: string; attribution?: string }> {
  const r = await runHelperSeatCompletion({
    messages: [{ role: 'user', content: prompt }],
    maxTokens, temperature: 0.3, timeoutMs,
    caller: 'web_pipe', builtIn: SUMMARY_MODEL, sessionId: sessionId ?? undefined,
  });
  logger.info(`web_pipe: digest via ${r.model} (${r.label})${r.fallback ? ` — helper seat fallback from ${r.fallback.from}: ${r.fallback.reason}` : ''}`);
  return { text: r.text, model: r.model, attribution: r.attribution };
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/** Next same-host gap after a scrape (ticket e72d9def): double (to the cap)
 *  on a thin/failed scrape — the host is signalling — reset to base on a good
 *  one. Pure + exported so the backoff policy is unit-testable without timers. */
export function nextSameHostGap(currentGapMs: number, scrapedChars: number, baseGapMs: number): number {
  return scrapedChars <= MIN_GOOD_CHARS ? Math.min(currentGapMs * 2, SAME_HOST_GAP_CAP_MS) : baseGapMs;
}

/** Scrape ONE target: MCP scrape → PDF extraction → raw-text direct-fetch
 *  fallback → JS-shell detection → per-URL failure classification. */
async function scrapeOne(t: { url: string; title?: string }): Promise<ScrapedSource> {
  const diag: { status?: number } = {};
  const tMcp = Date.now();
  const md = await callMcpTool('scrape_as_markdown', { url: t.url }, SCRAPE_TIMEOUT_MS).catch(() => null);
  const mcpElapsedMs = Date.now() - tMcp;
  let text = typeof md === 'string' ? md : '';
  let note: string | undefined;
  let providerNote: string | undefined;
  let triedDirect = false;

  if (mcpElapsedMs >= SCRAPE_WALL_SKIP_DIRECT_MS && (!md || text.length <= MIN_GOOD_CHARS || isScrapeErrorResult(text))) {
    triedDirect = true;
    note = isScrapeErrorResult(text)
      ? text.trim().slice(0, 300)
      : 'unreadable — scrape timed out after wall limit (host slow or unresponsive)';
    text = '';
  }

  // Structured unfetchable/error results (`[unfetchable target]`, `[scrape failed`,
  // `[error`) are NEVER page content — even when the guidance exceeds MIN_GOOD_CHARS
  // (e.g. BrightData premium-domain guidance or raw-IP sandbox curl hints are ~220–400 chars).
  // Preserve providerNote, but allow web_pipe's own bounded plain-HTTPS fallback
  // to run for public hosts the scraping provider refused by policy/tier (skipping
  // direct fetch only when the guidance already identifies a non-public/sandbox target).
  if (text && isScrapeErrorResult(text)) {
    const trimmedErr = text.trim().slice(0, 300);
    if (/\brun_command:\s*curl\b|public hostnames on ports 80\/443/i.test(trimmedErr)) {
      note = trimmedErr;
    } else {
      providerNote = trimmedErr;
    }
    text = '';
  }

  // PDF bytes (ticket bf4e0629): callMcpTool extracts PDFs itself, but a raw
  // %PDF- body can still slip through (gateway tier) — extract, never store binary.
  if (text.trimStart().startsWith('%PDF-')) {
    text = (await extractPdfTextFromUrl(t.url).catch(() => null)) || '';
    if (!text) note = 'PDF — text extraction failed';
  }

  // Raw-text fallback (ticket 41631647): text-like URLs are trivially fetchable —
  // use the verbatim body instead of marking them unreadable.
  if (!note && text.length <= MIN_GOOD_CHARS && isTextLikeUrl(t.url)) {
    triedDirect = true;
    const direct = await directFetchText(t.url, diag);
    if (direct && !isScrapeErrorResult(direct)) {
      text = direct;
      note = undefined;
    }
  }

  // JS-shell detection (ticket 7f236c00): don't pass a "Loading..." shell off as
  // content. ONE alternate — the direct fetch (some SPAs serve SSR to plain
  // fetch) — else report the page honestly unavailable.
  if (text && looksLikeJsShell(text)) {
    if (!triedDirect) {
      triedDirect = true;
      const direct = await directFetchText(t.url, diag);
      if (direct && direct.length > MIN_GOOD_CHARS && !looksLikeJsShell(direct)) {
        text = direct;
      } else {
        text = '';
        note = JS_SHELL_NOTE;
      }
    } else {
      text = '';
      note = JS_SHELL_NOTE;
    }
  }

  // ── Provider-independent HTML fallback (2026-11-05) ─────────────────────────
  // THE GAP THIS CLOSES: the two alternates above fire only on a TEXT-LIKE url or
  // a JS-shell body. An ORDINARY HTML page whose provider scrape came back
  // null/thin (a degraded scrape tier, a store-only Edge key, a host the provider
  // refuses by policy) therefore had NO alternate and read as "no usable
  // content" — `web_pipe({urls:['https://example.com/']})` failed on a page
  // `scrape_as_markdown` reads fine. ONE bounded direct read, HTML converted to
  // TEXT (htmlToText — raw markup is never stored or digested), guarded by
  // directFetchBlockedReason + the redirect re-check + the challenge refusal.
  // `triedDirect` keeps it to at most ONE direct attempt per URL (no storm), and
  // a host that answered with a challenge/interstitial is reported as BLOCKED,
  // never converted into content.
  if (!note && !triedDirect && text.length <= MIN_GOOD_CHARS && !webPipeHtmlDirectFallbackDisabled()) {
    triedDirect = true;
    const read = await directFetchReadableText(t.url, diag);
    if (read.kind === 'text' && read.text.length > text.length) {
      text = read.text;
      // Attribution, not a warning — and ONLY when the read actually cleared the
      // same usability floor every other source is held to. A page whose full
      // text is thinner than MIN_GOOD_CHARS (the real https://example.com/ is
      // 172 chars of boilerplate) is NOT a success: claiming "read via direct
      // fetch" there while the pipe still counts the source unreadable is the
      // same class of dishonesty as calling a 403 wall content. Leave the note
      // unset so the failure classification below reports it truthfully.
      note = read.html && read.text.length > MIN_GOOD_CHARS ? HTML_DIRECT_NOTE : undefined;
    } else if (read.kind === 'blocked' && !text.trim()) {
      note = HTML_CHALLENGE_NOTE;
    }
  }

  // Failure classification (ticket e72d9def): make per-URL block/rate-limit
  // visible. Existing PDF/JS-shell notes take precedence — never overwrite.
  // If direct fallback did not recover usable text after a provider refusal,
  // restore the specific providerNote so the failure stays accurately attributed.
  const chars = text.length;
  if (chars <= MIN_GOOD_CHARS && providerNote && !note) {
    note = providerNote;
  }
  if (chars <= MIN_GOOD_CHARS && !note) {
    // Only cite the HTTP status when it actually signals a block/limit — a
    // 2xx with a thin body is just a thin page, not a rate-limit.
    note = diag.status && diag.status >= 400
      ? `unreadable — direct fetch returned HTTP ${diag.status} (likely host block/rate-limit)`
      : 'unreadable — scrape returned no usable content (host block/rate-limit or empty page)';
  }

  return { ...t, text, chars, note, status: diag.status };
}

/**
 * sessionId null = no session RAG store available (legacy pipeline models call
 * the pipe via ToolCache): storage is skipped and the digest omits
 * search_memory hints, since those callers have no search_memory tool.
 */
type WebPipeOpts = {
  sameHostGapMs?: number; onAnswerKeyBlock?: (b: AnswerKeyBlock) => void; serpRetryMs?: number;
  stragglerGraceMs?: number; stragglerMinInflightMs?: number; protectedMinInflightMs?: number; serpEmptyRetryTimeoutMs?: number;
  /** Batch mode (ticket b2cdf1a6): a sub-pipe runs under a batch — its scrapes
   *  serialize on the shared cross-sub-pipe host gate (never two scrapes on one
   *  hostname at a time across the whole batch), and its timings are recorded
   *  with this sub-pipe index. Absent ⇒ a standalone pipe, exactly as before. */
  batchGate?: BatchHostGate;
  /** Batch start stagger (ms) — injected by the batch runner; 0 = no wait. */
  batchStaggerMs?: number;
  /** Foreground deadline (ticket cb96a488): absolute epoch ms the call must return BY (the agent loop's
   *  webPipeForegroundDeadline(cutAt) for a foreground-budgeted turn). Absent, or the kill switch
   *  WEB_PIPE_DEADLINE_DISABLED=1 ⇒ unbounded, exactly as before. deadlineReserveMs: tests drive the
   *  scrape-phase tail reserve (default WEB_PIPE_DEADLINE_RESERVE_MS). */
  deadlineMs?: number;
  deadlineReserveMs?: number;
  /** Tests drive the batch leg-start floor (default WEB_PIPE_BATCH_LEG_START_FLOOR_MS). */
  batchLegStartFloorMs?: number;
  /** Optional cap on sources scraped per query (1..MAX_SOURCES; default MAX_SOURCES = 4). */
  maxSources?: number;
  /** Optional cap on queries executed in a `queries` batch (1..MAX_BATCH_QUERIES; default 8). */
  maxBatchQueries?: number;
  /** Post-digest grace race (ms) before handing storeFindings off to background (default 250 ms). */
  storeGraceMs?: number;
};

/** Run a `queries` batch: K independent sub-pipes under one call (ticket b2cdf1a6).
 *  Each sub-pipe is the pipe itself (full search -> scrape -> store -> digest per
 *  query); apply mode (the default since 2026-11-24) fans out to WEB_PIPE_BATCH_CAP
 *  concurrent sub-pipes through the shared host gate; observe mode
 *  (WEB_PIPE_BATCH=observe, or the kill switch WEB_PIPE_BATCH_PARALLEL_DISABLED=1)
 *  runs them SERIALLY — behaviour identical to N separate calls, plus one timing
 *  row recording the saving a parallel run would bank. Per-query failures are SURFACED, never swallowed: every sub-result's
 *  summary appears in the combined output, exactly as it would in N separate calls
 *  (a thrown sub-pipe becomes a FAILED section naming its query). */
async function runWebPipeBatch(
  sessionId: string | null,
  args: { queries?: string[]; focus?: string },
  timing: WebPipeTiming,
  onProgress?: (message: string) => void,
  opts?: WebPipeOpts,
): Promise<WebPipeResult> {
  // The dispatcher refuses `queries` when the kill switch is set, so the mode
  // here is observe or apply — but webPipeBatchMode()'s type includes 'off',
  // so narrow explicitly (never silently mislabel a row).
  const mode = webPipeBatchMode() === 'apply' ? 'apply' as const : 'observe' as const;
  const cap = webPipeBatchCap();
  // Review finding N4: >8 queries are dropped — the summary must SAY so, not
  // silently truncate. N5: a mixed call's query/urls are ignored — same rule.
  const given = (Array.isArray(args.queries) ? args.queries : [])
    .map(q => (typeof q === 'string' ? q.trim() : ''))
    .filter(Boolean);
  const batchCap = opts?.maxBatchQueries != null && Number.isFinite(opts.maxBatchQueries)
    ? Math.max(1, Math.min(MAX_BATCH_QUERIES, Math.floor(opts.maxBatchQueries)))
    : MAX_BATCH_QUERIES;
  const queries = given.slice(0, batchCap);
  if (!queries.length) {
    return { ok: false, summary: 'web_pipe batch: no valid queries given (pass 1-8 non-empty strings in `queries`).', sources: [], storedChunks: 0 };
  }
  const droppedQueries = given.length - queries.length;
  const t0 = Date.now();
  const budgetMs = Math.max(0, Number(process.env.WEB_PIPE_BATCH_BUDGET_MS) || WEB_PIPE_BATCH_BUDGET_MS);
  // Foreground deadline (ticket cb96a488): legs stop STARTING when one could no longer bank a page before the
  // LEG's own scrape cut (deadline − reserve — each started leg inherits opts.deadlineMs and cuts itself);
  // not-run legs name the caller's time limit, not the 12-min batch budget.
  const deadlineReserveMs = Math.max(0, opts?.deadlineReserveMs ?? WEB_PIPE_DEADLINE_RESERVE_MS);
  const batchScrapeCutAt = opts?.deadlineMs != null && Number.isFinite(opts.deadlineMs)
    ? Math.floor(opts.deadlineMs) - deadlineReserveMs
    : null;
  const batchOverDeadline = (): boolean =>
    batchScrapeCutAt !== null && Date.now() + Math.max(0, opts?.batchLegStartFloorMs ?? WEB_PIPE_BATCH_LEG_START_FLOOR_MS) > batchScrapeCutAt;
  const gate = new BatchHostGate();
  const staggerMs = mode === 'apply' ? Math.max(0, opts?.batchStaggerMs ?? WEB_PIPE_BATCH_STAGGER_MS) : 0;
  const subOpts: WebPipeOpts = { ...(opts ?? {}), batchGate: gate };
  const legMs: number[] = new Array(queries.length).fill(0);
  // Review finding N2: the legs' stage timings (searchMs / scrapeMs / digestMs /
  // good / stragglers …) are the fields the 2026-10-20 audit and the flip
  // decision rely on — keep each leg's timing object, never discard it.
  const legTimings: Array<WebPipeTiming | undefined> = new Array(queries.length).fill(undefined);
  // Review finding B2: budget check BETWEEN legs. Over budget ⇒ no new leg
  // starts; the completed sections return with an explicit not-run line.
  // The deadline arm (ticket cb96a488) is marked separately so a not-run leg
  // names WHICH bound stopped it.
  const overBudget = (): boolean => (budgetMs > 0 && Date.now() - t0 > budgetMs) || batchOverDeadline();
  const notRun: number[] = [];
  const notRunWhy = new Map<number, 'budget' | 'deadline'>();
  const markNotRun = (i: number, why: 'budget' | 'deadline') => { notRun.push(i); notRunWhy.set(i, why); };
  // One sub-pipe leg. Wrapped so a thrown error in one leg NEVER kills the
  // batch — it becomes a FAILED sub-result surfaced in the combined summary,
  // the same honesty contract as a standalone call that fails. The finally
  // records the leg's wall-clock on the shared timing row.
  const runLeg = async (i: number): Promise<WebPipeResult> => {
    const tLeg = Date.now();
    const legTiming: WebPipeTiming = { t0: tLeg, mode: 'query' };
    try {
      return await runWebPipeInner(sessionId, { query: queries[i], focus: args.focus }, legTiming, onProgress, subOpts);
    } catch (err: any) {
      logger.warn(`web_pipe batch: sub-pipe threw (${err?.message || String(err)}) — surfaced as a FAILED sub-result`);
      return { ok: false, summary: 'FAILED — the sub-pipe threw (see the run log); retry this query on its own if it matters.', sources: [], storedChunks: 0 };
    } finally {
      legMs[i] = Date.now() - tLeg;
      legTimings[i] = legTiming;
    }
  };
  const notRunResult = (why: 'budget' | 'deadline' = 'budget'): WebPipeResult => ({
    ok: false,
    summary: why === 'deadline'
      ? "NOT RUN — the caller's lookup time limit was reached before this leg started; re-run this query on its own."
      : `NOT RUN — the batch hit its ${Math.round(budgetMs / 1000)}s time budget before this leg started; re-run this query on its own.`,
    sources: [],
    storedChunks: 0,
  });
  const neverSettledResult = (): WebPipeResult => ({ ok: false, summary: 'FAILED — the sub-pipe never settled (see the run log).', sources: [], storedChunks: 0 });
  let results: WebPipeResult[];
  if (mode === 'apply') {
    // Bounded fan-out: a rolling window of `cap` concurrent legs. Each leg is a
    // full pipe; the shared host gate serializes same-host scrapes across them,
    // and each worker's start is staggered so the initial SERP burst does not
    // fire as one instant. A worker checks the budget before picking each new
    // leg (B2) — the batch stops STARTING work, never abandons a started leg.
    // .fill(undefined) (the observe path's own idiom): a sparse `new Array(n)` leaves holes map SKIPS,
    // so an all-not-run batch (deadline cb96a488: every leg skipped before leg 0) produced hole entries
    // that results.find then dereferenced. Dense-from-the-start keeps every fallback reachable.
    const out: Array<WebPipeResult | undefined> = new Array(queries.length).fill(undefined);
    let next = 0;
    let done = 0;
    const worker = async (w: number): Promise<void> => {
      if (w > 0 && staggerMs > 0) await sleep(w * staggerMs);
      for (;;) {
        const i = next++;
        if (i >= queries.length) return;
        if (overBudget()) { markNotRun(i, batchOverDeadline() && !(budgetMs > 0 && Date.now() - t0 > budgetMs) ? 'deadline' : 'budget'); continue; }
        out[i] = await runLeg(i);
        done++;
        if (done < queries.length) onProgress?.(`web_pipe batch: ${done}/${queries.length} queries in`);
      }
    };
    await Promise.all(Array.from({ length: Math.min(cap, queries.length) }, (_, w) => worker(w)));
    results = out.map((r, i) => r ?? (notRun.includes(i) ? notRunResult(notRunWhy.get(i)) : neverSettledResult()));
  } else {
    // observe (WEB_PIPE_BATCH=observe / the parallel kill switch): serial, behaviour identical to N separate calls. The
    // per-leg wall-clocks land on the timing row so the apply-mode saving is
    // measurable from telemetry before any parallel behaviour ships. The budget
    // check sits between legs (B2) — a started leg always runs to its own end.
    results = new Array(queries.length).fill(undefined);
    for (let i = 0; i < queries.length; i++) {
      if (i > 0 && budgetMs > 0 && Date.now() - t0 > budgetMs) {
        for (let k = i; k < queries.length; k++) markNotRun(k, 'budget');
        break;
      }
      if (i > 0 && batchOverDeadline()) {
        for (let k = i; k < queries.length; k++) markNotRun(k, 'deadline');
        break;
      }
      results[i] = await runLeg(i);
    }
    for (const i of notRun) results[i] = notRunResult(notRunWhy.get(i));
  }
  const ok = results.some(r => r.ok);
  const storedChunks = results.reduce((n, r) => n + (r.storedChunks || 0), 0);
  const sources = results.flatMap((r, i) => r.sources.map(s => ({ ...s, query: queries[i] })));
  const section = (i: number): string => `[${i + 1}/${queries.length}] ${queries[i]}\n${results[i].summary}`;
  const fanout = mode === 'apply' ? Math.min(cap, queries.length) : 1;
  // Honesty notes (review findings N4/N5/B2): everything the caller asked for
  // that the batch did NOT do is named in the header — dropped overflow queries,
  // a mixed call's ignored query/urls, legs skipped by the time budget.
  const notes: string[] = [];
  if (droppedQueries > 0) notes.push(`${droppedQueries} quer${droppedQueries === 1 ? 'y' : 'ies'} beyond the 8-query cap dropped — re-run the rest as another batch`);
  if (notRun.length) notes.push(`${notRun.length} quer${notRun.length === 1 ? 'y' : 'ies'} not run${notRun.some(i => notRunWhy.get(i) === 'deadline') ? " (the caller's lookup time limit)" : ' (time budget)'}`);
  const header = `web_pipe batch (${queries.length} queries, mode: ${mode}${mode === 'apply' ? `, fan-out ${fanout}` : ' — serial'})${notes.length ? ` — ${notes.join('; ')}` : ''}`;
  const summary = `${header}\n\n${results.map((_, i) => section(i)).join('\n\n')}`;
  // One timing row per batch (the existing WEB_PIPE_TIMING kind, mode:'batch'):
  // legMs carries each sub-pipe's wall-clock, serialMs their sum (what an
  // apply-mode run of the same batch would have paid serially — the saving
  // estimate an observe row banks for the flip decision). legs keeps each leg's
  // OWN stage timings (N2) — searchMs / scrapeMs / digestMs / good / stragglers
  // stay measurable per leg, exactly as for a standalone call.
  timing.mode = 'batch';
  timing.targets = queries.length;
  if (legTimings.some(t => t?.deadlineCut)) timing.deadlineCut = true; // at least one leg returned at the caller's bound
  timing.batch = {
    mode,
    queries: queries.length,
    cap: fanout,
    ok: results.filter(r => r.ok).length,
    failed: results.filter(r => !r.ok).length,
    legMs,
    serialMs: legMs.reduce((a, b) => a + b, 0),
    staggerMs,
    budgetMs,
    notRun: notRun.length,
    dropped: droppedQueries,
    legs: legTimings.map(t => (t ? (({ t0: _t0, ...rest }) => rest)(t) : undefined)),
  };
  const firstOk = results.find(r => r?.ok);
  return {
    ok,
    summary,
    sources,
    storedChunks,
    ...(firstOk?.model ? { model: firstOk.model } : {}),
  };
}

/** Resolve the caller's deadline ONCE at the entry (ticket cb96a488): stamps timing.deadlineMs and returns opts
 *  carrying the resolved absolute deadline (or none) so the batch and the inner pipe share one resolution —
 *  the kill switch WEB_PIPE_DEADLINE_DISABLED=1 strips it here and the whole pipe runs unbounded. */
function resolveDeadlineOpts(opts: WebPipeOpts | undefined, timing: WebPipeTiming): WebPipeOpts | undefined {
  if (!opts || opts.deadlineMs == null || !Number.isFinite(opts.deadlineMs)) return opts;
  // Kill switch: STRIP the deadline (not just ignore it) so neither the batch nor the inner pipe
  // ever sees one — the unbounded pipe, byte-for-byte.
  if (webPipeDeadlineDisabled()) return { ...opts, deadlineMs: undefined };
  const deadlineMs = Math.floor(opts.deadlineMs);
  timing.deadlineMs = deadlineMs;
  return { ...opts, deadlineMs };
}

export async function runWebPipe(
  sessionId: string | null,
  args: { query?: string; urls?: string[]; queries?: string[]; focus?: string },
  onProgress?: (message: string) => void,
  /** onAnswerKeyBlock: the caller's answer_key_blocked metric sink (answer-key-guard.ts, opt-in ANSWER_KEY_GUARD=1).
   *  stragglerGraceMs / stragglerMinInflightMs / protectedMinInflightMs: tests drive the straggler cut's timings. */
  opts?: WebPipeOpts,
): Promise<WebPipeResult> {
  // Batch form (ticket b2cdf1a6): `queries` fans out K sub-pipes inside ONE call. It
  // takes precedence over query/urls (a mixed call is a caller bug — the batch is the
  // explicit fan-out ask). An EMPTY array is ignored — models emit empty arrays for
  // optional params routinely, and a `query`/`urls` call must never be hijacked into
  // a "no valid queries" refusal (review finding B1). Kill switch off ⇒ refuse with a
  // steer, never silently degrade.
  const hasQueries = Array.isArray(args.queries) && args.queries.some(q => typeof q === 'string' && q.trim());
  if (hasQueries) {
    if (webPipeBatchDisabled()) {
      return {
        ok: false,
        summary: 'web_pipe batch execution is disabled on this instance (WEB_PIPE_BATCH_DISABLED=1) — run the queries as separate web_pipe calls with `query`, one per turn.',
        sources: [], storedChunks: 0,
      };
    }
    const timing: WebPipeTiming = { t0: Date.now(), mode: 'batch' };
    const result = await runWebPipeBatch(sessionId, { queries: args.queries, focus: args.focus }, timing, onProgress, resolveDeadlineOpts(opts, timing));
    // Review finding N5: a mixed call's query/urls are IGNORED by the batch —
    // the summary must say so, never silently drop a caller argument.
    const ignored: string[] = [];
    if (args.query && args.query.trim()) ignored.push('query');
    if (Array.isArray(args.urls) && args.urls.length) ignored.push('urls');
    const summary = ignored.length
      ? `${result.summary}\n\nNOTE: ${ignored.join(' and ')} ${ignored.length === 1 ? 'was' : 'were'} ignored — a \`queries\` batch runs only its queries.`
      : result.summary;
    return { ...result, summary, timing: webPipeTimingMeta(timing, result.ok) };
  }
  const hasUrls = Array.isArray(args.urls) && args.urls.some(u => typeof u === 'string' && /^https?:\/\//.test(u));
  const timing: WebPipeTiming = { t0: Date.now(), mode: hasUrls ? 'urls' : args.query ? 'query' : 'none' };
  const result = await runWebPipeInner(sessionId, args, timing, onProgress, resolveDeadlineOpts(opts, timing));
  return { ...result, timing: webPipeTimingMeta(timing, result.ok) };
}

async function runWebPipeInner(
  sessionId: string | null,
  args: { query?: string; urls?: string[]; focus?: string },
  timing: WebPipeTiming,
  onProgress?: (message: string) => void,
  opts?: WebPipeOpts,
): Promise<WebPipeResult> {
  const akGuard = answerKeyGuardEnabled();
  const akReport = (b: AnswerKeyBlock) => { try { opts?.onAnswerKeyBlock?.(b); } catch { /* telemetry only */ } };
  // Foreground deadline (ticket cb96a488), resolved ONCE up front so EVERY phase can honor it: the
  // scrape phase's absolute bound (deadline − reserve — no good-sources precondition, GIVEN urls
  // included, beats the straggler grace wait) and the search tier's ban-wait cap both read these.
  // The dispatcher already stripped the deadline when the kill switch is on, so a present
  // opts.deadlineMs here is live.
  const deadlineReserveMs = Math.max(0, opts?.deadlineReserveMs ?? WEB_PIPE_DEADLINE_RESERVE_MS);
  const scrapeCutAt = opts?.deadlineMs != null && Number.isFinite(opts.deadlineMs)
    ? Math.floor(opts.deadlineMs) - deadlineReserveMs
    : null;
  const deadlineBounded = scrapeCutAt !== null;
  let deadlineCut = false;
  // ── 1. Resolve sources (deterministic) ─────────────────────────────────────
  const effectiveMaxSources = opts?.maxSources != null && Number.isFinite(opts.maxSources)
    ? Math.max(1, Math.min(MAX_SOURCES, Math.floor(opts.maxSources)))
    : MAX_SOURCES;
  // Pull a wider SERP candidate pool so skipping video watch pages and
  // unresolved redirect wrappers backfills from real text articles (#5–#12).
  const serpCandidateLimit = Math.max(effectiveMaxSources * 3, 12);
  let targets: Array<{ url: string; title?: string }> = [];
  const givenUrls = (Array.isArray(args.urls) ? args.urls : [])
    .filter(u => typeof u === 'string' && /^https?:\/\//.test(u))
    .slice(0, effectiveMaxSources)
    .map(u => ({ url: u }));
  targets = givenUrls;

  // Zero-source cause honesty (ticket 8be329e8): a bare "found no sources"
  // made provider throttles indistinguishable from a genuinely unsearchable
  // topic — search_engine surfaces degradation via WEB_DEGRADED_MSG, web_pipe
  // swallowed it. Classify from LOCAL evidence (serp truthiness) only: this
  // module must not import webToolsDegraded, because every test suite mocks
  // ../mcp-search with a partial factory ({ callMcpTool, extractPdfTextFromUrl }).
  let zeroSourceNote: string | null = null;
  // Provenance (ticket 9b944f30 review): true when the targets came from a
  // NON-JSON SERP (the topLinks regex-fallback path) — the only path whose
  // extracted links are unvalidated enough to carry the provider's own
  // docs/error URLs, and the only path the provider-host filter applies to
  // (GIVEN urls are the caller's explicit choice; a JSON organic[] result set
  // is the provider's validated answer — a query ABOUT the provider keeps it).
  let nonJsonSearchSerp = false;
  let serpSnippets: SerpSnippet[] = [];
  if (!targets.length && args.query) {
    onProgress?.(`Searching — ${args.query.slice(0, 60)}`);
    // Tier-classified provider errors (ticket ca805a61): callMcpTool's gateway
    // tier + chokepoint now classify the provider's error/debug body as a
    // FAILED attempt (their own retry/backoff + circuit machinery) and null
    // the result — so the local classifier below can no longer see the body
    // through the real path. The onSerpProviderError callback hands the pipe
    // the classified detail so the 9b944f30 explicit failure (naming
    // x-brd-error-code, throttle vs query-block) is preserved, not regressed
    // to the generic zero-source note. Callers keep the FIRST detail (the
    // attempt-1 diagnosis; the callback may fire per failed attempt).
    let tierProviderError: SerpProviderError | null = null;
    const tierErr: { d: SerpProviderError | null } = { d: null };
    let serp = await callMcpTool('search_engine', { query: args.query.slice(0, 200), engine: 'google' }, undefined, {
      onSerpProviderError: (d) => { if (!tierErr.d) tierErr.d = d; },
      // D3 (goal 9ecd595e): this is the long-budget research path, so a stated
      // rate-limit ban is waited out here rather than surfaced as "search
      // failed". Bounded by the pipe's own budget — the interactive fail-fast
      // contract is untouched for every other caller.
      // Foreground deadline (ticket cb96a488): the ban wait is capped to what remains of the
      // caller's window MINUS the digest reserve (scrapeCutAt, not the raw deadline — a ban wait
      // that eats the reserve leaves the scrape phase an instant zero-source cut): a 70 s in-band
      // wait under a 100 s lookup window leaves the turn nothing to answer with.
      resumeBudgetMs: scrapeCutAt !== null
        ? Math.max(0, Math.min(WEB_PIPE_SERP_RESUME_BUDGET_MS, scrapeCutAt - Date.now()))
        : WEB_PIPE_SERP_RESUME_BUDGET_MS,
    }); // callMcpTool is direct-first (2026-07-15)
    timing.searchMs = Date.now() - timing.t0;
    tierProviderError = tierErr.d;
    if (!serp && tierProviderError) {
      // The tier already classified + failed the provider error (and either
      // burned its bounded retry budget honoring the stated wait, or correctly
      // fail-fasted the deterministic class) — no second in-band retry here.
      logger.warn(`web_pipe: search backend failed (SERP error, classified by the search tier) — no sources ingested${tierProviderError.code ? ` (x-brd-error-code=${tierProviderError.code})` : ''}${tierProviderError.status ? ` HTTP ${tierProviderError.status}` : ''}${tierProviderError.reqId ? ` req_id=${tierProviderError.reqId}` : ''}: ${tierProviderError.snippet}`);
      return { ok: false, summary: serpBackendFailedSummary(tierProviderError), sources: [], storedChunks: 0 };
    }
    if (!serp && !tierProviderError) {
      // Ticket 6f4d42f2: an instance with NO search credentials anywhere (no
      // env BRIGHTDATA_API_TOKEN, no admin-store key, no gateway token) must
      // say SO — callMcpTool's pre-flight recorded the resolution outcome on
      // the pure config-state leaf; the generic zero-source note below told
      // the owner's self-hosted chat "gateway unreachable" with no actionable
      // message. Render the operator-facing diagnosis.
      const cfg = lastSearchConfigState();
      if (cfg && !cfg.anyBackendArmed) {
        logger.warn('web_pipe: search not configured on this instance (no env key, no admin-store key, no gateway token) — failing fast with the operator-facing message (ticket 6f4d42f2)');
        return { ok: false, summary: SEARCH_NOT_CONFIGURED_MSG, sources: [], storedChunks: 0 };
      }
    }
    // SERP provider-error guard (ticket 9b944f30): BrightData's gateway tier
    // intermittently wraps a provider failure (429 sr_rate_limit / 502 with
    // x-brd-error-code) as a SUCCESSFUL tool result whose text is the error
    // body linking docs.brightdata.com — the pipe's non-URL-fallback then
    // extracted the vendor's docs page as the sole "source", scraped it, stored
    // it to session RAG and digested it as a healthy call (recurring since
    // 2026-09-25). Detect it HERE, retry the transient classes once with
    // backoff, then fail loudly with the provider error code — never ingest.
    let providerError = serp ? serpProviderErrorDetail(String(serp)) : null;
    if (providerError && providerError.retryable) {
      const retryMs = opts?.serpRetryMs ?? serpErrRetryMs();
      // Stated-wait respect (review MINOR-2): for the query-ban codes the
      // vendor documents a 15 s floor ("banned for 15 seconds and immediate
      // retries fail as well") and x-brd-rate-limit-period-ms carries the
      // period on rate-limit responses — an in-band retry before that wait
      // just re-burns a request against a limit the provider already refused.
      // Skip the in-band retry then (the failure text below names the wait);
      // otherwise one bounded backoff retry.
      if ((providerError.minWaitMs ?? 0) > retryMs) {
        logger.warn(`web_pipe: SERP provider error (x-brd-error-code=${providerError.code ?? 'unknown'}${providerError.status ? `, HTTP ${providerError.status}` : ''}) — provider states a ${Math.round((providerError.minWaitMs ?? 0) / 1000)} s minimum wait; skipping the in-band retry (ticket 9b944f30): ${providerError.snippet}`);
      } else {
        logger.warn(`web_pipe: SERP provider error (x-brd-error-code=${providerError.code ?? 'unknown'}${providerError.status ? `, HTTP ${providerError.status}` : ''}${providerError.reqId ? `, req_id=${providerError.reqId}` : ''}) — one backoff retry (ticket 9b944f30): ${providerError.snippet}`);
        onProgress?.(`Search backend error (${providerError.code ?? 'unknown'}) — retrying after backoff…`);
        const firstError = providerError; // review NIT: keep attempt-1's code — a null retry (gateway/circuit) must not lose it
        if (retryMs > 0) await sleep(retryMs);
        const retryPlan = serpRetryVariant(args.query, 'google');
        serp = await callMcpTool('search_engine', { query: retryPlan.query.slice(0, 200), engine: retryPlan.engine });
        if (!serp && firstError.code) {
          // The retry itself died (gateway unreachable / circuit open) — the
          // provider code from attempt 1 is still the truthful diagnosis.
          return { ok: false, summary: `${serpBackendFailedSummary(firstError)} The backoff retry then failed to reach the search backend (gateway unreachable / circuit open) — the provider may still be degraded; retry shortly or use search_engine directly.`, sources: [], storedChunks: 0 };
        }
        providerError = serp ? serpProviderErrorDetail(String(serp)) : null;
      }
    }
    if (providerError) {
      // A provider error page is NOT a source set: no scrape, no store, no
      // digest — the explicit failure names the code (throttle vs query-block)
      // so the caller can decide retry vs rephrase.
      logger.warn(`web_pipe: search backend failed (SERP error) — no sources ingested${providerError.code ? ` (x-brd-error-code=${providerError.code})` : ''}${providerError.status ? ` HTTP ${providerError.status}` : ''}: ${providerError.snippet}`);
      return { ok: false, summary: serpBackendFailedSummary(providerError), sources: [], storedChunks: 0 };
    }
    if (serp) {
      const serpText = String(serp);
      // Provider-host filter (ticket 9b944f30, second layer) — NON-JSON path
      // only: targets extracted by the raw-URL regex fallback (a SERP that did
      // NOT parse as JSON organic[]) are exactly where an error body's vendor
      // docs link leaked in as the sole "source". A JSON SERP (organic[] parsed)
      // is a real result set by definition — a legitimate query ABOUT the
      // provider keeps its organic hits; GIVEN urls are the model's own
      // explicit choice and are never filtered (reading the vendor's docs on
      // purpose is a legitimate ask). Only the unvalidated fallback path is.
      const first = serpTargets(serpText, serpCandidateLimit);
      targets = first.targets;
      nonJsonSearchSerp = first.nonJson;
      if (targets.length && !first.nonJson) serpSnippets = extractSerpSnippets(serpText);
      if (first.providerOnly) {
        // Every link the SERP offered was the provider's own host — the
        // incident shape (the sole "source" was docs.brightdata.com).
        zeroSourceNote = 'web_pipe search backend failed (SERP error) — every link the search returned was on the search provider\'s own host (brightdata.com): the provider answered with its own error/docs page instead of results. Retry after backing off or rephrase the query.';
      }
      if (!targets.length && !zeroSourceNote && !webPipeSerpEmptyRetryDisabled()) {
        // Unparseable SERP (2026-10-20): ONE bounded retry before the zero-source answer (see SERP_EMPTY_RETRY_TIMEOUT_MS).
        timing.serpShape = serpShapeOf(serpText);
        logger.info(`web_pipe: search answered but parsed to no links (${timing.serpShape.chars} chars, json=${timing.serpShape.json}, organic key=${timing.serpShape.organicKey}) — one retry`);
        onProgress?.('Search came back unreadable — trying once more…');
        const tRetry = Date.now();
        const baseRetryBoundMs = Math.max(0, opts?.serpEmptyRetryTimeoutMs ?? SERP_EMPTY_RETRY_TIMEOUT_MS);
        const deadlineRemMs = typeof opts?.deadlineMs === 'number' && Number.isFinite(opts.deadlineMs)
          ? Math.max(0, opts.deadlineMs - Date.now() - 4_000)
          : baseRetryBoundMs;
        const retryBoundMs = Math.min(baseRetryBoundMs, deadlineRemMs);
        const retryErr: { d: SerpProviderError | null } = { d: null };
        let retryTimer: NodeJS.Timeout | undefined;
        const retryPlan = serpRetryVariant(args.query, 'google');
        // Skip retry when remaining foreground budget is below 1 s so we never
        // pass timeout=0 (unbounded) into axios/MCP.
        const again = retryBoundMs >= 1_000
          ? await Promise.race([
              callMcpTool('search_engine', { query: retryPlan.query.slice(0, 200), engine: retryPlan.engine }, retryBoundMs, {
                onSerpProviderError: (d) => { if (!retryErr.d) retryErr.d = d; },
              }).catch(() => null),
              new Promise<null>((resolve) => { retryTimer = setTimeout(() => resolve(null), retryBoundMs); }),
            ])
          : null;
        if (retryTimer) clearTimeout(retryTimer);
        timing.retryMs = Date.now() - tRetry;
        const againText = again ? String(again) : '';
        // The retry's own diagnosis wins over the generic note: a classified provider error (tier callback or an
        // in-band error body) names the code; a provider-host-only SERP gets the provider-host note.
        // A tier callback fires per FAILED attempt — a later attempt (or the other tier) can still answer: a non-null
        // SERP is judged on its own body; the callback's diagnosis counts only when the retry returned nothing.
        const providerDetail = againText ? serpProviderErrorDetail(againText) : retryErr.d;
        const second = againText && !providerDetail ? serpTargets(againText, serpCandidateLimit) : null;
        if (second && second.targets.length) {
          targets = second.targets;
          nonJsonSearchSerp = second.nonJson;
          if (!second.nonJson) serpSnippets = extractSerpSnippets(againText);
          timing.serpRetry = 'retried_ok';
        } else if (providerDetail) {
          timing.serpRetry = 'retried_provider_error';
          logger.warn(`web_pipe: the unparseable-SERP retry hit a provider error${providerDetail.code ? ` (x-brd-error-code=${providerDetail.code})` : ''} — no sources ingested`);
          return { ok: false, summary: serpBackendFailedSummary(providerDetail), sources: [], storedChunks: 0 };
        } else {
          timing.serpRetry = 'retried_empty';
          if (second?.providerOnly) {
            zeroSourceNote = 'web_pipe search backend failed (SERP error) — every link the search returned was on the search provider\'s own host (brightdata.com): the provider answered with its own error/docs page instead of results. Retry after backing off or rephrase the query.';
          }
        }
      }
      if (!targets.length && !zeroSourceNote) {
        // Search ANSWERED but nothing parseable: a BrightData throttle-notice
        // page (non-JSON, no organic[].link) and a SERP shape change both land
        // here when the raw-URL fallback also extracts nothing. A notice page
        // that DOES embed some URL falls through to the scrape loop and
        // surfaces its degradation via the unreadable-source note instead.
        zeroSourceNote = 'web_pipe found no sources: search responded but returned no parseable organic links (likely rate-limit/throttle notice page or SERP shape change) — retrying later or rephrasing the query may help.';
      }
    } else {
      // callMcpTool null = gateway unreachable, circuit OPEN after failures, or
      // bounded retries exhausted (mcp-search.ts gatewayTier) — the same
      // degraded class search_engine reports explicitly. On an instance with NO
      // search backend at all (self-host setup hardening 2026-10-20) the honest
      // cause is the configuration, not a degraded provider.
      zeroSourceNote = (lastSearchConfigState()?.anyBackendArmed !== true && !webSearchStatus().configured) ? WEB_PIPE_UNCONFIGURED_NOTE + webSearchProblemSuffix() : 'web_pipe found no sources: the search call failed or was skipped (web-search gateway unreachable / circuit open / rate-limited) — the search provider may be degraded; retry shortly or use search_engine directly.';
    }
  }
  if (!targets.length) {
    timing.targets = 0;
    return { ok: false, summary: zeroSourceNote ?? 'web_pipe found no sources (no urls given and search returned nothing).', sources: [], storedChunks: 0 };
  }

  // ── 1b. Unwrap SERP redirect wrappers BEFORE scraping (2026-09-14) ─────────
  // Since ~2026-09-13 BrightData's Google SERP returns organic[].link as
  // https://www.google.com/goto?url=<opaque> wrappers; scrape_as_markdown on
  // one answers "this endpoint is not supported", so the pipe read 0/4 sources
  // for a whole day. topLinks stays pure — resolve each wrapper's ONE redirect
  // hop here so sources, RAG refs and the same-host grouping below all see the
  // REAL URL/host. Given urls get the same pass (a model may hand back a
  // wrapper it saw in a search_engine result). Non-wrappers never touch the
  // network; two wrappers resolving to the same page collapse to one.
  const rawTargetUrls = targets.map(t => t.url);
  const unwrappedTargets = await unwrapSerpLinks(targets);
  if (serpSnippets.length) {
    const unwrapMap = new Map<string, string>();
    for (let i = 0; i < rawTargetUrls.length; i++) {
      const resolved = unwrappedTargets[i]?.url;
      if (resolved && resolved !== rawTargetUrls[i]) unwrapMap.set(rawTargetUrls[i], resolved);
    }
    if (unwrapMap.size) {
      serpSnippets = serpSnippets.map(s => {
        const nextUrl = unwrapMap.get(s.url);
        return nextUrl ? { ...s, url: nextUrl } : s;
      });
    }
  }
  targets = dedupeTargetsByUrl(unwrappedTargets);

  // ── 1b0. Skip video watch pages & unresolved SERP redirect wrappers ────────
  // Plain HTML scrapes of youtube.com/watch return ~800 chars of Terms/Privacy
  // footer chrome after burning 30–46 s, and unresolved google.com/goto
  // wrappers trigger BrightData 400 invalid_path + 18 s gateway walls. On
  // search-derived queries, drop them and backfill from deeper organic links
  // (up to effectiveMaxSources); on explicit caller-given URLs, fast-fail those
  // slots immediately with an actionable note.
  let skippedVideoCount = 0;
  let skippedWrapperCount = 0;
  // Keyed by target object identity (not pre-filter array index) so later
  // post-unwrap filters (provider-host drop, answer-key guard) can remove
  // targets without shifting fast-fail attribution onto unrelated URLs.
  const fastFailByTarget = new Map<(typeof targets)[number], string>();
  const ytFilterOn = youtubeEscalationEnabled();
  if (!givenUrls.length) {
    const filtered: typeof targets = [];
    for (const t of targets) {
      if (isSerpRedirectWrapper(t.url)) {
        skippedWrapperCount += 1;
        continue;
      }
      if (ytFilterOn && isVideoWatchUrl(t.url)) {
        skippedVideoCount += 1;
        continue;
      }
      filtered.push(t);
      if (filtered.length >= effectiveMaxSources) break;
    }
    if (skippedVideoCount > 0 || skippedWrapperCount > 0) {
      logger.info(`web_pipe: filtered search targets (skippedVideo=${skippedVideoCount}, skippedWrapper=${skippedWrapperCount}, kept=${filtered.length})`);
    }
    if (!filtered.length) {
      // Every organic link was a video page or unresolvable redirect wrapper.
      // Preserve SERP snippets when available; otherwise steer fast to youtube_pipe.
      if (!serpSnippets.length) {
        timing.targets = 0;
        const msg = skippedVideoCount > 0
          ? `web_pipe skipped ${skippedVideoCount} video watch page(s) (YouTube/Vimeo HTML cannot be scraped as articles) and found no text article links — call youtube_pipe for video captions/transcripts, or refine your query for written guides.`
          : `web_pipe found no readable links (${skippedWrapperCount} unresolved search redirect wrapper(s)) — retry with a different query or use search_engine directly.`;
        return { ok: false, summary: msg, sources: [], storedChunks: 0 };
      }
      // Keep the raw targets empty-scrape-skipped below via fastFailByTarget
      // so the existing SERP snippet digest fallback renders cleanly.
      targets = targets.slice(0, effectiveMaxSources);
      for (const t of targets) {
        fastFailByTarget.set(t, isSerpRedirectWrapper(t.url) ? UNRESOLVED_WRAPPER_NOTE : VIDEO_URL_SKIP_NOTE);
      }
    } else {
      targets = filtered;
    }
  } else {
    for (const t of targets) {
      if (isSerpRedirectWrapper(t.url)) {
        skippedWrapperCount += 1;
        fastFailByTarget.set(t, UNRESOLVED_WRAPPER_NOTE);
      } else if (ytFilterOn && isYoutubeVideoUrl(t.url)) {
        skippedVideoCount += 1;
        fastFailByTarget.set(t, VIDEO_URL_SKIP_NOTE);
      }
    }
  }

  // ── 1b'. Provider-host filter, POST-unwrap (ticket 9b944f30 review) ────────
  // The pre-unwrap filter above runs on the raw extracted link, so a
  // google.com/goto wrapper RESOLVING to a brightdata.com URL slipped it (the
  // filter saw google.com) and the resolved vendor page was scraped+stored.
  // The answer-key guard below deliberately runs post-unwrap "so a wrapper
  // never hides one" — same convention here: re-filter on the RESOLVED url,
  // but on the SEARCH-DERIVED set only (nonJsonSearchSerp provenance): GIVEN
  // wrappers resolving to the vendor's docs stay (the caller's explicit
  // choice, claim 4) and a JSON organic[] result set stays (a query ABOUT the
  // provider is legitimate — the first filter already skipped it).
  if (nonJsonSearchSerp) {
    const beforeUnwrap = targets.length;
    targets = targets.filter(t => !isProviderSourceUrl(t.url));
    if (beforeUnwrap > targets.length) {
      logger.warn(`web_pipe: dropped ${beforeUnwrap - targets.length} post-unwrap search-derived source(s) resolving to the search provider's own host (ticket 9b944f30)`);
    }
    if (!targets.length) {
      return { ok: false, summary: 'web_pipe search backend failed (SERP error) — every search-derived link resolved to the search provider\'s own host (brightdata.com): the provider answered with its own error/docs page instead of results. Retry after backing off or rephrase the query.', sources: [], storedChunks: 0 };
    }
  }

  // ── 1c. ANSWER-KEY GUARD (2026-10-03, opt-in) ─────────────────────────────
  // A deny-listed target (the benchmark's own repo / dataset / site — after
  // the SERP redirect unwrap, so a wrapper never hides one) is dropped before
  // any scrape; when nothing is left the pipe answers the withheld message.
  if (akGuard) {
    const kept: typeof targets = [];
    for (const t of targets) {
      const label = answerKeyDenyMatch(t.url);
      if (label) akReport({ phase: 'pre', tool: 'web_pipe', label, target: t.url.slice(0, 200) });
      else kept.push(t);
    }
    if (serpSnippets.length) {
      serpSnippets = serpSnippets.filter(s => !answerKeyDenyMatch(s.url) && !answerKeyCanaryMatch(s.snippet));
    }
    if (!kept.length) {
      return { ok: false, summary: answerKeyBlockedMessage({ phase: 'pre', tool: 'web_pipe', label: 'every source deny-listed' }), sources: [], storedChunks: 0 };
    }
    targets = kept;
  }

  // Fast-failed slots (caller-given YouTube/video URLs or unresolved redirect
  // wrappers): exclude from page-recall and scraping, then re-join at their
  // original post-filter slot so 0 ms are burned on doomed scrapes.
  const targetsBeforeFastFail = targets;
  const preFastFailCount = targets.length;
  const fastFailCount = fastFailByTarget.size > 0
    ? targets.reduce((n, t) => n + (fastFailByTarget.has(t) ? 1 : 0), 0)
    : 0;
  if (fastFailCount > 0) {
    targets = targets.filter((t) => !fastFailByTarget.has(t));
  }

  // ── 1d. SESSION PAGE-RECALL (owner latency audit 2026-11-13) ───────────────
  // web_pipe's dedupe is WRITE-side only: a page already stored in THIS
  // session's memory (memStore's (source, ref) dedupe) was still re-SCRAPED —
  // the audited chat re-paid 543 scrapes that landed as dedupe hits, 283 inside
  // one uninterrupted 62-min run. Before scraping, ask the recall seam whether
  // this url's content is already in session memory; a recalled url is skipped
  // and reported as such (the model retrieves detail via search_memory). Bounded
  // by TTL, OFF for null-session callers, kill switch env, fail-open to scrape.
  const recallTtlSec = sessionId ? pageRecallTtlSec() : 0;
  const recallOn = !!sessionId && !pageRecallDisabled();
  let recalledUrls: Set<number> = new Set();
  let recalledCount = 0;
  let recalledShared = false;
  const targetsBeforeRecall = targets;
  const preRecallTargets = targets.length;
  if (recallOn && targets.length) {
    const keys = targets.map(t => pageRecallKey(sessionId!, t.url));
    const vals = await recallPageKeys(keys);
    targets.forEach((t, i) => { if (vals[i]) recalledUrls.add(i); });
    recalledCount = recalledUrls.size;
    if (recalledCount) {
      recalledShared = pageRecallStoreIsShared();
      logger.info(`web_pipe: session page-recall skipped ${recalledCount}/${preRecallTargets} source(s) already in session memory (TTL ${Math.round(recallTtlSec / 60)} min)`);
      targets = targets.filter((_, i) => !recalledUrls.has(i));
    }
  }
  timing.pageRecall = { checked: recallOn ? preRecallTargets : 0, skipped: recalledCount, shared: recalledShared };

  // ── 2. Scrape — parallel ACROSS hosts, SERIAL within one host ──────────────
  // Ticket e72d9def: firing every scrape as one parallel burst trips per-host
  // bot protection — 4 canlii.org URLs at once got 7/8 pages blocked. Group
  // targets by hostname: groups run in parallel, but within a group scrapes
  // run sequentially with a politeness gap (+jitter), and the gap doubles (to
  // a cap) after each thin/failed same-host scrape, resetting on a good one.
  // Per-call scope only — deliberately no global/cross-call throttle.
  onProgress?.(`Reading ${targets.length} source${targets.length === 1 ? '' : 's'}…`);
  const indexed = targets.map((t, i) => ({ ...t, i }));
  const byHost = new Map<string, typeof indexed>();
  for (const t of indexed) {
    let host = '';
    try { host = new URL(t.url).hostname.toLowerCase(); } catch { /* unparseable — shared '' group */ }
    const g = byHost.get(host);
    if (g) g.push(t); else byHost.set(host, [t]);
  }
  const baseGap = opts?.sameHostGapMs ?? SAME_HOST_GAP_MS;
  // Batch mode (ticket b2cdf1a6): under a `queries` batch every scrape ALSO holds
  // the shared cross-sub-pipe host gate — never two scrapes on one hostname at
  // once across the WHOLE batch. Standalone calls pass no gate and skip this
  // entirely, so per-call behaviour is unchanged.
  const batchGate = opts?.batchGate;
  const scraped: Array<ScrapedSource | undefined> = new Array(indexed.length);
  const tScrape = Date.now();
  timing.targets = indexed.length;
  // Straggler cut (see EARLY_EXIT_MIN_GOOD) — search-derived targets only. `enough` settles once that many sources read
  // substantively; the cut then waits until every site queue is mid-scrape and that scrape has been in flight long enough
  // to be a straggler. A cut stops the queues from STARTING further scrapes (an in-flight call runs to its own timeout,
  // its result ignored).
  const cutEligible = !givenUrls.length && indexed.length > EARLY_EXIT_MIN_GOOD && !webPipeEarlyExitDisabled();
  const graceMs = Math.max(0, opts?.stragglerGraceMs ?? STRAGGLER_GRACE_MS);
  const minInflightMs = Math.max(0, opts?.stragglerMinInflightMs ?? STRAGGLER_MIN_INFLIGHT_MS);
  const protectedMinInflightMs = Math.max(minInflightMs, opts?.protectedMinInflightMs ?? PROTECTED_MIN_INFLIGHT_MS);
  const started: boolean[] = new Array(indexed.length).fill(false);
  const groups = [...byHost.entries()];
  /** Per site queue: when its current scrape started (undefined = between scrapes or done), protected?, finished? */
  const queueState = groups.map(() => ({ inflightSince: undefined as number | undefined, inflightProtected: false, finished: false }));
  let goodSoFar = 0;
  let cut = false;
  let enoughResolve: () => void = () => {};
  const enough = new Promise<void>((resolve) => { enoughResolve = resolve; });
  const countsTowardEnough = (src: ScrapedSource): boolean =>
    src.chars >= EARLY_EXIT_COUNT_MIN_CHARS && !isScrapeErrorResult(src.text) && !(akGuard && answerKeyCanaryMatch(src.text));
  const allScraped = Promise.all(groups.map(async ([host, group], g) => {
    const q = queueState[g];
    let gap = baseGap;
    for (let k = 0; k < group.length; k++) {
      if (cut) return;
      // Polite gap before same-host scrape #k (k>0); gap 0 skips the sleep
      // entirely (tests inject 0) — never sleep on jitter alone.
      if (k > 0 && gap > 0) await sleep(gap + Math.floor(Math.random() * SAME_HOST_JITTER_MS));
      if (cut) return;
      const target = group[k];
      // Batch gate (ticket b2cdf1a6): one scrape per hostname across the WHOLE
      // batch — acquire before scrapeOne, release after it settles (in finally,
      // so a thrown scrape can never wedge the queue). Same-host gap above is
      // the IN-pipe politeness; this is the cross-sub-pipe floor, at least as
      // wide as the in-pipe base gap. started/inflightSince are set only AFTER
      // the gate grants the turn (review finding N1): a page merely QUEUED
      // behind another sub-pipe's same-host scrape is waiting on US, not
      // loading — it must not look in-flight to the straggler cut, and a cut
      // must label it not-started, never a straggler.
      const gateRelease = batchGate ? await batchGate.acquire(host, Math.max(gap, 0)) : undefined;
      started[target.i] = true;
      q.inflightSince = Date.now();
      // The top search result and PDFs (slower by nature, often the primary source) get the longer in-flight floor.
      q.inflightProtected = target.i === 0 || looksLikePdfUrl(target.url);
      let s: ScrapedSource;
      try {
        s = await scrapeOne(target);
      } finally {
        gateRelease?.();
      }
      q.inflightSince = undefined;
      if (cut) return; // the pipe already moved on — never write into a snapshot it is digesting
      scraped[target.i] = s; // write by ORIGINAL index — order survives grouping
      gap = nextSameHostGap(gap, s.chars, baseGap);
      if (countsTowardEnough(s) && ++goodSoFar >= EARLY_EXIT_MIN_GOOD) enoughResolve();
    }
    q.finished = true;
  }));
  if (cutEligible || deadlineBounded) {
    let allDone = false;
    void allScraped.then(() => { allDone = true; });
    // `enough` (the straggler arm's precondition) is watched from t=0 instead of awaited once: the deadline must be
    // able to cut DURING the wait for the first good sources — the good:0 runaway would otherwise hang to every
    // scrape's own timeout before the poll ever ran (the exact 157 s / good:0 live shape).
    let enoughAt: number | null = null;
    let enoughFired = false;
    void enough.then(() => { enoughFired = true; enoughAt = Date.now(); });
    const cutDue = (now: number): boolean => {
      if (enoughAt === null) return false; // the straggler arm has not armed yet (fewer than enough good sources in)
      if (now < enoughAt + graceMs) return false;
      for (const q of queueState) {
        if (q.finished) continue;
        if (q.inflightSince === undefined) return false; // sleeping its politeness gap — its next page is about to start
        if (now - q.inflightSince < (q.inflightProtected ? protectedMinInflightMs : minInflightMs)) return false;
      }
      return true;
    };
    while (!allDone) {
      const now = Date.now();
      // Foreground deadline: the ABSOLUTE bound — no straggler precondition, no grace wait, GIVEN urls included.
      if (deadlineBounded && now >= scrapeCutAt) { cut = true; deadlineCut = true; break; }
      if (cutEligible && cutDue(now)) { cut = true; break; }
      let pollTimer: NodeJS.Timeout | undefined;
      const poll = new Promise<void>((resolve) => { pollTimer = setTimeout(resolve, CUT_POLL_MS); });
      await Promise.race(enoughFired ? [allScraped, poll] : [allScraped, poll, enough]);
      if (pollTimer) clearTimeout(pollTimer);
    }
  } else {
    await allScraped;
  }
  // A slot never written is one the cut left behind (only possible after a cut): in flight ⇒ straggler, never started ⇒ queued.
  const results: ScrapedSource[] = indexed.map(({ i: _i, ...t }, k) => scraped[k] ?? { ...t, text: '', chars: 0, note: deadlineCut ? (started[k] ? DEADLINE_NOTE : DEADLINE_NOT_STARTED_NOTE) : started[k] ? STRAGGLER_NOTE : NOT_STARTED_NOTE });
  // Recalled slots (session page-recall): re-join them at their ORIGINAL index
  // (the scrape ran on the filtered set) as read results with an explicit note,
  // so the digest's source index still names them and the model knows where the
  // detail lives (search_memory) instead of reading the skip as a failure.
  if (recalledCount > 0 && results.length < preRecallTargets) {
    const recallOrder = targetsBeforeRecall;
    const merged: ScrapedSource[] = new Array(preRecallTargets);
    let next = 0; // next filtered-slot result to place
    for (let i = 0; i < preRecallTargets; i++) {
      if (recalledUrls.has(i)) {
        const t = recallOrder[i];
        merged[i] = { url: t.url, title: t.title, text: '', chars: 0, note: RECALLED_NOTE, recalled: true };
      } else {
        merged[i] = results[next++];
      }
    }
    results.length = 0;
    results.push(...merged);
  }
  if (fastFailCount > 0 && results.length < preFastFailCount) {
    const merged: ScrapedSource[] = new Array(preFastFailCount);
    let next = 0;
    for (let i = 0; i < preFastFailCount; i++) {
      const t = targetsBeforeFastFail[i];
      const failNote = fastFailByTarget.get(t);
      if (failNote) {
        merged[i] = { url: t.url, title: t.title, text: '', chars: 0, note: failNote };
      } else {
        merged[i] = results[next++];
      }
    }
    results.length = 0;
    results.push(...merged);
  }
  timing.scrapeMs = Date.now() - tScrape;
  timing.stragglers = results.filter(r => r.note === STRAGGLER_NOTE).length;
  timing.notStarted = results.filter(r => r.note === NOT_STARTED_NOTE).length;
  if (deadlineCut) timing.deadlineCut = true; // the scrape phase returned at the caller's bound, not at every scrape's timeout
  // ANSWER-KEY GUARD (opt-in): a page carrying a benchmark canary is emptied
  // BEFORE the store / digest — it never reaches session memory or the summary.
  if (akGuard) {
    for (const s of results) {
      const label = s.text ? answerKeyCanaryMatch(s.text) : null;
      if (!label) continue;
      akReport({ phase: 'post', tool: 'web_pipe', label, target: s.url.slice(0, 200) });
      s.text = '';
      s.chars = 0;
      s.note = 'withheld by the answer-key guard (benchmark answer-key / test material)';
    }
  }
  const good = results.filter(s => s.chars > MIN_GOOD_CHARS && !isScrapeErrorResult(s.text));
  timing.good = good.length;
  if (!good.length) {
    // ALL sources were recalled from session memory (2026-11-13): that is a
    // SUCCESS, not a zero-source failure — every requested page's content is in
    // this session's memory and search_memory retrieves it. Returning ok:false
    // here would teach the model the tool failed and trigger re-fetches.
    if (recalledCount > 0 && results.length > 0 && results.every(s => s.note === RECALLED_NOTE)) {
      return {
        ok: true,
        summary: `All ${results.length} requested source(s) are ALREADY in this session's memory from earlier reads this session — nothing was re-fetched. ` +
          `Retrieve their detail with search_memory (the stored findings carry the full page text). Re-asking web_pipe for the same urls within the recall window returns instantly the same way; ` +
          `if a page may have CHANGED since, say so and a later call (past the recall TTL) re-reads it fresh.`,
        sources: results.map(s => ({ url: s.url, title: s.title, chars: 0, stored: true, note: s.note, recalled: true })),
        storedChunks: 0,
      };
    }
    // SERP snippet preservation: when full-page scrapes all fail (e.g. premium
    // retail domains, bot-blocked targets, timeouts) but search_engine returned
    // substantive organic snippets, digest/return the preserved SERP snippets so
    // the model still receives real prices/facts instead of an empty failure.
    if (serpSnippets.length > 0) {
      const focusLine = args.focus ? `\nFOCUS: ${args.focus}` : '';
      const snippetCorpus = serpSnippets
        .map((s, i) => `--- SEARCH SNIPPET ${i + 1}: ${s.title || s.url} (${s.url}) ---\n${s.snippet}`)
        .join('\n\n');
      const snippetIndex = serpSnippets
        .map((s, i) => `${i + 1}. ${s.title || s.url} — ${s.url}\n   ${s.snippet}`)
        .join('\n');
      const fastDigest = !webPipeFastDigestDisabled();
      timing.fastDigest = fastDigest;
      let digestText: string | null = null;
      let digestAttribution: string | undefined;
      let digestModel: string | undefined;
      const pastDigestDeadline = opts?.deadlineMs != null && Date.now() >= opts.deadlineMs - 2_000;
      if (!pastDigestDeadline) {
        onProgress?.('Digesting search snippets…');
        const tDigest = Date.now();
        try {
          const digest = await qwenSummarize(
            `Full page scrapes were blocked or unreadable for these results. Digest ONLY the facts, prices, and figures explicitly present in these search engine snippets in at most ${DIGEST_WORD_TARGET} words:\n1. A tight summary of the key facts/figures from the snippets (cite which source URL).\n2. Do NOT claim the full pages were read.${focusLine}\n\n${snippetCorpus}`,
            undefined,
            sessionId,
            fastDigest ? FAST_DIGEST_MAX_TOKENS : undefined,
          );
          digestText = digest.text;
          digestAttribution = digest.attribution;
          digestModel = digest.model;
        } catch (err: any) {
          logger.warn(`web_pipe: snippet-fallback summarize failed (${err.message}) — returning raw search snippets`);
        }
        timing.digestMs = Date.now() - tDigest;
      }
      const noteLines = results.filter(s => s.note).map(s => `- ${s.url}: ${s.note}`);
      const baseText = digestText || snippetIndex;
      const scrapeNotice = `\n\nNote: full page scrapes failed or were blocked for all ${results.length} source(s); the facts above come from search_engine snippets only.${noteLines.length ? `\n${noteLines.join('\n')}` : ''}`;
      const summary = !digestAttribution
        ? `${baseText}${scrapeNotice}`
        : `${baseText}${scrapeNotice}\n\n[${digestAttribution}]`;
      if (!digestText) digestModel = undefined;
      timing.digestChars = summary.length;
      return {
        ok: true,
        snippetFallback: true,
        summary,
        sources: results.map(s => ({ url: s.url, title: s.title, chars: s.chars, stored: false, note: s.note, status: s.status })),
        storedChunks: 0,
        ...(digestModel ? { model: digestModel } : {}),
      };
    }
    const noteLines = results.filter(s => s.note).map(s => `- ${s.url}: ${s.note}`);
    return {
      ok: false,
      summary: `web_pipe could not read any of the ${results.length} source(s).${!webSearchStatus().configured ? ' Web page fetching is NOT configured on this Digby instance (no BrightData token or MCP gateway), so no URL can be read here — do not retry; an admin enables web search in Account → Admin → Setup.' : ''}${noteLines.length ? `\n${noteLines.join('\n')}` : ''}`,
      sources: results.map(s => ({ url: s.url, title: s.title, chars: s.chars, stored: false, note: s.note, status: s.status })),
      storedChunks: 0,
    };
  }

  // ── 3. Embed to session RAG (the store search_memory reads) ────────────────
  // Fast digest: the store runs IN PARALLEL with the digest behind the bounded global semaphore; otherwise first, as before.
  const fastDigest = !webPipeFastDigestDisabled();
  timing.fastDigest = fastDigest;
  const tStore = Date.now();
  let storeAccepted = false;
  let storePromise: Promise<number> = Promise.resolve(0);
  if (sessionId) {
    const enq = enqueueBoundedWebPipeStore(sessionId, () =>
      storeFindings(
        sessionId,
        'web_pipe',
        good.map(s => ({ ref: s.title ? `${s.title} — ${s.url}` : s.url, content: s.text.slice(0, 24_000) })),
      ),
    );
    if (enq.accepted) {
      storeAccepted = true;
      storePromise = enq.promise.then((n) => {
        timing.storeMs = Date.now() - tStore;
        if (n > 0 && recallOn) {
          void rememberPageKeys(good.map(s => pageRecallKey(sessionId!, s.url)), recallTtlSec);
        }
        return n;
      });
    } else {
      logger.warn('web_pipe: bounded store queue full — skipping session RAG store and stripping search_memory hints');
    }
  }
  let stored = fastDigest ? 0 : await storePromise;
  let storePending = false;

  // ── 4. ONE summarize call (Qwen) — digest + RAG directions ─────────────────
  onProgress?.('Digesting…');
  const tDigest = Date.now();
  const focusLine = args.focus ? `\nFOCUS: ${args.focus}` : '';
  const goodUrls = new Set(good.map(s => s.url));
  const anyScrapeFailed = results.some(s => (s.chars <= MIN_GOOD_CHARS || isScrapeErrorResult(s.text)) && !s.recalled);
  const failedSnippets = anyScrapeFailed && serpSnippets.length
    ? serpSnippets.filter(s => !goodUrls.has(s.url)).slice(0, 6)
    : [];
  const snippetSupplement = failedSnippets.length
    ? `\n\n--- SEARCH ENGINE SNIPPETS (for sources whose full pages could not be scraped directly) ---\n`
      + failedSnippets.map(s => `- ${s.title || s.url} (${s.url}): ${s.snippet}`).join('\n')
    : '';
  const corpus = good.map((s, i) => `--- SOURCE ${i + 1}: ${s.title || s.url} (${s.url}) ---\n${s.text.slice(0, 9000)}`).join('\n\n') + snippetSupplement;
  let digestText: string | null = null;
  let digestAttribution: string | undefined;
  let digestModel: string | undefined;
  const ragHintsAsked = fastDigest && !!sessionId;
  try {
    // Gate on the store actually SUCCEEDING (owner 2026-09-04): a swallowed
    // storeFindings failure used to yield a digest promising search_memory
    // queries for content that never landed — teaching the model the pointers
    // are unreliable. Fast digest: the store is still running, so the queries go
    // under RAG_QUERIES_MARKER and are stripped below when it landed nothing.
    const ragItem = fastDigest
      ? (ragHintsAsked ? `\n3. Last, a line "${RAG_QUERIES_MARKER}" followed by 2-3 suggested search_memory queries for retrieving stored detail.` : '')
      : (stored > 0 ? '\n3. 2-3 suggested search_memory queries for retrieving stored detail.' : '');
    const digest = await qwenSummarize(
      fastDigest
        ? `Digest these web sources in at most ${DIGEST_WORD_TARGET} words in total:\n1. A tight summary of the key facts/figures (cite which source).\n2. One short line per source: what it contains.${ragItem}${focusLine}\n\n${corpus}`
        : `Digest these web sources into:\n1. A tight summary of the key facts/figures (cite which source).\n2. One line per source: what it contains.${ragItem}${focusLine}\n\n${corpus}`,
      undefined,
      sessionId,
      fastDigest ? FAST_DIGEST_MAX_TOKENS : undefined,
    );
    digestText = digest.text;
    digestAttribution = digest.attribution;
    digestModel = digest.model;
  } catch (err: any) {
    // Includes the EMPTY-answer case (HelperEmptyAnswerError names the model and
    // the fix) — never return a blank digest as success.
    logger.warn(`web_pipe: summarize failed (${err.message}) — returning index only`);
  }
  timing.digestMs = Date.now() - tDigest;
  if (fastDigest) {
    if (sessionId && storeAccepted) {
      const graceMs = Math.max(0, opts?.storeGraceMs ?? WEB_PIPE_STORE_GRACE_MS);
      let graceTimer: NodeJS.Timeout | undefined;
      const race = await Promise.race([
        storePromise.then((n) => ({ settled: true as const, n })),
        new Promise<{ settled: false }>((resolve) => {
          graceTimer = setTimeout(() => resolve({ settled: false }), graceMs);
          (graceTimer as { unref?: () => void })?.unref?.();
        }),
      ]);
      if (graceTimer) clearTimeout(graceTimer);
      if (race.settled) {
        stored = race.n;
        storePending = false;
      } else {
        stored = 0;
        storePending = true;
        timing.storeAsync = true;
      }
    } else {
      stored = 0;
      storePending = false;
    }
  }
  // Hints only where they were asked for and only when the store landed or is pending in the bounded queue.
  const body = digestText !== null && ragHintsAsked && stored === 0 && !storePending ? stripRagQueries(digestText) : digestText;
  const guardedBody = body && digestIsBareHedge(body) ? appendVerifiedSide(body, good, stored) : body;
  const text = guardedBody || good.map((s, i) => `${i + 1}. ${s.title || s.url} — ${s.url} (${s.chars} chars ${stored > 0 ? 'stored' : storePending ? 'storing' : 'read'})`).join('\n');
  const summary = !digestAttribution ? text
    : body ? `${text}\n\n[${digestAttribution}]`
    : `${text}\n\n[${digestAttribution} — that digest held only search_memory hints, dropped because nothing was stored]`;
  if (!body) digestModel = undefined;
  timing.digestChars = summary.length;

  return {
    ok: true,
    summary,
    sources: results.map(s => ({ url: s.url, title: s.title, chars: s.chars, stored: s.chars > MIN_GOOD_CHARS && !isScrapeErrorResult(s.text), note: s.note, status: s.status, ...(s.recalled ? { recalled: true } : {}) })),
    storedChunks: stored,
    ...(storePending ? { storePending: true } : {}),
    ...(digestModel ? { model: digestModel } : {}),
  };
}
