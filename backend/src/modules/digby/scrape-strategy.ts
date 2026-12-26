/**
 * Site scraping strategy — the curated per-host playbook + the PERSISTENT
 * observed-refusal memory (2026-11-15).
 *
 * WHY THIS EXISTS: web_pipe and scrape_as_markdown were burning calls on
 * targets that deterministically fail:
 *   - BrightData POLICY refusals (observed live: reuters.com, 2026-11-15,
 *     x-brd-err-code=forbidden — "blocked by Bright Data, try again in 7
 *     days") — account-level, dynamic, NOT publicly enumerable;
 *   - login-walled social pages (x.com, instagram, facebook) and JS shells
 *     (tiktok) — the Web Unlocker product is not the tool for those
 *     (BrightData's own product guidance: multi-step/login/interactive →
 *     Scraping Browser; structured social data → the dedicated scrapers);
 *   - bot-hostile forms of otherwise-readable sites (reddit.com blocks
 *     datacenter scrapes; old.reddit.com does not);
 *   - Google News /read/ redirect wrappers (the SERP's organic links already
 *     name the real article).
 *
 * There is no public BrightData blocklist to import — the policy refusals are
 * per-account and per-zone. So the design is:
 *   1. a CURATED playbook (static, reviewed): per-host guidance + a
 *      bot-friendlier rewrite where one exists — never a silent change, the
 *      guidance always names what was done and what to do instead;
 *   2. an OBSERVED-refusal memory (persisted in the instance store, TTL
 *      BrightData's own message states — 7 days): the runtime memo in
 *      brightdata-direct already failed fast in ONE process for 60 min;
 *      persisting it makes every process converge and restarts keep it. The
 *      observed block on reuters.com is SEEDED below with the date it was
 *      measured.
 *
 * Consumers: classifyUnfetchableTarget (pre-flight refuse, fail-fast with the
 * guidance), directScrapeMarkdown + web_pipe's target list (the rewrite),
 * rememberPolicyRefusal (persists here). Fail-open EVERYWHERE: a store read
 * failure or an unparseable row degrades to the static playbook + the runtime
 * memo — never to a thrown error on a scrape path.
 */

import logger from '../../utils/logger';

/** Where the observed-refusal memory lives (the instance store). */
const STORE_NS = ['instance', 'scrape-strategy'];
const STORE_KEY = 'policy-refusals';
/** The store is read with this TTL; saves write through immediately. */
const CACHE_TTL_MS = 60_000;
/** BrightData's own refusal message says "try again in 7 days". */
export const REFUSAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface HostPlay {
  /** Operator/model-facing: what to do INSTEAD of a plain scrape. */
  guidance: string;
  /** A bot-friendlier host to rewrite to (reddit → old.reddit). */
  rewriteHost?: string;
  /**
   * Hard refuse at PRE-FLIGHT (no call burned). Reserved for curated,
   * long-lived verdicts — observed account refusals land in the STORE, not
   * here, because they expire.
   */
  refuse?: boolean;
}

/**
 * The curated playbook. Sourced 2026-11-15 from live observation on this
 * deployment + BrightData's product guidance (assistant: x/instagram/tiktok/
 * reddit/facebook are NOT policy-blocked — login-walled/interactive flows
 * belong to the Scraping Browser; dedicated social scrapers/datasets exist).
 */
/**
 * reddit.com — measured dead on every PLAIN scrape path (2026-11-15): the
 * unlocker's markdown conversion returns 200/123-char shells for www AND
 * old.reddit, plain datacenter HTTP 403s, and the cloud browser gets a
 * reCAPTCHA. Digby's OWN reader (reddit-direct.ts, same PR) works AROUND it:
 * ONE raw unlocker fetch + a LOCAL shreddit parse. This playbook entry is
 * GUIDANCE ONLY — `refuse` here would be a kill switch for the reader
 * (classifyUnfetchableTarget fires in tryDirectBrightData BEFORE
 * directScrapeMarkdown, which routes reddit to the reader). Keep the browser
 * honesty (reCAPTCHA) so nobody routes reddit through browser_task.
 */
const GUIDANCE_REDDIT: HostPlay = {
  guidance: 'reddit.com is read by Digby\'s own reddit reader (raw fetch + local parse) — a normal scrape_as_markdown/web_pipe call works; do NOT rewrite to old.reddit (measured 2026-11-15: the unlocker\'s markdown conversion is a 123-char shell there too) and do NOT use browser_task (the cloud browser gets a reCAPTCHA — "not for bots"). If the reader yields nothing the HTML shape changed — see reddit-direct.ts.',
};

