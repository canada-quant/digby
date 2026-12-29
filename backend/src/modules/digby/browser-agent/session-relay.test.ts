/**
 * Multi-box standalone Cloud Browser session affinity + cross-box profile sync tests.
 */

const mockSessionAction = jest.fn();
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('./session-browser-client', () => ({
  __esModule: true,
  sessionBrowserAction: (...a: any[]) => mockSessionAction(...a),
}));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import {
  __setControlStoreForTests,
  memoryControlStore,
  PROCESS_INSTANCE_ID,
} from './run-control';
import {
  __resetHydratedForTests,
  __stopAllSessionPumpsForTests,
  dispatchSessionOp,
  getSessionOwner,
  hydrateSharedProfileState,
  isLiveRemoteOwner,
  saveSharedProfileState,
} from './session-relay';

describe('session-relay (multi-box ALB affinity + encrypted profile sync)', () => {
  let store: ReturnType<typeof memoryControlStore>;

  beforeEach(() => {
    jest.clearAllMocks();
    store = memoryControlStore();
    __setControlStoreForTests(store);
    __stopAllSessionPumpsForTests();
    __resetHydratedForTests();
  });

  afterEach(() => {
    __stopAllSessionPumpsForTests();
    __setControlStoreForTests(null);
  });

  it('claims local ownership on open and executes directly on the owning box', async () => {
    const localExec = jest.fn().mockResolvedValue({ status: 200, data: { ok: true, url: 'https://oplaytcg.com/login' } });
    const r = await dispatchSessionOp('u-1', 'open', { url: 'oplaytcg.com/login' }, localExec);
    expect(r).toEqual({ status: 200, data: { ok: true, url: 'https://oplaytcg.com/login' } });
    expect(localExec).toHaveBeenCalledTimes(1);
    const owner = await getSessionOwner('u-1');
    expect(owner?.ownerInstanceId).toBe(PROCESS_INSTANCE_ID);
    expect(isLiveRemoteOwner(owner)).toBe(false);
  });

  it('relays commands from a sibling web box (Box B) to the owning box (Box A) via Redis', async () => {
    const REMOTE_OWNER = 'proc_box_a_remote';
    await store.set(
      'bagent:sbrowser:owner:u-2',
      JSON.stringify({ ownerInstanceId: REMOTE_OWNER, heartbeatAt: Date.now(), lastActivityAt: Date.now() }),
      600,
    );

    // Simulate Box A's pump draining the command queue and answering with back → oplaytcg.com/login
    const boxAPump = setInterval(async () => {
      const raw = await store.lPop(`bagent:sbrowser:cmd:${REMOTE_OWNER}:u-2`);
      if (!raw) return;
      const cmd = JSON.parse(raw);
      await store.set(
        `bagent:sbrowser:res:${cmd.id}`,
        JSON.stringify({ status: 200, data: { ok: true, url: 'https://oplaytcg.com/login', relayedBy: REMOTE_OWNER } }),
        30,
      );
    }, 10);

    try {
      const localExec = jest.fn();
      const res = await dispatchSessionOp('u-2', 'navigate', { action: 'back' }, localExec, { timeoutMs: 2000 });
      expect(localExec).not.toHaveBeenCalled();
      expect(res.status).toBe(200);
      expect(res.data).toMatchObject({ ok: true, url: 'https://oplaytcg.com/login', relayedBy: REMOTE_OWNER });
    } finally {
      clearInterval(boxAPump);
    }
  });

  it('exports encrypted storageState on Box A and hydrates it on Box C', async () => {
    process.env.JWT_SECRET = 'test-secret-for-session-relay-encryption-32bytes';
    const sampleState = JSON.stringify({ cookies: [{ name: 'sid', value: 'abc', domain: 'oplaytcg.com' }], origins: [] });
    mockSessionAction
      .mockResolvedValueOnce({ ok: true, action: 'export_state', content: sampleState })
      .mockResolvedValueOnce({ ok: true, action: 'import_state' });

    await saveSharedProfileState('u-3');
    const rawStored = await store.get('bagent:sbrowser:state:u-3');
    expect(rawStored).toBeTruthy();
    expect(rawStored).not.toContain('abc'); // encrypted at rest in Redis

    const hydrated = await hydrateSharedProfileState('u-3', true);
    expect(hydrated).toBe(true);
    expect(mockSessionAction).toHaveBeenLastCalledWith('user:u-3', { name: 'import_state', stateJson: sampleState }, 15_000);
  });

  it('c8c54edb review K1: a guarded hydration never joins an unguarded import in flight — its guard is actually sent', async () => {
    process.env.JWT_SECRET = 'test-secret-for-session-relay-encryption-32bytes';
    mockSessionAction.mockResolvedValueOnce({ ok: true, action: 'export_state', content: JSON.stringify({ cookies: [], origins: [] }) });
    await saveSharedProfileState('u-k1');

    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    mockSessionAction.mockImplementation(async (_key: string, a: any) => {
      if (a.name === 'import_state') {
        await gate;
        return { ok: true, action: 'import_state' };
      }
      return { ok: true, action: a.name };
    });
    const plain = hydrateSharedProfileState('u-k1', true);
    const guarded = hydrateSharedProfileState('u-k1', true, { onlyWhenEmpty: true });
    release();
    expect(await Promise.all([plain, guarded])).toEqual([true, true]);
    const imports = mockSessionAction.mock.calls.map((c) => c[1]).filter((a: any) => a.name === 'import_state');
    expect(imports).toHaveLength(2);
    expect(imports.some((a: any) => a.onlyWhenEmpty === true)).toBe(true);
    expect(imports.some((a: any) => a.onlyWhenEmpty === undefined)).toBe(true);
  });

  it('never self-rehydrates an already-owned local session (preserves tab back/forward history)', async () => {
    process.env.JWT_SECRET = 'test-secret-for-session-relay-encryption-32bytes';
    const sampleState = JSON.stringify({ cookies: [{ name: 'c', value: '1' }], origins: [] });
    mockSessionAction.mockResolvedValue({ ok: true, action: 'export_state', content: sampleState });

    const localExec = jest.fn().mockResolvedValue({ status: 200, data: { ok: true } });
    // First call claims ownership locally (no prior Redis state)
    await dispatchSessionOp('u-4', 'open', { url: 'oplaytcg.com/login' }, localExec);
    // Simulate open saving state to Redis
    await saveSharedProfileState('u-4');
    mockSessionAction.mockClear();

    // Second call on the SAME box must NOT call import_state (which would closeContext and wipe history)
    await dispatchSessionOp('u-4', 'navigate', { action: 'goto', url: 'https://example.com' }, localExec);
    expect(mockSessionAction).not.toHaveBeenCalledWith('user:u-4', expect.objectContaining({ name: 'import_state' }), expect.anything());
  });
});
