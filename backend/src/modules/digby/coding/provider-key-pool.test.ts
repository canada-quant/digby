import axios from 'axios';
import {
  __resetProviderKeyPoolForTests,
  executeWithProviderKeyPool,
  noteProviderKeyFailure,
  noteProviderKeySuccess,
  parseProviderKeyPool,
  parseRetryAfterHeaderMs,
  pickProviderKey,
  providerAuthHeaders,
  providerKeyFingerprint,
  providerKeyPoolSnapshot,
  redactProviderKeys,
  selectBestPoolError,
  selectProviderKey,
} from './provider-key-pool';
import { endpointModelsHeaders } from '../model-endpoints/frontier-providers';

jest.mock('axios');
const mockedAxiosPost = axios.post as jest.Mock;

beforeEach(() => {
  __resetProviderKeyPoolForTests();
  mockedAxiosPost.mockReset();
});

describe('provider-key-pool', () => {
  it('parses single, comma-separated, and newline-separated keys with deduplication and cap', () => {
    expect(parseProviderKeyPool(undefined)).toEqual([]);
    expect(parseProviderKeyPool('   ')).toEqual([]);
    expect(parseProviderKeyPool('pool-key-alpha-001')).toEqual(['pool-key-alpha-001']);
    expect(parseProviderKeyPool('pool-key-alpha-001, pool-key-beta-002\npool-key-alpha-001, pool-key-gamma-003')).toEqual([
      'pool-key-alpha-001',
      'pool-key-beta-002',
      'pool-key-gamma-003',
    ]);
    const many = Array.from({ length: 24 }, (_, i) => `pool-key-${i}`).join(',');
    expect(parseProviderKeyPool(many)).toHaveLength(16);
  });

  it('rotates round-robin across healthy keys and skips cooled keys', () => {
    const keys = 'pool-key-alpha-001,pool-key-beta-002,pool-key-gamma-003';
    const t0 = 1_700_000_000_000;

    expect(selectProviderKey('zai', keys, { now: t0 })).toBe('pool-key-alpha-001');
    expect(selectProviderKey('zai', keys, { now: t0 })).toBe('pool-key-beta-002');
    expect(selectProviderKey('zai', keys, { now: t0 })).toBe('pool-key-gamma-003');

    // Rate-limit key alpha for 30s
    noteProviderKeyFailure('zai', 'pool-key-alpha-001', 429, undefined, t0);
    expect(selectProviderKey('zai', keys, { now: t0 + 1000 })).toBe('pool-key-beta-002');
    expect(selectProviderKey('zai', keys, { now: t0 + 1000 })).toBe('pool-key-gamma-003');
    expect(selectProviderKey('zai', keys, { now: t0 + 1000 })).toBe('pool-key-beta-002');

    // Once cooldown expires, alpha rejoins rotation (next round-robin slot is gamma, then alpha)
    expect(selectProviderKey('zai', keys, { now: t0 + 31_000 })).toBe('pool-key-gamma-003');
    expect(selectProviderKey('zai', keys, { now: t0 + 31_000 })).toBe('pool-key-alpha-001');
  });

  it('escalates cooldown on repeat 429 strikes even when Retry-After is tiny', () => {
    const t0 = 1_700_000_000_000;
    const s1 = noteProviderKeyFailure('esc', 'pool-key-alpha-001', 429, 5_000, t0);
    expect(s1.strikes).toBe(1);
    expect(s1.cooldownUntil).toBe(t0 + 5_000);

    // Strike 2 with a tiny 2s Retry-After still escalates to >= 60s backoff
    const s2 = noteProviderKeyFailure('esc', 'pool-key-alpha-001', 429, 2_000, t0 + 6_000);
    expect(s2.strikes).toBe(2);
    expect(s2.cooldownUntil).toBe(t0 + 6_000 + 60_000);
  });

  it('respects exclude set for intra-turn failover and falls back to earliest-expiring cooled key when all are cooled', () => {
    const keys = ['pool-key-alpha-001', 'pool-key-beta-002', 'pool-key-gamma-003'];
    const t0 = 1_700_000_000_000;

    // Billing failure (30m) on alpha, auth failure (60m) on beta, short 429 (15s) on gamma
    noteProviderKeyFailure('ds', keys[0], 402, undefined, t0);
    noteProviderKeyFailure('ds', keys[1], 401, undefined, t0);
    noteProviderKeyFailure('ds', keys[2], 429, 15_000, t0);

    expect(selectProviderKey('ds', keys, { now: t0 + 1000 })).toBe(keys[2]);
    // If gamma already failed this turn, next earliest is alpha (30m vs beta's 60m)
    expect(selectProviderKey('ds', keys, { exclude: new Set([keys[2]]), now: t0 + 1000 })).toBe(keys[0]);

    // Success clears strikes and cooldown
    noteProviderKeySuccess('ds', keys[0], t0 + 2000);
    const snap = providerKeyPoolSnapshot('ds', keys, t0 + 2000);
    expect(snap[0]).toMatchObject({ index: 0, healthy: true, cooldownUntil: null, strikes: 0, lastStatus: 200 });
    expect(snap[1]).toMatchObject({ index: 1, healthy: false, strikes: 1, lastStatus: 401 });
    // Secret-safe: raw keys never appear in snapshot
    const serialized = JSON.stringify(snap);
    for (const k of keys) expect(serialized).not.toContain(k);
    expect(snap[0].fingerprint).toBe(providerKeyFingerprint(keys[0]));
  });

  it('parses numeric, array, and HTTP-date Retry-After headers safely', () => {
    const t0 = 1_700_000_000_000;
    expect(parseRetryAfterHeaderMs('12', t0)).toBe(12_000);
    expect(parseRetryAfterHeaderMs(['18', '60'], t0)).toBe(18_000);
    expect(parseRetryAfterHeaderMs('9999', t0)).toBe(5 * 60_000);
    expect(parseRetryAfterHeaderMs(new Date(t0 + 45_000).toUTCString(), t0)).toBe(45_000);
    expect(parseRetryAfterHeaderMs('invalid', t0)).toBeUndefined();
    expect(parseRetryAfterHeaderMs(undefined, t0)).toBeUndefined();
  });

  it('pickProviderKey, providerAuthHeaders, endpointModelsHeaders, and redactProviderKeys never leak raw multi-key lists', () => {
    const multi = 'pool-key-alpha-001, pool-key-beta-002';
    const picked = pickProviderKey(multi, 'helper-seat');
    expect(['pool-key-alpha-001', 'pool-key-beta-002']).toContain(picked);
    expect(picked).not.toContain(',');

    const h = providerAuthHeaders(multi, 'helper-seat', { 'Content-Type': 'application/json' });
    expect(h['Content-Type']).toBe('application/json');
    expect(h.Authorization).toMatch(/^Bearer pool-key-(alpha-001|beta-002)$/);
    expect(h.Authorization).not.toContain(',');

    // Keyless endpoint omits Authorization completely
    expect(providerAuthHeaders('', 'ollama', { 'Content-Type': 'application/json' })).toEqual({
      'Content-Type': 'application/json',
    });

    // endpointModelsHeaders also picks a single key for both standard and Anthropic hosts
    const openaiHeaders = endpointModelsHeaders('https://api.openai.com/v1', multi);
    expect(openaiHeaders.Authorization).not.toContain(',');
    const anthropicHeaders = endpointModelsHeaders('https://api.anthropic.com/v1', multi);
    expect(anthropicHeaders['x-api-key']).not.toContain(',');
    expect(anthropicHeaders.Authorization).toBe(`Bearer ${anthropicHeaders['x-api-key']}`);

    // redactProviderKeys scrubs every key in the pool AND the joined string
    const rawMsg = `upstream echoed pool-key-alpha-001 and pool-key-beta-002 and ${multi}`;
    const scrubbed = redactProviderKeys(rawMsg, multi);
    expect(scrubbed).not.toContain('pool-key-alpha-001');
    expect(scrubbed).not.toContain('pool-key-beta-002');
  });

  it('executeWithProviderKeyPool fails over across axios calls on 429, destroys failed stream, and logs fingerprint only', async () => {
    const destroySpy = jest.fn();
    const err429: any = new Error('Too Many Requests');
    err429.response = {
      status: 429,
      headers: { 'retry-after': '30' },
      data: { destroy: destroySpy },
    };
    mockedAxiosPost
      .mockRejectedValueOnce(err429)
      .mockResolvedValueOnce({ status: 200, data: { ok: true } });

    const failovers: any[] = [];
    const res = await executeWithProviderKeyPool(
      {
        poolId: 'axios-failover',
        rawKeys: 'pool-key-alpha-001,pool-key-beta-002',
        onFailover: (info) => failovers.push(info),
      },
      (key) => axios.post('https://llm.example.test/v1/chat/completions', { model: 'demo' }, {
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      }),
    );

    expect(res).toEqual({ status: 200, data: { ok: true } });
    expect(mockedAxiosPost).toHaveBeenCalledTimes(2);
    expect(mockedAxiosPost.mock.calls[0][2].headers.Authorization).toBe('Bearer pool-key-alpha-001');
    expect(mockedAxiosPost.mock.calls[1][2].headers.Authorization).toBe('Bearer pool-key-beta-002');
    expect(destroySpy).toHaveBeenCalledTimes(1);
    expect(failovers).toEqual([
      {
        fingerprint: providerKeyFingerprint('pool-key-alpha-001'),
        status: 429,
        attempt: 1,
        poolSize: 2,
      },
    ]);
    // Key 1 is cooled; key 2 is healthy
    const snap = providerKeyPoolSnapshot('axios-failover', 'pool-key-alpha-001,pool-key-beta-002');
    expect(snap[0].healthy).toBe(false);
    expect(snap[1].healthy).toBe(true);
  });

  it('executeWithProviderKeyPool throws the most informative status (429 over 401) when the entire pool is exhausted', async () => {
    const err429: any = new Error('Rate limited');
    err429.response = { status: 429, headers: { 'retry-after': '90' } };
    const err401: any = new Error('Unauthorized');
    err401.response = { status: 401, headers: {} };

    mockedAxiosPost
      .mockRejectedValueOnce(err429)
      .mockRejectedValueOnce(err401);

    await expect(
      executeWithProviderKeyPool(
        { poolId: 'exhausted', rawKeys: 'pool-key-alpha-001,pool-key-beta-002' },
        (key) => axios.post('https://llm.example.test/v1/chat/completions', {}, { headers: { Authorization: `Bearer ${key}` } }),
      ),
    ).rejects.toBe(err429);

    // Also verify selectBestPoolError prefers the largest Retry-After among multiple 429s
    const err429Short: any = { response: { status: 429, headers: { 'retry-after': '10' } } };
    const err429Long: any = { response: { status: 429, headers: { 'retry-after': '120' } } };
    const err402: any = { response: { status: 402, headers: {} } };
    expect(selectBestPoolError([err401, err402, err429Short, err429Long])).toBe(err429Long);
  });

  it('executeWithProviderKeyPool does not rotate keys on non-pool HTTP 400 shape errors', async () => {
    const err400: any = new Error('Bad Request');
    err400.response = { status: 400, data: { error: { message: 'invalid parameter' } } };
    mockedAxiosPost.mockRejectedValueOnce(err400);

    await expect(
      executeWithProviderKeyPool(
        { poolId: 'shape-400', rawKeys: 'pool-key-alpha-001,pool-key-beta-002' },
        (key) => axios.post('https://llm.example.test/v1/chat/completions', {}, { headers: { Authorization: `Bearer ${key}` } }),
      ),
    ).rejects.toBe(err400);
    expect(mockedAxiosPost).toHaveBeenCalledTimes(1);
  });
});
