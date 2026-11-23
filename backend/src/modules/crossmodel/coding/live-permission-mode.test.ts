/**
 * Live permission mode — a coding session's permission mode governs the NEXT
 * TOOL CALL of a run already executing, not the run-start snapshot.
 *
 * The hole: `permissionMode` was copied once into the run's ToolContext and
 * every gate read only that copy, while `set_session_permission_mode` answers
 * "applies from its next tool call". Switching a running session to plan / ask
 * did not stop its writes until the run ended.
 *
 * These tests pin the cache the agent loop consults (the agent-loop and
 * write-path ends are pinned in agent-live-permission-mode.test.ts and
 * coding-data.service.test.ts; the executor's poll + run-start prime in
 * run-executor.live-permission-mode.test.ts).
 */

const mockCodingState = new Map<string, { permissionMode: string }>();
let mockReadGate: Promise<void> | null = null;

jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    chatCodingState: {
      findUnique: jest.fn(async ({ where }: any) => {
        const row = mockCodingState.get(where?.id);
        const snapshot = row ? { id: where.id, permissionMode: row.permissionMode } : null;
        if (mockReadGate) await mockReadGate;
        return snapshot;
      }),
    },
  },
}));

import {
  notePermissionMode, primePermissionMode, cachedPermissionMode, refreshPermissionMode,
  resolveLivePermissionMode, clearPermissionModeCache, isLivePermissionMode, narrowerPermissionMode,
  LIVE_PERMISSION_MODE_TTL_MS,
} from './live-permission-mode';

const realNow = Date.now;
beforeEach(() => {
  clearPermissionModeCache();
  mockCodingState.clear();
  mockReadGate = null;
  Date.now = realNow;
});
afterAll(() => { Date.now = realNow; });

describe('live permission mode — cache semantics', () => {
  it('knows nothing about an unseen session (callers keep their snapshot)', () => {
    expect(cachedPermissionMode('sess-unseen')).toBeNull();
    expect(resolveLivePermissionMode('sess-unseen', 'ask')).toBe('ask');
  });

  it('an in-process write is visible to the very next read — no poll, no DB', () => {
    notePermissionMode('sess-a', 'plan');
    expect(cachedPermissionMode('sess-a')).toBe('plan');
    expect(resolveLivePermissionMode('sess-a', 'auto')).toBe('plan');
    expect(mockCodingState.has('sess-a')).toBe(false);
  });

  it('a cached write never expires on its own (it IS what the column says)', () => {
    notePermissionMode('sess-b', 'plan');
    Date.now = () => realNow() + 60 * 60 * 1000;
    expect(cachedPermissionMode('sess-b')).toBe('plan');
  });

  it('refreshPermissionMode reads the column and caches it (the cross-process leg)', async () => {
    mockCodingState.set('sess-c', { permissionMode: 'plan' });
    await expect(refreshPermissionMode('sess-c')).resolves.toBe('plan');
    expect(resolveLivePermissionMode('sess-c', 'auto')).toBe('plan');
  });

  it('a DB read goes stale after the TTL — the caller falls back to its snapshot until the next poll', async () => {
    mockCodingState.set('sess-ttl', { permissionMode: 'plan' });
    await refreshPermissionMode('sess-ttl');
    expect(cachedPermissionMode('sess-ttl')).toBe('plan');
    const t = realNow();
    Date.now = () => t + LIVE_PERMISSION_MODE_TTL_MS + 1_000;
    expect(cachedPermissionMode('sess-ttl')).toBeNull();
    expect(resolveLivePermissionMode('sess-ttl', 'ask')).toBe('ask');
  });

  it('a failed or absent read is FAIL-OPEN — the snapshot stands, the last known mode is kept', async () => {
    await expect(refreshPermissionMode('sess-gone')).resolves.toBeNull();
    expect(cachedPermissionMode('sess-gone')).toBeNull();
    notePermissionMode('sess-d', 'plan');
    mockCodingState.delete('sess-d');
    await expect(refreshPermissionMode('sess-d')).resolves.toBeNull();
    expect(cachedPermissionMode('sess-d')).toBe('plan');
  });

  it('ignores junk values instead of caching them', () => {
    notePermissionMode('sess-e', 'yolo');
    notePermissionMode('sess-e', '');
    notePermissionMode('', 'auto');
    primePermissionMode('sess-e', 'yolo', realNow());
    expect(cachedPermissionMode('sess-e')).toBeNull();
    expect(isLivePermissionMode('yolo')).toBe(false);
    expect(isLivePermissionMode('plan')).toBe(true);
  });

  it('NARROWING lands at once: auto → plan and auto → ask are picked up by the next read', () => {
    notePermissionMode('sess-f', 'auto');
    expect(resolveLivePermissionMode('sess-f', 'auto')).toBe('auto');
    notePermissionMode('sess-f', 'plan');
    expect(resolveLivePermissionMode('sess-f', 'auto')).toBe('plan');
    notePermissionMode('sess-f', 'ask');
    expect(resolveLivePermissionMode('sess-f', 'auto')).toBe('ask');
  });

  it('WIDENING lands the same way (who may widen is decided where the column is written)', () => {
    notePermissionMode('sess-w', 'auto');
    expect(resolveLivePermissionMode('sess-w', 'plan')).toBe('auto');
  });
});

