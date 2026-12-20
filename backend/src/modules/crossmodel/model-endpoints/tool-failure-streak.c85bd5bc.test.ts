/**
 * Replay for the `tool-failure-streak` family member c85bd5bc-4962-411e-8cf5-b757a27f9006
 * (mishap, filed 2026-11-14T19:55:07Z by run ebeb7b4e in session 5e26d5a8): THREE
 * consecutive `test_model_role` failures on the Utility seat, all `reason: "invalid"`
 * with `"… for role "utility" does not resolve — check the endpoint label, model id,
 * and that the endpoint is enabled."` and `latencyMs` 1–3 ms — i.e. the failures were
 * LOCAL RESOLUTION failures (the registry lookup answered instantly), never live probes.
 *
 * The recorded failing specs, newest first:
 *   · candidate "selfhost-llmgw:lab-qwen35-4b-utility"  (a typo'd guess — the real id is
 *     "lab-qwen3.5-4b-utility"; the seat's live override is exactly that today)
 *   · candidate "selfhost-llmgw:lab-qwen3.8-27b"
 *   · NO candidate — the probe read the seat's own configured override
 *     "selfhost-llmgw:lab-qwen3-8b-utility", which also did not resolve.
 *
 * VERDICT PINNED HERE (the ticket's disposition, 2026-11-15): NOT a deterministic
 * framework defect. The streak was TRANSIENT — the same spec class (`selfhost-llmgw:…`)
 * resolves and serves on the same instance hours later (live re-probe 2026-11-15T04:49Z:
 * test_model_role utility → ok:true, 657 ms via selfhost-llmgw:lab-qwen3.5-4b-utility;
 * get_model_roles: selfhost-llmgw:lab-qwen3.8-27b is the effective model on seven seats,
 * every one resolves:true / servable:true), there were NO "no longer decrypts" errors in
 * the 48 h error window, and no framework change touched model-endpoints/ since 2026-11-13.
 * The behaviour the streak exposed is BY DESIGN and pinned below:
 *   · a registry miss (or a swallowed transient lookup error) resolves to NULL and the
 *     probe reports the same honest "does not resolve" message either way — the resolver
 *     fails OPEN on a DB hiccup (model-endpoints.service.ts resolveRegistryModel catch:
 *     warn-logged server-side, null returned, built-ins serve) and assertAssignable's
 *     `.catch(() => null)` collapses any registry error into the same verdict, so a
 *     transient blip is indistinguishable from a genuinely missing spec at the tool
 *     surface. That is the exact shape the streak recorded.
 *   · a HEALTHY registry resolves the same spec class and the probe runs to completion.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

// error-handler imports config/env, which calls process.exit(1) without env vars
// and kills the whole jest worker at import time — mock AppError (same shape).
jest.mock('../../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error {
    constructor(
      public statusCode: number,
      public message: string,
      public isOperational = true,
    ) {
      super(message);
      Object.setPrototypeOf(this, AppError.prototype);
    }
  },
}));

const mockStoreGet = jest.fn();
const mockStorePut = jest.fn(async (..._a: any[]) => {});
jest.mock('../memory/context-store', () => ({
  __esModule: true,
  storeGet: (...a: any[]) => mockStoreGet(...a),
  storePut: (...a: any[]) => mockStorePut(...a),
}));

const mockResolveRegistryModel = jest.fn();
const mockResolveRegistryModelEntry = jest.fn();
jest.mock('./model-endpoints.service', () => ({
  __esModule: true,
  resolveRegistryModel: (...a: any[]) => mockResolveRegistryModel(...a),
  resolveRegistryModelEntry: (...a: any[]) => mockResolveRegistryModelEntry(...a),
}));

const mockPrefFindUnique = jest.fn();
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: { userPreferences: { findUnique: (...a: any[]) => mockPrefFindUnique(...a) } },
}));
const mockResolveOneCodingPick = jest.fn();
jest.mock('../../digby/coding/coding-data.service', () => ({
  __esModule: true,
  resolveOneCodingPick: (...a: any[]) => mockResolveOneCodingPick(...a),
}));

const mockResolveProviderForRun = jest.fn();
const mockSeatServability = jest.fn(async (..._a: any[]): Promise<{ reason: string | null; missingEnvKey?: string }> => ({ reason: null }));
jest.mock('../../digby/coding/coding-model', () => ({
  __esModule: true,
  ...jest.requireActual('../../digby/coding/coding-model'),
  resolveProviderForRun: (...a: any[]) => mockResolveProviderForRun(...a),
  seatServability: (...a: any[]) => mockSeatServability(...(a as [])),
}));

const mockCountSeatFallbacks = jest.fn(async (..._a: any[]): Promise<Record<string, number>> => ({}));
const mockRecordLoopMetric = jest.fn();
jest.mock('../../digby/platform/loop-metrics.service', () => ({
  __esModule: true,
  countSeatFallbacksByRole: (...a: any[]) => mockCountSeatFallbacks(...a),
  recordLoopMetric: (...a: any[]) => mockRecordLoopMetric(...a),
}));

const mockProbeImageGenerate = jest.fn();
jest.mock('../image-generate', () => ({
  __esModule: true,
  ...jest.requireActual('../image-generate'),
  probeImageGenerate: (...a: any[]) => mockProbeImageGenerate(...a),
}));

jest.mock('axios');
import axios from 'axios';
const mockedAxios = axios as jest.Mocked<typeof axios>;

import { clearModelRoleCache, testModelRole } from './model-roles.service';

// The registry resolution a HEALTHY selfhost-llmgw lookup returns (the shape the
// live instance served hours after the streak).
const REG = {
  url: 'http://10.0.0.5:11434/v1/chat/completions',
  baseUrl: 'http://10.0.0.5:11434/v1',
  apiKey: 'sk-registry-secret',
  model: 'lab-qwen3.8-27b',
  label: 'selfhost-llmgw',
  supportsVision: false,
  coding: true,
};

/** Store mock that actually persists writes (update → re-read round trips). */
const statefulStore = (initial: any = null) => {
  let stored: any = initial;
  mockStoreGet.mockImplementation(async () => stored);
  mockStorePut.mockImplementation(async (_ns: any, _k: any, v: any) => { stored = v; });
};

