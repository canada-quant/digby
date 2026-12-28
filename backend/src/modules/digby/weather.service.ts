/**
 * Weather Service — location + current conditions for the home screen.
 *
 * Uses Open-Meteo (https://open-meteo.com) — free, no API key:
 *   - Geocoding:  https://geocoding-api.open-meteo.com/v1/search
 *   - Forecast:   https://api.open-meteo.com/v1/forecast
 *
 * Location resolution order (2026-11-24 — the header follows the user; before
 * that it read the saved memory fact only, so it never moved when they did):
 *   1. A recent DEVICE fix — the user allowed the location request
 *      (live-location.ts); its ~1 km coordinate feeds the forecast directly.
 *   2. `userMemory.facts.location` (free text, e.g. "Vancouver, BC") → geocoded
 *      — when it was saved recently, or the connection resolves to the SAME
 *      province / state (an IP lookup is often off by a city, so the saved city
 *      wins inside one region).
 *   3. The connection's approximate area (IP lookup of this request) — when
 *      there is no saved fact, or the user is plainly somewhere else.
 *   4. `userMemory.facts.timezone` (e.g. "America/Vancouver") → city name from
 *      the last IANA segment → geocoded
 *   5. None → { available: false } (the UI simply hides the weather line)
 * LIVE_LOCATION_DISABLED=1 restores the memory-only order (2, then 4).
 *
 * Caching (Redis):
 *   - `weather:fc:${lat},${lon}` — the forecast per ~1 km cell, 30 min TTL
 *     (keyed by PLACE, not user: a user who moves gets the new place at once)
 *   - `weather:geo:${slug}`      — geocode result per location string, 7 day TTL
 *
 * All failures degrade to { available: false } — the home screen must never
 * error because a third-party weather API hiccupped.
 */

import axios from 'axios';
import redisClient from '../../config/redis';
import prisma from '../../config/database';
import logger from '../../utils/logger';
import { logExternal } from '../../utils/log-level';
import { REGION_ABBREVIATIONS } from './geo/region-abbreviations';
import { foldPlaceName } from './geo/reverse-geocode';
import { getFactMeta } from './memory/fact-versions';
import { lookupIpGeo, type IpGeo } from './guest-location';
import { getLiveLocation, liveLocationEnabled, recentBrowserFix } from './live-location';

const FORECAST_CACHE_KEY = (lat: number, lon: number) => `weather:fc:${lat.toFixed(2)},${lon.toFixed(2)}`;
const WEATHER_CACHE_TTL = 30 * 60;            // 30 min
/** A saved `location` fact newer than this is something the user told us recently (guest-location.ts uses the same bar). */
const SAVED_FACT_RECENT_MS = 14 * 24 * 60 * 60 * 1000;
const GEO_CACHE_KEY = (slug: string) => `weather:geo:${slug}`;
const GEO_CACHE_TTL = 7 * 24 * 60 * 60;       // 7 days (successful geocode — stable)
// 2026-07-10: Negative (MISS) geocode results get a MUCH shorter TTL. A 7-day
// negative cache means a user whose valid location simply isn't in Open-Meteo's
// index (small suburb) — or who fixes a typo to a place the API doesn't have —
// would be locked out of weather for a week. A 90-min TTL lets recovery happen
// quickly (e.g. after the user updates their location fact to a nearby city)
// while still sparing the API from a hit on every home-screen load.
const GEO_NEG_CACHE_TTL = 90 * 60;            // 90 min for negative (MISS) results
const HTTP_TIMEOUT_MS = 8000;

export interface WeatherPayload {
  available: boolean;
  location?: {
    name: string;       // "Vancouver"
    region?: string;    // "British Columbia"
    country?: string;   // "Canada"
  };
  current?: {
    tempC: number;
    tempF: number;
    apparentC: number;
    code: number;          // WMO weather code
    description: string;   // "Partly cloudy"
    icon: string;          // emoji for compact display
    windKph: number;
    humidity: number;
    isDay: boolean;
  };
  today?: {
    maxC: number;
    minC: number;
    maxF: number;
    minF: number;
  };
  updatedAt?: string;
  /** Which signal placed the user: their device, their connection, or the saved memory fact / time zone. */
  source?: 'device' | 'connection' | 'saved';
}

