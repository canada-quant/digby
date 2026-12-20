/**
 * Fleet build attribution for the post-deploy verifier (ticket 3f0faeac).
 *
 * THE DEFECT THIS CLOSES (measured 2026-11-13T01:03-01:06Z). The verifier's
 * acceptance probes count telemetry rows by `createdAt` alone
 * (ticket-metric.ts evaluateAcceptanceMetric). `app_error_logs` carries NO
 * emitting-host or build column (prisma/schema.prisma:3043 — level, message,
 * stack, context, source, createdAt), so a row emitted by a container still
 * running PRE-FIX code is indistinguishable, at count time, from a row emitted
 * by a container running the fix. Row-level filtering is therefore impossible
 * for the existing rows; what IS available is the fleet's own build picture:
 * every `box_health` loop_metrics row carries the reporting process's
 * `DEPLOY_SHA` (infra-watch.service.ts collectBoxHealth), i.e. the same
 * per-box sha `get_fleet_telemetry` view 'deploy' renders as `onMainHead`.
 *
 * THE MEASURED HARM. aa78609f and b568e1df were closed with a merged fix
 * (squash 28508cf8, PR #4) and the verifier reopened both at 00:47:45Z on
 * measured 5 and 3 against a bar of `<= 2` — while only 2 of 12 reporting
 * surfaces could even contain the fix (10 were still on 139c1b10 / a2cd0d1c).
 * The count was consistent with a fleet mid-wave, and the verifier had no way
 * to tell that apart from a regression. Every merge on this instance then
 * self-reopened its own ticket, burning a coding run per merge on a defect
 * that was already fixed, and DEPLOYED_VERIFIED became practically
 * unreachable on a slow wave.
 *
 * WHAT THIS ANSWERS, and what it deliberately does NOT do. For each reporting
 * surface (host/process) that is FRESH (its newest box_health row is inside
 * SURFACE_FRESH_MS, so it says what serves NOW), it decides whether the build
 * that surface runs provably CARRIES the fix:
 *   - exact:      the surface's short sha IS the fix sha;
 *   - ancestry:   GitHub compare `<fix>...<surfaceSha>` reports 'ahead' or
 *                 'identical' (the surface is on the fix or on a descendant
 *                 wave that carries it) — the same ancestry rule fix-state.ts
 *                 already uses to prove a fix live;
 *   - not-carries: 'behind' / 'diverged' — a POSITIVE negative, the surface
 *                 provably runs code without the fix;
 *   - unknown:    no sha reported, no credential, an unverifiable compare, or
 *                 a cap hit. UNKNOWN NEVER COUNTS AS EVIDENCE either way.
 *
 * The verdict is a HOLD, not a pass: while at least one reporting surface
 * provably runs pre-fix code AND no majority of the fleet provably carries the
 * fix, a failing count cannot be attributed to the fix, so the verifier keeps
 * waiting (ticket status stays awaiting_verification) instead of reopening.
 * Detection is never weakened: as soon as the fleet's majority carries the fix
 * the metric rules exactly as before — a genuine post-fix regression still
 * reopens. Blind attribution (no telemetry, no token, an unverifiable compare)
 * is FAIL-OPEN: no hold, the pre-3f0faeac ruling stands.
 *
 * Why there is no env kill switch: an evidence threshold must not retreat
 * under pressure (the BOX_SHA_FLAP_WINDOW_MS precedent, infra-watch.service.ts)
 * — and the hold is bounded (FLEET_ATTRIBUTION_HOLD_MAX_MS) and only ever
 * delays a ruling, it can never manufacture one.
 *
 * Leaf discipline: prisma + logger + instance-targets only. The box_health kind
 * string and the freshness threshold are mirrored from infra-watch.service.ts
 * as literals (fix-state.ts does the same) so importing this module never
 * drags config/redis → config/env into a Jest worker.
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { resolveInstanceRepoTarget } from '../../digby/platform/instance-targets';
// The allowlist + non-prod isolation boundary every fix-state read goes
// through — reusing it keeps this read from being the one that bypasses it.
import { resolveEvidenceRepoScope } from './fix-state';

const SOURCE = 'fleet-build-attribution';

/** LOOP_METRIC_KINDS.BOX_HEALTH — literal so this leaf stays prisma + logger. */
const BOX_HEALTH_KIND = 'box_health';
/** infra-watch.service.ts latestBoxHealthRows' read window. */
const BOX_HEALTH_WINDOW_MS = 24 * 3600_000;
/**
 * infra-watch.service.ts BOX_HEALTH_STALE_MS — a surface whose newest row is
 * older than this says what the box RAN, not what it serves now, so it is not
 * evidence about where a row measured NOW came from.
 */
