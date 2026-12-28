/**
 * Location context for AI runs — the `[USER LOCATION]` block.
 *
 * (guests: owner 2026-09-23; signed-in users: ticket f456ddd4 2026-11-18;
 * ALWAYS-ON + the device signal back: owner 2026-11-24 — "whatever happened
 * to our location request … it gets your location for context always".)
 *
 * SIGNALS, best first:
 *   1. DEVICE — the user allowed the browser's location request. The client
 *      sends a coordinate rounded to ~1 km (?userGeo on the stream, or
 *      POST /location); the city name is resolved on OUR servers
 *      (geo/reverse-geocode.ts), so no coordinate reaches a third party.
 *   2. CONNECTION — an approximate IP lookup (Redis-cached 24h per IP, 2s
 *      timeout, fail-soft; private/loopback IPs are never looked up). This is
 *      what a user who declines the request gets.
 *   3. SAVED — the signed-in user's `location` memory fact: their home base,
 *      which only they change, by saying so in a conversation.
 *
 * WHAT CHANGED 2026-11-24. f456ddd4 ran the IP lookup only when the saved
 * fact was missing or older than 14 days, on the assumption that a recent
 * fact was being kept fresh by the browser effect — which had been dead since
 * 2026-07-21 (Permissions-Policy `geolocation=()`) and deleted on 2026-10-16.
 * So a fact saved last week switched the live signal OFF: production answered
 * "I have no live location signal from this chat". Now the live signal is
 * read on EVERY eligible signed-in turn and the block says how it relates to
 * the saved fact (relateSavedToLive):
 *   device fix                → it is where they are; saved = home base.
 *   IP = saved city           → confirmed.
 *   IP ≠ saved, saved recent  → trust what they told us; name the connection
 *                               area as a second signal (VPN / mobile / trip).
 *   IP ≠ saved, same region   → IP lookups are often off by a city: saved wins.
 *   IP ≠ saved, elsewhere,
 *     saved old               → they are away: the connection area answers
 *                               "where am I", saved = home base (the f456ddd4
 *                               Oak Bay / Palm Springs case).
 * Never for kids, ghost sends or supervisor chats; never writes the memory
 * fact (a trip must not become "home").
 *
 * Kill switches: IP_GEO_DISABLED=1 (no IP lookups). LIVE_LOCATION_DISABLED=1
 * restores the 2026-11-18 behaviour exactly (no device signal, the 14-day
 * gate). Endpoint override: IP_GEO_URL (a template containing `{ip}`,
 * returning ipwho.is-shaped JSON {success, city, region, country[,
 * latitude, longitude, timezone:{id}]}).
 */

import prisma from '../../config/database';
import redisClient from '../../config/redis';
import logger from '../../utils/logger';
import { getFactMeta } from './memory/fact-versions';
import { foldPlaceName, placesNamed } from './geo/reverse-geocode';
import { REGION_ABBREVIATIONS } from './geo/region-abbreviations';
import {
  BROWSER_FIX_CURRENT_MS,
  ageMs,
  fixFromClientGeo,
  getLiveLocation,
  isValidTimezoneId,
  liveLocationEnabled,
  parseClientGeo,
  recentBrowserFix,
  recordClientReport,
  recordIpFix,
  type LiveFix,
} from './live-location';

const CACHE_TTL_SECONDS = 24 * 60 * 60;
const LOOKUP_TIMEOUT_MS = 2000;
/** A stored `location` fact newer than this is something the user told us recently. */
const LOCATION_FACT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const DEFAULT_IP_GEO_URL = 'https://ipwho.is/{ip}?fields=success,city,region,country,latitude,longitude,timezone';

/** What an IP lookup yields. Only `label` is guaranteed. */
export interface IpGeo {
  label: string;
  city?: string;
  region?: string;
  country?: string;
  lat?: number;
  lon?: number;
  tz?: string;
}

export type LocationRelation = 'same' | 'region' | 'elsewhere';

