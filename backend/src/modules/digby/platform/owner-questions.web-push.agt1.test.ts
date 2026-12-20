/**
 * AGT-1 trigger 1b — a "Needs owner" inbox card sends ONE browser push to the
 * owner at the SAME moment as the Telegram DM (notifyOwnerOfNewFlag), so the
 * owner-interrupt economy and supervisor triage apply unchanged:
 *   - an urgent / owner-only card → one push (kind 'question', the filing
 *     chat id, never the question text), even with NO Telegram linked;
 *   - an ordinary card joins the 12 h digest → no push now;
 *   - a triaged card → no push until it surfaces; surfacing an urgent one
 *     pushes once.
 * Mock setup mirrors owner-questions.interrupt-economy.test.ts.
 */

import { createOwnerQuestionTable } from './owner-questions.testkit';

const mockQuestions = createOwnerQuestionTable();
const mockTelegramLinkFindUnique: jest.Mock = jest.fn(async (): Promise<any> => ({ chatId: 'tg-1' }));
const mockChatFindUnique: jest.Mock = jest.fn(async (): Promise<any> => null);
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    ownerQuestion: mockQuestions.api,
    crossModelMessage: mockQuestions.crossModelMessage,
    crossModelChat: { ...mockQuestions.crossModelChat, findUnique: (...a: any[]) => mockChatFindUnique(...a) },
    telegramLink: { findUnique: (...a: any[]) => mockTelegramLinkFindUnique(...a) },
  },
}));

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

// In-memory context store (the digest queue + the per-question economy marker).
const mockStore = new Map<string, { value: any; createdAt: Date }>();
const mockStoreKey = (ns: string[], key: string) => `${ns.join(':')}|${key}`;
jest.mock('../../crossmodel/memory/context-store', () => ({
  __esModule: true,
  storeGet: async (ns: string[], key: string) => mockStore.get(mockStoreKey(ns, key))?.value ?? null,
  storeGetMany: async (ns: string[], keys: string[]) => {
    const out = new Map<string, any>();
    for (const k of keys) { const e = mockStore.get(mockStoreKey(ns, k)); if (e) out.set(k, e.value); }
    return out;
  },
  storePut: async (ns: string[], key: string, value: any) => {
    const prev = mockStore.get(mockStoreKey(ns, key));
    mockStore.set(mockStoreKey(ns, key), { value, createdAt: prev?.createdAt ?? new Date(Date.now()) });
  },
  storeCreate: async (ns: string[], key: string, value: any) => {
    if (mockStore.has(mockStoreKey(ns, key))) return false;
    mockStore.set(mockStoreKey(ns, key), { value, createdAt: new Date(Date.now()) });
    return true;
  },
  storeDelete: async (ns: string[], key: string) => { mockStore.delete(mockStoreKey(ns, key)); },
  storeListNamespace: async (ns: string[]) => {
    const prefix = `${ns.join(':')}|`;
    return [...mockStore.entries()]
      .filter(([k]) => k.startsWith(prefix))
      .map(([k, e]) => ({ key: k.slice(prefix.length), value: e.value, createdAt: e.createdAt }));
  },
  storePruneNamespace: async () => 0,
}));

const mockTelegramSendMessage: jest.Mock = jest.fn(async () => true);
jest.mock('../../crossmodel/telegram/telegram.service', () => ({
  __esModule: true,
  isConfigured: () => true,
  sendMessage: (...a: any[]) => mockTelegramSendMessage(...a),
}));

jest.mock('./loop-metrics.service', () => ({ __esModule: true, recordLoopMetric: jest.fn() }));

jest.mock('../coding/schedule.service', () => ({
  __esModule: true,
  fireScheduleTarget: jest.fn(async () => ({ started: true })),
  dailyCapExceeded: async () => null,
  refundDailyCapToken: async () => {},
  armOwnerAnswerRetrySchedule: async () => ({ ok: true, scheduleId: 'sched-retry-1' }),
}));