const SURFACE_FRESH_MS = 45 * 60_000;
/** fix-state.ts FIX_STATE_BOX_ANCESTRY_MAX — bounded GitHub compares per read. */
const ANCESTRY_MAX = 4;
/** closure-evidence.ts's origin/main budget. */
const FETCH_TIMEOUT_MS = 8_000;
/**
 * How long a HOLD may defer a ruling, measured from firstLiveAt (the metric's
 * anchor). A wave that has not carried the fix to the fleet's majority within
 * a day is a DEPLOY problem, not a metric artifact: past this bound the
 * verifier rules as it always did, so a stalled rollout can never silence a
 * genuine post-fix regression forever. Mirrors the box_health 24 h window.
 */
export const FLEET_ATTRIBUTION_HOLD_MAX_MS = 24 * 3600_000;

/** One reporting surface's build, from its newest fresh box_health row. */
export interface BuildSurface {
  /** `host/process` — the fleet's own surface key (latestBoxHealthRows perProcess). */
  key: string;
  host: string;
  process: string;
  /** Short (8-hex) DEPLOY_SHA, or null when the process reports none. */
  sha: string | null;
  /**
   * Ticket 5fba7188's flag: this row came from a SUPERSEDED colour finishing
   * already-claimed runs, so its sha is a pre-fix build BY DESIGN
   * (infra-watch.service.ts BoxHealth.draining; fleet-telemetry.ts refuses the
   * same sha as evidence). A drainer therefore proves NOTHING about where the
   * fleet is going — counting it as 'not-carries' would hold a genuine
   * regression rule for the drain's whole duration.
   */
  draining: boolean;
  /** When the surface last reported (the read's freshness input). */
  at: Date;
}

/** Does the build this surface runs provably CONTAIN the fix? */
export type SurfaceCarry = 'carries' | 'not-carries' | 'unknown';

export interface FleetBuildAttribution {
  /** The short fix sha the attribution was resolved against ('' when none was available). */
  fixSha: string;
  /** Fresh reporting surfaces considered. */
  reporting: number;
  /** Surfaces that provably run the fix (exact sha or a carrying descendant). */
  onFix: number;
  /** Surfaces that provably run code WITHOUT the fix. */
  offFix: number;
  /** Surfaces whose build could not be attributed (never counted either way). */
  unknown: number;
  /** Per-surface verdicts (bounded by ANCESTRY_MAX compares; the audit trail). */
  surfaces: Array<{ key: string; sha: string | null; carry: SurfaceCarry }>;
  /**
   * true = a failing count measured NOW cannot be attributed to the fix: at
   * least one reporting surface provably runs pre-fix code and no majority of
   * the fleet provably carries the fix. The caller WAITS instead of reopening.
   */
  hold: boolean;
  /** One-line human/audit rendering (carried into the ticket's adminNote). */
  detail: string;
}

/** The empty/blind attribution — fail-open: no hold, the pre-fix ruling stands. */
export function blindAttribution(fixSha: string, reason: string): FleetBuildAttribution {
  return {
    fixSha,
    reporting: 0,
    onFix: 0,
    offFix: 0,
    unknown: 0,
    surfaces: [],
    hold: false,
    detail: `fleet build attribution unavailable (${reason}) — the metric rules unheld`,
  };
}

/**
 * Fold per-surface carry verdicts into the fleet picture. Pure — the unit-test
 * seam, and the only place the HOLD predicate lives.
 *
 * HOLD = a majority of fresh reporting surfaces does NOT provably carry the
 * fix, with at least one PROVABLY off-fix surface. `unknown` surfaces can only
 * ever weaken the majority test in the SAFE direction (they are not off-fix),
 * and with zero decided surfaces there is no hold at all.
 */
export function classifyFleetBuild(
  fixSha: string,
  fresh: Array<{ key: string; sha: string | null; carry: SurfaceCarry }>,
  blind = 0,
  totalReporting = fresh.length,
): FleetBuildAttribution {
  const onFix = fresh.filter((s) => s.carry === 'carries').length;
  const offFix = fresh.filter((s) => s.carry === 'not-carries').length;
  const unknown = fresh.filter((s) => s.carry === 'unknown').length + blind;
  // The audit line must name the WHOLE fresh fleet, not just the surfaces we
  // could decide (review finding: a 12-surface fleet with 3 silent boxes
  // rendered "2/9", hiding the unattributable third).
  const reporting = Math.max(totalReporting, fresh.length);
  const hold = offFix > 0 && onFix <= offFix;
  const short = fixSha ? fixSha.slice(0, 8) : '';
  const detail = reporting === 0
    ? `fleet build attribution: no fresh reporting surface${blind ? ` (${blind} stale)` : ''} — nothing to attribute the count to`
    : `fleet build attribution for ${short || 'the fix'}: ${onFix}/${reporting} reporting surface(s) provably carry the fix, ${offFix} provably do not (${unknown} unattributable)${hold ? ' — count is consistent with a wave still rolling out' : ''}`;
  return { fixSha: short, reporting, onFix, offFix, unknown, surfaces: fresh.slice(0, 60), hold, detail };
}