interface GeoResult {
  latitude: number;
  longitude: number;
  name: string;
  admin1?: string;
  country?: string;
}

// ── WMO weather code → human description + emoji ──────────────────────────────
// https://open-meteo.com/en/docs — WMO Weather interpretation codes (WW)
const WMO_CODES: Record<number, { label: string; day: string; night: string }> = {
  0:  { label: 'Clear sky',            day: '☀️', night: '🌙' },
  1:  { label: 'Mostly clear',         day: '🌤️', night: '🌙' },
  2:  { label: 'Partly cloudy',        day: '⛅', night: '☁️' },
  3:  { label: 'Overcast',             day: '☁️', night: '☁️' },
  45: { label: 'Fog',                  day: '🌫️', night: '🌫️' },
  48: { label: 'Icy fog',              day: '🌫️', night: '🌫️' },
  51: { label: 'Light drizzle',        day: '🌦️', night: '🌧️' },
  53: { label: 'Drizzle',              day: '🌦️', night: '🌧️' },
  55: { label: 'Heavy drizzle',        day: '🌧️', night: '🌧️' },
  56: { label: 'Freezing drizzle',     day: '🌧️', night: '🌧️' },
  57: { label: 'Freezing drizzle',     day: '🌧️', night: '🌧️' },
  61: { label: 'Light rain',           day: '🌦️', night: '🌧️' },
  63: { label: 'Rain',                 day: '🌧️', night: '🌧️' },
  65: { label: 'Heavy rain',           day: '🌧️', night: '🌧️' },
  66: { label: 'Freezing rain',        day: '🌧️', night: '🌧️' },
  67: { label: 'Freezing rain',        day: '🌧️', night: '🌧️' },
  71: { label: 'Light snow',           day: '🌨️', night: '🌨️' },
  73: { label: 'Snow',                 day: '🌨️', night: '🌨️' },
  75: { label: 'Heavy snow',           day: '❄️', night: '❄️' },
  77: { label: 'Snow grains',          day: '🌨️', night: '🌨️' },
  80: { label: 'Light showers',        day: '🌦️', night: '🌧️' },
  81: { label: 'Showers',              day: '🌧️', night: '🌧️' },
  82: { label: 'Heavy showers',        day: '🌧️', night: '🌧️' },
  85: { label: 'Snow showers',         day: '🌨️', night: '🌨️' },
  86: { label: 'Snow showers',         day: '🌨️', night: '🌨️' },
  95: { label: 'Thunderstorm',         day: '⛈️', night: '⛈️' },
  96: { label: 'Thunderstorm w/ hail', day: '⛈️', night: '⛈️' },
  99: { label: 'Thunderstorm w/ hail', day: '⛈️', night: '⛈️' },
};

function describeWmo(code: number, isDay: boolean): { description: string; icon: string } {
  const entry = WMO_CODES[code] || { label: 'Unknown', day: '🌡️', night: '🌡️' };
  return { description: entry.label, icon: isDay ? entry.day : entry.night };
}

const cToF = (c: number) => Math.round(c * 9 / 5 + 32);

// ── Location resolution ────────────────────────────────────────────────────────

/**
 * Derive a geocodable place name from the user's memory facts.
 * Prefers the free-text `location` fact; falls back to the IANA timezone city.
 * Exported for unit tests.
 */
export function placeNameFromFacts(facts: Record<string, string>): string | null {
  const location = String(facts.location || '').trim();
  if (location) {
    // Geocoding works best on "City" or "City, Region" — strip long trailing
    // descriptions ("lives in Vancouver with family" → keep as-is; the search
    // API tolerates noise poorly, so take the first comma-separated pieces).
    return location.split(/[,;·]/).slice(0, 2).join(',').trim().substring(0, 80) || null;
  }
  const tz = String(facts.timezone || '').trim();
  if (tz.includes('/')) {
    const city = tz.split('/').pop()!.replace(/_/g, ' ').trim();
    if (city && !/^(UTC|GMT)/i.test(city)) return city;
  }
  return null;
}

