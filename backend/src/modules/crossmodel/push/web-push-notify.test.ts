/**
 * AGT-1 — notifyWebPushLazy, the one call every trigger site uses: returns
 * synchronously, forwards exactly one notifyWebPush per call, skips a missing
 * user, and swallows a rejection (a push problem never reaches the turn).
 */

const mockNotify = jest.fn(async (_userId: string, _event: unknown) => ({ sent: 1, pruned: 0, failed: 0 }));
jest.mock('./web-push.service', () => ({ __esModule: true, notifyWebPush: (u: string, e: unknown) => mockNotify(u, e) }));

import { notifyWebPushLazy } from './web-push-notify';

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => mockNotify.mockClear());

describe('notifyWebPushLazy', () => {
  it('forwards exactly one notification for the given user and event, without blocking', async () => {
    const ret = notifyWebPushLazy('u1', { kind: 'question', chatId: 'chat-1' });
    expect(ret).toBeUndefined();
    await flush();
    expect(mockNotify).toHaveBeenCalledTimes(1);
    expect(mockNotify).toHaveBeenCalledWith('u1', { kind: 'question', chatId: 'chat-1' });
  });

  it('does nothing without a user', async () => {
    notifyWebPushLazy(undefined, { kind: 'approval' });
    notifyWebPushLazy(null, { kind: 'approval' });
    notifyWebPushLazy('', { kind: 'approval' });
    await flush();
    expect(mockNotify).not.toHaveBeenCalled();
  });

  it('never surfaces a rejection', async () => {
    mockNotify.mockRejectedValueOnce(new Error('boom'));
    expect(() => notifyWebPushLazy('u1', { kind: 'run_finished', chatId: 'c' })).not.toThrow();
    await flush();
    expect(mockNotify).toHaveBeenCalledTimes(1);
  });
});
