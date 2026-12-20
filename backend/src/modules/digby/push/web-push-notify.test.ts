/**
 * AGT-1 — notifyWebPushLazy, the one call every trigger site uses: returns
 * synchronously, forwards exactly one notifyWebPush per call, skips a missing
 * user, and swallows a rejection (a push problem never reaches the turn).
 *
 * SUP-8: approvals and questions also wake the phone (one notifyMobilePush,
 * kind + chat id only); run_finished does not (chat-agent.service.ts sends the
 * mobile run-finished push itself) and neither does a chat invite.
 */

const mockNotify = jest.fn(async (_userId: string, _event: unknown) => ({ sent: 1, pruned: 0, failed: 0 }));
jest.mock('./web-push.service', () => ({ __esModule: true, notifyWebPush: (u: string, e: unknown) => mockNotify(u, e) }));
const mockMobile = jest.fn(async (_userId: string, _event: unknown) => ({ sent: true }));
jest.mock('./mobile-push', () => ({ __esModule: true, notifyMobilePush: (u: string, e: unknown) => mockMobile(u, e) }));

import { notifyWebPushLazy } from './web-push-notify';

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  mockNotify.mockClear();
  mockMobile.mockClear();
});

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
    expect(mockMobile).not.toHaveBeenCalled();
  });

  it('never surfaces a rejection', async () => {
    mockNotify.mockRejectedValueOnce(new Error('boom'));
    mockMobile.mockRejectedValueOnce(new Error('boom'));
    expect(() => notifyWebPushLazy('u1', { kind: 'approval', chatId: 'c' })).not.toThrow();
    await flush();
    expect(mockNotify).toHaveBeenCalledTimes(1);
    expect(mockMobile).toHaveBeenCalledTimes(1);
  });
});

describe('SUP-8 — the same seam wakes the phone', () => {
  it('an approval and a question each send one mobile push (kind + chat id only)', async () => {
    notifyWebPushLazy('u1', { kind: 'approval', chatId: 'chat-1' });
    notifyWebPushLazy('u1', { kind: 'question', chatId: null });
    await flush();
    expect(mockMobile).toHaveBeenCalledTimes(2);
    expect(mockMobile).toHaveBeenNthCalledWith(1, 'u1', { kind: 'approval', chatId: 'chat-1' });
    expect(mockMobile).toHaveBeenNthCalledWith(2, 'u1', { kind: 'decision', chatId: null });
  });

  it('run_finished, chat invites and tests are not forwarded to mobile', async () => {
    notifyWebPushLazy('u1', { kind: 'run_finished', chatId: 'c' });
    notifyWebPushLazy('u1', { kind: 'chat_invite' });
    notifyWebPushLazy('u1', { kind: 'test' });
    await flush();
    expect(mockNotify).toHaveBeenCalledTimes(3);
    expect(mockMobile).not.toHaveBeenCalled();
  });
});
