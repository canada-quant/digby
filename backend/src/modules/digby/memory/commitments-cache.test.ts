import {
  clearCommitmentsCache,
  getCachedCommitmentsBlock,
  invalidateCommitmentsCacheForUser,
  setCachedCommitmentsBlock,
} from './commitments-cache';
import {
  handleRemoteMemoryCacheInvalidation,
  registerMemoryCachePublisher,
} from './memory-cache-sync';

describe('commitments-cache', () => {
  beforeEach(() => {
    clearCommitmentsCache();
    registerMemoryCachePublisher(null);
  });

  afterAll(() => {
    registerMemoryCachePublisher(null);
  });

  it('caches per-user commitment blocks within the 60s TTL and expires after TTL', () => {
    const t0 = 1_000_000;
    expect(getCachedCommitmentsBlock('u-1', t0)).toBeUndefined();
    setCachedCommitmentsBlock('u-1', '- [deadline] File report', t0);
    expect(getCachedCommitmentsBlock('u-1', t0 + 59_999)).toBe('- [deadline] File report');
    expect(getCachedCommitmentsBlock('u-1', t0 + 60_000)).toBeUndefined();
  });

  it('invalidates locally, broadcasts via memory-cache-sync, and honors remote peer invalidations', () => {
    const sent: Array<{ channel: string; payload: { k: string; s: string } }> = [];
    registerMemoryCachePublisher(async (channel, raw) => {
      sent.push({ channel, payload: JSON.parse(raw) });
    });
    const t0 = 2_000_000;
    setCachedCommitmentsBlock('u-2', '- [open loop] Reply to vendor', t0);
    invalidateCommitmentsCacheForUser('u-2');
    expect(getCachedCommitmentsBlock('u-2', t0)).toBeUndefined();
    expect(sent).toHaveLength(1);
    expect(sent[0].payload.k).toBe('commitments');
    expect(sent[0].payload.s).toBe('u-2');

    // Peer broadcast evicts local entry too
    setCachedCommitmentsBlock('u-3', '- [decision] Pick date', t0);
    const handled = handleRemoteMemoryCacheInvalidation(
      JSON.stringify({ o: 'remote-instance-peer', k: 'commitments', s: 'u-3' }),
    );
    expect(handled).toBe(true);
    expect(getCachedCommitmentsBlock('u-3', t0)).toBeUndefined();
  });

  it('bounds cache size at 500 entries via LRU eviction', () => {
    const t0 = 3_000_000;
    for (let i = 0; i < 505; i += 1) {
      setCachedCommitmentsBlock(`u-${i}`, `block-${i}`, t0);
    }
    expect(getCachedCommitmentsBlock('u-0', t0)).toBeUndefined();
    expect(getCachedCommitmentsBlock('u-4', t0)).toBeUndefined();
    expect(getCachedCommitmentsBlock('u-5', t0)).toBe('block-5');
    expect(getCachedCommitmentsBlock('u-504', t0)).toBe('block-504');
  });
});
