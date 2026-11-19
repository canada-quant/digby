/**
 * PR #41 (reviewer b2, 2026-11-16) — the SERP-zone legs of the search-provider
 * config: store-leg resolution precedence, the save path (column write +
 * refusals), and the status surface. The ENV leg is pinned in
 * brightdata-direct.test.ts; this suite pins the STORE legs, which the PR
 * originally shipped without coverage — the gap that hid b1 (a nonexistent
 * serp zone saved cleanly).
 *
 * The zone probe is MOCKED at the probeAccountZones edge (the only network
 * call in these paths); everything else — the AES round trip, the resolver
 * chain, the prisma edge — runs real, same contract as 6f4d42f2.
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
  resolveSearchCredentials,
  resolveStoreBrightDataCredentials,
  getWebSearchConfigStatus,
  saveWebSearchConfig,
  SEARCH_PROVIDER_BRIGHTDATA,
  __clearSearchCredsCache,
} from './search-provider-config';
import { encryptValue } from '../coding/credentials.service';
import { __resetSearchConfigStateForTest } from './search-config-state';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-0123456789abcdef-serpzone';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://test:test@localhost:5432/test';

const mockedRow = prisma.searchProviderConfig as jest.Mocked<typeof prisma.searchProviderConfig>;
const mockedProbe = probeAccountZones as jest.MockedFunction<typeof probeAccountZones>;

function makeRow(over: Partial<{ apiKeyEnc: string; zone: string | null; serpZone: string | null; enabled: boolean }> = {}) {
  return {
    id: 'row-1',
    provider: SEARCH_PROVIDER_BRIGHTDATA,
    apiKeyEnc: over.apiKeyEnc ?? encryptValue('brd-store-key-xyz'),
    zone: over.zone ?? null,
    serpZone: over.serpZone ?? null,
    enabled: over.enabled ?? true,
    updatedBy: 'admin@edge.local',
    createdAt: new Date('2026-11-15T00:00:00Z'),
    updatedAt: new Date('2026-11-15T00:00:00Z'),
  };
}

const ZONES: ActiveZone[] = [
  { name: 'web_unlocker1', type: 'unblocker' },
  { name: 'mcp_serp', type: 'serp' },
];

describe('search-provider-config SERP zone (PR #41 / reviewer b2) — store legs', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    __clearSearchCredsCache();
    __resetSearchConfigStateForTest();
    delete process.env.BRIGHTDATA_API_TOKEN;
    delete process.env.BRIGHTDATA_WEB_UNLOCKER_ZONE;
    delete process.env.BRIGHTDATA_SERP_ZONE;
    // default: probe unreachable — the best-effort contract (save unverified)
    mockedProbe.mockResolvedValue({ ok: false, zones: [], reason: 'offline test default' });
  });

  afterEach(() => {
    delete process.env.BRIGHTDATA_API_TOKEN;
    delete process.env.BRIGHTDATA_WEB_UNLOCKER_ZONE;
    delete process.env.BRIGHTDATA_SERP_ZONE;
  });

  describe('store-leg resolution precedence (resolveSerpZone)', () => {
    it('a stored serpZone beats env BRIGHTDATA_SERP_ZONE on the store leg', async () => {
      mockedRow.findUnique.mockResolvedValue(makeRow({ zone: 'store_unlocker', serpZone: 'store_serp' }) as any);
      process.env.BRIGHTDATA_SERP_ZONE = 'env_serp';
      const creds = await resolveSearchCredentials();
      expect(creds!.source).toBe('store');
      expect(creds!.zone).toBe('store_unlocker');
      expect(creds!.serpZone).toBe('store_serp');
    });

    it('a NULL stored serpZone falls back to env BRIGHTDATA_SERP_ZONE', async () => {
      mockedRow.findUnique.mockResolvedValue(makeRow({ zone: 'store_unlocker', serpZone: null }) as any);
      process.env.BRIGHTDATA_SERP_ZONE = 'env_serp';
      const creds = await resolveSearchCredentials();
      expect(creds!.serpZone).toBe('env_serp');
    });

    it('no serp zone anywhere → the unlocker wire zone (legacy behavior)', async () => {
      mockedRow.findUnique.mockResolvedValue(makeRow({ zone: 'store_unlocker' }) as any);
      const creds = await resolveSearchCredentials();
      expect(creds!.serpZone).toBe('store_unlocker');
    });

    it('resolveStoreBrightDataCredentials carries the stored serpZone through', async () => {
      mockedRow.findUnique.mockResolvedValue(makeRow({ serpZone: 'store_serp' }) as any);
      const store = await resolveStoreBrightDataCredentials();
      expect(store!.serpZone).toBe('store_serp');
    });

    it('env token ⇒ the STORED serpZone can never reach the wire (env zones only)', async () => {
      mockedRow.findUnique.mockResolvedValue(makeRow({ serpZone: 'store_serp' }) as any);
      process.env.BRIGHTDATA_API_TOKEN = 'brd-env-token';
      const creds = await resolveSearchCredentials();
      expect(creds!.source).toBe('env');
      expect(creds!.serpZone).not.toBe('store_serp');
      expect(mockedRow.findUnique).not.toHaveBeenCalled();
    });
  });

  describe('saveWebSearchConfig — serpZone column + refusals', () => {
    it('writes the serpZone column on save (update leg)', async () => {
      mockedRow.findUnique.mockResolvedValue(makeRow() as any);
      mockedRow.update.mockResolvedValue(makeRow({ serpZone: 'mcp_serp' }) as any);
      await saveWebSearchConfig({ apiKey: 'brd-new-key', serpZone: 'mcp_serp' }, 'admin@edge.local');
      expect(mockedRow.update).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ serpZone: 'mcp_serp' }),
      }));
    });

    it('REFUSES a serp zone that does not exist on the account (reviewer b1)', async () => {
      mockedProbe.mockResolvedValue({ ok: true, zones: ZONES });
      // probe cache would serve the previous ok:false — skip by unique token per call
      await expect(saveWebSearchConfig({ apiKey: 'brd-key-typo', serpZone: 'mcP_serp' }, 'admin@edge.local'))
        .rejects.toThrow(/does not exist on this Bright Data account/);
      expect(mockedRow.create).not.toHaveBeenCalled();
      expect(mockedRow.update).not.toHaveBeenCalled();
    });

    it('REFUSES a zone that exists but is not serp-type', async () => {
      mockedProbe.mockResolvedValue({ ok: true, zones: ZONES });
      await expect(saveWebSearchConfig({ apiKey: 'brd-key-unlock', serpZone: 'web_unlocker1' }, 'admin@edge.local'))
        .rejects.toThrow(/not a SERP zone/);
    });

    it('ALLOWS a serp zone when the probe is unreachable (best-effort, save unverified)', async () => {
      mockedProbe.mockResolvedValue({ ok: false, zones: [], reason: 'provider unreachable' });
      mockedRow.findUnique.mockResolvedValue(makeRow() as any);
      mockedRow.update.mockResolvedValue(makeRow({ serpZone: 'mcp_serp' }) as any);
      await expect(saveWebSearchConfig({ serpZone: 'mcp_serp' }, 'admin@edge.local')).resolves.toBeTruthy();
      expect(mockedRow.update).toHaveBeenCalled();
    });

    it('API-KEY-ONLY rotation is never blocked by the serp-zone check (re-review blocker 1)', async () => {
      // The store row has a VALID serp zone; the operator rotates only the key
      // (serpZone omitted). Pre-fix this threw `Search zone "undefined"...`.
      mockedProbe.mockResolvedValue({ ok: true, zones: ZONES });
      mockedRow.findUnique.mockResolvedValue(makeRow({ zone: 'web_unlocker1', serpZone: 'mcp_serp' }) as any);
      mockedRow.update.mockResolvedValue(makeRow({ serpZone: 'mcp_serp' }) as any);
      await expect(saveWebSearchConfig({ apiKey: 'brd-rotated-key' }, 'admin@edge.local')).resolves.toBeTruthy();
      expect(mockedRow.update).toHaveBeenCalled();
    });

    it('API-KEY-ONLY rotation with NO stored serp zone also saves clean', async () => {
      mockedProbe.mockResolvedValue({ ok: true, zones: ZONES });
      mockedRow.findUnique.mockResolvedValue(makeRow({ serpZone: null }) as any);
      mockedRow.update.mockResolvedValue(makeRow() as any);
      await expect(saveWebSearchConfig({ apiKey: 'brd-rotated-key-2' }, 'admin@edge.local')).resolves.toBeTruthy();
    });

    it('a key rotation onto an account where the STORED serp zone does not exist is refused (the b1 guard, correctly derived)', async () => {
      mockedProbe.mockResolvedValue({ ok: true, zones: ZONES }); // no 'gone_serp' on the new account
      mockedRow.findUnique.mockResolvedValue(makeRow({ zone: 'web_unlocker1', serpZone: 'gone_serp' }) as any);
      await expect(saveWebSearchConfig({ apiKey: 'brd-rotated-key-3' }, 'admin@edge.local'))
        .rejects.toThrow(/"gone_serp" does not exist on this Bright Data account/);
    });

    it('ALLOWS clearing the serp zone (null) — search rides the unlocker zone', async () => {
      mockedRow.findUnique.mockResolvedValue(makeRow({ serpZone: 'mcp_serp' }) as any);
      mockedRow.update.mockResolvedValue(makeRow() as any);
      await expect(saveWebSearchConfig({ serpZone: '' }, 'admin@edge.local')).resolves.toBeTruthy();
      expect(mockedRow.update).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ serpZone: null }),
      }));
    });
  });

  describe('getWebSearchConfigStatus — the SERP surface (reviewer b1 leg)', () => {
    it('reports resolvedSerpZone/serpZoneType/serpZoneVerified=true for a real serp zone', async () => {
      mockedRow.findUnique.mockResolvedValue(makeRow({ zone: 'web_unlocker1', serpZone: 'mcp_serp' }) as any);
      mockedProbe.mockResolvedValue({ ok: true, zones: ZONES });
      const status = await getWebSearchConfigStatus();
      expect(status.resolvedSerpZone).toBe('mcp_serp');
      expect(status.serpZoneType).toBe('serp');
      expect(status.serpZoneVerified).toBe(true);
      expect(status.activeSerpZones).toEqual(['mcp_serp']);
    });

    it('reports serpZoneVerified=false for a serp zone that does not exist (the b1 verdict)', async () => {
      mockedRow.findUnique.mockResolvedValue(makeRow({ zone: 'web_unlocker1', serpZone: 'mcP_serp' }) as any);
      mockedProbe.mockResolvedValue({ ok: true, zones: ZONES });
      const status = await getWebSearchConfigStatus();
      expect(status.resolvedSerpZone).toBe('mcP_serp');
      expect(status.serpZoneVerified).toBe(false);
    });

    it('falls back: resolvedSerpZone = unlocker wire zone when no serp zone is stored', async () => {
      mockedRow.findUnique.mockResolvedValue(makeRow({ zone: 'web_unlocker1', serpZone: null }) as any);
      mockedProbe.mockResolvedValue({ ok: true, zones: ZONES });
      const status = await getWebSearchConfigStatus();
      expect(status.resolvedSerpZone).toBe('web_unlocker1');
      expect(status.serpZoneType).toBe('unblocker');
      expect(status.serpZone).toBeNull();
    });
  });
});