const GH_HEADERS = (token: string) => ({
  Authorization: `Bearer ${token}`,
  Accept: 'application/vnd.github+json',
  'User-Agent': 'digby-fleet-build-attribution',
});

/** One bounded GitHub GET (closure-evidence.ts's budget). Never throws into the caller's loop. */
async function ghGet(doFetch: typeof fetch, url: string, token: string): Promise<{ status: number; ok: boolean; body: any }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await doFetch(url, { headers: GH_HEADERS(token), signal: ctrl.signal });
    const body: any = await res.json().catch(() => null);
    return { status: res.status, ok: res.ok, body };
  } finally {
    clearTimeout(timer);
  }
}

/** Short-sha equality, tolerant of the 7..40-char forms a sha may be recorded in. */
function sameSha(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  if (!x || !y) return false;
  const n = Math.min(x.length, y.length, 8);
  return x.slice(0, n) === y.slice(0, n);
}

/**
 * Does `boxSha` carry `fixSha`? Exact match short-circuits; otherwise ONE
 * compare `<fix>...<boxSha>` decides: 'ahead' (the surface is on a descendant
 * wave) and 'identical' carry; 'behind' / 'diverged' provably do not; anything
 * else (404, blind credential, 5xx, timeout) is UNKNOWN — never a guess.
 */