async function geocode(place: string): Promise<GeoResult | null> {
  const slug = place.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (!slug) return null;

  try {
    const cached = await redisClient.get(GEO_CACHE_KEY(slug));
    if (cached) {
      const parsed = JSON.parse(cached);
      return parsed === 'MISS' ? null : parsed as GeoResult;
    }
  } catch { /* cache miss path below */ }

  // Open-Meteo's search endpoint only matches bare place names — "Vancouver, BC"
  // returns ZERO results (verified live). So: query the city segment alone and
  // use the remaining segment as a region hint to pick among the candidates.
  const [cityRaw, regionRaw] = place.split(',').map(s => s.trim());
  const city = cityRaw || place;
  const regionHint = (regionRaw || '').toLowerCase();
  const expandedHint = REGION_ABBREVIATIONS[regionHint] || regionHint;

  const queryCandidates = async (name: string): Promise<any[]> => {
    const resp = await axios.get('https://geocoding-api.open-meteo.com/v1/search', {
      params: { name, count: 5, language: 'en', format: 'json' },
      timeout: HTTP_TIMEOUT_MS,
    });
    const results: any[] = Array.isArray(resp.data?.results) ? resp.data.results : [];
    return results.filter(r => typeof r?.latitude === 'number' && typeof r?.longitude === 'number');
  };

  try {
    let candidates = await queryCandidates(city);
    // Small suburbs ("Oak Bay, Victoria, BC") often aren't in Open-Meteo's index,
    // so the first segment returns nothing. Fall back to the region/parent segment
    // ("Victoria") as the city before giving up — better a nearby city than
    // "unavailable" for a user who has a valid location fact.
    if (candidates.length === 0 && regionRaw && regionRaw.toLowerCase() !== city.toLowerCase()) {
      candidates = await queryCandidates(regionRaw);
    }
    if (candidates.length === 0) {
      // Cache negative results too — a bad location fact shouldn't re-hit the API every load —
      // but with a short TTL (90 min) so a corrected/updated location recovers quickly.
      try { await redisClient.setEx(GEO_CACHE_KEY(slug), GEO_NEG_CACHE_TTL, JSON.stringify('MISS')); } catch { /* ok */ }
      return null;
    }

    const matchesHint = (r: any): boolean => {
      if (!expandedHint) return false;
      const admin1 = String(r.admin1 || '').toLowerCase();
      const country = String(r.country || '').toLowerCase();
      const cc = String(r.country_code || '').toLowerCase();
      return admin1 === expandedHint || country === expandedHint || cc === regionHint
        || admin1.startsWith(expandedHint) || country.startsWith(expandedHint);
    };
    // Prefer the candidate matching the region hint; otherwise Open-Meteo's
    // first result (ranked by population/relevance).
    const hit = candidates.find(matchesHint) || candidates[0];

    const geo: GeoResult = {
      latitude: hit.latitude,
      longitude: hit.longitude,
      name: hit.name || city,
      admin1: hit.admin1 || undefined,
      country: hit.country || undefined,
    };
    try { await redisClient.setEx(GEO_CACHE_KEY(slug), GEO_CACHE_TTL, JSON.stringify(geo)); } catch { /* ok */ }
    return geo;
  } catch (err: any) {
    // Don't log the place string itself — it derives from the user's free-text
    // memory location fact (possible PII), and warn-level logs persist to
    // app_error_logs and feed the nightly autopilot analyzer.
    //
    // Taxonomy (log-signal 77ca9305, 2026-12-02 — the news.service a800a12d
    // pattern): this is a DEGRADED EXTERNAL DEPENDENCY, not an internal fault
    // — the Open-Meteo geocoding API hiccupped (observed: a 1.5 h provider
    // 503 window on 2026-12-01 logged 34 rows, one per uncached request,
    // because only SUCCESS is cached). It stays warn for operator visibility
    // but carries the logClass:'external' tag, which the log-signal sweep and
    // the acceptance metric both subtract — an untagged warn re-filed this
    // class as a recurring internal fault every ISO week. Message text is
    // UNCHANGED (greps + the sweep's messagePattern keep matching).
    logExternal(`weather.service: geocode failed (${place.length}-char place): ${err.message}`);
    return null;
  }
}