const PLAYBOOK: Record<string, HostPlay> = {
  'news.google.com': {
    guidance: 'Google News /read/ URLs are redirect wrappers — the real article URL is in the search result that produced it. Scrape THAT, not the wrapper.',
  },
  'x.com': {
    guidance: 'x.com is login-walled for plain scraping — use browser_task (the cloud browser) for public pages.',
  },
  'twitter.com': {
    guidance: 'twitter.com is login-walled for plain scraping — use browser_task (the cloud browser) for public pages.',
  },
  'instagram.com': {
    guidance: 'Instagram is login-walled for plain scraping — use browser_task (the cloud browser).',
  },
  'facebook.com': {
    guidance: 'Facebook pages are login-walled for plain scraping — say the site requires a login and offer an interactive browser_task session (in-app sidebar browser on macOS Digby.app via target:"in_app", hosted browser on web/mobile, or a paired computer) where the user signs in and resumes.',
  },
  'linkedin.com': {
    guidance: 'LinkedIn is login-walled for plain scraping — say the site requires a login and offer an interactive browser_task session (in-app sidebar browser on macOS Digby.app via target:"in_app", hosted browser on web/mobile, or a paired computer) where the user signs in and resumes.',
  },
  'lnkd.in': {
    guidance: 'LinkedIn is login-walled for plain scraping — say the site requires a login and offer an interactive browser_task session (in-app sidebar browser on macOS Digby.app via target:"in_app", hosted browser on web/mobile, or a paired computer) where the user signs in and resumes.',
  },
  'tiktok.com': {
    guidance: 'TikTok is a JS-heavy app shell that plain scraping cannot render — use browser_task (the cloud browser).',
  },
  'www.reddit.com': GUIDANCE_REDDIT,
  'reddit.com': GUIDANCE_REDDIT,
};

/**
 * The observed policy refusals SEED — measured on the self-host where the
 * incident was observed (2026-11-15: reuters.com answered
 * x-brd-err-code=forbidden, "blocked by Bright Data. Please try again in 7
 * days"). Seeded with a DATE, not a live timestamp, so it stays honest: an
 * old seed naturally ages out via REFUSAL_TTL_MS and is refreshed only by a
 * real repeat refusal.
 */
const SEED_OBSERVED_AT: Record<string, string> = {
  'reuters.com': '2026-11-15T16:30:29Z',
  'www.reuters.com': '2026-11-15T16:30:29Z',
};

/** The live refusal map (host -> until-ms). Store-backed, cache-TTL'd. */
let _cache: { at: number; value: Record<string, number> } | null = null;
/**
 * The module's clock — Date.now() in production. Overridable in tests via
 * __setClockForTests so the SEED's TTL pins never depend on the real wall
 * clock: the reuters seed legitimately aged out at 2026-11-15T16:30:29Z +
 * REFUSAL_TTL_MS (2026-11-22T16:30:29Z) and the suite went red on the first
 * CI run that crossed it (PR #155, run 45046659547) — a time bomb, not a
 * defect. Production behavior is byte-identical: nowMs() === Date.now().
 */
let _nowMs: () => number = Date.now;
function nowMs(): number { return _nowMs(); }
function liveSeedMap(): Record<string, number> {
  return Object.fromEntries(
    Object.entries(SEED_OBSERVED_AT)
      .map(([h, at]) => [h, seedUntil(at)] as const)
      .filter(([, until]) => until > nowMs()),
  );
}
/**
 * A SYNC mirror of the refusal map — classifyUnfetchableTarget (the scrape
 * pre-flight) cannot await the store. Hydrated by refusals()/bindInstanceStore
 * and updated by notePolicyRefusal; eventual consistency by design (the
 * runtime memo in brightdata-direct covers the same-process repeat).
 */
let _syncMap: Record<string, number> = liveSeedMap();

function hostOf(url: string): string {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ''; }
}

/**
 * The playbook entry for a URL's host (exact host first, then parent domain
 * suffixes so regional/mobile subdomains such as `ca.linkedin.com`,
 * `m.facebook.com`, `mobile.x.com`, `m.tiktok.com`, and `old.reddit.com`
 * inherit their site playbook without matching unrelated domains), or null.
 */
export function playbookFor(url: string): HostPlay | null {
  let h = hostOf(url);
  if (!h) return null;
  if (PLAYBOOK[h]) return PLAYBOOK[h];
  while (true) {
    const dot = h.indexOf('.');
    if (dot <= 0) return null;
    h = h.slice(dot + 1);
    if (!h.includes('.')) return null;
    if (PLAYBOOK[h]) return PLAYBOOK[h];
  }
}

/** The guidance text for a URL's host, or null. */
export function guidanceFor(url: string): string | null {
  return playbookFor(url)?.guidance ?? null;
}

/**
 * Rewrite a URL to its bot-friendlier form when the playbook names one
 * (reddit.com → old.reddit.com). Returns the ORIGINAL url (unchanged) when
 * no rewrite applies — a pure function, never throws.
 */
export function rewriteForScraping(url: string): string {
  const play = playbookFor(url);
  if (!play?.rewriteHost) return url;
  try {
    const u = new URL(url);
    if (u.hostname.toLowerCase() === play.rewriteHost) return url;
    u.hostname = play.rewriteHost;
    return u.toString();
  } catch { return url; }
}

// ── Observed-refusal memory (store-backed) ───────────────────────────────────

