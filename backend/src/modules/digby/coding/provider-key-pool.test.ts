import {
  __resetProviderKeyPoolForTests,
  noteProviderKeyFailure,
  noteProviderKeySuccess,
  parseProviderKeyPool,
  parseRetryAfterHeaderMs,
  providerKeyFingerprint,
  providerKeyPoolSnapshot,
  selectProviderKey,
} from './provider-key-pool';

beforeEach(() => {
  __resetProviderKeyPoolForTests();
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

  it('parses numeric and HTTP-date Retry-After headers safely', () => {
    const t0 = 1_700_000_000_000;
    expect(parseRetryAfterHeaderMs('12', t0)).toBe(12_000);
    expect(parseRetryAfterHeaderMs('9999', t0)).toBe(5 * 60_000);
    expect(parseRetryAfterHeaderMs(new Date(t0 + 45_000).toUTCString(), t0)).toBe(45_000);
    expect(parseRetryAfterHeaderMs('invalid', t0)).toBeUndefined();
    expect(parseRetryAfterHeaderMs(undefined, t0)).toBeUndefined();
  });
});
