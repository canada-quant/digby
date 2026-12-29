/**
 * Device location — the browser's own location signal, asked for ONLY when it
 * helps and never on first visit (owner 2026-11-24).
 *
 * History: the 2026-03 feature asked on every load and reverse-geocoded in
 * the browser through OpenStreetMap; it died silently on 2026-07-21 when the
 * app's own `Permissions-Policy` became `geolocation=()` and was deleted on
 * 2026-10-16. It is back with three differences:
 *
 *   1. WHEN the browser is asked. Never on page load. Only
 *        - 'local_question': the server said this turn's question depends on
 *          where the user is (a `location_request` stream event), or
 *        - 'user': they clicked the location chip on the home header.
 *      On load ('load') the fix is refreshed SILENTLY and only when the
 *      browser reports the permission as already granted.
 *   2. WHAT leaves the device: a coordinate rounded to 2 decimals (~1 km).
 *      The city name is resolved on Digby's own servers — nothing is sent to
 *      a third-party geocoder from here.
 *   3. They can always say no. A decline is remembered (the browser's own
 *      'denied' state, plus a 7-day back-off after a dismissed prompt), and
 *      the server keeps answering from the connection's approximate area.
 *
 * Pure browser module: no React, no API calls (the page reports the fix).
 */

export interface DeviceFix {
  lat: number;
  lon: number;
  /** ms epoch the browser produced the fix. */
  at: number;
}

export type GeoPermission = 'granted' | 'prompt' | 'denied' | 'unsupported';
export type LocationAskReason = 'load' | 'local_question' | 'user';

/** A fix this recent rides along with a send. */
export const DEVICE_FIX_MAX_AGE_MS = 30 * 60 * 1000;
/** After a dismissed prompt, do not raise one again for this long (a click on the chip always may). */
export const ASK_BACKOFF_MS = 7 * 24 * 60 * 60 * 1000;
const ASKED_KEY = 'dg:geo:asked';
const POSITION_TIMEOUT_MS = 12_000;

let current: DeviceFix | null = null;
let inFlight: Promise<DeviceFix | null> | null = null;

const round2 = (n: number): number => Math.round(n * 100) / 100;

export function roundFix(lat: number, lon: number, at: number = Date.now()): DeviceFix | null {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  if (lat === 0 && lon === 0) return null; // the classic "no fix" placeholder
  return { lat: round2(lat), lon: round2(lon), at };
}

/** The held fix when it is still fresh, else null. */
export function currentDeviceFix(now: number = Date.now()): DeviceFix | null {
  return current && now - current.at <= DEVICE_FIX_MAX_AGE_MS ? current : null;
}

/** "48.43,-123.36" for the stream URL, or undefined when there is no fresh fix. */
export function deviceGeoParam(now: number = Date.now()): string | undefined {
  const fix = currentDeviceFix(now);
  return fix ? `${fix.lat},${fix.lon}` : undefined;
}

/** The device's IANA time zone ("America/Vancouver"). Needs no permission. */
export function clientTimezone(): string | undefined {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof tz === 'string' && tz ? tz : undefined;
  } catch {
    return undefined;
  }
}

export async function geoPermission(): Promise<GeoPermission> {
  if (typeof navigator === 'undefined' || !navigator.geolocation) return 'unsupported';
  try {
    const status = await navigator.permissions?.query({ name: 'geolocation' as PermissionName });
    if (status?.state === 'granted' || status?.state === 'denied' || status?.state === 'prompt') return status.state;
  } catch { /* Permissions API missing (older Safari): unknown ⇒ treat as 'prompt' */ }
  return 'prompt';
}

function readAskedAt(): number {
  try { return Number(localStorage.getItem(ASKED_KEY)) || 0; } catch { return 0; }
}
function writeAskedAt(ts: number): void {
  try { localStorage.setItem(ASKED_KEY, String(ts)); } catch { /* private mode */ }
}

/**
 * May the browser be asked now, for this reason? Pure — exported for tests.
 *   load            → only when already granted (never raises a prompt);
 *   local_question  → when granted, or when undecided and not asked recently;
 *   user            → unless the browser has it blocked.
 */
export function mayAskBrowser(reason: LocationAskReason, permission: GeoPermission, askedAt: number, now: number = Date.now()): boolean {
  if (permission === 'unsupported' || permission === 'denied') return false;
  if (permission === 'granted') return true;
  if (reason === 'load') return false;
  if (reason === 'user') return true;
  return now - askedAt > ASK_BACKOFF_MS;
}

function readPosition(): Promise<DeviceFix | null> {
  return new Promise(resolve => {
    try {
      navigator.geolocation.getCurrentPosition(
        pos => resolve(roundFix(pos.coords.latitude, pos.coords.longitude)),
        () => resolve(null),
        // City level is all we need: no GPS warm-up, and a recent fix is fine.
        { enableHighAccuracy: false, maximumAge: 10 * 60 * 1000, timeout: POSITION_TIMEOUT_MS },
      );
    } catch {
      resolve(null);
    }
  });
}

/**
 * Get a device fix if the rules above allow asking the browser. Resolves null
 * when they do not, when the user says no, or when the browser has no fix —
 * never rejects. Concurrent callers share one browser request.
 */
export async function requestDeviceFix(reason: LocationAskReason): Promise<DeviceFix | null> {
  if (typeof window === 'undefined') return null;
  if (inFlight) return inFlight;
  inFlight = (async () => {
    const permission = await geoPermission();
    if (!mayAskBrowser(reason, permission, readAskedAt())) return null;
    const willPrompt = permission !== 'granted';
    const fix = await readPosition();
    if (fix) {
      current = fix;
    } else if (willPrompt) {
      // Declined, dismissed or timed out: do not raise the prompt again for a while.
      writeAskedAt(Date.now());
    }
    return fix;
  })();
  try {
    return await inFlight;
  } finally {
    inFlight = null;
  }
}

/** Forget the held fix (sign-out, or the user turned location off). */
export function clearDeviceFix(): void {
  current = null;
}

/** Test seam. */
export function __setDeviceFixForTests(fix: DeviceFix | null): void {
  current = fix;
  inFlight = null;
}
