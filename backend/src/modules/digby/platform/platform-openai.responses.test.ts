import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

const mockStore = new Map<string, any>();

jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: {} }));
jest.mock('../../../utils/jwt', () => ({
  verifyAccessToken: jest.fn(() => { const e = new Error('bad'); e.name = 'JsonWebTokenError'; throw e; }),
}));
jest.mock('../../auth/password-change-cutoff', () => ({ isRevokedByPasswordChange: jest.fn(async () => false) }));
jest.mock('../../../middleware/auth-signal', () => ({ buildInvalidTokenSample: jest.fn(), recordInvalidTokenSignal: jest.fn(), isDeadTokenShape: jest.fn(() => false) }));
jest.mock('../memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async (ns: string[], key: string) => mockStore.get(`${ns.join(':')}::${key}`) ?? null),
  storePut: jest.fn(async (ns: string[], key: string, value: any) => { mockStore.set(`${ns.join(':')}::${key}`, value); }),
}));

const TOKENS: Record<string, { userId: string; scopes: string[] }> = {
  dgt_write: { userId: 'u1', scopes: ['chats:write'] },
};
const USERS: Record<string, any> = {
  u1: { id: 'u1', email: 'owner@example.com', role: 'USER', isChild: false, parentId: null, isActive: true },
};
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    agentToken: {
      findUnique: jest.fn(async ({ where }: any) => {
        const hit = Object.entries(TOKENS).find(([raw]) => require('crypto').createHash('sha256').update(raw).digest('hex') === where.tokenHash);
        return hit ? { id: `tok-${hit[0]}`, userId: hit[1].userId, scopes: hit[1].scopes, revokedAt: null, expiresAt: null, lastUsedAt: new Date() } : null;
      }),
      update: jest.fn(async () => ({})),
    },
    user: { findUnique: jest.fn(async ({ where }: any) => USERS[where.id] ?? null) },
    activity: { create: jest.fn(async () => ({})) },
  },
}));

const mockRunChatAgentTurn = jest.fn();
jest.mock('../chat-agent/chat-agent.service', () => ({
  __esModule: true,
  runChatAgentTurn: (...a: any[]) => mockRunChatAgentTurn(...a),
}));
const mockGuardOrgSend = jest.fn(async (..._a: any[]) => ({ organizationId: 'org-1' }));
const mockOrgForUser = jest.fn(async (..._a: any[]) => ({ id: 'org-1' }));
jest.mock('../org/org-quota.service', () => ({
  __esModule: true,
  guardOrgSend: (...a: any[]) => mockGuardOrgSend(...a),
  orgForUser: (...a: any[]) => mockOrgForUser(...a),
}));

import { createRootOpenAiGatewayRouter, createCleanStreamEmitter } from './platform-openai.routes';
import { saveOrgDlpPolicy } from './dlp-egress';

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/v1', createRootOpenAiGatewayRouter());
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.on('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
});

beforeEach(() => {
  jest.clearAllMocks();
  mockStore.clear();
  mockGuardOrgSend.mockResolvedValue({ organizationId: 'org-1' });
  mockOrgForUser.mockResolvedValue({ id: 'org-1' });
});

