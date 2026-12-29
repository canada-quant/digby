/**
 * 2026-11-25 — the Digby Kids seat walks its chain (owner: "is the custom
 * fallback not setup for all agents" → "fix all the remaining gaps too").
 *
 * The Kids seat called ONE provider: a spent plan or a provider outage ended
 * the child's turn with an error while the built-in default was healthy. It
 * now moves to the next provider — same tutor prompt, same guardrails — but
 * ONLY while nothing of the answer has reached the child: a failure after the
 * answer started is never restarted (the child would see two answers).
 */
import { EventEmitter } from 'events';

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../utils/utility-llm', () => ({ __esModule: true, utilityChat: jest.fn() }));
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn() } }));
const mockResolveRoleModel = jest.fn(async (_r: string) => '');
const mockResolveRoleFallback = jest.fn(async (_r: string) => '');
jest.mock('../model-endpoints/model-roles.service', () => ({
  __esModule: true,
  resolveRoleModel: (...a: any[]) => mockResolveRoleModel(...(a as [string])),
  resolveRoleFallback: (...a: any[]) => mockResolveRoleFallback(...(a as [string])),
}));
jest.mock('../model-endpoints/model-endpoints.service', () => ({
  __esModule: true,
  resolveRegistryModel: async (spec: string) => (spec === 'dashscope-plan:qwen3.6-flash' ? {
    url: 'https://token-plan.example/v1/chat/completions', baseUrl: 'https://token-plan.example/v1', apiKey: 'plan-key',
    model: 'qwen3.6-flash', label: 'dashscope-plan', supportsVision: false, coding: true, chatCapable: true, thinkingOff: false,
  } : null),
}));
jest.mock('../platform/loop-metrics.service', () => ({ __esModule: true, noteSeatFallback: jest.fn() }));

import axios from 'axios';
import { streamKidResponse } from './qwen-kid.integration';

const mockedPost = axios.post as jest.Mock;
const PLAN_URL = 'https://token-plan.example/v1/chat/completions';

/** A streamed answer: the given text deltas, then end (or an error after them). */
function stream(deltas: string[], failAfter?: Error) {
  const em = new EventEmitter();
  setImmediate(() => {
    for (const d of deltas) em.emit('data', Buffer.from(`data: ${JSON.stringify({ choices: [{ delta: { content: d } }] })}\n\n`));
    if (failAfter) em.emit('error', failAfter); else { em.emit('data', Buffer.from('data: [DONE]\n\n')); em.emit('end'); }
  });
  return { data: em };
}
const httpError = (status: number) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data: {} } });

const SAVED = process.env.DASHSCOPE_API_KEY;
beforeEach(() => {
  jest.clearAllMocks();
  process.env.DASHSCOPE_API_KEY = 'sk-direct';
  mockResolveRoleModel.mockImplementation(async (r: string) => (r === 'kids' ? 'dashscope-plan:qwen3.6-flash' : ''));
  mockResolveRoleFallback.mockResolvedValue('');
});
afterEach(() => { if (SAVED === undefined) delete process.env.DASHSCOPE_API_KEY; else process.env.DASHSCOPE_API_KEY = SAVED; });

describe('streamKidResponse — the Kids seat chain', () => {
  it('a healthy seat answers from the seat: one call, the chunks reach the child', async () => {
    mockedPost.mockResolvedValueOnce(stream(['What do ', 'you think?']));
    const chunks: string[] = [];
    const r = await streamKidResponse('why is the sky blue', { age: 9 } as any, (t) => chunks.push(t));
    expect(mockedPost).toHaveBeenCalledTimes(1);
    expect(mockedPost.mock.calls[0][0]).toBe(PLAN_URL);
    expect(r).toEqual({ text: 'What do you think?', model: 'qwen3.6-flash' });
    expect(chunks.join('')).toBe('What do you think?');
  });

  it('the seat is refused BEFORE any answer (a spent plan) ⇒ the built-in default answers with the SAME prompt', async () => {
    mockedPost.mockRejectedValueOnce(httpError(429)).mockResolvedValueOnce(stream(['Good question! ', 'What have you noticed?']));
    const chunks: string[] = [];
    const r = await streamKidResponse('why is the sky blue', { age: 9, guardrails: 'No scary stories.' } as any, (t) => chunks.push(t));
    expect(mockedPost).toHaveBeenCalledTimes(2);
    const [firstUrl, firstBody] = mockedPost.mock.calls[0];
    const [secondUrl, secondBody] = mockedPost.mock.calls[1];
    expect(firstUrl).toBe(PLAN_URL);
    expect(secondUrl).not.toBe(PLAN_URL); // the built-in qwen3.6-flash on the direct key
    expect(secondBody.messages).toEqual(firstBody.messages); // same tutor prompt, same guardrails, same history
    expect(secondBody.messages[0].content).toContain('No scary stories.');
    expect(r.text).toBe('Good question! What have you noticed?');
    expect(chunks.join('')).toBe('Good question! What have you noticed?'); // the child sees ONE answer
  });

  it('a failure AFTER the answer started is never restarted on another model', async () => {
    mockedPost.mockResolvedValueOnce(stream(['Let us think about '], httpError(502)));
    const chunks: string[] = [];
    await expect(streamKidResponse('q', { age: 9 } as any, (t) => chunks.push(t))).rejects.toThrow(/502/);
    expect(mockedPost).toHaveBeenCalledTimes(1);
    expect(chunks.join('')).toBe('Let us think about ');
  });

});