/** Which signal a block was built from — the telemetry callback's payload. */
export interface LocationResolution {
  source: 'device' | 'ip' | 'saved' | 'none';
  relation?: LocationRelation;
  savedFresh?: boolean;
  hasSaved?: boolean;
}

/**
 * Clamp a client-reported location label to something safe to put in a
 * prompt: printable, no brackets (can't forge a context block), ≤120 chars.
 * Returns undefined for empty/garbage input.
 */
export function sanitizeClientLocation(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f[\]{}<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return /\p{L}/u.test(cleaned) ? cleaned : undefined;
}

/** True for addresses an external geo lookup can say nothing useful about. */
export function isPrivateIp(ip: string): boolean {
  if (!ip || ip === 'unknown') return true;
  const v = ip.toLowerCase();
  if (v === '::1' || v.startsWith('fe80:') || v.startsWith('fc') || v.startsWith('fd')) return true;
  const m = v.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return a === 10 || a === 127 || a === 0
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 169 && b === 254)
    || (a === 100 && b >= 64 && b <= 127);
}

const finiteOrUndefined = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/**
 * Approximate place for an IP — label plus, when the provider gives them,
 * city / region / country, a coordinate and the IANA time zone. Never throws.
 */
export async function lookupIpGeo(ip: string): Promise<IpGeo | undefined> {
  if (process.env.IP_GEO_DISABLED === '1' || isPrivateIp(ip)) return undefined;
  const cacheKey = `ipgeo2:${ip}`;
  try {
    const cached = await redisClient.get(cacheKey);
    if (cached !== null && cached !== undefined) {
      if (!cached) return undefined; // '' = cached miss
      const parsed = JSON.parse(cached);
      return parsed && typeof parsed.label === 'string' && parsed.label ? parsed as IpGeo : undefined;
    }
  } catch { /* redis down or a bad row — look up live */ }

  let geo: IpGeo | undefined;
  try {
    const url = (process.env.IP_GEO_URL || DEFAULT_IP_GEO_URL).replace('{ip}', encodeURIComponent(ip));
    const resp = await fetch(url, { signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
    if (resp.ok) {
      const data: any = await resp.json();
      if (data && data.success !== false) {
        const city = sanitizeClientLocation(data.city);
        const region = sanitizeClientLocation(data.region);
        const country = sanitizeClientLocation(data.country);
        const label = sanitizeClientLocation([city, region, country].filter(Boolean).join(', '));
        if (label) {
          const tz = data.timezone && typeof data.timezone === 'object' ? data.timezone.id : data.timezone;
          geo = {
            label, city, region, country,
            lat: finiteOrUndefined(data.latitude),
            lon: finiteOrUndefined(data.longitude),
            tz: isValidTimezoneId(tz) ? tz : undefined,
          };
        }
      }
    }
  } catch (err) {
    logger.debug(`guest-location: IP lookup failed: ${(err as Error)?.message ?? err}`);
  }
  try { await redisClient.set(cacheKey, geo ? JSON.stringify(geo) : '', { EX: CACHE_TTL_SECONDS }); } catch { /* best-effort */ }
  return geo;
}

/** Approximate "City, Region, Country" for an IP, or undefined. Never throws. */
export async function lookupIpLocation(ip: string): Promise<string | undefined> {
  return (await lookupIpGeo(ip))?.label;
}

/**
 * How a saved free-text location relates to a live signal:
 *   same      — the live city is named in the saved text;
 *   region    — a different city in the same province / state (by name,
 *               by a "…, BC" abbreviation segment, or because the saved city
 *               exists in that region according to the bundled city table);
 *   elsewhere — a different region or country, or no way to relate them.
 * Never throws.
 */
export async function relateSavedToLive(
  saved: string,
  live: { label?: string; city?: string; region?: string; country?: string },
): Promise<LocationRelation> {
  try {
    const savedFold = ` ${foldPlaceName(saved)} `;
    const city = foldPlaceName(live.city ?? '');
    const region = foldPlaceName(live.region ?? '');
    const country = foldPlaceName(live.country ?? '');
    const segments = saved.split(/[,;·]/).map(s => foldPlaceName(s)).filter(Boolean);
    if (city && savedFold.includes(` ${city} `)) return 'same';
    // A device label can carry the anchor city too ("Oak Bay (near Victoria), …").
    const first = segments[0];
    if (first && first !== region && first !== country && live.label && ` ${foldPlaceName(live.label)} `.includes(` ${first} `)) return 'same';
    if (region) {
      if (savedFold.includes(` ${region} `)) return 'region';
      if (segments.some(seg => REGION_ABBREVIATIONS[seg] === region)) return 'region';
      // A bare province / state name ("Ontario") means the region, never the
      // same-named town in another one (Ontario, California) — the city table
      // would otherwise relate a saved "Ontario" to a connection in California.
      if (first && !REGION_NAMES.has(first)) {
        const named = await placesNamed(first);
        if (named.some(p => foldPlaceName(p.region ?? '') === region && (!country || foldPlaceName(p.country) === country))) return 'region';
      }
    }
    return 'elsewhere';
  } catch {
    return 'elsewhere';
  }
}

/** Full province / state names (folded) — see relateSavedToLive. */
const REGION_NAMES = new Set(Object.values(REGION_ABBREVIATIONS));

const NEVER_UNPROMPTED = 'Never bring their location up when the answer does not depend on it.';

/**
 * "\nTheir local time now is … (time zone …)" — for a GUEST, who has no memory
 * and so no time zone in the date block: without it the model read the UTC
 * clock as the visitor's own (production 2026-11-25: "already past midnight
 * there" at 5 pm in Victoria on a "what is open tonight" question). '' for a
 * missing or invalid zone. A signed-in user's date block already carries
 * their zone (live-location resolveUserTimezone).
 */
export function localTimeLine(tz: unknown, now: Date = new Date()): string {
  if (!isValidTimezoneId(tz)) return '';
  try {
    const local = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
    }).format(now);
    return `\nTheir local time now is ${local} (time zone ${tz}). Use THIS clock for "today", "tonight", "open now" and "this morning" — never the UTC clock.`;
  } catch {
    return '';
  }
}