describe('root /v1 OpenAI Gateway — /v1/responses, real usage, incremental streaming & DLP', () => {
  it('POST /v1/responses returns canonical Response envelope with real usage and chains previous_response_id', async () => {
    mockRunChatAgentTurn.mockImplementationOnce(async (args: any) => {
      args.send('chunk', { content: 'Answer 1.' });
      args.send('complete', { usage: { promptTokens: 420, completionTokens: 15, cachedTokens: 300 } });
    });

    const r1 = await fetch(`${base}/responses`, {
      method: 'POST',
      headers: { authorization: 'Bearer dgt_write', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'digby', instructions: 'Be concise.', input: 'First question' }),
    });
    expect(r1.status).toBe(200);
    const b1: any = await r1.json();
    expect(b1.object).toBe('response');
    expect(b1.status).toBe('completed');
    expect(b1.output_text).toBe('Answer 1.');
    expect(b1.usage).toEqual({
      input_tokens: 420,
      output_tokens: 15,
      total_tokens: 435,
      input_tokens_details: { cached_tokens: 300 },
    });

    // Give fire-and-forget storePut one microtask
    await new Promise((r) => setImmediate(r));

    mockRunChatAgentTurn.mockImplementationOnce(async (args: any) => {
      expect(args.message).toContain('User: First question');
      expect(args.message).toContain('Assistant: Answer 1.');
      expect(args.message).toContain('User: Follow-up');
      args.send('chunk', { content: 'Answer 2.' });
    });

    const r2 = await fetch(`${base}/responses`, {
      method: 'POST',
      headers: { authorization: 'Bearer dgt_write', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'digby', previous_response_id: b1.id, input: 'Follow-up' }),
    });
    expect(r2.status).toBe(200);
    const b2: any = await r2.json();
    expect(b2.previous_response_id).toBe(b1.id);
    expect(b2.output_text).toBe('Answer 2.');
  });

  it('POST /v1/responses streaming emits typed OpenAI Responses SSE lifecycle events', async () => {
    mockRunChatAgentTurn.mockImplementationOnce(async (args: any) => {
      args.send('chunk', { content: 'Hello ' });
      args.send('chunk', { content: 'stream!' });
      args.send('complete', { usage: { promptTokens: 100, completionTokens: 10, cachedTokens: 0 } });
    });

    const res = await fetch(`${base}/responses`, {
      method: 'POST',
      headers: { authorization: 'Bearer dgt_write', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'digby', input: 'Hi', stream: true }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const text = await res.text();
    expect(text).toContain('event: response.created');
    expect(text).toContain('event: response.output_text.delta');
    expect(text).toContain('"delta":"Hello "');
    expect(text).toContain('"delta":"stream!"');
    expect(text).toContain('event: response.completed');
  });

  it('org DLP block mode rejects sensitive PII before calling the model', async () => {
    await saveOrgDlpPolicy('org-1', { mode: 'block', categories: ['US_SSN'], customRules: [] });

    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer dgt_write', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'digby', messages: [{ role: 'user', content: 'SSN 123-45-6789' }] }),
    });
    expect(res.status).toBe(400);
    const body: any = await res.json();
    expect(body.error.code).toBe('dlp_policy_blocked');
    expect(mockRunChatAgentTurn).not.toHaveBeenCalled();
  });

  it('still enforces DLP (or fails closed 503) when quota guard hits a transient non-quota error', async () => {
    await saveOrgDlpPolicy('org-1', { mode: 'block', categories: ['US_SSN'], customRules: [] });

    // Quota guard throws transient error, but orgForUser resolves org-1 => DLP STILL blocks PII
    mockGuardOrgSend.mockRejectedValueOnce(new Error('transient counter blip'));
    const blocked = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer dgt_write', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'digby', messages: [{ role: 'user', content: 'SSN 123-45-6789' }] }),
    });
    expect(blocked.status).toBe(400);
    expect(((await blocked.json()) as any).error.code).toBe('dlp_policy_blocked');
    expect(mockRunChatAgentTurn).not.toHaveBeenCalled();

    // Both quota guard AND orgForUser fail => fails CLOSED with 503 dlp_unavailable
    mockGuardOrgSend.mockRejectedValueOnce(new Error('transient counter blip'));
    mockOrgForUser.mockRejectedValueOnce(new Error('db unreachable'));
    const unavailable = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer dgt_write', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'digby', messages: [{ role: 'user', content: 'Hello' }] }),
    });
    expect(unavailable.status).toBe(503);
    expect(((await unavailable.json()) as any).error.code).toBe('dlp_unavailable');
    expect(mockRunChatAgentTurn).not.toHaveBeenCalled();
  });

  it('createCleanStreamEmitter streams clean text immediately and strips split [CANVAS]/[FOLLOWUPS] chrome', () => {
    const deltas: string[] = [];
    const em = createCleanStreamEmitter((d) => deltas.push(d));
    em.push('Clean ');
    em.push('answer. [CAN');
    em.push('VAS:type=code]secret[/CANVAS]');
    em.flushRemainder('Clean answer.');
    expect(deltas.join('')).toBe('Clean answer. ');
  });
});