// ── Forecast ──────────────────────────────────────────────────────────────────

type ForecastNumbers = Pick<WeatherPayload, 'current' | 'today' | 'updatedAt'>;

async function fetchForecastNumbers(geo: GeoResult): Promise<ForecastNumbers | null> {
  // Keyed by PLACE (a ~1 km cell), not by user: when the user moves, the header
  // moves with them at once, and two users in one city share one upstream call.
  const cacheKey = FORECAST_CACHE_KEY(geo.latitude, geo.longitude);
  try {
    const cached = await redisClient.get(cacheKey);
    if (cached) return JSON.parse(cached) as ForecastNumbers;
  } catch { /* fall through to a fresh fetch */ }
  try {
    const resp = await axios.get('https://api.open-meteo.com/v1/forecast', {
      params: {
        latitude: geo.latitude,
        longitude: geo.longitude,
        current: 'temperature_2m,apparent_temperature,weather_code,wind_speed_10m,relative_humidity_2m,is_day',
        daily: 'temperature_2m_max,temperature_2m_min',
        forecast_days: 1,
        timezone: 'auto',
      },
      timeout: HTTP_TIMEOUT_MS,
    });
    const cur = resp.data?.current;
    const daily = resp.data?.daily;
    if (!cur || typeof cur.temperature_2m !== 'number') return null;

    const isDay = cur.is_day === 1;
    const { description, icon } = describeWmo(Number(cur.weather_code ?? -1), isDay);
    const maxC = Number(daily?.temperature_2m_max?.[0] ?? cur.temperature_2m);
    const minC = Number(daily?.temperature_2m_min?.[0] ?? cur.temperature_2m);

    const numbers: ForecastNumbers = {
      current: {
        tempC: Math.round(cur.temperature_2m),
        tempF: cToF(cur.temperature_2m),
        apparentC: Math.round(cur.apparent_temperature ?? cur.temperature_2m),
        code: Number(cur.weather_code ?? -1),
        description,
        icon,
        windKph: Math.round(cur.wind_speed_10m ?? 0),
        humidity: Math.round(cur.relative_humidity_2m ?? 0),
        isDay,
      },
      today: {
        maxC: Math.round(maxC),
        minC: Math.round(minC),
        maxF: cToF(maxC),
        minF: cToF(minC),
      },
      updatedAt: new Date().toISOString(),
    };
    try { await redisClient.setEx(cacheKey, WEATHER_CACHE_TTL, JSON.stringify(numbers)); } catch { /* ok */ }
    return numbers;
  } catch (err: any) {
    // Never the place name: it can derive from the user's free-text memory fact.
    //
    // Taxonomy (log-signal 77ca9305, 2026-12-02 — the news.service a800a12d
    // pattern): the forecast failing is Open-Meteo being degraded, not this
    // repo failing — the home screen degrades to { available: false } by
    // design. It stays warn for operator visibility but carries the
    // logClass:'external' tag, which the log-signal sweep and the acceptance
    // metric both subtract, so a provider outage window no longer reads as a
    // recurring internal fault (observed 2026-12-01: 34 rows / 1.5 h burst of
    // "Request failed with status code 503", one per uncached request — only
    // SUCCESS is 30-min cached, so an outage re-fetches per request). Message
    // text is UNCHANGED (greps + the sweep's messagePattern keep matching).
    logExternal(`weather.service: forecast failed: ${err.message}`);
    return null;
  }
}

// ── Where is the user? ────────────────────────────────────────────────────────

interface ResolvedPlace { geo: GeoResult; source: NonNullable<WeatherPayload['source']> }

/** A forecastable place from an IP lookup: its own coordinate, else its city geocoded. */
async function geoFromIp(ip: IpGeo): Promise<GeoResult | null> {
  const name = ip.city || ip.label.split(',')[0].trim();
  if (typeof ip.lat === 'number' && typeof ip.lon === 'number') {
    return { latitude: ip.lat, longitude: ip.lon, name, admin1: ip.region, country: ip.country };
  }
  return geocode([ip.city, ip.region].filter(Boolean).join(', ') || ip.label);
}