interface StoreLike { get(ns: string[], key: string): Promise<unknown>; put(ns: string[], key: string, value: unknown): Promise<unknown>; }
let _store: StoreLike | null = null;

/** Test seam / lazy store bind. */
export function __bindStore(store: StoreLike | null): void { _store = store; }

function seedUntil(atIso: string): number {
  const t = Date.parse(atIso);
  return Number.isFinite(t) ? t + REFUSAL_TTL_MS : 0;
}


async function loadRefusals(): Promise<Record<string, number>> {
  const now = nowMs();
  const base: Record<string, number> = {};
  for (const [h, at] of Object.entries(SEED_OBSERVED_AT)) {
    const until = seedUntil(at);
    if (until > now) base[h] = until;
  }
  if (!_store) return base;
  try {
    const row = await _store.get(STORE_NS, STORE_KEY);
    if (row && typeof row === 'object') {
      for (const [h, v] of Object.entries(row as Record<string, unknown>)) {
        const until = Number(v);
        if (Number.isFinite(until) && until > now) base[h] = until;
      }
    }
  } catch (err: any) {
    logger.info(`scrape-strategy: refusal store read failed (${err?.message || err}) — static playbook + runtime memo only`, { source: 'scrape-strategy' });
  }
  return base;
}

async function refusals(): Promise<Record<string, number>> {
  if (_cache && nowMs() - _cache.at < CACHE_TTL_MS) return _cache.value;
  const value = await loadRefusals();
  _cache = { at: nowMs(), value };
  _syncMap = { ...value };
  return value;
}

/** Sync pre-flight check: the ISO date a host's observed refusal lifts, or null. */
export function refusedUntilSync(url: string): string | null {
  const h = hostOf(url);
  if (!h) return null;
  const until = _syncMap[h];
  return until && until > nowMs() ? new Date(until).toISOString() : null;
}

/** Drop the cache (tests + after a save). */
export function __clearScrapeStrategyCache(): void { _cache = null; }

/**
 * Test seam: freeze/restore the module clock (also rebuilds the seed sync map
 * under the active clock). null restores the real clock — production callers
 * never touch this; the runtime paths all read nowMs().
 */
export function __setClockForTests(now: (() => number) | null): void {
  _nowMs = now ?? Date.now;
  _cache = null;
  _syncMap = liveSeedMap();
}

/**
 * Is this URL's host currently observed-refused (policy)? Returns the
 * ISO date it lifts, or null. Consults seeds + the store, never throws.
 */
export async function refusedUntil(url: string): Promise<string | null> {
  const h = hostOf(url);
  if (!h) return null;
  const map = await refusals();
  const until = map[h];
  return until && until > nowMs() ? new Date(until).toISOString() : null;
}

/**
 * Record a policy refusal (from brightdata-direct's x-brd-err-code=policy_*
 * handler): runtime map + persisted store, TTL REFUSAL_TTL_MS. Fire-and-forget
 * by contract — the caller never blocks on it, failures only log.
 */
export function notePolicyRefusal(host: string): void {
  const h = String(host || '').toLowerCase().trim();
  if (!h) return;
  const until = nowMs() + REFUSAL_TTL_MS;
  if (_cache) _cache.value[h] = until;
  _syncMap[h] = until;
  void (async () => {
    if (!_store) return;
    try {
      const map = await loadRefusals();
      map[h] = until;
      await _store.put(STORE_NS, STORE_KEY, map);
      logger.info(`scrape-strategy: host ${h} refused by policy — remembered for ${Math.round(REFUSAL_TTL_MS / 86400000)} days (every process, survives restarts)`, { source: 'scrape-strategy' });
    } catch (err: any) {
      logger.info(`scrape-strategy: refusal persist failed (${err?.message || err}) — runtime memo still holds this process`, { source: 'scrape-strategy' });
    }
  })();
}

/** Bind the instance store lazily (the caller is brightdata-direct / tool-executor). */
export async function bindInstanceStore(): Promise<void> {
  if (_store) { void refusals(); return; }
  // The context-store import chain drags the prisma client + env validation
  // (which exits on a bad env) — the same DATABASE_URL guard search-provider-
  // config's db() uses. In jest (no env) the bind is a no-op; tests bind a
  // mock store via __bindStore instead.
  if (!process.env.DATABASE_URL) return;
  try {
    const { storeGet, storePut } = await import('./memory/context-store');
    __bindStore({
      get: (ns, key) => storeGet(ns, key),
      put: (ns, key, value) => storePut(ns, key, value as any),
    });
    // Hydrate on the FIRST bind too (review r2-B3): the early-return guard
    // above only refreshes an already-bound store, so a fresh process that
    // binds once never read the persisted refusals — _syncMap (the sync
    // pre-flight's map) stayed seed-only until some later refusals() call.
    void refusals();
  } catch (err: any) {
    logger.info(`scrape-strategy: instance store unavailable (${err?.message || err}) — static playbook + runtime memo only`, { source: 'scrape-strategy' });
  }
}
