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
  it('builds a clean A2A v0.3 Agent Card with streaming enabled and zero internal leaks', () => {
    const card = buildDigbyAgentCard('https://digby.ai/');
    expect(card.url).toBe('https://digby.ai/a2a');
    expect(card.protocolVersion).toBe('0.3.0');
    expect(card.capabilities.streaming).toBe(true);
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

  it('supports SSE streaming, egress DLP redaction/blocking, fail-closed 503 DLP, contextId history, collision guard, and live AbortController cancel', async () => {
    const tasks = new Map<string, A2aTask>();
    const contexts = new Map<string, any[]>();
    const deps = {
      getTask: async (uid: string, tid: string) => tasks.get(`${uid}:${tid}`) ?? null,
      saveTask: async (uid: string, t: A2aTask) => { tasks.set(`${uid}:${t.id}`, t); },
      getContextHistory: async (uid: string, cid: string) => contexts.get(`${uid}:${cid}`) ?? [],
      saveContextHistory: async (uid: string, cid: string, h: any[]) => { contexts.set(`${uid}:${cid}`, h); },
      checkQuota: async () => ({ ok: true as const, organizationId: 'org-1' }),
      applyDlp: async (_uid: string, text: string, _org?: string, dir?: 'input' | 'output') => {
        if (text.includes('STORE_DOWN')) return { blocked: true, unavailable: true, text, reason: 'DLP unavailable' };
        if (dir === 'output' && text.includes('SECRET_OUT')) return { blocked: false, text: text.replace('SECRET_OUT', '[REDACTED]'), policyMode: 'redact' as const };
        if (dir === 'output' && text.includes('BLOCK_OUT')) return { blocked: true, text, reason: 'Output blocked by DLP', policyMode: 'block' as const };
        return { blocked: false, text, policyMode: 'off' as const };
      },
      executePrompt: async ({ prompt, history, onDelta }: any) => {
        if (prompt === 'stream-me') {
          onDelta?.('part-1 ');
          onDelta?.('part-2');
          return 'part-1 part-2';
        }
        if (prompt === 'leak-secret') return 'Token is SECRET_OUT';
        if (prompt === 'block-out') return 'Contains BLOCK_OUT';
        return `Turns=${(history ?? []).length} :: ${prompt}`;
      },
    };

    // 1. Fail-closed 503 when DLP policy store is unavailable
    const dlpDown = await handleA2aJsonRpc('u1', {
      jsonrpc: '2.0', id: 10, method: 'tasks/send',
      params: { message: { role: 'user', parts: [{ kind: 'text', text: 'STORE_DOWN' }] } },
    }, deps);
    expect(dlpDown.status).toBe(503);
    expect((dlpDown.payload.error as any).code).toBe(-32006);

    // 2. Egress DLP redacts output before persisting/returning
    const redacted = await handleA2aJsonRpc('u1', {
      jsonrpc: '2.0', id: 11, method: 'tasks/send',
      params: { id: 't-redact', message: { role: 'user', parts: [{ kind: 'text', text: 'leak-secret' }] } },
    }, deps);
    expect((redacted.payload.result as A2aTask).artifacts?.[0].parts[0].text).toBe('Token is [REDACTED]');

    // 3. Egress DLP block returns -32004 and marks task failed
    const blockedOut = await handleA2aJsonRpc('u1', {
      jsonrpc: '2.0', id: 12, method: 'tasks/send',
      params: { id: 't-block-out', message: { role: 'user', parts: [{ kind: 'text', text: 'block-out' }] } },
    }, deps);
    expect((blockedOut.payload.error as any).code).toBe(-32004);
    expect(tasks.get('u1:t-block-out')?.status.state).toBe('failed');

    // 4. Duplicate explicit params.id is rejected (-32002)
    const dup = await handleA2aJsonRpc('u1', {
      jsonrpc: '2.0', id: 13, method: 'tasks/send',
      params: { id: 't-redact', message: { role: 'user', parts: [{ kind: 'text', text: 'overwrite' }] } },
    }, deps);
    expect((dup.payload.error as any).code).toBe(-32002);

    // 5. Multi-turn contextId persists history across tasks
    const turn1 = await handleA2aJsonRpc('u1', {
      jsonrpc: '2.0', id: 14, method: 'message/send',
      params: { contextId: 'thread-7', message: { role: 'user', parts: [{ kind: 'text', text: 'hello' }] } },
    }, deps);
    expect((turn1.payload.result as A2aTask).artifacts?.[0].parts[0].text).toBe('Turns=0 :: hello');
    const turn2 = await handleA2aJsonRpc('u1', {
      jsonrpc: '2.0', id: 15, method: 'message/send',
      params: { contextId: 'thread-7', message: { role: 'user', parts: [{ kind: 'text', text: 'follow up' }] } },
    }, deps);
    expect((turn2.payload.result as A2aTask).artifacts?.[0].parts[0].text).toBe('Turns=2 :: follow up');

    // 6. SSE streaming (`message/stream`) emits working → artifact chunks → final completed status
    const sseEvents: any[] = [];
    const streamed = await handleA2aJsonRpc('u1', {
      jsonrpc: '2.0', id: 16, method: 'message/stream',
      params: { message: { role: 'user', parts: [{ kind: 'text', text: 'stream-me' }] } },
    }, deps, { writeEvent: (ev) => sseEvents.push(ev) });
    expect(streamed.streamed).toBe(true);
    expect(sseEvents.map((e) => e.result?.kind)).toEqual(['status-update', 'artifact-update', 'artifact-update', 'artifact-update', 'status-update']);
    expect(sseEvents[sseEvents.length - 1].result).toMatchObject({ final: true, status: { state: 'completed' } });

    // 7. Live tasks/cancel aborts AbortController signal and prevents overwrite back to completed
    let abortedObserved = false;
    let releaseRun!: () => void;
    const cancelRun = handleA2aJsonRpc('u1', {
      jsonrpc: '2.0', id: 17, method: 'tasks/send',
      params: { id: 't-cancel-live', message: { role: 'user', parts: [{ kind: 'text', text: 'slow' }] } },
    }, {
      ...deps,
      executePrompt: ({ signal }) => new Promise<string>((resolve) => {
        signal?.addEventListener('abort', () => { abortedObserved = true; });
        releaseRun = () => resolve('late answer');
      }),
    });
    await new Promise((r) => setTimeout(r, 15));
    const cancelRes = await handleA2aJsonRpc('u1', { jsonrpc: '2.0', id: 18, method: 'tasks/cancel', params: { id: 't-cancel-live' } }, deps);
    expect((cancelRes.payload.result as A2aTask).status.state).toBe('canceled');
    expect(abortedObserved).toBe(true);
    releaseRun();
    const afterCancel = await cancelRun;
    expect((afterCancel.payload.result as A2aTask).status.state).toBe('canceled');
    expect(tasks.get('u1:t-cancel-live')?.status.state).toBe('canceled');
  });
});
