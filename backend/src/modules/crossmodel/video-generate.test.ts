/**
 * video-generate.ts — the Video generator seat's runtime (2026-11-16).
 *
 * Pins:
 *   - The CUSTOM (registry) leg speaks the OpenAI **Videos API** — the shape
 *     LiteLLM 1.92+ routes at POST /v1/videos and a self-hosted Pika-H3-Flex
 *     shim serves: POST {base}/videos { model, prompt, seconds: "5",
 *     size '1344x768' } → { id, status:'queued' }, GET {base}/videos/{id}
 *     until 'completed', GET {base}/videos/{id}/content for the mp4. `seconds`
 *     MUST be a string (LiteLLM types its VideoObject that way — a numeric
 *     reply 500s the proxy).
 *   - A backend with only the legacy {base}/videos/generations shape is
 *     retried there on a 404, and the poll/derived URLs follow that route.
 *   - DashScope: POST …/video-synthesis with X-DashScope-Async: enable →
 *     output.task_id; GET {DASHSCOPE}/tasks/{id} until SUCCEEDED, then the
 *     signed output.video_url is DOWNLOADED inside the call.
 *   - Z.AI: POST {base}/videos/generations → id; GET {base}/async-result/{id}
 *     until SUCCESS, then video_result[0].url.
 *   - Chain: seat override → custom fallback → VIDEO_BUILT_IN_CHAIN, deduped;
 *     keyless built-ins skipped without a request; a content-safety refusal
 *     STOPS the chain; `spec` pins one leg; `probe` uses probeSize + the
 *     shortest duration.
 *   - A reference still runs only animate-capable legs (VIDEO_ANIMATE_FALLBACK_CHAIN
 *     when the seat chain has none); with none servable the call is refused
 *     with 'no-animate-leg' (never a silent text-only clip).
 *   - Nothing servable → VideoGenerationError 'unconfigured', zero requests.
 *   - Drift guard: VIDEO_BUILT_INS keys == model-roles VIDEO_BUILT_IN_OPTIONS.
 *
 * axios is mocked at the module boundary; the model-roles / registry seams are
 * dynamically imported by video-generate.ts and mocked here (the real
 * model-roles module pulls config/database into the graph).
 */

jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn(), get: jest.fn() } }));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const mockGetModelRoleOverrides = jest.fn();
const mockResolveRoleFallback = jest.fn();
jest.mock('./model-endpoints/model-roles.service', () => ({
  __esModule: true,
  getModelRoleOverrides: (...a: any[]) => mockGetModelRoleOverrides(...a),
  resolveRoleFallback: (...a: any[]) => mockResolveRoleFallback(...a),
  roleDefaultModel: (key: string, overrides: Record<string, string>) => overrides?.[key] || 'wan2.7-t2v',
}));
const mockResolveRegistryModel = jest.fn();
jest.mock('./model-endpoints/model-endpoints.service', () => ({
  __esModule: true,
  resolveRegistryModel: (...a: any[]) => mockResolveRegistryModel(...a),
}));
// The drift guard requireActual's model-roles.service — keep its static graph
// off prisma / config/env (which process.exit(1)s without env vars).
jest.mock('../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error {
    constructor(public statusCode: number, public message: string) { super(message); }
  },
}));
jest.mock('./memory/context-store', () => ({ __esModule: true, storeGet: jest.fn(), storePut: jest.fn() }));

import axios from 'axios';
import logger from '../../utils/logger';
import {
  generateVideo, probeVideoGenerate, videoSpecEnvKey, videoUnconfiguredMessage, videoDurationFor,
  videoCallBudgetMs, VIDEO_CALL_BUDGET_MAX_MS, VIDEO_TOTAL_BUDGET_MS, videoCustomTimeoutMs,
  VIDEO_CUSTOM_TIMEOUT_MAX_MS, sniffGeneratedVideoMime, describeVideoSubstitution,
  VideoGenerationError, VIDEO_BUILT_INS, VIDEO_BUILT_IN_CHAIN, VIDEO_ANIMATE_FALLBACK_CHAIN,
  VIDEO_DEFAULT_MODEL, VIDEO_PROBE_PROMPT,
} from './video-generate';

