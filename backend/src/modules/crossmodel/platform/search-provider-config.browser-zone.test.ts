/**
 * PR #43 (browser zone, re-based on main 2026-11-19) — the browser-zone legs
 * of the search-provider config: the save path (column write + refusals with
 * the SAME rigor main's #41 pinned for the serp zone: nonexistent zones are
 * REFUSED, not silently saved), the status surface, and the next-store
 * derivation (a key rotation alone must never trip on the stored zone).
 *
 * The zone probe is MOCKED at the probeAccountZones edge (the only network
 * call in these paths); everything else — the AES round trip, the resolver
 * chain, the prisma edge — runs real. Mirrors search-provider-config.serp-zone.test.ts.
 */

jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    searchProviderConfig: {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      deleteMany: jest.fn(),
    },
  },
}));

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('./brightdata-zone', () => {
  const actual = jest.requireActual('./brightdata-zone');
  return { ...actual, probeAccountZones: jest.fn() };
});

import prisma from '../../../config/database';
import { probeAccountZones } from './brightdata-zone';
import type { ActiveZone } from './brightdata-zone';
import {
  resolveStoreBrightDataCredentials,
  getWebSearchConfigStatus,
  saveWebSearchConfig,
  SEARCH_PROVIDER_BRIGHTDATA,
  __clearSearchCredsCache,
} from './search-provider-config';
import { encryptValue } from '../coding/credentials.service';
import { __resetSearchConfigStateForTest } from './search-config-state';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-0123456789abcdef-browserzone';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://test:test@localhost:5432/test';

const mockedRow = prisma.searchProviderConfig as jest.Mocked<typeof prisma.searchProviderConfig>;
const mockedProbe = probeAccountZones as jest.MockedFunction<typeof probeAccountZones>;

function makeRow(over: Partial<{ apiKeyEnc: string; zone: string | null; serpZone: string | null; browserZone: string | null; enabled: boolean }> = {}) {
  return {
    id: 'row-1',
    provider: SEARCH_PROVIDER_BRIGHTDATA,
    apiKeyEnc: over.apiKeyEnc ?? encryptValue('brd-store-key-xyz'),
    zone: over.zone ?? null,
    serpZone: over.serpZone ?? null,
    browserZone: over.browserZone ?? null,
    enabled: over.enabled ?? true,
    updatedBy: 'admin@edge.local',
    createdAt: new Date('2026-11-15T00:00:00Z'),
    updatedAt: new Date('2026-11-15T00:00:00Z'),
  };
}

const ZONES: ActiveZone[] = [
  { name: 'web_unlocker1', type: 'unblocker' },
  { name: 'mcp_serp', type: 'serp' },
  { name: 'scraping_browser1', type: 'browser_api' },
];

