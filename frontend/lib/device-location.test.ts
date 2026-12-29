/**
 * lib/device-location — WHEN the browser may be asked for a location, and
 * what leaves the device (owner 2026-11-24).
 *
 * The rules this pins:
 *   - never on a page load unless location is ALREADY allowed (no prompt on
 *     first visit — that is why the feature was removed on 2026-10-16);
 *   - a local question may raise the prompt, but a dismissed prompt is not
 *     raised again for 7 days;
 *   - a click on the location chip always may, unless the browser blocks it;
 *   - only a coordinate rounded to 2 decimals (~1 km) is ever held or sent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ASK_BACKOFF_MS,
  DEVICE_FIX_MAX_AGE_MS,
  __setDeviceFixForTests,
  clientTimezone,
  currentDeviceFix,
  deviceGeoParam,
  mayAskBrowser,
  requestDeviceFix,
  roundFix,
} from './device-location';

const NOW = 1_800_000_000_000;

describe('mayAskBrowser', () => {
  it('a page load never raises a prompt — it only refreshes when already granted', () => {
    expect(mayAskBrowser('load', 'prompt', 0, NOW)).toBe(false);
    expect(mayAskBrowser('load', 'granted', 0, NOW)).toBe(true);
    expect(mayAskBrowser('load', 'denied', 0, NOW)).toBe(false);
    expect(mayAskBrowser('load', 'unsupported', 0, NOW)).toBe(false);
  });
  it('a local question may raise the prompt once, then backs off for 7 days after a dismissal', () => {
    expect(mayAskBrowser('local_question', 'prompt', 0, NOW)).toBe(true);
    expect(mayAskBrowser('local_question', 'prompt', NOW - 60_000, NOW)).toBe(false);
    expect(mayAskBrowser('local_question', 'prompt', NOW - ASK_BACKOFF_MS - 1, NOW)).toBe(true);
    expect(mayAskBrowser('local_question', 'granted', NOW - 60_000, NOW)).toBe(true);
  });
  it('a click on the chip always may — unless the browser has location blocked', () => {
    expect(mayAskBrowser('user', 'prompt', NOW - 60_000, NOW)).toBe(true);
    expect(mayAskBrowser('user', 'denied', 0, NOW)).toBe(false);
  });
  it('the user said no ⇒ nothing asks again, whatever the reason', () => {
    for (const reason of ['load', 'local_question', 'user'] as const) {
      expect(mayAskBrowser(reason, 'denied', 0, NOW)).toBe(false);
    }
  });
});

describe('roundFix — only ~1 km precision ever leaves the device', () => {
  it('rounds to 2 decimals', () => {
    expect(roundFix(48.428421, -123.365644, NOW)).toEqual({ lat: 48.43, lon: -123.37, at: NOW });
  });
  it('rejects out-of-range values and the (0,0) placeholder', () => {
    expect(roundFix(0, 0)).toBeNull();
    expect(roundFix(91, 0)).toBeNull();
    expect(roundFix(10, 181)).toBeNull();
    expect(roundFix(NaN, 1)).toBeNull();
  });
});

describe('the held fix', () => {
  afterEach(() => __setDeviceFixForTests(null));
  it('rides a send as "lat,lon" only while it is fresh', () => {
    expect(deviceGeoParam(NOW)).toBeUndefined();
    __setDeviceFixForTests({ lat: 48.43, lon: -123.37, at: NOW });
    expect(deviceGeoParam(NOW + 60_000)).toBe('48.43,-123.37');
    expect(currentDeviceFix(NOW + DEVICE_FIX_MAX_AGE_MS + 1)).toBeNull();
    expect(deviceGeoParam(NOW + DEVICE_FIX_MAX_AGE_MS + 1)).toBeUndefined();
  });
});

describe('requestDeviceFix', () => {
  const asked = new Map<string, string>();
  const stubBrowser = (state: 'granted' | 'prompt' | 'denied', position: { latitude: number; longitude: number } | null) => {
    const getCurrentPosition = vi.fn((ok: (p: any) => void, fail: (e: any) => void) => {
      if (position) ok({ coords: position });
      else fail({ code: 1 });
    });
    vi.stubGlobal('navigator', { geolocation: { getCurrentPosition }, permissions: { query: vi.fn(async () => ({ state })) } });
    vi.stubGlobal('window', {});
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => asked.get(k) ?? null,
      setItem: (k: string, v: string) => { asked.set(k, v); },
    });
    return getCurrentPosition;
  };
  beforeEach(() => { asked.clear(); __setDeviceFixForTests(null); });
  afterEach(() => { vi.unstubAllGlobals(); __setDeviceFixForTests(null); });

  it('on load with permission UNDECIDED the browser is not touched at all', async () => {
    const getCurrentPosition = stubBrowser('prompt', { latitude: 48.428421, longitude: -123.365644 });
    expect(await requestDeviceFix('load')).toBeNull();
    expect(getCurrentPosition).not.toHaveBeenCalled();
  });

  it('on load with permission already granted it refreshes silently and holds the rounded fix', async () => {
    stubBrowser('granted', { latitude: 48.428421, longitude: -123.365644 });
    const fix = await requestDeviceFix('load');
    expect(fix).toMatchObject({ lat: 48.43, lon: -123.37 });
    expect(deviceGeoParam()).toBe('48.43,-123.37');
  });

  it('a local question asks; a decline is remembered so the next local question does not ask again', async () => {
    const getCurrentPosition = stubBrowser('prompt', null);
    expect(await requestDeviceFix('local_question')).toBeNull();
    expect(getCurrentPosition).toHaveBeenCalledTimes(1);
    expect(await requestDeviceFix('local_question')).toBeNull();
    expect(getCurrentPosition).toHaveBeenCalledTimes(1); // backed off
    // …but an explicit click on the chip may still ask.
    expect(await requestDeviceFix('user')).toBeNull();
    expect(getCurrentPosition).toHaveBeenCalledTimes(2);
  });

  it('never asks once the browser reports the permission as denied', async () => {
    const getCurrentPosition = stubBrowser('denied', { latitude: 48.4, longitude: -123.3 });
    expect(await requestDeviceFix('user')).toBeNull();
    expect(await requestDeviceFix('local_question')).toBeNull();
    expect(getCurrentPosition).not.toHaveBeenCalled();
  });

  it('resolves null (never throws) where there is no geolocation API', async () => {
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('window', {});
    expect(await requestDeviceFix('user')).toBeNull();
  });
});

describe('clientTimezone', () => {
  it('returns the device IANA zone without needing any permission', () => {
    expect(clientTimezone()).toMatch(/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$/);
  });
});