const mockedPost = axios.post as jest.Mock;
const mockedGet = axios.get as jest.Mock;
const mockWarn = logger.warn as jest.Mock;
const mockInfo = logger.info as jest.Mock;

const DASHSCOPE_SUBMIT = 'https://dashscope-intl.aliyuncs.com/api/v1/services/aigc/video-generation/video-synthesis';
const DASHSCOPE_TASKS = 'https://dashscope-intl.aliyuncs.com/api/v1/tasks';
const ZAI_SUBMIT = 'https://api.z.ai/api/paas/v4/videos/generations';
const ZAI_RESULT = 'https://api.z.ai/api/paas/v4/async-result';
const ZAI_KEY = 'a1b2c3d4e5f6a1b2.SECRETsecretSECRET';

/** A minimal ISO-BMFF header the sniffer reads as video/mp4. */
function mp4(): Buffer {
  const b = Buffer.alloc(24, 0);
  b.writeUInt32BE(24, 0); b.write('ftyp', 4, 'ascii'); b.write('isom', 8, 'ascii');
  return b;
}
/** A minimal WebM/Matroska header (EBML magic). */
function webm(): Buffer {
  const b = Buffer.alloc(16, 0);
  b[0] = 0x1a; b[1] = 0x45; b[2] = 0xdf; b[3] = 0xa3;
  return b;
}

const httpError = (status: number, data: any, headers: Record<string, string> = {}) => ({
  response: { status, statusText: 'x', data, headers }, message: `Request failed with status code ${status}`,
});

const REG_VIDEO = {
  url: 'https://llm.example.test/v1/chat/completions', baseUrl: 'https://llm.example.test/v1', apiKey: 'sk-registry-secret',
  model: 'lab-pika-h3-flex', label: 'exampleorg-litellm', supportsVision: false, coding: false, matryoshka: false,
  thinkingOff: false, providerShape: 'openai_chat', video: true as const,
};

