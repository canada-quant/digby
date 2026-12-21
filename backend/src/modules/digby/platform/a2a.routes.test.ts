jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../middleware/auth', () => ({ rejectChild: (_req: any, _res: any, next: any) => next() }));
jest.mock('../../../middleware/agent-auth', () => ({ authenticatePlatform: (_req: any, _res: any, next: any) => next() }));
jest.mock('../../../middleware/redis-rate-limit-store', () => ({
  RedisRateLimitStore: class { init() {} increment() { return Promise.resolve({ totalHits: 1, resetTime: new Date() }); } decrement() {} resetKey() {} },
}));

const mockGuardOrgSend = jest.fn(async () => ({ organizationId: 'org-1' }));
const mockOrgForUser = jest.fn(async () => ({ id: 'org-1' }));
jest.mock('../org/org-quota.service', () => ({
  __esModule: true,
  guardOrgSend: (...a: any[]) => mockGuardOrgSend(...(a as [])),
  orgForUser: (...a: any[]) => mockOrgForUser(...(a as [])),
}));
const mockGetOrgDlpPolicy = jest.fn(async () => ({ mode: 'off', categories: [], customRules: [] }));
jest.mock('./dlp-egress', () => ({
  __esModule: true,
  getOrgDlpPolicy: (...a: any[]) => mockGetOrgDlpPolicy(...(a as [])),
  applyDlpToMessages: jest.fn((msgs: any) => ({ blocked: false, messages: msgs, hits: [] })),
}));

import {
  buildDigbyAgentCard,
  extractTextFromA2aMessage,
  handleA2aJsonRpc,
  resolvePublicOrigin,
  type A2aTask,
} from './a2a.routes';