describe('live permission mode — run-start prime and read/write ordering', () => {
  it('the run-start prime outranks an OLDER in-process write (a stale value can never widen a new run)', () => {
    const t0 = realNow();
    Date.now = () => t0;
    notePermissionMode('sess-p', 'auto');      // written long ago in this process
    Date.now = () => t0 + 60_000;
    primePermissionMode('sess-p', 'plan', t0 + 59_000); // the run just loaded the row: plan
    expect(cachedPermissionMode('sess-p')).toBe('plan');
  });

  it('an in-process write committed AFTER the run-start read began is kept over the prime', () => {
    const t0 = realNow();
    Date.now = () => t0 + 10;
    notePermissionMode('sess-q', 'plan');       // the owner narrowed while the row was being loaded
    primePermissionMode('sess-q', 'auto', t0);  // the load began before that write
    expect(cachedPermissionMode('sess-q')).toBe('plan');
  });

  it('an in-process write that lands while a poll read is in flight is not overwritten by that read', async () => {
    mockCodingState.set('sess-r', { permissionMode: 'auto' });
    let release!: () => void;
    mockReadGate = new Promise<void>((r) => { release = r; });
    const t0 = realNow();
    Date.now = () => t0;
    const pending = refreshPermissionMode('sess-r');
    Date.now = () => t0 + 5;
    notePermissionMode('sess-r', 'plan');
    release();
    await expect(pending).resolves.toBe('plan');
    expect(cachedPermissionMode('sess-r')).toBe('plan');
  });
});

describe('live permission mode — local-checkout ceiling', () => {
  it('narrowerPermissionMode orders plan < ask < auto', () => {
    expect(narrowerPermissionMode('auto', 'ask')).toBe('ask');
    expect(narrowerPermissionMode('ask', 'plan')).toBe('plan');
    expect(narrowerPermissionMode('plan', 'auto')).toBe('plan');
    expect(narrowerPermissionMode('ask', 'ask')).toBe('ask');
  });

  it('a ceiling lets a live change narrow the run but never widen it past the approval', () => {
    notePermissionMode('sess-cli', 'auto');
    expect(resolveLivePermissionMode('sess-cli', 'ask', 'ask')).toBe('ask');   // widening refused
    notePermissionMode('sess-cli', 'plan');
    expect(resolveLivePermissionMode('sess-cli', 'ask', 'ask')).toBe('plan');  // narrowing honoured
    expect(resolveLivePermissionMode('sess-none', 'auto', null)).toBe('auto'); // no ceiling, no change
  });
});
