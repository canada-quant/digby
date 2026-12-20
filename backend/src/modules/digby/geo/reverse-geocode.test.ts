/**
 * geo/reverse-geocode — the OFFLINE city lookup behind the device location
 * signal (owner 2026-11-24). It reads the REAL bundled table: the point of the
 * module is that a coordinate becomes a city name with no network call, so a
 * mocked table would prove nothing.
 */
import { foldPlaceName, formatPlaceLabel, isValidCoordinate, nearestPlace, placesNamed } from './reverse-geocode';

describe('isValidCoordinate', () => {
  it('accepts real coordinates and rejects garbage, out-of-range values and the (0,0) placeholder', () => {
    expect(isValidCoordinate(48.43, -123.36)).toBe(true);
    expect(isValidCoordinate(0, 0)).toBe(false);
    expect(isValidCoordinate(91, 0)).toBe(false);
    expect(isValidCoordinate(10, 181)).toBe(false);
    expect(isValidCoordinate(NaN, 1)).toBe(false);
    expect(isValidCoordinate('48' as any, -123)).toBe(false);
    expect(isValidCoordinate(undefined, undefined)).toBe(false);
  });
});

describe('nearestPlace (bundled GeoNames table)', () => {
  it('resolves a city centre to the city, with region and country', async () => {
    const p = await nearestPlace(48.43, -123.36);
    expect(p).toMatchObject({ name: 'Victoria', region: 'British Columbia', country: 'Canada', countryCode: 'CA' });
    expect(p!.distanceKm).toBeLessThan(5);
  });

  it('names a suburb as itself and anchors it to the big city next door', async () => {
    const p = await nearestPlace(48.45, -123.3);
    expect(p).toMatchObject({ name: 'Oak Bay', region: 'British Columbia', country: 'Canada' });
    expect(p!.anchor?.name).toBe('Victoria');
    expect(formatPlaceLabel(p!)).toBe('Oak Bay (near Victoria), British Columbia, Canada');
  });

  it('covers small Canadian towns (the 1,000+ tier), so a remote user is not sent to a city 100 km away', async () => {
    const p = await nearestPlace(49.15, -125.91);
    expect(p).toMatchObject({ name: 'Tofino', region: 'British Columbia' });
  });

  it('resolves the f456ddd4 travel case (Palm Springs, California)', async () => {
    const p = await nearestPlace(33.83, -116.55);
    expect(p).toMatchObject({ name: 'Palm Springs', region: 'California', country: 'United States' });
  });

  it('says "about N km from" when the nearest place is far, and gives up over open ocean', async () => {
    // ~60 km west of Tofino, out at sea.
    const far = await nearestPlace(49.15, -126.75);
    expect(far).toBeDefined();
    expect(far!.distanceKm).toBeGreaterThan(30);
    expect(formatPlaceLabel(far!)).toMatch(/^about \d+ km from /);
    // The middle of the South Pacific: nothing within range.
    expect(await nearestPlace(-48.87, -123.39)).toBeUndefined();
  });

  it('returns undefined for an invalid coordinate instead of guessing', async () => {
    expect(await nearestPlace(0, 0)).toBeUndefined();
    expect(await nearestPlace(123, 500)).toBeUndefined();
  });

  it('handles the antimeridian (Fiji) without wrapping to the wrong hemisphere', async () => {
    const p = await nearestPlace(-17.8, 177.42);
    expect(p?.countryCode).toBe('FJ');
  });
});

describe('placesNamed', () => {
  it('finds every row with a name, largest first, accent- and case-insensitive', async () => {
    const victoria = await placesNamed('victoria');
    expect(victoria.length).toBeGreaterThan(3);
    expect(victoria.some(p => p.region === 'British Columbia' && p.countryCode === 'CA')).toBe(true);
    expect(victoria[0].popK).toBeGreaterThanOrEqual(victoria[victoria.length - 1].popK);
    expect((await placesNamed('MONTREAL')).some(p => p.region === 'Quebec')).toBe(true);
    expect(await placesNamed('')).toEqual([]);
    expect(await placesNamed('zzzz-no-such-place')).toEqual([]);
  });
});

describe('foldPlaceName', () => {
  it('folds accents, case and punctuation', () => {
    expect(foldPlaceName('  Québec, QC ')).toBe('quebec qc');
    expect(foldPlaceName('Saint-Jean-sur-Richelieu')).toBe('saint jean sur richelieu');
  });
});