/**
 * The `[USER LOCATION]` context block for a guest run, or undefined when no
 * source produced anything (the doctrine then asks the user, as before).
 */
export async function buildGuestLocationBlock(args: {
  clientLocation?: unknown;
  clientGeo?: unknown;
  /** The device's IANA time zone (the client sends it with every turn; it needs no permission). */
  clientTz?: unknown;
  clientIp: string;
  onResolved?: (r: LocationResolution) => void;
}): Promise<string | undefined> {
  const geo = liveLocationEnabled() ? parseClientGeo(args.clientGeo) : undefined;
  const deviceFix = geo ? await fixFromClientGeo(geo) : undefined;
  const reported = deviceFix?.label ?? sanitizeClientLocation(args.clientLocation);
  const deviceTz = liveLocationEnabled() && isValidTimezoneId(args.clientTz) ? args.clientTz : undefined;
  if (reported) {
    args.onResolved?.({ source: 'device' });
    return `[USER LOCATION]\nThis signed-out visitor's browser reports their location as: ${reported}.\nUse it for local/place questions (restaurants, stores, weather, "near me") without asking which city — mention the area you searched so they can correct you.${localTimeLine(deviceTz)}\n[/USER LOCATION]`;
  }
  const approx = await lookupIpGeo(args.clientIp);
  // The device's own zone first; the connection's zone only when the device sent none.
  const timeLine = localTimeLine(deviceTz ?? (liveLocationEnabled() ? approx?.tz : undefined));
  if (approx) {
    args.onResolved?.({ source: 'ip' });
    return `[USER LOCATION]\nApproximate location from this signed-out visitor's IP address (may be off by a city or more, e.g. on a VPN or mobile network): ${approx.label}.\nFor local/place questions, answer for this area rather than stalling — say briefly that you assumed "${approx.label}" and invite them to name a different city if that's wrong.${timeLine}\n[/USER LOCATION]`;
  }
  args.onResolved?.({ source: 'none' });
  // No place at all, but the device told us its zone: the local clock alone is still worth a block.
  return timeLine ? `[USER LOCATION]${timeLine}\n[/USER LOCATION]` : undefined;
}