describe('External A2A Protocol — Agent Card & JSON-RPC 2.0 (SOTA Phase 5B)', () => {
  it('builds a clean A2A v0.3 Agent Card with zero internal leaks', () => {
    const card = buildDigbyAgentCard('https://digby.ai/');
    expect(card.url).toBe('https://digby.ai/a2a');
    expect(card.protocolVersion).toBe('0.3.0');
    expect(card.securitySchemes.bearer).toMatchObject({ type: 'http', scheme: 'bearer' });
    expect(card.skills.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(card)).not.toMatch(/crossmodel|rds\.amazonaws|100\.106/i);
  });

  it('extracts text and data parts cleanly from A2A messages', () => {
    expect(extractTextFromA2aMessage({
      role: 'user',
      parts: [{ kind: 'text', text: 'Hello' }, { kind: 'data', data: { env: 'prod' } }],
    })).toBe('Hello\n{"env":"prod"}');
  });

  it('executes tasks/send, retrieves user-scoped tasks/get, enforces DLP block, and cancels open tasks', async () => {
    const tasks = new Map<string, A2aTask>();
    const deps = {
      getTask: async (uid: string, tid: string) => tasks.get(`${uid}:${tid}`) ?? null,
      saveTask: async (uid: string, t: A2aTask) => { tasks.set(`${uid}:${t.id}`, t); },
      checkQuota: async () => ({ ok: true as const }),
      applyDlp: async (_uid: string, text: string) => (
        text.includes('BLOCK_ME')
          ? { blocked: true, text, reason: 'Blocked by test DLP' }
          : { blocked: false, text }
      ),
      executePrompt: async ({ prompt }: { prompt: string }) => `Echo: ${prompt}`,
    };

    // tasks/send completes cleanly
    const sendRes = await handleA2aJsonRpc('user-a', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tasks/send',
      params: { id: 'task-1', message: { role: 'user', parts: [{ kind: 'text', text: 'Summarize Q4' }] } },
    }, deps);
    expect(sendRes.status).toBe(200);
    expect((sendRes.payload.result as A2aTask).status.state).toBe('completed');
    expect((sendRes.payload.result as A2aTask).artifacts?.[0].parts[0].text).toBe('Echo: Summarize Q4');

    // User A can retrieve task-1; User B gets -32001 (isolation)
    const getA = await handleA2aJsonRpc('user-a', { jsonrpc: '2.0', id: 2, method: 'tasks/get', params: { id: 'task-1' } }, deps);
    expect((getA.payload.result as A2aTask).id).toBe('task-1');
    const getB = await handleA2aJsonRpc('user-b', { jsonrpc: '2.0', id: 3, method: 'tasks/get', params: { id: 'task-1' } }, deps);
    expect((getB.payload.error as any).code).toBe(-32001);

    // Completed task cannot be canceled (-32002)
    const cancelDone = await handleA2aJsonRpc('user-a', { jsonrpc: '2.0', id: 4, method: 'tasks/cancel', params: { id: 'task-1' } }, deps);
    expect((cancelDone.payload.error as any).code).toBe(-32002);

    // Working task CAN be canceled
    tasks.set('user-a:task-open', {
      id: 'task-open',
      contextId: 'ctx-1',
      kind: 'task',
      status: { state: 'working', timestamp: new Date().toISOString() },
    });
    const cancelOpen = await handleA2aJsonRpc('user-a', { jsonrpc: '2.0', id: 5, method: 'tasks/cancel', params: { id: 'task-open' } }, deps);
    expect((cancelOpen.payload.result as A2aTask).status.state).toBe('canceled');

    // DLP block returns -32004
    const blocked = await handleA2aJsonRpc('user-a', {
      jsonrpc: '2.0',
      id: 6,
      method: 'message/send',
      params: { message: { role: 'user', parts: [{ kind: 'text', text: 'BLOCK_ME secret' }] } },
    }, deps);
    expect((blocked.payload.error as any).code).toBe(-32004);
  });

  it('fails closed with 503 (-32006) when default DLP policy or org resolution fails', async () => {
    const tasks = new Map<string, A2aTask>();
    const executePrompt = jest.fn(async () => 'should not run');

    // Case 1: DLP policy store throws
    mockGuardOrgSend.mockResolvedValueOnce({ organizationId: 'org-1' });
    mockGetOrgDlpPolicy.mockRejectedValueOnce(new Error('db down'));
    const r1 = await handleA2aJsonRpc('user-a', {
      jsonrpc: '2.0',
      id: 10,
      method: 'tasks/send',
      params: { message: { role: 'user', parts: [{ kind: 'text', text: 'Sensitive SSN 123-45-6789' }] } },
    }, {
      getTask: async (uid, tid) => tasks.get(`${uid}:${tid}`) ?? null,
      saveTask: async (uid, t) => { tasks.set(`${uid}:${t.id}`, t); },
      executePrompt,
    });
    expect(r1.status).toBe(503);
    expect((r1.payload.error as any).code).toBe(-32006);
    expect(executePrompt).not.toHaveBeenCalled();

    // Case 2: quota guard throws transient error AND orgForUser fails -> must NOT silently skip DLP
    mockGuardOrgSend.mockRejectedValueOnce(new Error('redis timeout'));
    mockOrgForUser.mockRejectedValueOnce(new Error('db timeout'));
    const r2 = await handleA2aJsonRpc('user-a', {
      jsonrpc: '2.0',
      id: 11,
      method: 'message/send',
      params: { message: { role: 'user', parts: [{ kind: 'text', text: 'Sensitive SSN 123-45-6789' }] } },
    }, {
      getTask: async (uid, tid) => tasks.get(`${uid}:${tid}`) ?? null,
      saveTask: async (uid, t) => { tasks.set(`${uid}:${t.id}`, t); },
      executePrompt,
    });
    expect(r2.status).toBe(503);
    expect((r2.payload.error as any).code).toBe(-32006);
    expect(executePrompt).not.toHaveBeenCalled();
  });

  it('never reflects spoofable x-forwarded-host into resolvePublicOrigin', () => {
    const prevSelf = process.env.SELFHOST_PUBLIC_URL;
    const prevFront = process.env.FRONTEND_URL;
    delete process.env.SELFHOST_PUBLIC_URL;
    delete process.env.FRONTEND_URL;
    try {
      const origin = resolvePublicOrigin({
        protocol: 'https',
        headers: { host: 'digby.example.com', 'x-forwarded-host': 'evil.example' },
      });
      expect(origin).toBe('https://digby.example.com');
    } finally {
      if (prevSelf !== undefined) process.env.SELFHOST_PUBLIC_URL = prevSelf;
      if (prevFront !== undefined) process.env.FRONTEND_URL = prevFront;
    }
  });
});
