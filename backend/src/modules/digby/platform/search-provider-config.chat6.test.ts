/**
 * CHAT-6 — provider selection + the SearXNG / Brave / Kagi store behind
 * Admin → Settings → Web search.
 *
 * Pins:
 *  1. DEFAULT UNCHANGED: no selection saved (every pre-CHAT-6 instance) →
 *     Bright Data; nothing switches provider on its own; no DB → Bright Data.
 *  2. Brave/Kagi keys are stored the way the Bright Data key is (AES-256-GCM
 *     via credentials.service) and are NEVER returned — a masked preview only.
 *  3. Selection is validated (an unconfigured provider cannot be selected; the
 *     active provider cannot be cleared) BEFORE anything is written.
 *  4. SearXNG base URL validation + the save-time probe: a JSON-disabled
 *     instance is refused with the setting named; an unreachable one is saved
 *     unverified with a notice.
 *  5. A store read failure keeps the LAST known provider (no silent switch to
 *     a hosted provider); an unreadable key reads as a problem, not a fallback.
 *  6. The admin test search runs through the same adapters.
 */

jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    searchProviderConfig: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      upsert: jest.fn(),
      updateMany: jest.fn(),
      deleteMany: jest.fn(),
    },
    $transaction: jest.fn(),
  },
}));

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() },
}));

const mockGet = jest.fn();
const mockPost = jest.fn();
jest.mock('axios', () => ({
  __esModule: true,
  default: { get: (...a: any[]) => mockGet(...a), post: (...a: any[]) => mockPost(...a) },
}));

import prisma from '../../../config/database';
import {
  resolveActiveSearchProvider,
  getWebSearchConfigStatus,
  saveWebSearchConfig,
  testWebSearchProvider,
  normalizeSearxngBaseUrl,
  __clearSearchCredsCache,
  WEB_SEARCH_TEST_QUERY,
} from './search-provider-config';
import { encryptValue, decryptValue } from '../coding/credentials.service';
import { webSearchStatus, noteWebSearchActiveProvider } from './instance-setup';
import { recordSearchProviderFailure, clearSearchProviderFailure } from './search-config-state';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-0123456789abcdef-chat6';
const DB_URL = 'postgresql://test:test@localhost:5432/test';

const table = (prisma as any).searchProviderConfig as Record<string, jest.Mock>;
const tx = (prisma as any).$transaction as jest.Mock;

function row(provider: string, over: Record<string, any> = {}) {
  return {
    id: `row-${provider}`,
    provider,
    apiKeyEnc: provider === 'searxng' ? '' : encryptValue(`${provider}-secret-key-1234`),
    zone: null,
    serpZone: null,
    baseUrl: provider === 'searxng' ? 'http://searxng:8080' : null,
    active: false,
    enabled: true,
    updatedBy: 'admin@edge.local',
    createdAt: new Date('2026-11-19T00:00:00Z'),
    updatedAt: new Date('2026-11-19T00:00:00Z'),
    ...over,
  };
}

const okSearxng = () => ({ status: 200, headers: { 'content-type': 'application/json' }, data: JSON.stringify({ results: [{ title: 'r', url: 'https://r.example/', content: 'c' }] }) });

beforeEach(() => {
  jest.clearAllMocks();
  mockGet.mockReset();
  for (const fn of Object.values(table)) fn.mockReset();
  tx.mockReset();
  tx.mockImplementation(async (ops: any[]) => Promise.all(ops));
  table.findUnique.mockResolvedValue(null);
  table.findFirst.mockResolvedValue(null);
  table.findMany.mockResolvedValue([]);
  table.updateMany.mockResolvedValue({ count: 0 });
  table.update.mockResolvedValue({});
  table.upsert.mockResolvedValue({});
  table.deleteMany.mockResolvedValue({ count: 1 });
  process.env.DATABASE_URL = DB_URL;
  delete process.env.BRIGHTDATA_API_TOKEN;
  delete process.env.MODEL_PROFILE;
  __clearSearchCredsCache();
  clearSearchProviderFailure();
  noteWebSearchActiveProvider(null);
});

afterAll(() => {
  noteWebSearchActiveProvider(null);
});