/**
 * The signed-in user's current `location` memory fact, or undefined when they
 * have none. Never throws — any read failure reads as "no fact".
 */
export async function getStoredLocationFact(userId: string): Promise<string | undefined> {
  try {
    const mem = await prisma.userMemory.findUnique({ where: { userId }, select: { facts: true } });
    if (!mem?.facts) return undefined;
    const raw = (mem.facts as Record<string, unknown>)['location'];
    const label = sanitizeClientLocation(typeof raw === 'object' && raw !== null ? JSON.stringify(raw) : raw);
    return label;
  } catch (err) {
    logger.debug(`guest-location: location fact read failed for ${userId}: ${(err as Error)?.message ?? err}`);
    return undefined;
  }
}

/** The saved fact plus how old it is. */
async function loadSavedLocation(userId: string): Promise<{ stored?: string; since?: string; ageMsValue: number; fresh: boolean; ageNote: string }> {
  const stored = await getStoredLocationFact(userId);
  if (!stored) return { ageMsValue: NaN, fresh: false, ageNote: '' };
  const meta = await getFactMeta(userId);
  const since = meta['location']?.since;
  const age = since ? Date.now() - Date.parse(since) : NaN;
  const known = Number.isFinite(age) && age >= 0;
  return {
    stored,
    since,
    ageMsValue: age,
    fresh: known && age <= LOCATION_FACT_MAX_AGE_MS,
    ageNote: known
      ? ` (recorded ${since!.slice(0, 10)} — possibly outdated while they travel)`
      : ' (from memory — age unknown, possibly outdated)',
  };
}

function hoursAgo(ms: number): string {
  const h = Math.max(1, Math.round(ms / 3_600_000));
  return h === 1 ? 'about an hour' : `about ${h} hours`;
}

async function deviceBlock(fix: LiveFix, stored: string | undefined, approx: IpGeo | undefined): Promise<{ block: string; relation?: LocationRelation }> {
  const age = ageMs(fix.at);
  const lines: string[] = [];
  if (age <= BROWSER_FIX_CURRENT_MS) {
    lines.push(`Current location shared by this user's device: ${fix.label}.`);
  } else {
    lines.push(`Last location shared by this user's device (${hoursAgo(age)} ago): ${fix.label}.`);
    // An older fix and a connection that now resolves far away: say so.
    if (approx && (await relateSavedToLive(fix.label, approx)) === 'elsewhere') {
      lines.push(`Their connection now resolves to: ${approx.label} — if an answer depends on which is right, say which you assumed.`);
    }
  }
  let relation: LocationRelation | undefined;
  if (stored) {
    relation = await relateSavedToLive(stored, fix);
    if (relation !== 'same') lines.push(`Their saved home-base location is: ${stored}.`);
  }
  lines.push(`For "where am I" and local/place questions (restaurants, stores, weather, "near me"), answer for the shared location without asking which city. ${NEVER_UNPROMPTED}`);
  return { block: `[USER LOCATION]\n${lines.join('\n')}\n[/USER LOCATION]`, relation };
}

