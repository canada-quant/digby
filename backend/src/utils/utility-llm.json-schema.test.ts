/**
 * Owner gap audit #11 (2026-11-18) — SCHEMA-CONSTRAINED JSON output.
 *
 * The internal judges and extractors pulled JSON out of free text with a
 * tolerant parser (memory/model-json.ts) and never asked the SERVER to enforce
 * a schema — vLLM and modern OpenAI-compatible servers support structured
 * output (`response_format: { type: 'json_schema', … }`). utilityChat now
 * carries the caller's schema on the DeepSeek and override legs, with a
 * per-leg latch: a 400 that REJECTS the field is retried WITHOUT it once and
 * the schema latches off for the process (the tolerant parser still handles
 * the answer). The DashScope fallback omits it (the outage path stays
 * param-minimal).
 */
// Env keys are read at module load — set BEFORE the import below (the
// utility-llm.test.ts pattern; ts-jest compiles to CJS, order is preserved).
process.env.DEEPSEEK_API_KEY = 'sk-test';
process.env.DEEPSEEK_BALANCE_WARN_FLOOR = '1.00';

jest.mock('axios');
jest.mock('../config/env', () => ({
  __esModule: true,
  env: { NODE_ENV: 'test', JWT_SECRET: 'x'.repeat(32), JWT_REFRESH_SECRET: 'y'.repeat(32) },
}));
jest.mock('../config/database', () => ({
  __esModule: true,
  default: { pendingChatMessage: { count: jest.fn(async () => 0), create: jest.fn() } },
}));
jest.mock('./logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
// model-roles seam: default unset → the built-in DeepSeek chain (the
// utility-llm.test.ts pattern; the real module pulls config/env, which
// process.exit(1)s in jest).
const mockResolveRoleModel = jest.fn<Promise<string>, any[]>(async () => '');
jest.mock('../modules/crossmodel/model-endpoints/model-roles.service', () => ({
  __esModule: true,
  resolveRoleModel: (...a: any[]) => mockResolveRoleModel(...(a as [])),
  resolveRoleFallback: (key: string) => mockResolveRoleModel(key === 'utility' ? 'utility_fallback' : key),
}));
jest.mock('../modules/crossmodel/coding/coding-model', () => ({
  __esModule: true,
  ...jest.requireActual('../modules/crossmodel/coding/coding-model'),
  resolveProviderForRun: jest.fn(),
}));

import axios from 'axios';
import {
  utilityChat, isResponseFormatRejection, jsonSchemaLatchedFor, latchJsonSchemaOff, __resetJsonSchemaLatchForTests,
} from './utility-llm';
import { opsJsonSchema, type OpsSpec } from '../modules/crossmodel/memory/state-ops';

const mockPost = axios.post as jest.Mock;

const SCHEMA = { name: 'state_ops', schema: { type: 'object', properties: {}, additionalProperties: false } };
const okJson = (obj: unknown) => ({ data: { choices: [{ message: { content: JSON.stringify(obj), reasoning_content: '' }, finish_reason: 'stop' }] } });
const http400 = (detail: string) => Object.assign(new Error('Request failed with status code 400'), { response: { status: 400, data: { error: { message: detail } } } });

beforeEach(() => {
  mockPost.mockReset();
  __resetJsonSchemaLatchForTests();
  delete process.env.DASHSCOPE_API_KEY;
});
afterAll(() => {
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.DASHSCOPE_API_KEY;
});

describe('opsJsonSchema — the schema derived from an OpsSpec', () => {
  const spec: OpsSpec = {
    text: { style: { cap: 200 }, occupation: { cap: 80 } },
    lists: { goals: { cap: 12, itemCap: 80, idPrefix: 'g' } },
    maps: { tools: { cap: 20, keyCap: 40, valueCap: 200, idPrefix: 't' } },
  };
  it('mirrors StateOps: every op group required, fields exactly the spec\'s, additionalProperties false', () => {
    const { name, schema } = opsJsonSchema(spec, 'profile_ops');
    expect(name).toBe('profile_ops');
    expect(schema.required === undefined || Array.isArray(schema.required)).toBe(true);
    expect((schema as any).additionalProperties).toBe(false);
    const props = (schema as any).properties;
    expect(Object.keys(props.set.properties)).toEqual(['style', 'occupation']);
    expect(Object.keys(props.add.properties)).toEqual(['goals']);
    expect(props.add.properties.goals).toEqual({ type: 'array', items: { type: 'string' } });
    expect(Object.keys(props.put.properties)).toEqual(['tools']);
    expect(props.put.properties.tools).toMatchObject({ type: 'object', additionalProperties: { type: 'string' } });
    for (const k of ['set', 'add', 'put']) expect(props[k].additionalProperties).toBe(false);
    expect(props.update.additionalProperties).toEqual({ type: 'string' });
  });
  it('an empty spec still yields the op-group skeleton', () => {
    const { schema } = opsJsonSchema({});
    expect((schema as any).properties.set.properties).toEqual({});
    expect((schema as any).properties.remove).toEqual({ type: 'array', items: { type: 'string' } });
  });
});

describe('utilityChat jsonSchema — the request carries response_format; a rejection latches the leg off', () => {
  it('the DeepSeek request carries response_format when the caller opts in', async () => {
    mockPost.mockResolvedValueOnce(okJson({ set: {} }));
    await utilityChat([{ role: 'user', content: 'extract' }], { jsonSchema: SCHEMA });
    expect(mockPost).toHaveBeenCalledTimes(1);
    const body = mockPost.mock.calls[0][1];
    expect(body.response_format).toEqual({ type: 'json_schema', json_schema: { name: 'state_ops', schema: SCHEMA.schema, strict: true } });
  });
  it('no option → no response_format (byte-identical legacy request)', async () => {
    mockPost.mockResolvedValueOnce(okJson({ set: {} }));
    await utilityChat([{ role: 'user', content: 'extract' }]);
    expect(mockPost.mock.calls[0][1].response_format).toBeUndefined();
  });
  it('a 400 REJECTING the field is retried WITHOUT it and the leg latches off', async () => {
    mockPost
      .mockRejectedValueOnce(http400('Unrecognized request argument supplied: response_format'))
      .mockResolvedValueOnce(okJson({ set: {} }));
    const out = await utilityChat([{ role: 'user', content: 'extract' }], { jsonSchema: SCHEMA });
    expect(out).toContain('set');
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(mockPost.mock.calls[0][1].response_format).toBeDefined();
    expect(mockPost.mock.calls[1][1].response_format).toBeUndefined(); // the retry dropped it
    expect(jsonSchemaLatchedFor('deepseek')).toBe(true);
  });
  it('the latch persists: the NEXT call omits response_format from the start', async () => {
    latchJsonSchemaOff('deepseek');
    mockPost.mockResolvedValueOnce(okJson({ set: {} }));
    await utilityChat([{ role: 'user', content: 'extract' }], { jsonSchema: SCHEMA });
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost.mock.calls[0][1].response_format).toBeUndefined();
  });
  it('a 400 that does NOT name the field is NOT latched (the usual failover runs)', async () => {
    mockPost.mockRejectedValueOnce(http400('Insufficient Balance'));
    // No DASHSCOPE_API_KEY in this env → the fallback answers '' — the point is
    // the LATCH: a non-schema 400 must not disable structured output.
    const out = await utilityChat([{ role: 'user', content: 'extract' }], { jsonSchema: SCHEMA });
    expect(out).toBe('');
    expect(jsonSchemaLatchedFor('deepseek')).toBe(false);
    expect(mockPost).toHaveBeenCalledTimes(1); // no retry-without — the field was not the problem
  });
  it('the rejection matcher: names the field AND a rejection word; never the opposite complaint', () => {
    expect(isResponseFormatRejection('Unrecognized request argument supplied: response_format')).toBe(true);
    expect(isResponseFormatRejection('json_schema is not supported by this model')).toBe(true);
    expect(isResponseFormatRejection('response_format is required')).toBe(false); // the opposite complaint
    expect(isResponseFormatRejection('Insufficient Balance')).toBe(false);
  });
});