describe('1. default behaviour unchanged', () => {
  it('no active row → Bright Data (every pre-CHAT-6 instance)', async () => {
    const r = await resolveActiveSearchProvider();
    expect(r).toEqual({ id: 'brightdata', config: null, problem: null });
    // only the alt providers can be "active" — the query is scoped to them
    expect(table.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { active: true, provider: { in: ['searxng', 'brave', 'kagi'] } },
    }));
  });

  it('no DB in this process → Bright Data without touching prisma', async () => {
    delete process.env.DATABASE_URL;
    expect((await resolveActiveSearchProvider()).id).toBe('brightdata');
    expect(table.findFirst).not.toHaveBeenCalled();
  });

  it('a Bright Data-only save body takes the pre-CHAT-6 path (no selection writes, no alt reads)', async () => {
    table.findUnique.mockResolvedValue(null);
    table.create.mockResolvedValue({});
    await saveWebSearchConfig({ apiKey: 'brd-key-abc' }, 'admin@x');
    expect(table.create).toHaveBeenCalledTimes(1);
    expect(table.create.mock.calls[0][0].data.provider).toBe('brightdata');
    expect(table.updateMany).not.toHaveBeenCalled();
    expect(table.upsert).not.toHaveBeenCalled();
    expect(tx).not.toHaveBeenCalled();
  });

  it('status read with nothing selected reports activeProvider brightdata and empty provider rows', async () => {
    const s = await getWebSearchConfigStatus();
    expect(s.activeProvider).toBe('brightdata');
    expect(s.activeProviderHosted).toBe(true);
    expect(s.providers.searxng.configured).toBe(false);
    expect(s.providers.brave.keyPreview).toBeNull();
    expect(s.providerError).toBeNull();
  });
});

describe('2. secrets: encrypted at rest, never returned', () => {
  it('a Brave key is stored encrypted (credentials.service AES-GCM) and only a masked preview comes back', async () => {
    let stored: any = null;
    table.upsert.mockImplementation(async (args: any) => { stored = args.create; return {}; });
    table.findMany.mockImplementation(async () => (stored ? [{ ...row('brave'), apiKeyEnc: stored.apiKeyEnc }] : []));
    const status = await saveWebSearchConfig({ brave: { apiKey: 'BSAsuper-secret-9876' } }, 'admin@x');
    expect(stored.apiKeyEnc).not.toContain('BSAsuper-secret-9876');
    expect(decryptValue(stored.apiKeyEnc)).toBe('BSAsuper-secret-9876');
    expect(status.providers.brave).toMatchObject({ configured: true, readable: true, keyPreview: '••••9876' });
    expect(JSON.stringify(status)).not.toContain('BSAsuper-secret-9876');
    // a key save alone never changes the selection
    expect(table.updateMany).not.toHaveBeenCalled();
    expect(status.activeProvider).toBe('brightdata');
  });

  it('a Kagi key that no longer decrypts (JWT_SECRET rotated) reads as unreadable — never a crash, never echoed', async () => {
    table.findMany.mockResolvedValue([row('kagi', { apiKeyEnc: 'not-a-valid-ciphertext' })]);
    const s = await getWebSearchConfigStatus();
    expect(s.providers.kagi).toMatchObject({ configured: false, readable: false, keyPreview: null });
  });

  it('key validation: empty, multi-line and over-long keys are refused', async () => {
    await expect(saveWebSearchConfig({ kagi: { apiKey: '   ' } }, 'a')).rejects.toThrow(/must not be empty/);
    await expect(saveWebSearchConfig({ kagi: { apiKey: 'a\nb' } }, 'a')).rejects.toThrow(/single line/);
    await expect(saveWebSearchConfig({ kagi: { apiKey: 'k'.repeat(600) } }, 'a')).rejects.toThrow(/too long/);
    expect(table.upsert).not.toHaveBeenCalled();
  });
});