/** The 2026-11-18 (f456ddd4) behaviour, kept verbatim behind LIVE_LOCATION_DISABLED=1. */
async function buildSignedInLocationBlockLegacy(args: { userId: string; clientIp: string; ipLookupsDisabled?: boolean }): Promise<string | undefined> {
  const { stored, fresh, ageNote } = await loadSavedLocation(args.userId);
  if (stored) {
    if (fresh) return undefined; // fresh fact — the memory block already carries it
    const approx = args.ipLookupsDisabled ? undefined : await lookupIpLocation(args.clientIp);
    if (approx) {
      return `[USER LOCATION]\nCurrent approximate location from this user's IP address (may be off by a city or more, e.g. on a VPN or mobile network): ${approx}.\nTheir saved home-base location is: ${stored}${ageNote}.\nFor "where am I" and local/place questions (restaurants, stores, weather, "near me"), answer from the CURRENT approximate location and SAY you inferred it from their connection — treat the saved location as their home base, not where they are now. Invite them to correct you if the inferred area is wrong.\n[/USER LOCATION]`;
    }
    return `[USER LOCATION]\nTheir saved location is: ${stored}${ageNote}.\nFor "where am I" and local/place questions, do NOT assert this as where they are right now — say it is their last recorded location and ask them to confirm their current city if the answer depends on it.\n[/USER LOCATION]`;
  }
  const approx = args.ipLookupsDisabled ? undefined : await lookupIpLocation(args.clientIp);
  if (approx) {
    return `[USER LOCATION]\nApproximate location from this user's IP address (may be off by a city or more, e.g. on a VPN or mobile network): ${approx}.\nFor local/place questions, answer for this area rather than stalling — say briefly that you assumed "${approx}" and invite them to name a different city if that's wrong.\n[/USER LOCATION]`;
  }
  return undefined;
}

/**
 * The `[USER LOCATION]` context block for a SIGNED-IN user's run, or
 * undefined when nothing useful can be said. See the file header for the
 * signal order and the saved-vs-live matrix.
 *
 * `clientGeo` / `clientTz` are what the client sent WITH this turn (a
 * coordinate when the user allowed the location request, and the device's
 * IANA zone); they are recorded before the block is built, so the home header
 * and later turns from other surfaces see them too.
 *
 * `ipLookupsDisabled` lets the caller avoid the external call entirely (ghost
 * sends: the turn must not leak the connection's area to a third-party geo
 * endpoint).
 */
