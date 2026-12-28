/**
 * Live location — where a signed-in user IS, as opposed to the `location`
 * memory fact (their home base, changed only when they say so in a chat).
 *
 * HISTORY (owner report 2026-11-24, "whatever happened to our location
 * request … it seems it is now missing or broken"):
 *   2026-03-24  browser geolocation → `location` + `timezone` memory facts.
 *   2026-07-21  security batch 718f26c0a set `Permissions-Policy:
 *               geolocation=()`: the browser stopped prompting and the call
 *               failed silently. Nobody saw it break.
 *   2026-10-16  the dead effect was deleted.
 *   2026-11-18  f456ddd4 gave signed-in chats an IP lookup, but only when the
 *               saved fact was missing or older than 14 days — so a recently
 *               saved fact switched the live signal OFF, the home header read
 *               memory only, and nothing refreshed the time zone.
 *
 * NOW there is ONE small per-user record (Redis, self-expiring) with two
 * independent parts:
 *   fix — the last place the user's device or connection reported:
 *         source 'browser' (they allowed the location request; the city name
 *         is resolved on our own servers, geo/reverse-geocode.ts) or 'ip'
 *         (approximate, from the connection — the fallback when they decline).
 *   tz  — the IANA time zone the client reported (needs no permission) or,
 *         failing that, the one the IP lookup returned.
 * Readers: the chat [USER LOCATION] block (guest-location.ts), the home
 * header (weather.service.ts) and the date/time block (chat + coding).
 *
 * NEVER writes the memory fact: a trip must not become "home".
 * Coordinates are rounded to 2 decimals (~1 km) before anything is stored or
 * looked up — city level is all any reader needs.
 *
 * The browser REQUEST is offered on the production instance only (owner
 * 2026-11-24); a self-hosted instance keeps the IP + memory behaviour.
 * Kill switch: LIVE_LOCATION_DISABLED=1 restores the 2026-11-18 behaviour
 * everywhere (no record read or written, no browser request, the 14-day
 * freshness gate, memory-only header and time zone).
 */

import redisClient from '../../config/redis';
import logger from '../../utils/logger';
import { isProdInstance } from './platform/instance-targets';
import { formatPlaceLabel, isValidCoordinate, nearestPlace } from './geo/reverse-geocode';
import { hasLocalIntent } from './memory-relevance';

export interface LiveFix {
  source: 'browser' | 'ip';
  /** Prompt-safe label, e.g. "Oak Bay (near Victoria), British Columbia, Canada". */
  label: string;
  city?: string;
  region?: string;
  country?: string;
  lat?: number;
  lon?: number;
  /** ISO time the fix was reported. */
  at: string;
}

export interface LiveTimezone {
  id: string;
  source: 'client' | 'ip';
  at: string;
}

export interface LiveLocationRecord {
  fix?: LiveFix;
  tz?: LiveTimezone;
}

export interface ClientGeo { lat: number; lon: number }

const RECORD_KEY = (userId: string) => `user:liveloc:${userId}`;
const RECORD_TTL_SECONDS = 30 * 24 * 60 * 60;
/** A device fix this recent is "where they are now". */
export const BROWSER_FIX_CURRENT_MS = 2 * 60 * 60 * 1000;
/** A device fix this recent still outranks an IP guess ("last shared N hours ago"). */
export const BROWSER_FIX_RECENT_MS = 48 * 60 * 60 * 1000;
/** A client-reported time zone is trusted this long after the client last reported it. */
const CLIENT_TZ_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export function liveLocationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.LIVE_LOCATION_DISABLED !== '1';
}

/** Whether the client should ask the browser for a location at all (production only). */
export function browserLocationOffered(env: NodeJS.ProcessEnv = process.env): boolean {
  return liveLocationEnabled(env) && isProdInstance(env);
}

const WHERE_AM_I_RE = /\bwhere\s+am\s+i\b|\bwhere\s+i\s+am\b|\bmy\s+(?:current\s+|exact\s+)?location\b|\bwhat\s+(?:city|town|country|province|state)\s+am\s+i\b|\bwhere\s+are\s+we\b/;