describe('3. selection', () => {
  it('selecting an UNCONFIGURED provider is refused before anything is written', async () => {
    await expect(saveWebSearchConfig({ activeProvider: 'brave' }, 'a')).rejects.toThrow(/cannot be selected yet — save an API key/);
    expect(table.updateMany).not.toHaveBeenCalled();
    expect(tx).not.toHaveBeenCalled();
  });

  it('configure + select in ONE save: key upserted, then the selection flips in a transaction', async () => {
    const status = await saveWebSearchConfig({ kagi: { apiKey: 'kagi-key-0000' }, activeProvider: 'kagi' }, 'admin@x');
    expect(table.upsert).toHaveBeenCalledTimes(1);
    expect(tx).toHaveBeenCalledTimes(1);
    expect(table.updateMany).toHaveBeenCalledWith({ where: { active: true, NOT: { provider: 'kagi' } }, data: { active: false } });
    expect(table.update).toHaveBeenCalledWith({ where: { provider: 'kagi' }, data: { active: true, updatedBy: 'admin@x' } });
    expect(status).toHaveProperty('activeProvider');
  });

  it('selecting an already-configured provider works; a key that no longer decrypts cannot be selected', async () => {
    table.findMany.mockResolvedValue([row('brave')]);
    await saveWebSearchConfig({ activeProvider: 'brave' }, 'a');
    expect(tx).toHaveBeenCalledTimes(1);
    tx.mockClear();
    table.findMany.mockResolvedValue([row('brave', { apiKeyEnc: 'garbage' })]);
    await expect(saveWebSearchConfig({ activeProvider: 'brave' }, 'a')).rejects.toThrow(/no longer decrypts/);
    expect(tx).not.toHaveBeenCalled();
  });

  it('browserZone rides the Bright Data path when the same save also selects a provider (browserZone-only + provider must not be silently dropped)', async () => {
    table.findUnique.mockResolvedValue(row('brightdata', { browserZone: null }));
    table.findMany.mockResolvedValue([]);
    table.update.mockResolvedValue({});
    await saveWebSearchConfig({ browserZone: 'scraping_browser1', activeProvider: 'brightdata' }, 'admin@x');
    expect(table.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { provider: 'brightdata' },
      data: expect.objectContaining({ browserZone: 'scraping_browser1' }),
    }));
  });

  it('selecting brightdata deactivates every alt row (back to the default)', async () => {
    table.findMany.mockResolvedValue([row('searxng', { active: true })]);
    await saveWebSearchConfig({ activeProvider: 'brightdata' }, 'a');
    expect(table.updateMany).toHaveBeenCalledWith({ where: { active: true }, data: { active: false } });
  });

  it('the ACTIVE provider cannot be cleared — unless the same save selects another', async () => {
    table.findMany.mockResolvedValue([row('searxng', { active: true })]);
    await expect(saveWebSearchConfig({ searxng: { clear: true } }, 'a')).rejects.toThrow(/is the active web-search provider/);
    expect(table.deleteMany).not.toHaveBeenCalled();
    await saveWebSearchConfig({ searxng: { clear: true }, activeProvider: 'brightdata' }, 'a');
    expect(table.deleteMany).toHaveBeenCalledWith({ where: { provider: 'searxng' } });
  });

  it('an unknown provider id is refused', async () => {
    await expect(saveWebSearchConfig({ activeProvider: 'google' }, 'a')).rejects.toThrow(/activeProvider must be one of/);
  });

  it('an active SearXNG row resolves to its config; the instance-setup leaf reads "configured via SearXNG"', async () => {
    table.findFirst.mockResolvedValue(row('searxng', { active: true }));
    const r = await resolveActiveSearchProvider();
    expect(r).toEqual({ id: 'searxng', config: { id: 'searxng', baseUrl: 'http://searxng:8080' }, problem: null });
    expect(webSearchStatus()).toEqual({ configured: true, mode: 'provider', provider: 'SearXNG' });
  });

  it('an active Brave row decrypts its key in-process', async () => {
    table.findFirst.mockResolvedValue(row('brave', { active: true }));
    const r = await resolveActiveSearchProvider();
    expect(r.config).toEqual({ id: 'brave', apiKey: 'brave-secret-key-1234' });
  });
});

describe('4. SearXNG base URL + the save-time probe', () => {
  it('normalizes the base URL (trailing slash, a pasted /search) and keeps a path prefix', () => {
    expect(normalizeSearxngBaseUrl(' http://searxng:8080/ ')).toBe('http://searxng:8080');
    expect(normalizeSearxngBaseUrl('https://search.example.org/searx/search')).toBe('https://search.example.org/searx');
  });

  it.each([
    ['', /must not be empty/],
    ['searxng:8080', /must start with http/],
    ['ftp://searxng', /must start with http/],
    ['http://user:pass@searxng:8080', /must not carry credentials/],
    ['http://searxng:8080/?format=json', /query string/],
    ['http://searx ng', /whitespace/],
  ])('refuses %p', (input, re) => {
    expect(() => normalizeSearxngBaseUrl(input)).toThrow(re);
  });

  it('a reachable SearXNG with JSON enabled is saved (probe asks for format=json)', async () => {
    mockGet.mockResolvedValue(okSearxng());
    const s = await saveWebSearchConfig({ searxng: { baseUrl: 'http://searxng:8080' } }, 'admin@x');
    expect(mockGet.mock.calls[0][0]).toContain('http://searxng:8080/search?');
    expect(mockGet.mock.calls[0][0]).toContain('format=json');
    expect(table.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { provider: 'searxng' },
      create: expect.objectContaining({ provider: 'searxng', baseUrl: 'http://searxng:8080', apiKeyEnc: '', active: false }),
    }));
    expect(s.saveNotice).toBeNull();
  });

  it('a SearXNG with the JSON format DISABLED (403) is refused — the error names search.formats, nothing written', async () => {
    mockGet.mockResolvedValue({ status: 403, headers: { 'content-type': 'text/html' }, data: '<h1>Forbidden</h1>' });
    await expect(saveWebSearchConfig({ searxng: { baseUrl: 'http://searxng:8080' } }, 'a')).rejects.toThrow(/search\.formats/);
    expect(table.upsert).not.toHaveBeenCalled();
  });

  it('an UNREACHABLE SearXNG is saved unverified with a notice (a starting instance never blocks the operator)', async () => {
    mockGet.mockRejectedValue(Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:8080'), { code: 'ECONNREFUSED' }));
    const s = await saveWebSearchConfig({ searxng: { baseUrl: 'http://searxng:8080' } }, 'a');
    expect(table.upsert).toHaveBeenCalledTimes(1);
    expect(s.saveNotice).toMatch(/could not be verified/);
    expect(s.saveNotice).toMatch(/Test search/);
  });

  it('re-saving the SAME base URL does not re-probe', async () => {
    table.findMany.mockResolvedValue([row('searxng')]);
    await saveWebSearchConfig({ searxng: { baseUrl: 'http://searxng:8080/' } }, 'a');
    expect(mockGet).not.toHaveBeenCalled();
  });
});