export async function buildSignedInLocationBlock(args: {
  userId: string;
  clientIp: string;
  ipLookupsDisabled?: boolean;
  clientGeo?: unknown;
  clientTz?: unknown;
  onResolved?: (r: LocationResolution) => void;
}): Promise<string | undefined> {
  if (!liveLocationEnabled()) return buildSignedInLocationBlockLegacy(args);

  const geo = parseClientGeo(args.clientGeo);
  const record = geo || isValidTimezoneId(args.clientTz)
    ? await recordClientReport(args.userId, { geo, tz: args.clientTz })
    : await getLiveLocation(args.userId);
  const device = recentBrowserFix(record);
  const [saved, approx] = await Promise.all([
    loadSavedLocation(args.userId),
    args.ipLookupsDisabled ? Promise.resolve(undefined) : lookupIpGeo(args.clientIp),
  ]);
  const { stored, fresh, ageNote, since } = saved;
  // Remember the connection's area for surfaces that have no request of their
  // own (it never overwrites a recent device fix). Fire-and-forget.
  if (approx) void recordIpFix(args.userId, approx);

  if (device) {
    const { block, relation } = await deviceBlock(device, stored, approx);
    args.onResolved?.({ source: 'device', relation, hasSaved: !!stored, savedFresh: fresh });
    return block;
  }

  if (approx && stored) {
    const relation = await relateSavedToLive(stored, approx);
    args.onResolved?.({ source: 'ip', relation, hasSaved: true, savedFresh: fresh });
    if (relation === 'same') {
      return `[USER LOCATION]\nCurrent approximate location from this user's connection: ${approx.label} — consistent with their saved location (${stored}).\nFor "where am I" and local/place questions (restaurants, stores, weather, "near me"), answer for this area without asking which city. ${NEVER_UNPROMPTED}\n[/USER LOCATION]`;
    }
    if (fresh) {
      return `[USER LOCATION]\nTheir saved location is: ${stored} (recorded ${since!.slice(0, 10)} — they told you recently).\nTheir connection currently resolves to: ${approx.label} — a different area (an IP lookup can be off by a city or more, and a VPN or mobile network moves it; they may also be travelling).\nFor local/place questions use the saved location unless they say they are away, and say in a few words which area you assumed. For "where am I", give both signals and say which is which. ${NEVER_UNPROMPTED}\n[/USER LOCATION]`;
    }
    if (relation === 'region') {
      return `[USER LOCATION]\nTheir saved location is: ${stored}${ageNote}.\nTheir connection currently resolves to: ${approx.label} — the same region (IP lookups are often off by a city).\nFor local/place questions answer for the saved location and say in a few words that you assumed it. For "where am I", give both signals and say which is which. ${NEVER_UNPROMPTED}\n[/USER LOCATION]`;
    }
    return `[USER LOCATION]\nCurrent approximate location from this user's IP address (may be off by a city or more, e.g. on a VPN or mobile network): ${approx.label}.\nTheir saved home-base location is: ${stored}${ageNote}.\nFor "where am I" and local/place questions (restaurants, stores, weather, "near me"), answer from the CURRENT approximate location and SAY you inferred it from their connection — treat the saved location as their home base, not where they are now. Invite them to correct you if the inferred area is wrong.\n[/USER LOCATION]`;
  }

  if (stored) {
    args.onResolved?.({ source: 'saved', hasSaved: true, savedFresh: fresh });
    if (fresh) return undefined; // nothing live to add — the memory block already carries the fact
    // No live signal either — name the staleness so the model qualifies the
    // memory fact instead of asserting it.
    return `[USER LOCATION]\nTheir saved location is: ${stored}${ageNote}.\nFor "where am I" and local/place questions, do NOT assert this as where they are right now — say it is their last recorded location and ask them to confirm their current city if the answer depends on it.\n[/USER LOCATION]`;
  }

  if (approx) {
    args.onResolved?.({ source: 'ip', hasSaved: false });
    return `[USER LOCATION]\nApproximate location from this user's IP address (may be off by a city or more, e.g. on a VPN or mobile network): ${approx.label}.\nFor local/place questions, answer for this area rather than stalling — say briefly that you assumed "${approx.label}" and invite them to name a different city if that's wrong.\n[/USER LOCATION]`;
  }
  args.onResolved?.({ source: 'none', hasSaved: false });
  return undefined;
}

/**
 * The same block for a surface with NO browser request of its own (Telegram,
 * a background round): the last device fix when it is still recent, else the
 * last connection area the web client's turns recorded. No IP lookup is made
 * here — there is no client address to look up.
 */
export async function buildStoredSignalLocationBlock(userId: string): Promise<string | undefined> {
  if (!liveLocationEnabled()) return undefined;
  const record = await getLiveLocation(userId);
  const fix = record?.fix;
  if (!fix?.label) return undefined;
  const { stored } = await loadSavedLocation(userId);
  if (fix.source === 'browser' && recentBrowserFix(record)) return (await deviceBlock(fix, stored, undefined)).block;
  // An IP area recorded on an earlier turn: only worth a block while it is recent.
  if (ageMs(fix.at) > 24 * 60 * 60 * 1000) return undefined;
  const relation = stored ? await relateSavedToLive(stored, fix) : undefined;
  if (stored && relation !== 'elsewhere') return undefined; // the memory fact already says it
  return `[USER LOCATION]\nApproximate location from this user's last web session (${hoursAgo(ageMs(fix.at))} ago, from their connection — may be off by a city or more): ${fix.label}.${stored ? `\nTheir saved home-base location is: ${stored}.` : ''}\nFor local/place questions say which area you assumed. ${NEVER_UNPROMPTED}\n[/USER LOCATION]`;
}