const ENV_KEYS = ['DASHSCOPE_API_KEY', 'ZAI_API_KEY', 'VIDEO_CUSTOM_TIMEOUT_MS', 'VIDEO_PROBE_TIMEOUT_MS'] as const;
function setEnv(vals: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>) {
  for (const k of ENV_KEYS) {
    const v = vals[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

beforeEach(() => {
  jest.clearAllMocks();
  // reset, not just clear: a leftover `mockResolvedValueOnce` from one test
  // would otherwise feed the next test's first request.
  mockedPost.mockReset();
  mockedGet.mockReset();
  setEnv({ DASHSCOPE_API_KEY: undefined, ZAI_API_KEY: undefined });
  mockGetModelRoleOverrides.mockResolvedValue({});
  mockResolveRoleFallback.mockResolvedValue('');
  mockResolveRegistryModel.mockResolvedValue(null);
});

// ── Pure helpers ─────────────────────────────────────────────────────────────

describe('pure helpers', () => {
  it('sniffs the containers the providers return (and refuses anything else)', () => {
    expect(sniffGeneratedVideoMime(mp4())).toBe('video/mp4');
    expect(sniffGeneratedVideoMime(webm())).toBe('video/webm');
    const mov = Buffer.from(mp4()); mov.write('qt  ', 8, 'ascii');
    expect(sniffGeneratedVideoMime(mov)).toBe('video/quicktime');
    expect(sniffGeneratedVideoMime(Buffer.from('<html>not a clip</html>'))).toBeNull();
    expect(sniffGeneratedVideoMime(Buffer.alloc(0))).toBeNull();
  });

  it('clamps a requested duration to the model\'s own grid (nearest, ties to the shorter clip)', () => {
    expect(videoDurationFor([5, 10], 7, false)).toBe(5);
    expect(videoDurationFor([5, 10], 9, false)).toBe(10);
    expect(videoDurationFor([5, 10], 60, false)).toBe(10);
    expect(videoDurationFor([5, 10, 15], 12, false)).toBe(10);
    expect(videoDurationFor([5, 10, 15], 15, false)).toBe(15);
    // a probe always takes the shortest
    expect(videoDurationFor([5, 10, 15], 15, true)).toBe(5);
  });

  it('names the provider key a built-in needs; a registry spec needs none', () => {
    expect(videoSpecEnvKey('wan2.7-t2v')).toBe('DASHSCOPE_API_KEY');
    expect(videoSpecEnvKey('cogvideox-3')).toBe('ZAI_API_KEY');
    expect(videoSpecEnvKey('exampleorg-litellm:lab-pika-h3-flex')).toBeNull();
  });

  it('the whole-call budget stays under the agent tool\'s 15-min race', () => {
    expect(videoCallBudgetMs(undefined, 0)).toBe(VIDEO_TOTAL_BUDGET_MS);
    // 600 s leg + the 180 s download allowance = 780 s, capped at 720 s.
    expect(videoCallBudgetMs(undefined, 600_000)).toBe(VIDEO_CALL_BUDGET_MAX_MS);
    expect(videoCallBudgetMs(undefined, 9_000_000)).toBe(VIDEO_CALL_BUDGET_MAX_MS);
    expect(VIDEO_CALL_BUDGET_MAX_MS).toBeLessThan(15 * 60 * 1000);
  });

  it('clamps the instance-wide custom timeout [120 s, 12 min]', () => {
    process.env.VIDEO_CUSTOM_TIMEOUT_MS = '5';
    expect(videoCustomTimeoutMs()).toBe(120_000);
    process.env.VIDEO_CUSTOM_TIMEOUT_MS = String(VIDEO_CUSTOM_TIMEOUT_MAX_MS + 1);
    expect(videoCustomTimeoutMs()).toBe(VIDEO_CUSTOM_TIMEOUT_MAX_MS);
    delete process.env.VIDEO_CUSTOM_TIMEOUT_MS;
    expect(videoCustomTimeoutMs()).toBe(300_000);
  });

  it('describes a substituted serve in one honest line', () => {
    const line = describeVideoSubstitution({ substitutedFor: 'wan2.7-t2v', substitutionReason: 'timeout', spec: 'cogvideox-3' } as any);
    expect(line).toContain('cogvideox-3');
    expect(line).toContain('timed out');
    expect(describeVideoSubstitution({ spec: 'wan2.7-t2v' } as any)).toBe('');
  });
});

// ── Drift guard ──────────────────────────────────────────────────────────────

describe('drift guard', () => {
  it('VIDEO_BUILT_INS keys == model-roles VIDEO_BUILT_IN_OPTIONS, in order', () => {
    const roles = jest.requireActual('./model-endpoints/model-roles.service');
    expect(roles.VIDEO_BUILT_IN_OPTIONS).toEqual(Object.keys(VIDEO_BUILT_INS));
    expect(roles.VIDEO_BUILT_IN_OPTIONS).toContain(VIDEO_DEFAULT_MODEL);
  });

  it('every built-in fallback leg is a real built-in', () => {
    for (const id of [...VIDEO_BUILT_IN_CHAIN, ...VIDEO_ANIMATE_FALLBACK_CHAIN]) expect(VIDEO_BUILT_INS[id]).toBeTruthy();
  });
});

// ── DashScope ───────────────────────────────────────────────────────────────

describe('DashScope built-in', () => {
  beforeEach(() => setEnv({ DASHSCOPE_API_KEY: 'sk-dash' }));

  it('submits the async video-synthesis body, polls the task, downloads the signed URL', async () => {
    mockedPost.mockResolvedValueOnce({ data: { output: { task_id: 't-1', task_status: 'PENDING' } } });
    mockedGet
      .mockResolvedValueOnce({ data: { output: { task_id: 't-1', task_status: 'RUNNING' } } })
      .mockResolvedValueOnce({ data: { output: { task_id: 't-1', task_status: 'SUCCEEDED', video_url: 'https://dashscope-oss.example/out.mp4', duration: 5 } } })
      .mockResolvedValueOnce({ data: mp4() });
    jest.useFakeTimers();
    try {
      const promise = generateVideo({ prompt: 'a red fox running through snow', spec: 'wan2.7-t2v' }).catch(e => e);
      await jest.advanceTimersByTimeAsync(10_000); // two poll intervals
      const v = await promise;
      expect(mockedPost).toHaveBeenCalledTimes(1);
      const [url, body, cfg] = mockedPost.mock.calls[0];
      expect(url).toBe(DASHSCOPE_SUBMIT);
      expect(cfg.headers['X-DashScope-Async']).toBe('enable');
      expect(body.input.prompt).toContain('red fox');
      expect(body.parameters.size).toBe('1280*720');
      expect(body.parameters.duration).toBe(5);
      expect(body.parameters.watermark).toBe(false);
      // 2 status polls + the byte download
      expect(mockedGet).toHaveBeenCalledTimes(3);
      expect(mockedGet.mock.calls[0][0]).toBe(`${DASHSCOPE_TASKS}/t-1`);
      expect(mockedGet.mock.calls[2][0]).toBe('https://dashscope-oss.example/out.mp4');
      expect(v.mimeType).toBe('video/mp4');
      expect(v.provider).toBe('dashscope');
      expect(v.durationSec).toBe(5);
      expect(v.referenceMode).toBe('none');
    } finally { jest.useRealTimers(); }
  });

  it('a content-safety refusal STOPS the chain (no second paid leg)', async () => {
    setEnv({ DASHSCOPE_API_KEY: 'sk-dash', ZAI_API_KEY: ZAI_KEY });
    mockedPost.mockResolvedValueOnce({ data: { code: 'DataInspectionFailed', message: 'inappropriate' } });
    await expect(generateVideo({ prompt: 'x'.repeat(10), spec: 'wan2.7-t2v' })).rejects.toMatchObject({ code: 'refused' });
    expect(mockedPost).toHaveBeenCalledTimes(1);
  });
});

// ── Z.AI ────────────────────────────────────────────────────────────────────

describe('Z.AI built-in', () => {
  beforeEach(() => setEnv({ ZAI_API_KEY: ZAI_KEY }));

  it('submits, polls /async-result/{id}, downloads video_result[0].url', async () => {
    mockedPost.mockResolvedValueOnce({ data: { id: 'z-9', task_status: 'PROCESSING' } });
    mockedGet
      .mockResolvedValueOnce({ data: { task_status: 'SUCCESS', video_result: [{ url: 'https://zai.example/clip.mp4' }] } })
      .mockResolvedValueOnce({ data: mp4() });
    const v = await generateVideo({ prompt: 'a city at night', spec: 'cogvideox-3', duration: 10 });
    expect(mockedPost.mock.calls[0][0]).toBe(ZAI_SUBMIT);
    expect(mockedPost.mock.calls[0][1].duration).toBe(10);
    expect(mockedGet.mock.calls[0][0]).toBe(`${ZAI_RESULT}/z-9`);
    expect(mockedGet.mock.calls[1][0]).toBe('https://zai.example/clip.mp4');
    expect(v.provider).toBe('zai');
    expect(v.spec).toBe('cogvideox-3');
  });
});

// ── Custom: the OpenAI Videos API (Pika-H3-Flex / LiteLLM) ──────────────────

describe('custom registry leg — the OpenAI Videos API', () => {
  beforeEach(() => {
    setEnv({});
    mockResolveRegistryModel.mockResolvedValue(REG_VIDEO);
  });

  it('POST {base}/videos with seconds as a STRING, poll the job, fetch /content', async () => {
    mockedPost.mockResolvedValueOnce({ data: { id: 'video_abc', object: 'video', status: 'queued', seconds: '5' } });
    mockedGet
      .mockResolvedValueOnce({ data: { id: 'video_abc', status: 'in_progress', progress: 40 } })
      .mockResolvedValueOnce({ data: { id: 'video_abc', status: 'completed', seconds: '5', size: '1344x768' } })
      .mockResolvedValueOnce({ data: mp4() });
    jest.useFakeTimers();
    try {
      const promise = generateVideo({ prompt: 'a slow pan over a glacier at dawn', spec: 'exampleorg-litellm:lab-pika-h3-flex' }).catch(e => e);
      await jest.advanceTimersByTimeAsync(10_000); // two poll intervals
      const v = await promise;
      expect(mockedPost).toHaveBeenCalledTimes(1);
      const [submitUrl, body, cfg] = mockedPost.mock.calls[0];
      expect(submitUrl).toBe(`${REG_VIDEO.baseUrl}/videos`);
      expect(cfg.headers.Authorization).toBe('Bearer sk-registry-secret');
      expect(body.model).toBe('lab-pika-h3-flex');
      // The LiteLLM trap: seconds must be a STRING.
      expect(body.seconds).toBe('5');
      expect(typeof body.seconds).toBe('string');
      // A SERVED ratio (the pipeline rejects an arbitrary pair and has no 480p path).
      expect(body.size).toBe('1344x768');
      // 2 status polls + the content download
      expect(mockedGet).toHaveBeenCalledTimes(3);
      expect(mockedGet.mock.calls[0][0]).toBe(`${REG_VIDEO.baseUrl}/videos/video_abc`);
      expect(mockedGet.mock.calls[2][0]).toBe(`${REG_VIDEO.baseUrl}/videos/video_abc/content`);
      expect(v.mimeType).toBe('video/mp4');
      expect(v.provider).toBe('custom');
      expect(v.durationSec).toBe(5);
      expect(v.width).toBe(1344);
      expect(v.height).toBe(768);
    } finally { jest.useRealTimers(); }
  });

  it('a 404 on /videos falls back to the legacy /videos/generations shape once', async () => {
    mockedPost
      .mockRejectedValueOnce(httpError(404, { error: 'not found' }))
      .mockResolvedValueOnce({ data: { id: 'job_7', status: 'queued' } });
    mockedGet.mockResolvedValueOnce({ data: { status: 'completed', data: [{ url: 'https://shim.example/job_7.mp4' }] } })
      .mockResolvedValueOnce({ data: webm() });
    const v = await generateVideo({ prompt: 'a paper boat in a puddle', spec: 'exampleorg-litellm:lab-pika-h3-flex' });
    expect(mockedPost).toHaveBeenCalledTimes(2);
    expect(mockedPost.mock.calls[0][0]).toBe(`${REG_VIDEO.baseUrl}/videos`);
    expect(mockedPost.mock.calls[1][0]).toBe(`${REG_VIDEO.baseUrl}/videos/generations`);
    // The status route follows the shape that accepted the submit.
    expect(mockedGet.mock.calls[0][0]).toBe(`${REG_VIDEO.baseUrl}/videos/generations/job_7`);
    expect(v.mimeType).toBe('video/webm');
  });

  it('an inline finished clip (data[0].url) is accepted without polling', async () => {
    mockedPost.mockResolvedValueOnce({ data: { data: [{ url: 'https://shim.example/direct.mp4' }] } });
    mockedGet.mockResolvedValueOnce({ data: mp4() });
    const v = await generateVideo({ prompt: 'a lighthouse in a storm', spec: 'exampleorg-litellm:lab-pika-h3-flex' });
    expect(mockedGet).toHaveBeenCalledTimes(1);
    expect(mockedGet.mock.calls[0][0]).toBe('https://shim.example/direct.mp4');
    expect(v.mimeType).toBe('video/mp4');
  });

  it('a 503 from the exclusive mesh (busy) waits once and retries the submit', async () => {
    jest.useFakeTimers();
    try {
      mockedPost
        .mockRejectedValueOnce(httpError(503, { error: 'busy' }))
        .mockResolvedValueOnce({ data: { id: 'video_busy', status: 'queued' } });
      mockedGet.mockResolvedValueOnce({ data: { status: 'completed' } }).mockResolvedValueOnce({ data: mp4() });
      const promise = generateVideo({ prompt: 'a busy box', spec: 'exampleorg-litellm:lab-pika-h3-flex' }).catch(e => e);
      await jest.advanceTimersByTimeAsync(3_000);
      const v = await promise;
      expect(mockedPost).toHaveBeenCalledTimes(2);
      expect(v.provider).toBe('custom');
      expect(mockWarn).toHaveBeenCalledWith(expect.stringContaining('busy (HTTP 503)'));
    } finally { jest.useRealTimers(); }
  });

  it('the content fetch carries the bearer key to the submit origin (a custom content route needs it; a signed CDN URL does not)', async () => {
    mockedPost.mockResolvedValueOnce({ data: { id: 'video_auth', status: 'queued' } });
    mockedGet
      .mockResolvedValueOnce({ data: { status: 'completed' } })
      .mockResolvedValueOnce({ data: mp4() });
    await generateVideo({ prompt: 'a private clip', spec: 'exampleorg-litellm:lab-pika-h3-flex' });
    const contentCall = mockedGet.mock.calls[1];
    expect(contentCall[0]).toBe(`${REG_VIDEO.baseUrl}/videos/video_auth/content`);
    expect(contentCall[1].headers).toEqual({ Authorization: 'Bearer sk-registry-secret' });

    // A built-in's pre-signed CDN URL is a DIFFERENT origin — the key must not leak to it.
    setEnv({ DASHSCOPE_API_KEY: 'sk-dash' });
    mockedPost.mockReset(); mockedGet.mockReset();
    mockedPost.mockResolvedValueOnce({ data: { output: { task_id: 't-auth' } } });
    mockedGet
      .mockResolvedValueOnce({ data: { output: { task_status: 'SUCCEEDED', video_url: 'https://dashscope-oss.example/out.mp4' } } })
      .mockResolvedValueOnce({ data: mp4() });
    await generateVideo({ prompt: 'a signed clip', spec: 'wan2.7-t2v' });
    expect(mockedGet.mock.calls[1][0]).toBe('https://dashscope-oss.example/out.mp4');
    expect(mockedGet.mock.calls[1][1].headers).toBeUndefined();
  });

  it('a content route that 401s the instant the job reports completed is retried (LiteLLM 1.92 readiness window)', async () => {
    jest.useFakeTimers();
    try {
      mockedPost.mockResolvedValueOnce({ data: { id: 'video_ready', status: 'queued' } });
      mockedGet
        .mockResolvedValueOnce({ data: { status: 'completed' } })
        .mockRejectedValueOnce(httpError(401, { detail: 'Unauthorized' }))
        .mockResolvedValueOnce({ data: mp4() });
      const promise = generateVideo({ prompt: 'a readiness race', spec: 'exampleorg-litellm:lab-pika-h3-flex' }).catch(e => e);
      await jest.advanceTimersByTimeAsync(5_000);
      const v = await promise;
      expect(v.mimeType).toBe('video/mp4');
      // status poll + the failed content fetch + the successful one
      expect(mockedGet).toHaveBeenCalledTimes(3);
      expect(mockedGet.mock.calls[1][0]).toBe(`${REG_VIDEO.baseUrl}/videos/video_ready/content`);
      expect(mockWarn).toHaveBeenCalledWith(expect.stringContaining('content fetch answered 401'));
    } finally { jest.useRealTimers(); }
  });

  it('a per-model videoTimeoutMs wins over the instance default', async () => {
    mockResolveRegistryModel.mockResolvedValue({ ...REG_VIDEO, videoTimeoutMs: 600_000 });
    mockedPost.mockResolvedValueOnce({ data: { id: 'video_t', status: 'queued' } });
    mockedGet.mockResolvedValueOnce({ data: { status: 'completed' } }).mockResolvedValueOnce({ data: mp4() });
    await generateVideo({ prompt: 'a slow backend', spec: 'exampleorg-litellm:lab-pika-h3-flex' });
    expect(mockedPost.mock.calls[0][2].timeout).toBe(600_000);
  });
});

// ── Chain + seat resolution ─────────────────────────────────────────────────

describe('chain resolution', () => {
  it('skips keyless built-ins (naming the env var) and reports unconfigured with zero requests', async () => {
    await expect(generateVideo({ prompt: 'a clip' })).rejects.toMatchObject({ code: 'unconfigured' });
    expect(mockedPost).not.toHaveBeenCalled();
    const msg = videoUnconfiguredMessage(['wan2.7-t2v needs DASHSCOPE_API_KEY']);
    expect(msg).toContain('Video generator seat');
    expect(msg).toContain('DASHSCOPE_API_KEY');
  });

  it('a failing seat leg falls to the next built-in and STAMPS the substitution', async () => {
    setEnv({ DASHSCOPE_API_KEY: 'sk-dash', ZAI_API_KEY: ZAI_KEY });
    // seat default wan2.7-t2v → HTTP 500 (0 retries) → wan2.7-t2v-flash also
    // fails → cogvideox-3 serves.
    mockedPost
      .mockRejectedValueOnce(httpError(500, { message: 'boom' }))
      .mockRejectedValueOnce(httpError(500, { message: 'boom' }))
      .mockResolvedValueOnce({ data: { id: 'z-final', task_status: 'PROCESSING' } });
    mockedGet
      .mockResolvedValueOnce({ data: { task_status: 'SUCCESS', video_result: [{ url: 'https://zai.example/final.mp4' }] } })
      .mockResolvedValueOnce({ data: mp4() });
    const v = await generateVideo({ prompt: 'a rescue render' });
    expect(v.spec).toBe('cogvideox-3');
    expect(v.substitutedFor).toBe(VIDEO_DEFAULT_MODEL);
    expect(v.substitutionReason).toBe('provider');
  });

  it('an unservable seat spec (registry miss) is stamped unavailable', async () => {
    setEnv({ DASHSCOPE_API_KEY: 'sk-dash' });
    mockGetModelRoleOverrides.mockResolvedValue({ video_generate: 'gone-endpoint:model-x' });
    mockedPost.mockResolvedValueOnce({ data: { output: { task_id: 't2' } } });
    mockedGet
      .mockResolvedValueOnce({ data: { output: { task_status: 'SUCCEEDED', video_url: 'https://x/out.mp4' } } })
      .mockResolvedValueOnce({ data: mp4() });
    const v = await generateVideo({ prompt: 'a substituted clip' });
    expect(v.substitutedFor).toBe('gone-endpoint:model-x');
    expect(v.substitutionReason).toBe('unavailable');
  });

  it('the admin probe pins ONE leg and uses its smallest canvas + shortest duration', async () => {
    setEnv({ DASHSCOPE_API_KEY: 'sk-dash' });
    mockedPost.mockResolvedValueOnce({ data: { output: { task_id: 't-probe' } } });
    mockedGet
      .mockResolvedValueOnce({ data: { output: { task_status: 'SUCCEEDED', video_url: 'https://x/probe.mp4' } } })
      .mockResolvedValueOnce({ data: mp4() });
    const r = await probeVideoGenerate('wan2.7-t2v', 60_000);
    expect(mockedPost.mock.calls[0][1].input.prompt).toBe(VIDEO_PROBE_PROMPT);
    expect(mockedPost.mock.calls[0][1].parameters.size).toBe('832*480');
    expect(mockedPost.mock.calls[0][1].parameters.duration).toBe(5);
    expect(r.ok).toBe(true);
    expect(r.video?.mediaType).toBe('video/mp4');
    expect(r.detail).toContain('wan2.7-t2v');
  });

  it('a probe never throws — a keyless built-in comes back as a key-scrubbed error', async () => {
    const r = await probeVideoGenerate('wan2.7-t2v', 5_000);
    expect(r.ok).toBe(false);
    expect(r.detail).toContain('DASHSCOPE_API_KEY');
    expect(mockedPost).not.toHaveBeenCalled();
  });
});

// ── Image-to-video ──────────────────────────────────────────────────────────

describe('image-to-video', () => {
  const still = { bytes: Buffer.from('fake-png-bytes'), mimeType: 'image/png' };

  it('a reference rides a DashScope animate leg as input.img_url (a data URL)', async () => {
    setEnv({ DASHSCOPE_API_KEY: 'sk-dash' });
    mockedPost.mockResolvedValueOnce({ data: { output: { task_id: 'i2v-1' } } });
    mockedGet
      .mockResolvedValueOnce({ data: { output: { task_status: 'SUCCEEDED', video_url: 'https://x/i2v.mp4' } } })
      .mockResolvedValueOnce({ data: mp4() });
    const v = await generateVideo({ prompt: 'make the water move', spec: 'wan2.7-i2v', reference: still });
    expect(mockedPost.mock.calls[0][1].input.img_url).toBe(`data:image/png;base64,${still.bytes.toString('base64')}`);
    expect(v.referenceMode).toBe('native');
  });

  it('a text-only seat chain gets an animate fallback leg rather than a silent text clip', async () => {
    setEnv({ DASHSCOPE_API_KEY: 'sk-dash' });
    mockGetModelRoleOverrides.mockResolvedValue({ video_generate: 'wan2.7-t2v' });
    mockedPost.mockResolvedValueOnce({ data: { output: { task_id: 'i2v-2' } } });
    mockedGet
      .mockResolvedValueOnce({ data: { output: { task_status: 'SUCCEEDED', video_url: 'https://x/i2v2.mp4' } } })
      .mockResolvedValueOnce({ data: mp4() });
    const v = await generateVideo({ prompt: 'animate this still', reference: still });
    expect(v.spec).toBe('wan2.7-i2v');
    expect(v.referenceMode).toBe('native');
  });

  it('with NO animate-capable leg servable the call is refused honestly', async () => {
    // Only the Z.AI key: cogvideox-3 is animate-capable, so pin a text-only
    // custom leg instead — the run set then has no animate leg at all.
    setEnv({});
    mockResolveRegistryModel.mockResolvedValue({ ...REG_VIDEO, animate: undefined });
    await expect(generateVideo({ prompt: 'animate it', spec: 'exampleorg-litellm:lab-pika-h3-flex', reference: still }))
      .rejects.toMatchObject({ code: 'no-animate-leg' });
    expect(mockedPost).not.toHaveBeenCalled();
  });
});

// ── Error surface ───────────────────────────────────────────────────────────

describe('error surface', () => {
  it('never leaks the API key in a thrown message', async () => {
    setEnv({ ZAI_API_KEY: ZAI_KEY });
    mockedPost.mockRejectedValueOnce(httpError(401, { message: `bad key ${ZAI_KEY}` }));
    const err: any = await generateVideo({ prompt: 'x'.repeat(10), spec: 'cogvideox-3' }).catch(e => e);
    expect(err).toBeInstanceOf(VideoGenerationError);
    expect(String(err.message)).not.toContain(ZAI_KEY);
  });

  it('logs a key-scrubbed warn line per failed leg', async () => {
    setEnv({ ZAI_API_KEY: ZAI_KEY });
    mockedPost.mockRejectedValueOnce(httpError(500, { message: `server said ${ZAI_KEY}` }));
    await expect(generateVideo({ prompt: 'x'.repeat(10), spec: 'cogvideox-3' })).rejects.toBeTruthy();
    const joined = mockWarn.mock.calls.map(c => String(c[0])).join('\n');
    expect(joined).toContain('cogvideox-3');
    expect(joined).not.toContain(ZAI_KEY);
  });
});
