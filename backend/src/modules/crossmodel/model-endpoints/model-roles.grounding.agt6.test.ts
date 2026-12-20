/**
 * AGT-6 — the GROUNDING model role.
 *
 * Pins: (1) the seat definition (vision + non-streaming tool seat, listed after
 * the seat it follows, fast vision built-ins only); (2) UNSET follows the
 * Computer-use vision seat (override, else its built-in) so behaviour is
 * unchanged; its own override wins; (3) sovereign profile: unset follows the
 * self-hosted VISION model, the seat carries no sovereign mapping of its own
 * (inheriting seats never do), an admin override still wins; (4) save-time
 * rules — Kimi (must stream), text-only built-ins and non-[vision] customs
 * are refused; (5) testModelRole('grounding') probes the REAL call shape: a
 * screenshot inline + the select_target tool, non-streaming.
 *
 * Mock set mirrors model-roles.probe-shape.test.ts (+ seat-call for the probe).
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error {
    constructor(public statusCode: number, public message: string, public isOperational = true) {
      super(message);
      Object.setPrototypeOf(this, AppError.prototype);
    }
  },
}));
const mockStoreGet = jest.fn(async (..._a: any[]): Promise<any> => null);
const mockStorePut = jest.fn(async (..._a: any[]) => {});
jest.mock('../memory/context-store', () => ({
  __esModule: true,
  storeGet: (...a: any[]) => mockStoreGet(...a),
  storePut: (...a: any[]) => mockStorePut(...a),
}));
const mockResolveRegistryModel = jest.fn();
jest.mock('./model-endpoints.service', () => ({
  __esModule: true,
  resolveRegistryModel: (...a: any[]) => mockResolveRegistryModel(...a),
}));
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: { userPreferences: { findUnique: jest.fn(async () => null) } },
}));
jest.mock('../../digby/coding/coding-data.service', () => ({ __esModule: true, resolveOneCodingPick: jest.fn(async () => null) }));
const mockResolveProviderForRun = jest.fn();
jest.mock('../../digby/coding/coding-model', () => ({
  __esModule: true,
  ...jest.requireActual('../../digby/coding/coding-model'),
  resolveProviderForRun: (...a: any[]) => mockResolveProviderForRun(...a),
  seatServability: jest.fn(async () => ({ reason: null })),
}));
const mockSeatCompletion = jest.fn();
jest.mock('../seat-call', () => ({
  __esModule: true,
  seatCompletion: (...a: any[]) => mockSeatCompletion(...a),
  imageUrlPart: (m: string, d: string) => ({ type: 'image_url', image_url: { url: `data:${m};base64,${d}` } }),
}));
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn(), get: jest.fn() } }));

import {
  MODEL_ROLES,
  VISION_ROLES,
  NON_STREAMING_TOOL_ROLES,
  FALLBACKABLE_ROLES,
  SEAT_PERSONAS,
  builtInOptionsFor,
  isModelRoleKey,
  roleDefaultModel,
  resolveRoleModel,
  updateModelRoles,
  listModelRoles,
  testModelRole,
  clearModelRoleCache,
} from './model-roles.service';
import { SOVEREIGN_SEAT_CAPABILITY, sovereignRoleDefault } from './sovereign-plan';

const statefulStore = (initial: any = null) => {
  let stored: any = initial;
  mockStoreGet.mockImplementation(async () => stored);
  mockStorePut.mockImplementation(async (_ns: any, _k: any, v: any) => { stored = v; });
};

const DEEPSEEK = { url: 'https://api.deepseek.com/chat/completions', apiKey: 'ds-key', model: 'deepseek-flash', label: 'DeepSeek direct', extra: {}, supportsVision: true };

beforeEach(() => {
  jest.clearAllMocks();
  mockStoreGet.mockResolvedValue(null);
  mockResolveRegistryModel.mockResolvedValue(null);
  clearModelRoleCache();
});

describe('grounding seat — definition', () => {
  it('is a real seat right after computer_vision: vision + non-streaming tool seat, inherits computer_vision, no hardcoded default', () => {
    const keys = MODEL_ROLES.map(r => r.key);
    expect(isModelRoleKey('grounding')).toBe(true);
    expect(keys.indexOf('grounding')).toBe(keys.indexOf('computer_vision') + 1);
    const def = MODEL_ROLES.find(r => r.key === 'grounding')!;
    expect(def).toMatchObject({ persona: 'Grounding', defaultModel: '', inheritsFrom: 'computer_vision', fallbackable: true });
    expect(def.description).toMatch(/select_target/);
    expect(def.description).toMatch(/Computer-use vision/);
    expect(VISION_ROLES.has('grounding')).toBe(true);
    expect(NON_STREAMING_TOOL_ROLES.has('grounding')).toBe(true);
    expect(FALLBACKABLE_ROLES.has('grounding')).toBe(true);
    expect(SEAT_PERSONAS.grounding).toBe('Grounding');
    // The parent does not itself inherit (one hop).
    expect(MODEL_ROLES.find(r => r.key === 'computer_vision')!.inheritsFrom).toBeUndefined();
  });

  it('built-ins: the fast vision models only (no must-stream Kimi, no text-only glm-5.3)', () => {
    expect(builtInOptionsFor('grounding')).toEqual(['glm-5.3-flash', 'deepseek-flash', 'qwen3.6-27b']);
  });
});

describe('grounding seat — UNSET falls back to the Computer-use vision seat', () => {
  it('unset → the vision seat\'s built-in default (behaviour unchanged)', async () => {
    expect(roleDefaultModel('grounding', {})).toBe('deepseek-flash');
    expect(await resolveRoleModel('grounding')).toBe('deepseek-flash');
  });

  it('unset → FOLLOWS a computer_vision override; its own override wins; clearing it follows again', async () => {
    statefulStore({ roles: { computer_vision: 'glm-5.3-flash' } });
    expect(await resolveRoleModel('grounding')).toBe('glm-5.3-flash');
    await updateModelRoles({ grounding: 'qwen3.6-27b' });
    expect(await resolveRoleModel('grounding')).toBe('qwen3.6-27b');
    expect(await resolveRoleModel('computer_vision')).toBe('glm-5.3-flash');
    await updateModelRoles({ grounding: '' });
    expect(await resolveRoleModel('grounding')).toBe('glm-5.3-flash');
  });

  it('the admin view shows the inherited model as the default and flags the seat as inheriting', async () => {
    mockStoreGet.mockResolvedValue({ roles: { computer_vision: 'glm-5.3-flash' } });
    const roles = await listModelRoles();
    expect(roles.find(r => r.key === 'grounding')).toMatchObject({
      persona: 'Grounding', inheritsFrom: 'computer_vision', defaultModel: 'glm-5.3-flash', override: null, effective: 'glm-5.3-flash',
      builtInOptions: ['glm-5.3-flash', 'deepseek-flash', 'qwen3.6-27b'],
    });
  });
});

describe('grounding seat — sovereign profile', () => {
  const SOV_ENV = ['MODEL_PROFILE', 'SOVEREIGN_BASE_URL', 'SOVEREIGN_CHAT_MODEL', 'SOVEREIGN_VISION_MODEL', 'SOVEREIGN_VISION_BASE_URL'];
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => { for (const k of SOV_ENV) saved[k] = process.env[k]; });
  afterEach(() => {
    for (const k of SOV_ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });

  it('unset → the SELF-HOSTED vision model; no sovereign mapping of its own; an override still wins', async () => {
    process.env.MODEL_PROFILE = 'sovereign';
    process.env.SOVEREIGN_BASE_URL = 'http://vllm:8000/v1';
    process.env.SOVEREIGN_CHAT_MODEL = 'glm-awq';
    process.env.SOVEREIGN_VISION_MODEL = 'qwen-vl';
    process.env.SOVEREIGN_VISION_BASE_URL = 'http://vllm-vl:8000/v1';
    const visionSpec = sovereignRoleDefault('computer_vision');
    expect(visionSpec).toMatch(/^sovereign(-vision)?:qwen-vl$/);
    // Inheriting seats carry no sovereign mapping — they follow their parent.
    expect(Object.hasOwn(SOVEREIGN_SEAT_CAPABILITY, 'grounding')).toBe(false);
    expect(sovereignRoleDefault('grounding')).toBeNull();
    expect(roleDefaultModel('grounding', {})).toBe(visionSpec);
    expect(await resolveRoleModel('grounding')).toBe(visionSpec);
    mockStoreGet.mockResolvedValue({ roles: { grounding: 'lab:ui-tars-7b' } });
    clearModelRoleCache();
    expect(await resolveRoleModel('grounding')).toBe('lab:ui-tars-7b');
  });

  it('hosted (unset profile): the built-in lineup, byte-identical', () => {
    for (const k of SOV_ENV) delete process.env[k];
    expect(roleDefaultModel('grounding', {})).toBe('deepseek-flash');
  });
});

describe('grounding seat — save-time rules', () => {
  it('refuses Kimi (must stream), a text-only built-in and a custom model not flagged [vision]; accepts a [vision] custom', async () => {
    statefulStore(null);
    await expect(updateModelRoles({ grounding: 'kimi-k3' })).rejects.toMatchObject({ statusCode: 400 });
    await expect(updateModelRoles({ grounding: 'glm-5.3' })).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('text-only') });
    mockResolveRegistryModel.mockResolvedValue({ chatCapable: true, coding: true, supportsVision: false, kind: 'chat' });
    await expect(updateModelRoles({ grounding: 'lab:text-model' })).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('[vision]') });
    mockResolveRegistryModel.mockResolvedValue({ chatCapable: true, coding: true, supportsVision: true, kind: 'chat' });
    await updateModelRoles({ grounding: 'lab:ui-tars-7b' });
    expect(await resolveRoleModel('grounding')).toBe('lab:ui-tars-7b');
  });
});

describe('testModelRole(grounding) — the REAL call shape (screenshot + select_target)', () => {
  it('unset seat: probes the inherited vision model with an inline screenshot and the select_target tool', async () => {
    mockResolveProviderForRun.mockResolvedValue(DEEPSEEK);
    mockSeatCompletion.mockResolvedValue({ text: '', reasoning: '', toolCalls: [{ id: 't1', name: 'select_target', arguments: '{"id":"1","reason":"the red one"}' }], finishReason: 'tool_calls', hadReasoning: false });
    const r = await testModelRole('grounding');
    expect(r.ok).toBe(true);
    expect(r.target).toBe('built-in default (deepseek-flash)');
    expect(r.detail).toContain('grounding call shape OK (screenshot inline + select_target tool, non-streaming)');
    expect(r.detail).toContain('picked [1] "Red" — correct');
    expect(mockResolveProviderForRun).toHaveBeenCalledWith('deepseek-flash');
    const [provider, messages, opts] = mockSeatCompletion.mock.calls[0];
    expect(provider).toBe(DEEPSEEK);
    expect(messages[0].role).toBe('system');
    expect(messages[1].content[0].text).toContain('Target: the red button');
    expect(messages[1].content[1].type).toBe('image_url');
    expect(messages[1].content[1].image_url.url).toMatch(/^data:image\/jpeg;base64,\/9j\//);
    expect(opts.tools.map((t: any) => t.function.name)).toEqual(['select_target']);
    expect(opts.toolChoice).toBe('auto');
  });

  it('a wrong pick still proves the call shape (ok) and says so; prose instead of the tool fails', async () => {
    mockResolveProviderForRun.mockResolvedValue(DEEPSEEK);
    mockSeatCompletion.mockResolvedValueOnce({ text: '', reasoning: '', toolCalls: [{ id: 't1', name: 'select_target', arguments: '{"id":"2"}' }], finishReason: 'tool_calls', hadReasoning: false });
    const wrong = await testModelRole('grounding');
    expect(wrong.ok).toBe(true);
    expect(wrong.detail).toContain('picked [2] — WRONG');
    mockSeatCompletion.mockResolvedValueOnce({ text: 'The red button is on the left.', reasoning: '', toolCalls: [], finishReason: 'stop', hadReasoning: false });
    const prose = await testModelRole('grounding');
    expect(prose.ok).toBe(false);
    expect(prose.error).toContain('without calling select_target');
  });

  it('a keyless built-in is refused honestly; a provider error is scrubbed into the result', async () => {
    mockResolveProviderForRun.mockResolvedValue({ ...DEEPSEEK, apiKey: '' });
    const keyless = await testModelRole('grounding', 'glm-5.3-flash');
    expect(keyless.ok).toBe(false);
    expect(keyless.error).toContain('no API key');
    mockResolveProviderForRun.mockResolvedValue(DEEPSEEK);
    mockSeatCompletion.mockRejectedValueOnce(Object.assign(new Error('Request failed with status code 400'), { response: { status: 400, data: { error: { message: 'image input not supported' } } } }));
    const bad = await testModelRole('grounding', 'deepseek-flash');
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain('image input not supported');
  });
});