jest.mock('./hooks.service', () => ({ __esModule: true, emitHookEventSafe: async () => {} }));
jest.mock('./supervisor-state.service', () => ({ __esModule: true, appendAnsweredQuestionDirective: async () => {} }));
jest.mock('./goals.service', () => ({ __esModule: true, unblockOwnerGatedItems: async () => ({ todos: 0, goals: 0 }) }));

const mockNotify = jest.fn(async (_userId: string, _event: unknown) => ({ sent: 1, pruned: 0, failed: 0 }));
jest.mock('../../crossmodel/push/web-push.service', () => ({ __esModule: true, notifyWebPush: (u: string, e: unknown) => mockNotify(u, e) }));

import { flagOwnerQuestion, surfaceTriagedOwnerQuestions } from './owner-questions';

const flush = () => new Promise((r) => setTimeout(r, 10)); // fire-and-forget DMs + pushes
const H = 3_600_000;

beforeEach(() => {
  mockQuestions.reset();
  mockStore.clear();
  mockTelegramSendMessage.mockReset().mockResolvedValue(true);
  mockTelegramLinkFindUnique.mockReset().mockResolvedValue({ chatId: 'tg-1' });
  mockChatFindUnique.mockReset().mockResolvedValue(null);
  mockNotify.mockClear();
  delete process.env.OWNER_DECISION_DIGEST_DISABLED;
});

const flag = (over: Partial<Parameters<typeof flagOwnerQuestion>[0]> = {}) =>
  flagOwnerQuestion({ chatId: 'chat-1', userId: 'u1', question: 'Use the 8B checkpoint for tonight\'s eval run?', ...over });

describe('owner question → browser push (same delivery moment as the Telegram DM)', () => {
  it('an urgent card pushes ONCE to the owner: kind question, the filing chat, no question text', async () => {
    const r = await flag({ urgent: true });
    await flush();
    if (r.kind === 'created') expect(r.delivery).toBe('immediate');
    expect(mockNotify).toHaveBeenCalledTimes(1);
    expect(mockNotify).toHaveBeenCalledWith('u1', { kind: 'question', chatId: 'chat-1' });
    expect(JSON.stringify(mockNotify.mock.calls[0])).not.toContain('8B checkpoint');
    expect(mockTelegramSendMessage).toHaveBeenCalledTimes(1); // the DM path is unchanged
  });

  it('pushes even when the owner has no Telegram linked (independent channels)', async () => {
    mockTelegramLinkFindUnique.mockResolvedValue(null);
    await flag({ urgent: true });
    await flush();
    expect(mockTelegramSendMessage).not.toHaveBeenCalled();
    expect(mockNotify).toHaveBeenCalledTimes(1);
    expect(mockNotify).toHaveBeenCalledWith('u1', { kind: 'question', chatId: 'chat-1' });
  });

  it('an ordinary card joins the 12 h digest — no push now (owner interrupt economy)', async () => {
    const r = await flag();
    await flush();
    if (r.kind === 'created') expect(r.delivery).toBe('digest');
    expect(mockNotify).not.toHaveBeenCalled();
  });

  it('a triaged card pushes nothing until it surfaces; an urgent one then pushes once', async () => {
    mockChatFindUnique.mockResolvedValue({ isSupervisor: false });
    const r = await flag({ machineTriggered: true, urgent: true, chatId: 'lane-7', question: 'Rotate the nightly bench slot to 03:00 UTC?' });
    await flush();
    if (r.kind === 'created') expect(r.delivery).toBe('triage');
    expect(mockNotify).not.toHaveBeenCalled();
    expect(await surfaceTriagedOwnerQuestions({ now: new Date(Date.now() + 3 * H) })).toBe(1);
    await flush();
    expect(mockNotify).toHaveBeenCalledTimes(1);
    expect(mockNotify).toHaveBeenCalledWith('u1', { kind: 'question', chatId: 'lane-7' });
  });
});