async function savedFactIsRecent(userId: string): Promise<boolean> {
  try {
    const since = (await getFactMeta(userId))['location']?.since;
    const age = since ? Date.now() - Date.parse(since) : NaN;
    return Number.isFinite(age) && age >= 0 && age <= SAVED_FACT_RECENT_MS;
  } catch {
    return false;
  }
}

/**
 * The place the home header shows (see the file header for the order and why).
 * Exported for unit tests. Never throws.
 */
export async function resolveWeatherPlace(userId: string, clientIp?: string): Promise<ResolvedPlace | null> {
  const memory = await prisma.userMemory.findUnique({ where: { userId }, select: { facts: true } });
  const facts = (memory?.facts as Record<string, string>) || {};
  const tzPlace = async (): Promise<ResolvedPlace | null> => {
    const place = placeNameFromFacts({ timezone: facts.timezone });
    const geo = place ? await geocode(place) : null;
    return geo ? { geo, source: 'saved' } : null;
  };

  if (!liveLocationEnabled()) {
    const place = placeNameFromFacts(facts);
    const geo = place ? await geocode(place) : null;
    return geo ? { geo, source: 'saved' } : null;
  }

  // 1. A recent device fix: where they are.
  const device = recentBrowserFix(await getLiveLocation(userId));
  if (device && typeof device.lat === 'number' && typeof device.lon === 'number') {
    return {
      geo: { latitude: device.lat, longitude: device.lon, name: device.city || device.label, admin1: device.region, country: device.country },
      source: 'device',
    };
  }

  const savedText = String(facts.location || '').trim();
  const savedPlace = savedText ? placeNameFromFacts({ location: savedText }) : null;
  const [savedGeo, ip] = await Promise.all([
    savedPlace ? geocode(savedPlace) : Promise.resolve(null),
    clientIp ? lookupIpGeo(clientIp) : Promise.resolve(undefined),
  ]);
  const ipGeo = ip ? await geoFromIp(ip) : null;

  if (savedGeo && ip && ipGeo) {
    const ipRegion = foldPlaceName(ip.region ?? '');
    // The saved fact names only a province / state ("Ontario") and the
    // connection is IN it: the connection's city is the more specific answer
    // (a bare "Ontario" otherwise geocodes to Ontario, California).
    if (ipRegion && foldPlaceName(savedPlace ?? '') === ipRegion) return { geo: ipGeo, source: 'connection' };
    const sameRegion = !!ipRegion && foldPlaceName(savedGeo.admin1 ?? '') === ipRegion
      && (!ip.country || !savedGeo.country || foldPlaceName(savedGeo.country) === foldPlaceName(ip.country));
    // Same province / state: an IP lookup is often off by a city — keep theirs.
    if (sameRegion) return { geo: savedGeo, source: 'saved' };
    // Elsewhere: trust what they told us recently, else they have moved.
    if (await savedFactIsRecent(userId)) return { geo: savedGeo, source: 'saved' };
    return { geo: ipGeo, source: 'connection' };
  }
  if (savedGeo) return { geo: savedGeo, source: 'saved' };
  if (ipGeo) return { geo: ipGeo, source: 'connection' };
  return tzPlace();
}

// ── Public API ────────────────────────────────────────────────────────────────

const UNAVAILABLE: WeatherPayload = { available: false };

/**
 * Get location + current weather for a user. The forecast is cached 30 min per
 * place. Never throws — returns { available: false } on any failure.
 */
export async function getWeatherForUser(userId: string, opts: { clientIp?: string } = {}): Promise<WeatherPayload> {
  try {
    const place = await resolveWeatherPlace(userId, opts.clientIp);
    if (!place) return UNAVAILABLE;
    const numbers = await fetchForecastNumbers(place.geo);
    if (!numbers) return UNAVAILABLE; // transient forecast failure
    return {
      available: true,
      location: { name: place.geo.name, region: place.geo.admin1, country: place.geo.country },
      ...numbers,
      source: place.source,
    };
  } catch (err: any) {
    logger.warn(`weather.service: getWeatherForUser failed for ${userId}: ${err.message}`);
    return UNAVAILABLE;
  }
}

export default { getWeatherForUser };