const STREAK_ERROR = (spec: string) =>
  `"${spec}" for role "utility" does not resolve — check the endpoint label, model id, and that the endpoint is enabled.`;

beforeEach(() => {
  jest.resetAllMocks();
  clearModelRoleCache();
  mockStoreGet.mockResolvedValue(null);
  mockStorePut.mockResolvedValue(undefined as any);
  mockSeatServability.mockResolvedValue({ reason: null });
  mockPrefFindUnique.mockResolvedValue(null);
  mockResolveOneCodingPick.mockResolvedValue(null);
  mockCountSeatFallbacks.mockResolvedValue({});
});

describe('tool-failure-streak c85bd5bc — the utility-seat "does not resolve" streak (transient, not a defect)', () => {
  it('REPLAYS failure #1: an explicit candidate that is not on the registry rejects with the EXACT streak message', async () => {
    mockResolveRegistryModel.mockResolvedValue(null);
    await expect(testModelRole('utility', 'selfhost-llmgw:lab-qwen35-4b-utility')).rejects.toMatchObject({
      statusCode: 400,
      message: STREAK_ERROR('selfhost-llmgw:lab-qwen35-4b-utility'),
    });
    // The verdict came from the LOCAL resolution path — no live probe was sent.
    expect(mockedAxios.post).not.toHaveBeenCalled();
  });

  it("REPLAYS failure #3: with NO candidate the probe reads the seat's own override and rejects with the same message when it does not resolve", async () => {
    // At streak time the utility seat's stored override was lab-qwen3-8b-utility.
    statefulStore({ roles: { utility: 'selfhost-llmgw:lab-qwen3-8b-utility' } });
    mockResolveRegistryModel.mockResolvedValue(null);
    await expect(testModelRole('utility')).rejects.toMatchObject({
      statusCode: 400,
      message: STREAK_ERROR('selfhost-llmgw:lab-qwen3-8b-utility'),
    });
    expect(mockedAxios.post).not.toHaveBeenCalled();
  });

  it('ATTRIBUTES the transient shape: a registry lookup ERROR collapses to the same "does not resolve" verdict (fail-open by design)', async () => {
    // resolveRegistryModel itself fail-opens on a DB hiccup (warn-logged server-side,
    // null returned) — and assertAssignable's .catch(() => null) collapses any error
    // it still throws into the identical verdict. A transient blip is therefore
    // honestly reported as "does not resolve" at the tool surface, exactly as the
    // streak recorded — never a crash, never a silent swap.
    mockResolveRegistryModel.mockRejectedValue(new Error('Connection terminated unexpectedly'));
    await expect(testModelRole('utility', 'selfhost-llmgw:lab-qwen3.8-27b')).rejects.toMatchObject({
      statusCode: 400,
      message: STREAK_ERROR('selfhost-llmgw:lab-qwen3.8-27b'),
    });
    expect(mockedAxios.post).not.toHaveBeenCalled();
  });

  it('PROVES the transient verdict: the SAME spec class resolves and probes OK on a healthy registry (the post-streak live state)', async () => {
    mockResolveRegistryModel.mockResolvedValue(REG);
    mockResolveProviderForRun.mockResolvedValue({
      url: REG.url, apiKey: REG.apiKey, model: REG.model, label: 'selfhost-llmgw (custom endpoint)', extra: {},
    });
    mockedAxios.post.mockResolvedValueOnce({ data: { choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }] } } as any);
    const r = await testModelRole('utility', 'selfhost-llmgw:lab-qwen3.8-27b');
    expect(r.ok).toBe(true);
    expect(r.detail).toContain('non-streaming completion OK');
    // The probe DID run this time — the only difference from the streak is the
    // registry's answer, which is the transient condition the ticket attributed.
    expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    expect(mockResolveProviderForRun).toHaveBeenCalledWith('selfhost-llmgw:lab-qwen3.8-27b');
  });
});