/**
 * Does answering this message depend on where the user is? This is the ONE
 * trigger for the browser's location request (never a page load): a local /
 * place question (memory-relevance hasLocalIntent — restaurants, weather,
 * "near me", a store or venue) or an explicit "where am I".
 */
export function wantsDeviceLocation(message: string): boolean {
  const m = (message || '').toLowerCase();
  return !!m && (WHERE_AM_I_RE.test(m) || hasLocalIntent(m));
}

export function isValidTimezoneId(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz || tz.length > 64 || !/^[A-Za-z][A-Za-z0-9_+\-/]*$/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Parse a client-reported coordinate pair — "48.43,-123.36" (the stream query)
 * or {lat, lon} (the POST body) — and round it to ~1 km. Undefined for
 * anything that is not a real coordinate.
 */
export function parseClientGeo(raw: unknown): ClientGeo | undefined {
  let lat: number | undefined;
  let lon: number | undefined;
  if (typeof raw === 'string') {
    const m = raw.trim().match(/^(-?\d{1,2}(?:\.\d{1,8})?),(-?\d{1,3}(?:\.\d{1,8})?)$/);
    if (m) { lat = Number(m[1]); lon = Number(m[2]); }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const o = raw as Record<string, unknown>;
    if (typeof o.lat === 'number' && typeof o.lon === 'number') { lat = o.lat; lon = o.lon; }
  }
  if (!isValidCoordinate(lat, lon)) return undefined;
  return { lat: Math.round(lat * 100) / 100, lon: Math.round((lon as number) * 100) / 100 };
}

/** Turn a client coordinate into a browser fix (city resolved on our own servers). */
export async function fixFromClientGeo(geo: ClientGeo, now: Date = new Date()): Promise<LiveFix | undefined> {
  const place = await nearestPlace(geo.lat, geo.lon);
  if (!place) return undefined;
  return {
    source: 'browser',
    label: formatPlaceLabel(place),
    city: place.name,
    region: place.region,
    country: place.country,
    lat: geo.lat,
    lon: geo.lon,
    at: now.toISOString(),
  };
}

export async function getLiveLocation(userId: string): Promise<LiveLocationRecord | undefined> {
  if (!userId || !liveLocationEnabled()) return undefined;
  try {
    const raw = await redisClient.get(RECORD_KEY(userId));
    if (!raw) return undefined;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed as LiveLocationRecord : undefined;
  } catch (err) {
    logger.debug(`live-location: read failed for ${userId}: ${(err as Error)?.message ?? err}`);
    return undefined;
  }
}

async function writeRecord(userId: string, record: LiveLocationRecord): Promise<void> {
  try {
    await redisClient.set(RECORD_KEY(userId), JSON.stringify(record), { EX: RECORD_TTL_SECONDS });
  } catch (err) {
    logger.debug(`live-location: write failed for ${userId}: ${(err as Error)?.message ?? err}`);
  }
}

/** Age of an ISO stamp in ms, or Infinity when it is missing / unparseable / in the future by more than a minute. */
export function ageMs(iso: string | undefined, now: number = Date.now()): number {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return Infinity;
  const age = now - t;
  return age < -60_000 ? Infinity : Math.max(0, age);
}

/**
 * Record what the client reported: a coordinate (the user allowed the
 * location request) and/or its IANA time zone. Either part may be absent.
 * Returns the record as stored. Never throws.
 */
export async function recordClientReport(
  userId: string,
  report: { geo?: ClientGeo; tz?: unknown },
): Promise<LiveLocationRecord | undefined> {
  if (!userId || !liveLocationEnabled()) return undefined;
  const now = new Date();
  const current = (await getLiveLocation(userId)) ?? {};
  const next: LiveLocationRecord = { ...current };
  if (report.geo) {
    const fix = await fixFromClientGeo(report.geo, now);
    if (fix) next.fix = fix;
  }
  if (isValidTimezoneId(report.tz)) next.tz = { id: report.tz, source: 'client', at: now.toISOString() };
  if (next.fix === current.fix && next.tz === current.tz) return current.fix || current.tz ? current : undefined;
  await writeRecord(userId, next);
  return next;
}

/**
 * Remember the connection's approximate area — but never over a device fix
 * that still outranks it, and never over a client-reported time zone.
 */
export async function recordIpFix(
  userId: string,
  ip: { label: string; city?: string; region?: string; country?: string; lat?: number; lon?: number; tz?: string },
): Promise<void> {
  if (!userId || !liveLocationEnabled() || !ip?.label) return;
  const now = new Date();
  const current = (await getLiveLocation(userId)) ?? {};
  const next: LiveLocationRecord = { ...current };
  const browserStillRecent = current.fix?.source === 'browser' && ageMs(current.fix.at, now.getTime()) <= BROWSER_FIX_RECENT_MS;
  if (!browserStillRecent) {
    // Skip a rewrite when nothing changed in the last hour (one write per turn is waste).
    const unchanged = current.fix?.source === 'ip' && current.fix.label === ip.label && ageMs(current.fix.at, now.getTime()) < 60 * 60 * 1000;
    if (!unchanged) {
      next.fix = { source: 'ip', label: ip.label, city: ip.city, region: ip.region, country: ip.country, lat: ip.lat, lon: ip.lon, at: now.toISOString() };
    }
  }
  const clientTzFresh = current.tz?.source === 'client' && ageMs(current.tz.at, now.getTime()) <= CLIENT_TZ_MAX_AGE_MS;
  if (!clientTzFresh && isValidTimezoneId(ip.tz) && current.tz?.id !== ip.tz) {
    next.tz = { id: ip.tz, source: 'ip', at: now.toISOString() };
  }
  if (next.fix !== current.fix || next.tz !== current.tz) await writeRecord(userId, next);
}

/** Forget everything live about this user (they turned location off, or signed out). */
export async function clearLiveLocation(userId: string): Promise<void> {
  if (!userId) return;
  try { await redisClient.del(RECORD_KEY(userId)); } catch { /* best-effort */ }
}

/** The device fix when it is recent enough to outrank an IP guess, else undefined. */
export function recentBrowserFix(record: LiveLocationRecord | undefined, now: number = Date.now()): LiveFix | undefined {
  const fix = record?.fix;
  return fix && fix.source === 'browser' && ageMs(fix.at, now) <= BROWSER_FIX_RECENT_MS ? fix : undefined;
}

/**
 * Pure helper resolving a user's time zone from an already-fetched
 * `LiveLocationRecord` + optional `memoryTz`, preserving exact
 * `resolveUserTimezone` precedence: fresh client tz → memory tz → IP tz.
 */
export function resolveUserTimezoneFromRecord(
  record: LiveLocationRecord | undefined,
  memoryTz?: string,
  now: number = Date.now(),
): string | undefined {
  const fromMemory = isValidTimezoneId(memoryTz) ? memoryTz : undefined;
  if (!liveLocationEnabled()) return fromMemory;
  const tz = record?.tz;
  if (tz && tz.source === 'client' && isValidTimezoneId(tz.id) && ageMs(tz.at, now) <= CLIENT_TZ_MAX_AGE_MS) return tz.id;
  if (fromMemory) return fromMemory;
  return tz && isValidTimezoneId(tz.id) ? tz.id : undefined;
}

/**
 * The user's time zone, best source first:
 *   1. what their client reported in the last 30 days (follows them when they travel);
 *   2. the `timezone` memory fact (what they told Digby);
 *   3. the IP lookup's zone — only when nothing else is known (a VPN moves it).
 * Returns undefined when none is a valid IANA zone. Never throws.
 */
export async function resolveUserTimezone(userId: string | null | undefined, memoryTz?: string): Promise<string | undefined> {
  const fromMemory = isValidTimezoneId(memoryTz) ? memoryTz : undefined;
  if (!userId || !liveLocationEnabled()) return fromMemory;
  const record = await getLiveLocation(userId);
  return resolveUserTimezoneFromRecord(record, memoryTz);
}