describe('5. resilience — no silent provider switch', () => {
  it('a store read failure keeps the LAST known provider (even past the TTL)', async () => {
    table.findFirst.mockResolvedValue(row('searxng', { active: true }));
    expect((await resolveActiveSearchProvider()).id).toBe('searxng');
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 31_000; // past the 30 s TTL
      table.findFirst.mockRejectedValue(new Error('connection terminated'));
      expect((await resolveActiveSearchProvider()).id).toBe('searxng');
    } finally {
      Date.now = realNow;
    }
  });

  it('an active row whose key no longer decrypts → a problem (the call fails honestly), never Bright Data', async () => {
    table.findFirst.mockResolvedValue(row('kagi', { active: true, apiKeyEnc: 'garbage' }));
    const r = await resolveActiveSearchProvider();
    expect(r.id).toBe('kagi');
    expect(r.config).toBeNull();
    expect(r.problem).toMatch(/no longer decrypts/);
    const s = await getWebSearchConfigStatus();
    expect(s.activeProvider).toBe('kagi');
    expect(s.activeProviderProblem).toMatch(/re-enter it/);
  });

  it('the status surfaces the ACTIVE provider\'s last observed failure only', async () => {
    table.findFirst.mockResolvedValue(row('searxng', { active: true }));
    recordSearchProviderFailure({ at: Date.now(), provider: 'searxng', code: 'json_format_disabled', status: 403, message: 'enable json' });
    const s = await getWebSearchConfigStatus();
    expect(s.providerError).toMatchObject({ provider: 'searxng', code: 'json_format_disabled', status: 403, message: 'enable json' });
    expect(s.activeProviderHosted).toBe(false);
    recordSearchProviderFailure({ at: Date.now(), provider: 'brave', code: 'auth', message: 'x' });
    expect((await getWebSearchConfigStatus()).providerError).toBeNull();
  });

  it('sovereignProfile reflects MODEL_PROFILE (the egress guard covers model APIs only)', async () => {
    process.env.MODEL_PROFILE = 'sovereign';
    expect((await getWebSearchConfigStatus()).sovereignProfile).toBe(true);
    delete process.env.MODEL_PROFILE;
    expect((await getWebSearchConfigStatus()).sovereignProfile).toBe(false);
  });
});

describe('6. admin test search', () => {
  it('an unconfigured provider answers ok:false / not_configured without any request', async () => {
    const r = await testWebSearchProvider('brave');
    expect(r).toMatchObject({ provider: 'brave', ok: false, code: 'not_configured' });
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('a configured provider runs the fixed probe query through its adapter', async () => {
    table.findMany.mockResolvedValue([row('searxng')]);
    mockGet.mockResolvedValue(okSearxng());
    const r = await testWebSearchProvider('searxng');
    expect(r).toMatchObject({ provider: 'searxng', ok: true, count: 1, error: null });
    expect(r.sample).toEqual([{ title: 'r', url: 'https://r.example/' }]);
    expect(mockGet.mock.calls[0][0]).toContain(encodeURIComponent(WEB_SEARCH_TEST_QUERY).replace(/%20/g, '+'));
  });

  it('a provider failure comes back as ok:false with the honest message', async () => {
    table.findMany.mockResolvedValue([row('kagi')]);
    mockGet.mockResolvedValue({ status: 401, headers: { 'content-type': 'application/json' }, data: '{"data":null,"error":[{"msg":"Unauthorized"}]}' });
    const r = await testWebSearchProvider('kagi');
    expect(r).toMatchObject({ ok: false, code: 'auth' });
    expect(r.error).toMatch(/Kagi rejected the API token/);
  });

  it('an unknown provider is a 400-class error', async () => {
    await expect(testWebSearchProvider('bing')).rejects.toThrow(/provider must be one of/);
  });
});