describe('search-provider-config BROWSER zone (PR #43) — store legs', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    __clearSearchCredsCache();
    __resetSearchConfigStateForTest();
    delete process.env.BRIGHTDATA_API_TOKEN;
    delete process.env.BRIGHTDATA_WEB_UNLOCKER_ZONE;
    delete process.env.BRIGHTDATA_SERP_ZONE;
    delete process.env.BRIGHTDATA_BROWSER_ZONE;
    // default: probe unreachable — the best-effort contract (save unverified)
    mockedProbe.mockResolvedValue({ ok: false, zones: [], reason: 'offline test default' });
  });

  afterEach(() => {
    delete process.env.BRIGHTDATA_API_TOKEN;
    delete process.env.BRIGHTDATA_WEB_UNLOCKER_ZONE;
    delete process.env.BRIGHTDATA_SERP_ZONE;
    delete process.env.BRIGHTDATA_BROWSER_ZONE;
  });

  describe('resolveStoreBrightDataCredentials — the browserZone column rides the store leg', () => {
    it('carries the stored browserZone through the store resolution', async () => {
      mockedRow.findUnique.mockResolvedValue(makeRow({ browserZone: 'scraping_browser1' }) as any);
      const store = await resolveStoreBrightDataCredentials();
      expect(store?.browserZone).toBe('scraping_browser1');
    });

    it('null browserZone stays null (no gateway zone configured)', async () => {
      mockedRow.findUnique.mockResolvedValue(makeRow({ browserZone: null }) as any);
      const store = await resolveStoreBrightDataCredentials();
      expect(store?.browserZone).toBeNull();
    });
  });

  describe('saveWebSearchConfig — browserZone column + refusals', () => {
    it('writes the browserZone column on save (update leg)', async () => {
      mockedRow.findUnique.mockResolvedValue(makeRow() as any);
      mockedRow.update.mockResolvedValue(makeRow({ browserZone: 'scraping_browser1' }) as any);
      await saveWebSearchConfig({ browserZone: 'scraping_browser1' }, 'admin@edge.local');
      expect(mockedRow.update).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ browserZone: 'scraping_browser1' }),
      }));
      // the returned status re-reads the store row (still the pre-save mock) —
      // the column write is asserted above, same contract as the serp suite.
    });

    it('REFUSES a browser zone that does not exist on the account (the b1-class guard, browser leg)', async () => {
      // unique apiKey per call — the probe cache would otherwise serve the
      // beforeEach's ok:false default for the repeated stored token (same
      // contract note as the serp suite's refusal test).
      mockedProbe.mockResolvedValue({ ok: true, zones: ZONES, reason: null } as any);
      await expect(saveWebSearchConfig({ apiKey: 'brd-key-typo-browser', browserZone: 'typo_zone' }, 'admin@edge.local'))
        .rejects.toThrow(/Browser zone "typo_zone" does not exist/);
      expect(mockedRow.create).not.toHaveBeenCalled();
      expect(mockedRow.update).not.toHaveBeenCalled();
    });

    it('REFUSES a zone that exists but is not browser_api-type (names the account\'s browser zones)', async () => {
      mockedRow.findUnique.mockResolvedValue(makeRow() as any);
      mockedProbe.mockResolvedValue({ ok: true, zones: ZONES, reason: null } as any);
      await expect(saveWebSearchConfig({ browserZone: 'mcp_serp' }, 'admin@edge.local'))
        .rejects.toThrow(/is a serp-type zone, not a Scraping Browser zone/);
      expect(mockedRow.update).not.toHaveBeenCalled();
    });

    it('ALLOWS a browser zone when the probe is unreachable (best-effort, save unverified)', async () => {
      mockedRow.findUnique.mockResolvedValue(makeRow() as any);
      mockedRow.update.mockResolvedValue(makeRow({ browserZone: 'scraping_browser1' }) as any);
      await expect(saveWebSearchConfig({ browserZone: 'scraping_browser1' }, 'admin@edge.local')).resolves.toBeTruthy();
      expect(mockedRow.update).toHaveBeenCalled();
    });

    it('API-KEY-ONLY rotation is never blocked by the browser-zone check (next-store derivation)', async () => {
      mockedRow.findUnique.mockResolvedValue(makeRow({ browserZone: 'scraping_browser1' }) as any);
      mockedProbe.mockResolvedValue({ ok: true, zones: ZONES, reason: null } as any);
      await expect(saveWebSearchConfig({ apiKey: 'brd-new-key-rotated' }, 'admin@edge.local')).resolves.toBeTruthy();
    });

    it('ALLOWS clearing the browser zone (null) — the gateway falls back to its env value', async () => {
      mockedRow.findUnique.mockResolvedValue(makeRow({ browserZone: 'scraping_browser1' }) as any);
      mockedRow.update.mockResolvedValue(makeRow() as any);
      await expect(saveWebSearchConfig({ browserZone: '' }, 'admin@edge.local')).resolves.toBeTruthy();
      // the status re-reads the store row (still mocked with the old value) —
      // assert on the WRITE the save performed, like the serp suite does.
      expect(mockedRow.update).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ browserZone: null }),
      }));
    });

    it('rejects a malformed browser zone (the shared ZONE_RE)', async () => {
      mockedRow.findUnique.mockResolvedValue(makeRow() as any);
      await expect(saveWebSearchConfig({ browserZone: 'bad zone!' }, 'admin@edge.local'))
        .rejects.toThrow(/browserZone must be 1-64 chars/);
    });
  });

  describe('getWebSearchConfigStatus — the browser surface', () => {
    it('reports resolvedBrowserZone/browserZoneType for a real browser zone', async () => {
      mockedRow.findUnique.mockResolvedValue(makeRow({ browserZone: 'scraping_browser1' }) as any);
      mockedProbe.mockResolvedValue({ ok: true, zones: ZONES, reason: null } as any);
      const status = await getWebSearchConfigStatus();
      expect(status.resolvedBrowserZone).toBe('scraping_browser1');
      expect(status.browserZoneType).toBe('browser_api');
      expect(status.activeBrowserZones).toEqual(['scraping_browser1']);
    });

    it('falls back: resolvedBrowserZone = env BRIGHTDATA_BROWSER_ZONE when the store is null', async () => {
      mockedRow.findUnique.mockResolvedValue(makeRow({ browserZone: null }) as any);
      process.env.BRIGHTDATA_BROWSER_ZONE = 'env-browser-zone';
      const status = await getWebSearchConfigStatus();
      expect(status.resolvedBrowserZone).toBe('env-browser-zone');
    });

    it('store browserZone beats env BRIGHTDATA_BROWSER_ZONE (store precedence)', async () => {
      mockedRow.findUnique.mockResolvedValue(makeRow({ browserZone: 'scraping_browser1' }) as any);
      process.env.BRIGHTDATA_BROWSER_ZONE = 'env-browser-zone';
      mockedProbe.mockResolvedValue({ ok: true, zones: ZONES, reason: null } as any);
      const status = await getWebSearchConfigStatus();
      expect(status.resolvedBrowserZone).toBe('scraping_browser1');
    });

    it('null browser zone everywhere → resolvedBrowserZone null, type null, empty picker', async () => {
      mockedRow.findUnique.mockResolvedValue(makeRow({ browserZone: null }) as any);
      const status = await getWebSearchConfigStatus();
      expect(status.resolvedBrowserZone).toBeNull();
      expect(status.browserZoneType).toBeNull();
      expect(status.activeBrowserZones).toEqual([]);
    });

    it('a STORED browser zone that does not exist reports type null (honest verdict, not a crash)', async () => {
      mockedRow.findUnique.mockResolvedValue(makeRow({ browserZone: 'gone_zone' }) as any);
      mockedProbe.mockResolvedValue({ ok: true, zones: ZONES, reason: null } as any);
      const status = await getWebSearchConfigStatus();
      expect(status.resolvedBrowserZone).toBe('gone_zone');
      expect(status.browserZoneType).toBeNull();
    });
  });
});
