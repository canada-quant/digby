/**
 * AGT-1 trigger 2b — a STAGED consequential action (the Confirm/Cancel card)
 * sends exactly ONE browser push to the staging user, kind 'approval', carrying
 * the chat id only: never the tool, its args or the summary.
 */

import { createPendingConfirmationTable } from './pending-confirmations.testkit';

const mockConfirmations = createPendingConfirmationTable();
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: { pendingConfirmation: mockConfirmations.api },
}));

const mockNotify = jest.fn(async (_userId: string, _event: unknown) => ({ sent: 1, pruned: 0, failed: 0 }));
jest.mock('../../crossmodel/push/web-push.service', () => ({ __esModule: true, notifyWebPush: (u: string, e: unknown) => mockNotify(u, e) }));

import { registerPendingConfirmation } from './pending-confirmations';

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  mockConfirmations.reset();
  mockNotify.mockClear();
});

describe('registerPendingConfirmation → browser push', () => {
  it('pushes ONE approval notification to the staging user, chat id only', async () => {
    await registerPendingConfirmation({
      sessionId: 'chat-42', userId: 'u1', tool: 'send_chat_message',
      args: { chatId: 'other', content: 'wire the money to account 123' },
      summary: 'Send "wire the money" to chat other',
    });
    await flush();
    expect(mockNotify).toHaveBeenCalledTimes(1);
    expect(mockNotify).toHaveBeenCalledWith('u1', { kind: 'approval', chatId: 'chat-42' });
    const sent = JSON.stringify(mockNotify.mock.calls[0]);
    expect(sent).not.toContain('wire the money');
    expect(sent).not.toContain('send_chat_message');
  });

  it('a failed staging write sends nothing (the push follows the row)', async () => {
    jest.spyOn(mockConfirmations.api, 'create').mockRejectedValueOnce(new Error('db down'));
    await expect(registerPendingConfirmation({ sessionId: 'chat-1', userId: 'u1', tool: 't', args: {}, summary: 's' })).rejects.toThrow('db down');
    await flush();
    expect(mockNotify).not.toHaveBeenCalled();
  });
});
