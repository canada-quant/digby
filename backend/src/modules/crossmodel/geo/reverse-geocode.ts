/**
 * OFFLINE reverse geocoder — coordinates → "City, Region, Country" from a
 * bundled city table (geo/city-gazetteer.json, built by
 * backend/scripts/build-city-gazetteer.ts from GeoNames, CC BY 4.0).
 *
 * WHY offline: the browser location feature shipped 2026-03 sent raw GPS
 * coordinates from the browser to OpenStreetMap; that is one of the two
 * reasons it was removed on 2026-10-16. Resolving the city HERE means a
 * coordinate never leaves Digby's own servers — the only thing any model or
 * third party ever sees is the city-level label.
 *
 * The table is ~3 MB and is loaded LAZILY on the first lookup (a dynamic
 * import, so tsc still copies the JSON into dist), then held as typed arrays.
 * A lookup is one linear scan over ~75,000 rows (well under a millisecond).
 *
 * Pure leaf: no I/O besides the one-time table load, never throws to callers.
 */

export interface GazetteerPlace {
  name: string;
  region?: string;
  country: string;
  countryCode: string;
  lat: number;
  lon: number;
  /** Population in thousands (min 1). */
  popK: number;
}

export interface NearestPlace extends GazetteerPlace {
  distanceKm: number;
  /** A much larger city close by ("Oak Bay" → Victoria), when there is one. */
  anchor?: { name: string; distanceKm: number };
}

interface Gazetteer {
  count: number;
  lats: Float32Array;
  lons: Float32Array;
  regionIdx: Uint16Array;
  popK: Uint32Array;
  names: string[];
  /** foldPlaceName(names[i]) — built lazily by placesNamed. */
  folded?: string[];
  /** `CC|Region name` per region index. */
  regions: string[];
  countries: Record<string, string>;
}

/** Beyond this the nearest city says nothing useful (open ocean, polar ice). */
const MAX_NEAREST_KM = 300;
/** Within this the place name IS where they are; beyond it we say "about N km from". */
const AT_PLACE_KM = 30;
/** A big neighbour within this radius is named as the anchor city. */
const ANCHOR_RADIUS_KM = 25;
const ANCHOR_MIN_POP_K = 100;
const ANCHOR_POP_RATIO = 5;
const EARTH_RADIUS_KM = 6371;
const DEG = Math.PI / 180;

let loading: Promise<Gazetteer | null> | null = null;

async function loadGazetteer(): Promise<Gazetteer | null> {
  if (!loading) {
    loading = (async () => {
      try {
        const mod: any = await import('./city-gazetteer.json');
        const data = mod?.default ?? mod;
        const rows: string[] = Array.isArray(data?.rows) ? data.rows : [];
        const n = rows.length;
        const g: Gazetteer = {
          count: n,
          lats: new Float32Array(n),
          lons: new Float32Array(n),
          regionIdx: new Uint16Array(n),
          popK: new Uint32Array(n),
          names: new Array<string>(n),
          regions: Array.isArray(data?.regions) ? data.regions : [],
          countries: data?.countries && typeof data.countries === 'object' ? data.countries : {},
        };
        for (let i = 0; i < n; i++) {
          const p = rows[i].split('|');
          g.lats[i] = Number(p[0]);
          g.lons[i] = Number(p[1]);
          g.names[i] = p[2];
          g.regionIdx[i] = Number(p[3]);
          g.popK[i] = Number(p[4]) || 1;
        }
        return n > 0 ? g : null;
      } catch {
        return null;
      }
    })();
  }
  return loading;
}

function placeAt(g: Gazetteer, i: number): GazetteerPlace {
  const [cc, region] = (g.regions[g.regionIdx[i]] ?? '|').split('|');
  return {
    name: g.names[i],
    region: region || undefined,
    country: g.countries[cc] || cc,
    countryCode: cc,
    lat: g.lats[i],
    lon: g.lons[i],
    popK: g.popK[i],
  };
}

/** Signed longitude difference in degrees, wrapped to [-180, 180). */
function lonDelta(a: number, b: number): number {
  return ((a - b + 540) % 360) - 180;
}

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = (lat2 - lat1) * DEG;
  const dLon = lonDelta(lon2, lon1) * DEG;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * DEG) * Math.cos(lat2 * DEG) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** True for a usable coordinate pair. (0,0) is the classic "no fix" placeholder. */