async function carryOfSurface(
  doFetch: typeof fetch,
  token: string,
  slug: string,
  fixSha: string,
  boxSha: string,
): Promise<SurfaceCarry> {
  if (sameSha(fixSha, boxSha)) return 'carries';
  try {
    const r = await ghGet(doFetch, `https://api.github.com/repos/${slug}/compare/${fixSha}...${boxSha}`, token);
    if (!r.ok) return 'unknown';
    const status = String(r.body?.status ?? '');
    if (status === 'ahead' || status === 'identical') return 'carries';
    if (status === 'behind' || status === 'diverged') return 'not-carries';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * A credential for the ancestry reads — the fleet's read-only deploy secret
 * first (infra-watch.service.ts's INFRA_WATCH_GITHUB_TOKEN preference, so a
 * verifier read never depends on one account's token), then the ticket
 * owner's, then the lane-home owner's (fix-state.ts's b165cfdb ladder; the
 * same kill switch restores owner-only). No token ⇒ all-unknown ⇒ no hold.
 */
async function resolveCredential(userId?: string | null): Promise<string | null> {
  const infra = String(process.env.INFRA_WATCH_GITHUB_TOKEN ?? '').trim();
  if (infra) return infra;
  try {
    const { getValidToken } = await import('../github/token-manager');
    if (userId) {
      const t = await getValidToken(userId).catch(() => null);
      if (t) return t;
    }
    if (process.env.FEEDBACK_FIX_STATE_FALLBACK_TOKEN_DISABLED === '1') return null;
    const { resolveTicketLaneHome } = await import('./lane-home');
    const home = await resolveTicketLaneHome().catch(() => null);
    if (!home?.userId) return null;
    return await getValidToken(home.userId).catch(() => null);
  } catch {
    return null;
  }
}

/** The newest box_health row per host/process, in the fleet's own surface shape. */
async function readSurfaces(now: Date): Promise<{ fresh: BuildSurface[]; stale: number }> {
  const rows = (await prisma.loopMetric.findMany({
    where: { kind: BOX_HEALTH_KIND, createdAt: { gte: new Date(now.getTime() - BOX_HEALTH_WINDOW_MS) } },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true, meta: true },
    take: 400, // latestBoxHealthRows' bound
  })) as Array<{ createdAt: Date; meta: any }>;
  const seen = new Set<string>();
  const fresh: BuildSurface[] = [];
  let stale = 0;
  for (const r of rows) {
    const host = String(r.meta?.host ?? '');
    const proc = String(r.meta?.process ?? '');
    const key = `${host}/${proc}`;
    if (!host || seen.has(key)) continue;
    seen.add(key);
    const at = r.createdAt instanceof Date ? r.createdAt : new Date(String(r.createdAt));
    if (now.getTime() - at.getTime() > SURFACE_FRESH_MS) {
      stale++; // says what the box RAN, not what it serves now
      continue;
    }
    const sha = typeof r.meta?.sha === 'string' && r.meta.sha ? String(r.meta.sha).slice(0, 8) : null;
    const draining = r.meta?.draining === true;
    fresh.push({ key, host, process: proc, sha, draining, at });
  }
  return { fresh, stale };
}

/**
 * Resolve the fleet's build picture against `fixSha`. Never throws: any read
 * failure degrades to the blind (fail-open, no-hold) attribution.
 */
export async function readFleetBuildAttribution(
  fixSha: string,
  opts: { userId?: string | null; repoSlug?: string; now?: Date; fetchImpl?: typeof fetch } = {},
): Promise<FleetBuildAttribution> {
  const short = String(fixSha ?? '').trim().slice(0, 8);
  if (!short) return blindAttribution('', 'the ticket records no fix commit sha');
  const now = opts.now ?? new Date();
  let surfaces: BuildSurface[] = [];
  let stale = 0;
  try {
    const read = await readSurfaces(now);
    surfaces = read.fresh;
    stale = read.stale;
  } catch (err: any) {
    return blindAttribution(short, `box_health read failed: ${String(err?.message ?? err).slice(0, 100)}`);
  }
  if (!surfaces.length) return blindAttribution(short, stale ? `no fresh box_health row (${stale} stale)` : 'no box_health telemetry in the last 24h');

  // A surface that reports NO sha is unknown — a process older than the
  // DEPLOY_SHA passthrough cannot be attributed at all. A DRAINING surface is
  // likewise withdrawn from the decision: its pre-fix sha is by design, so
  // reading it as 'not-carries' would hold a genuine regression for the whole
  // drain (review finding; the fleet-telemetry.ts rule).
  const attributed = surfaces.filter((s) => !s.draining);
  const drainingOut = surfaces.length - attributed.length;
  const decided = attributed.filter((s) => !!s.sha);
  const unknownNoSha = attributed.length - decided.length;
  if (!decided.length) return blindAttribution(short, `none of ${attributed.length} reporting surface(s) reports a deploy sha`);

  // Repo scope: a lane-NAMED repo (from the close note) must clear the same
  // allowlist + non-prod isolation boundary as every other fix-state read
  // (review finding: this module took the slug verbatim, bypassing
  // fix-state.ts resolveEvidenceRepoScope).
  let slug = '';
  const scope = resolveEvidenceRepoScope({ repo: opts.repoSlug });
  if (scope.refusal) return blindAttribution(short, scope.refusal.slice(0, 140));
  if (scope.slug) slug = scope.slug;
  if (!slug) {
    const target = resolveInstanceRepoTarget(process.env);
    slug = target.ok ? target.slug : '';
  }
  const token = slug ? await resolveCredential(opts.userId) : null;
  if (!slug || !token) {
    return blindAttribution(short, slug ? 'no GitHub credential for the ancestry read' : 'no repo slug to read ancestry against');
  }
  const doFetch = opts.fetchImpl ?? fetch;

  // At most ANCESTRY_MAX DISTINCT shas are compared (fix-state.ts's bound); a
  // sha beyond the cap is unknown, never optimistically "carries".
  const distinct = [...new Set(decided.map((s) => s.sha as string))].slice(0, ANCESTRY_MAX);
  const verdicts = new Map<string, SurfaceCarry>();
  for (const sha of distinct) {
    verdicts.set(sha, await carryOfSurface(doFetch, token, slug, fixSha, sha));
  }
  const evaluated = decided
    .filter((s) => verdicts.has(s.sha as string))
    .map((s) => ({ key: s.key, sha: s.sha, carry: verdicts.get(s.sha as string) as SurfaceCarry }));
  const cappedOut = decided.length - evaluated.length + unknownNoSha + drainingOut;
  const out = classifyFleetBuild(short, evaluated, cappedOut, surfaces.length);
  // Log only when it can change a ruling (review finding: an info line on
  // every attribution read, ≤50 rows per 15-min tick, is log spam).
  if (out.hold) logger.info(`${SOURCE}: ${out.detail}`, { source: SOURCE });
  return out;
}

/**
 * Should this FAILING measurement be held (not reopened) because the fleet has
 * not carried the fix yet? Bounded: past FLEET_ATTRIBUTION_HOLD_MAX_MS from the
 * metric's anchor the ruling stands (a stalled rollout is a deploy problem and
 * must not silence a real regression forever).
 */
export function shouldHoldForWave(
  attribution: Pick<FleetBuildAttribution, 'hold' | 'detail'>,
  firstLiveAt: Date,
  now: Date,
): boolean {
  if (!attribution.hold) return false;
  return now.getTime() - firstLiveAt.getTime() <= FLEET_ATTRIBUTION_HOLD_MAX_MS;
}