export function isValidCoordinate(lat: unknown, lon: unknown): lat is number {
  return typeof lat === 'number' && typeof lon === 'number'
    && Number.isFinite(lat) && Number.isFinite(lon)
    && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180
    && !(lat === 0 && lon === 0);
}

/**
 * The populated place nearest to a coordinate, or undefined when the
 * coordinate is invalid, the table failed to load, or nothing lies within
 * MAX_NEAREST_KM. Never throws.
 */
export async function nearestPlace(lat: number, lon: number): Promise<NearestPlace | undefined> {
  if (!isValidCoordinate(lat, lon)) return undefined;
  const g = await loadGazetteer();
  if (!g) return undefined;

  // Equirectangular ranking (cheap, monotone with true distance at city scale).
  const cosLat = Math.cos(lat * DEG);
  let best = -1;
  let bestD2 = Infinity;
  for (let i = 0; i < g.count; i++) {
    const dy = g.lats[i] - lat;
    if (dy > 4 || dy < -4) continue; // > ~440 km north/south: never the answer
    const dx = lonDelta(g.lons[i], lon) * cosLat;
    const d2 = dx * dx + dy * dy;
    if (d2 < bestD2) { bestD2 = d2; best = i; }
  }
  if (best < 0) return undefined;
  const distanceKm = haversineKm(lat, lon, g.lats[best], g.lons[best]);
  if (distanceKm > MAX_NEAREST_KM) return undefined;

  const place = placeAt(g, best);
  // Anchor: the largest much-bigger city close by, so a suburb reads in context.
  let anchor = -1;
  const minAnchorPop = Math.max(ANCHOR_MIN_POP_K, place.popK * ANCHOR_POP_RATIO);
  const latWindow = ANCHOR_RADIUS_KM / 111;
  for (let i = 0; i < g.count; i++) {
    if (i === best || g.popK[i] < minAnchorPop) continue;
    const dy = g.lats[i] - lat;
    if (dy > latWindow || dy < -latWindow) continue;
    if (haversineKm(lat, lon, g.lats[i], g.lons[i]) > ANCHOR_RADIUS_KM) continue;
    if (anchor < 0 || g.popK[i] > g.popK[anchor]) anchor = i;
  }
  return {
    ...place,
    distanceKm: Math.round(distanceKm * 10) / 10,
    ...(anchor >= 0
      ? { anchor: { name: g.names[anchor], distanceKm: Math.round(haversineKm(lat, lon, g.lats[anchor], g.lons[anchor]) * 10) / 10 } }
      : {}),
  };
}

/** "Oak Bay (near Victoria), British Columbia, Canada" / "about 80 km from Tofino, British Columbia, Canada". */
export function formatPlaceLabel(p: NearestPlace): string {
  const tail = [p.region, p.country].filter(Boolean).join(', ');
  if (p.distanceKm > AT_PLACE_KM) {
    return `about ${Math.round(p.distanceKm / 10) * 10} km from ${p.name}${tail ? `, ${tail}` : ''}`;
  }
  const head = p.anchor && p.anchor.name !== p.name ? `${p.name} (near ${p.anchor.name})` : p.name;
  return `${head}${tail ? `, ${tail}` : ''}`;
}

/** Accent- and case-insensitive key for comparing place names. */
export function foldPlaceName(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * Every table row with this name (accent/case-insensitive), largest first.
 * Used to tell whether a saved free-text city sits in the same region as a
 * live signal. Never throws; [] when the table is unavailable.
 */
export async function placesNamed(name: string): Promise<GazetteerPlace[]> {
  const key = foldPlaceName(name || '');
  if (!key) return [];
  const g = await loadGazetteer();
  if (!g) return [];
  // Folded names are built once (≈50 ms) and kept: this runs on a chat turn's
  // hot path, where folding 75,000 names per call would block the event loop.
  if (!g.folded) g.folded = g.names.map(foldPlaceName);
  const out: GazetteerPlace[] = [];
  for (let i = 0; i < g.count; i++) {
    if (g.folded[i] === key) out.push(placeAt(g, i));
  }
  return out.sort((a, b) => b.popK - a.popK);
}

/** Test seam: drop the loaded table. */
export function __resetGazetteerForTests(): void {
  loading = null;
}
