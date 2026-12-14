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
 *     signed output.video_url is DOWNLOADED inside the call. The wan2.7/3.0
 *     family speaks the CURRENT Model Studio contract (ticket a3e6b358): a
 *     still rides input.media [{ type 'first_frame', url }], parameters carry
 *     resolution (+ ratio on t2v only) and NEVER `size`/`img_url`.
 *   - Z.AI: POST {base}/videos/generations → id; GET {base}/async-result/{id}
 *     until SUCCESS, then video_result[0].url.
 *   - Chain: seat override → custom fallback → VIDEO_BUILT_IN_CHAIN, deduped;
 *     keyless built-ins skipped without a request; a content-safety refusal
 *     STOPS the chain (a submit-time code, a poll-time "Green net" INPUT flag,
 *     or a refusal body on a status 4xx — an OUTPUT flag stays
 *     fallback-eligible); `spec` pins one leg; `probe` uses probeSize + the
 *     shortest duration.
 *   - A reference still runs only animate-capable legs (VIDEO_ANIMATE_FALLBACK_CHAIN
 *     when the admin-placed prefix has none); with none servable the call is refused
 *     with 'no-animate-leg' (never a silent text-only clip). i2v ORDER + BUDGET
 *     (ticket a3e6b358): the T2V built-in tail's animate member (cogvideox-3)
 *     never preempts the chain's fast primary (wan2.7-i2v); pollJob stops at
 *     the LEG's own deadline (min(call, legStart+timeoutMs, call − fallback
 *     reserve)) so leg 0 cannot starve its fallbacks; a leg never STARTS below
 *     VIDEO_MIN_LEG_MS (> the poll-#1 reserve) so no paid job is submitted only
 *     to die after one poll.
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
  VIDEO_DEFAULT_MODEL, VIDEO_PROBE_PROMPT, videoGenerationDisabled,
  VIDEO_MIN_LEG_MS, VIDEO_MIN_POLL_MS, VIDEO_POLL_TIMEOUT_MS,
  VIDEO_LOCAL_SPEC, VIDEO_LOCAL_DEFAULT_MODEL, videoLocalUrl, videoLocalModel, videoLocalAnimate,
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

const ENV_KEYS = [
  'DASHSCOPE_API_KEY', 'ZAI_API_KEY', 'VIDEO_CUSTOM_TIMEOUT_MS', 'VIDEO_PROBE_TIMEOUT_MS',
  'VIDEO_GENERATION_DISABLED',
  'DIGBY_VIDEO_LOCAL_URL', 'DIGBY_VIDEO_LOCAL_MODEL', 'DIGBY_VIDEO_LOCAL_ANIMATE',
] as const;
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
  setEnv({ DASHSCOPE_API_KEY: undefined, ZAI_API_KEY: undefined, VIDEO_GENERATION_DISABLED: undefined });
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
      // The wan2.7 contract (ticket a3e6b358): resolution + ratio, never `size`.
      expect(body.parameters.resolution).toBe('720P');
      expect(body.parameters.ratio).toBe('16:9');
      expect(body.parameters.size).toBeUndefined();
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
    jest.useFakeTimers();
    try {
      mockResolveRegistryModel.mockResolvedValue({ ...REG_VIDEO, videoTimeoutMs: 600_000 });
      mockedPost.mockResolvedValueOnce({ data: { id: 'video_t', status: 'queued' } });
      mockedGet.mockResolvedValueOnce({ data: { status: 'completed' } }).mockResolvedValueOnce({ data: mp4() });
      await generateVideo({ prompt: 'a slow backend', spec: 'exampleorg-litellm:lab-pika-h3-flex' });
      expect(mockedPost.mock.calls[0][2].timeout).toBe(600_000);
    } finally { jest.useRealTimers(); }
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

  it('a keyless instance answers unconfigured even WITH a reference — the i2v error taxonomy did not shift to no-animate-leg', async () => {
    // Review MINOR-1 (ticket a3e6b358): zero provider keys + a still must
    // keep answering the keyless `unconfigured` class (REST 503, the message
    // naming the env vars), never `no-animate-leg` (REST 400).
    await expect(generateVideo({ prompt: 'a clip', reference: { bytes: Buffer.from('fake-png-bytes'), mimeType: 'image/png' } }))
      .rejects.toMatchObject({ code: 'unconfigured' });
    expect(mockedPost).not.toHaveBeenCalled();
  });

  it('a failing seat leg falls to the next built-in and STAMPS the substitution', async () => {
    setEnv({ DASHSCOPE_API_KEY: 'sk-dash', ZAI_API_KEY: ZAI_KEY });
    // seat default wan2.7-t2v → HTTP 500 (0 retries) → cogvideox-3 serves
    // (its one 5xx retry consumes the second rejection). The nonexistent
    // wan2.7-t2v-flash leg no longer sits between them (a3e6b358 reopen).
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
    // ≥120 s: the probe budget must clear the 60 s leg-start floor
    // (VIDEO_MIN_LEG_MS) with margin — 60_000 sat exactly ON the floor and
    // flaked whenever the pinned probe crossed a Date.now() ms boundary
    // before the loop guard (review MAJOR-1, ticket a3e6b358).
    const r = await probeVideoGenerate('wan2.7-t2v', 120_000);
    expect(mockedPost.mock.calls[0][1].input.prompt).toBe(VIDEO_PROBE_PROMPT);
    expect(mockedPost.mock.calls[0][1].parameters.resolution).toBe('720P');
    expect(mockedPost.mock.calls[0][1].parameters.ratio).toBe('16:9');
    expect(mockedPost.mock.calls[0][1].parameters.size).toBeUndefined();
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

// ── Video chain reopen: the two DashScope t2v/i2v failure shapes, replayed ──

describe('a3e6b358 reopen — the nonexistent DashScope t2v id + the cogvideox-3 poll budget', () => {
  it('a3e6b358: the built-in chain carries only REAL DashScope ids — the wan2.7-t2v-flash 404 leg is gone', async () => {
    // Live shape (2026-12-06T21:03:15Z, row 621d4a48): leg wan2.7-t2v-flash
    // (dashscope) → HTTP 404 {"code":"InvalidParameter","message":"Model not
    // exist."} — 6 identical 404s in 24 h. The id has never existed: the
    // official Model Studio Wan index lists no flash tier in wan2.7, and the
    // Wan2.7-T2V reference's example model values are wan2.7-t2v and its
    // dated variant. The same-key fallback is the REAL t2v model now.
    expect(VIDEO_BUILT_INS['wan2.7-t2v-flash']).toBeUndefined();
    expect(VIDEO_BUILT_IN_CHAIN).toEqual(['wan2.7-t2v', 'cogvideox-3']);
    for (const id of VIDEO_BUILT_IN_CHAIN) expect(VIDEO_BUILT_INS[id]).toBeTruthy();
    setEnv({ DASHSCOPE_API_KEY: 'sk-dash', ZAI_API_KEY: ZAI_KEY });
    // The seat default fails with the EXACT live 404 body → cogvideox-3 serves.
    mockedPost
      .mockRejectedValueOnce(httpError(404, { code: 'InvalidParameter', message: 'Model not exist.', request_id: 'fe44a65a-4718-996b-91d3-67ff6dfc59f5' }))
      .mockResolvedValueOnce({ data: { id: 'z-after-404', task_status: 'PROCESSING' } });
    mockedGet
      .mockResolvedValueOnce({ data: { task_status: 'SUCCESS', video_result: [{ url: 'https://zai.example/after-404.mp4' }] } })
      .mockResolvedValueOnce({ data: mp4() });
    const v = await generateVideo({ prompt: 'a t2v render' });
    expect(v.spec).toBe('cogvideox-3');
    // Every DashScope submit carries a REAL registry id — never the 404 id.
    const dashscopeSubmits = mockedPost.mock.calls.filter(c => c[0] === DASHSCOPE_SUBMIT);
    expect(dashscopeSubmits).toHaveLength(1);
    for (const c of dashscopeSubmits) expect(Object.keys(VIDEO_BUILT_INS)).toContain(c[1].model);
    // The failed-leg warn keeps the live telemetry shape.
    expect(mockWarn).toHaveBeenCalledWith(expect.stringContaining('video-generate: leg wan2.7-t2v (dashscope) failed'));
  });

  it('a3e6b358: a healthy cogvideox-3 render (measured 330–550 s) outlives the old 420 s leg kill — no 72-poll death', async () => {
    // Live shape (2026-12-06T21:09:44Z, row e5f32b4e): the call fell to the
    // cogvideox-3 tail, which polled 72 times (~389 s) and died at its own
    // 420 s timeoutMs with 31 185 ms left — while the MEASURED healthy
    // envelope is 329.7–549.7 s (the 9 successes, ticket a3e6b358) and Z.AI
    // documents an async PROCESSING task with no published latency ceiling.
    // The tail leg's own budget now spans the whole call: 600 s − the 32 s
    // poll reserve = a 568 s ceiling, above the 549.7 s healthy max.
    expect(VIDEO_BUILT_INS['cogvideox-3'].timeoutMs).toBe(600_000);
    expect(VIDEO_BUILT_INS['cogvideox-3'].timeoutMs).toBeGreaterThanOrEqual(550_000 + VIDEO_MIN_POLL_MS + VIDEO_POLL_TIMEOUT_MS);
    setEnv({ DASHSCOPE_API_KEY: 'sk-dash', ZAI_API_KEY: ZAI_KEY });
    // Seat default fails fast → the cog tail renders a clip that completes on
    // poll #100 (t ≈ 495 s) — inside the measured healthy envelope, PAST the
    // old 72-poll kill point (~389 s).
    mockedPost
      .mockRejectedValueOnce(httpError(500, { message: 'seat leg down' }))
      .mockResolvedValueOnce({ data: { id: 'z-slow-ok', task_status: 'PROCESSING' } });
    const cogStatus = `${ZAI_RESULT}/z-slow-ok`;
    let cogPolls = 0;
    mockedGet.mockImplementation(async (url: any) => {
      if (url === cogStatus) {
        cogPolls++;
        return cogPolls < 100
          ? { data: { task_status: 'PROCESSING' } }
          : { data: { task_status: 'SUCCESS', video_result: [{ url: 'https://zai.example/slow-ok.mp4' }] } };
      }
      return { data: mp4() };
    });
    jest.useFakeTimers();
    try {
      const promise = generateVideo({ prompt: 'a slow but healthy clip' }).catch(e => e);
      await jest.advanceTimersByTimeAsync(520_000);
      const v: any = await promise;
      expect(v).not.toBeInstanceOf(Error);
      expect(v.spec).toBe('cogvideox-3');
      // It polled PAST the old kill point and lived to serve.
      expect(cogPolls).toBeGreaterThan(72);
    } finally { jest.useRealTimers(); }
  });
});

// ── The LOCAL leg: the runner image's bundled video-generation model seat ────

describe('the LOCAL leg — the runner image video seat (free/local, off by default)', () => {
  const LOCAL_BASE = 'http://127.0.0.1:8945';
  const LOCAL_SUBMIT = `${LOCAL_BASE}/videos`;

  it('pure helpers: the URL is trimmed of trailing slashes; model and animate have honest defaults', () => {
    expect(videoLocalUrl({})).toBe('');
    expect(videoLocalUrl({ DIGBY_VIDEO_LOCAL_URL: 'http://h:1/v1/' })).toBe('http://h:1/v1');
    expect(videoLocalUrl({ DIGBY_VIDEO_LOCAL_URL: '  ' })).toBe('');
    expect(videoLocalModel({})).toBe(VIDEO_LOCAL_DEFAULT_MODEL);
    expect(videoLocalModel({ DIGBY_VIDEO_LOCAL_MODEL: 'my-ltx' })).toBe('my-ltx');
    expect(videoLocalAnimate({})).toBe(false);
    expect(videoLocalAnimate({ DIGBY_VIDEO_LOCAL_ANIMATE: '1' })).toBe(true);
    expect(videoLocalAnimate({ DIGBY_VIDEO_LOCAL_ANIMATE: '0' })).toBe(false);
  });

  it('UNSET (the default) = the leg is absent: unconfigured with zero requests, and the skipped reasons never mention it', async () => {
    await expect(generateVideo({ prompt: 'a clip' })).rejects.toMatchObject({ code: 'unconfigured' });
    expect(mockedPost).not.toHaveBeenCalled();
    try { await generateVideo({ prompt: 'a clip' }); } catch (e: any) {
      expect(String(e.message)).not.toContain(VIDEO_LOCAL_SPEC);
    }
  });

  it('configured + no keys + no seat override → the LOCAL leg serves FIRST, keyless: the OpenAI Videos body, seconds as a STRING, no Authorization header', async () => {
    setEnv({ DIGBY_VIDEO_LOCAL_URL: LOCAL_BASE });
    mockedPost.mockResolvedValueOnce({ data: { id: 'loc-1', status: 'queued' } });
    mockedGet
      .mockResolvedValueOnce({ data: { id: 'loc-1', status: 'completed' } })
      .mockResolvedValueOnce({ data: mp4() });
    const v = await generateVideo({ prompt: 'a free local clip' });
    expect(mockedPost.mock.calls[0][0]).toBe(LOCAL_SUBMIT);
    const body = mockedPost.mock.calls[0][1];
    expect(body.model).toBe(VIDEO_LOCAL_DEFAULT_MODEL);
    expect(body.seconds).toBe('5');           // the STRING the contract pins
    expect(body.size).toBe('1344x768');       // the custom leg's served canvas
    expect(mockedPost.mock.calls[0][2].headers.Authorization).toBeUndefined();
    expect(mockedGet.mock.calls[0][0]).toBe(`${LOCAL_SUBMIT}/loc-1`);
    expect(mockedGet.mock.calls[1][0]).toBe(`${LOCAL_SUBMIT}/loc-1/content`);
    expect(v.spec).toBe(VIDEO_LOCAL_SPEC);
    expect(v.provider).toBe('custom');
    expect(v.model).toBe(VIDEO_LOCAL_DEFAULT_MODEL);
    expect(v.mimeType).toBe('video/mp4');
  });

  it('an EXPLICIT seat choice still wins over the free local leg (admin intent governs)', async () => {
    setEnv({ DIGBY_VIDEO_LOCAL_URL: LOCAL_BASE, DASHSCOPE_API_KEY: 'sk-dash' });
    mockGetModelRoleOverrides.mockResolvedValue({ video_generate: 'wan2.7-t2v' });
    mockedPost.mockResolvedValueOnce({ data: { output: { task_id: 't-explicit' } } });
    mockedGet
      .mockResolvedValueOnce({ data: { output: { task_status: 'SUCCEEDED', video_url: 'https://x/explicit.mp4' } } })
      .mockResolvedValueOnce({ data: mp4() });
    const v = await generateVideo({ prompt: 'the seated model serves' });
    expect(mockedPost.mock.calls[0][0]).toBe(DASHSCOPE_SUBMIT);
    expect(v.spec).toBe('wan2.7-t2v');
    expect(v.substitutedFor).toBeUndefined();
  });

  it('a dead local server falls through to the next servable leg and the substitution is stamped against the SEAT model, not the local leg', async () => {
    setEnv({ DIGBY_VIDEO_LOCAL_URL: LOCAL_BASE, DASHSCOPE_API_KEY: 'sk-dash' });
    // seat default (wan2.7-t2v, keyed) is the SEAT model; local leg first
    // (no explicit override) dies on connection refused → the seat model serves.
    mockedPost
      .mockRejectedValueOnce(new Error('connect ECONNREFUSED 127.0.0.1:8945'))
      .mockResolvedValueOnce({ data: { output: { task_id: 't-seat' } } });
    mockedGet
      .mockResolvedValueOnce({ data: { output: { task_status: 'SUCCEEDED', video_url: 'https://x/seat.mp4' } } })
      .mockResolvedValueOnce({ data: mp4() });
    const v = await generateVideo({ prompt: 'local down, seat serves' });
    expect(v.spec).toBe('wan2.7-t2v');
    // the SEAT model itself served — no substitution stamp: the honest state
    // is "the seat model served", not "something stood in for it"
    expect(v.substitutedFor).toBeUndefined();
    expect(v.substitutionReason).toBeUndefined();
    expect(mockWarn).toHaveBeenCalledWith(expect.stringContaining('connect ECONNREFUSED'));
  });

  it('the spec can be PINNED (admin probe): local-video probes the local leg; unset env answers honestly naming the env var', async () => {
    setEnv({ DIGBY_VIDEO_LOCAL_URL: LOCAL_BASE });
    mockedPost.mockResolvedValueOnce({ data: { id: 'loc-probe', status: 'queued' } });
    mockedGet
      .mockResolvedValueOnce({ data: { id: 'loc-probe', status: 'completed' } })
      .mockResolvedValueOnce({ data: mp4() });
    const r = await probeVideoGenerate(VIDEO_LOCAL_SPEC, 60_000);
    expect(r.ok).toBe(true);
    expect(mockedPost.mock.calls[0][0]).toBe(LOCAL_SUBMIT);
    expect(mockedPost.mock.calls[0][1].size).toBe('768x768');   // CUSTOM_PROBE_SIZE

    setEnv({ DIGBY_VIDEO_LOCAL_URL: undefined });
    mockedPost.mockClear();
    mockedGet.mockClear();
    const r2 = await probeVideoGenerate(VIDEO_LOCAL_SPEC, 5_000);
    expect(r2.ok).toBe(false);
    expect(r2.detail).toContain('DIGBY_VIDEO_LOCAL_URL');
    expect(mockedPost).not.toHaveBeenCalled();
  });

  it('VIDEO_GENERATION_DISABLED=1 still refuses BEFORE any local request — the ops switch gates the whole seat, local leg included', async () => {
    setEnv({ DIGBY_VIDEO_LOCAL_URL: LOCAL_BASE, VIDEO_GENERATION_DISABLED: '1' });
    await expect(generateVideo({ prompt: 'off' })).rejects.toMatchObject({ code: 'unconfigured' });
    expect(mockedPost).not.toHaveBeenCalled();
  });

  it('on a keyless instance the local leg is the PRIMARY: a serve by it carries NO substitution stamp (nothing was substituted — no model was ever seated)', async () => {
    setEnv({ DIGBY_VIDEO_LOCAL_URL: LOCAL_BASE });
    // no DASHSCOPE/ZAI keys, no seat override: seatSpec falls to the paid
    // default, which is keyless-unavailable — the free leg serves
    mockedPost.mockResolvedValueOnce({ data: { id: 'loc-2', status: 'queued' } });
    mockedGet
      .mockResolvedValueOnce({ data: { id: 'loc-2', status: 'completed' } })
      .mockResolvedValueOnce({ data: mp4() });
    const v = await generateVideo({ prompt: 'free is primary' });
    expect(v.spec).toBe(VIDEO_LOCAL_SPEC);
    expect(v.substitutedFor).toBeUndefined();
    expect(v.substitutionReason).toBeUndefined();
  });

  it('a reference still never rides a non-animate local leg: honest no-animate-leg naming the local option', async () => {    setEnv({ DIGBY_VIDEO_LOCAL_URL: LOCAL_BASE });
    const still = { bytes: Buffer.from('fake-png-bytes'), mimeType: 'image/png' };
    await expect(generateVideo({ prompt: 'animate this', reference: still })).rejects.toMatchObject({ code: 'no-animate-leg' });
    expect(mockedPost).not.toHaveBeenCalled();
  });

  it('DIGBY_VIDEO_LOCAL_ANIMATE=1: the local leg animates the still as a data URL (image-to-video on local weights)', async () => {
    setEnv({ DIGBY_VIDEO_LOCAL_URL: LOCAL_BASE, DIGBY_VIDEO_LOCAL_ANIMATE: '1' });
    mockedPost.mockResolvedValueOnce({ data: { id: 'loc-i2v', status: 'queued' } });
    mockedGet
      .mockResolvedValueOnce({ data: { id: 'loc-i2v', status: 'completed' } })
      .mockResolvedValueOnce({ data: mp4() });
    const v = await generateVideo({ prompt: 'animate', reference: { bytes: Buffer.from('fake-png-bytes'), mimeType: 'image/png' } });
    expect(mockedPost.mock.calls[0][0]).toBe(LOCAL_SUBMIT);
    const body = mockedPost.mock.calls[0][1];
    expect(String(body.image_url)).toMatch(/^data:image\/png;base64,/);
    expect(v.referenceMode).toBe('native');
  });
});

// ── Image-to-video ──────────────────────────────────────────────────────────

describe('image-to-video', () => {
  const still = { bytes: Buffer.from('fake-png-bytes'), mimeType: 'image/png' };

  it('a reference rides a DashScope animate leg as input.media[0] (first_frame, a data URL) — the wan2.7-i2v contract', async () => {
    setEnv({ DASHSCOPE_API_KEY: 'sk-dash' });
    mockedPost.mockResolvedValueOnce({ data: { output: { task_id: 'i2v-1' } } });
    mockedGet
      .mockResolvedValueOnce({ data: { output: { task_status: 'SUCCEEDED', video_url: 'https://x/i2v.mp4' } } })
      .mockResolvedValueOnce({ data: mp4() });
    const v = await generateVideo({ prompt: 'make the water move', spec: 'wan2.7-i2v', reference: still });
    const body = mockedPost.mock.calls[0][1];
    expect(body.input.media).toEqual([{ type: 'first_frame', url: `data:image/png;base64,${still.bytes.toString('base64')}` }]);
    expect(body.input.img_url).toBeUndefined();
    // i2v takes NO ratio (the output follows the still's aspect).
    expect(body.parameters.ratio).toBeUndefined();
    expect(body.parameters.resolution).toBe('720P');
    expect(body.parameters.size).toBeUndefined();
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

  // ── ticket a3e6b358: the three measured failure seams ───────────────────

  it('i2v with a NON-animate seat tries wan2.7-i2v BEFORE cogvideox-3 — the T2V tail never preempts the fast primary', async () => {
    // Pre-fix shape: legs.filter(animate) promoted the built-in tail's
    // cogvideox-3 (5.5–9.5 min a clip) into slot 0 ahead of wan2.7-i2v (~90 s).
    setEnv({ DASHSCOPE_API_KEY: 'sk-dash', ZAI_API_KEY: ZAI_KEY });
    mockGetModelRoleOverrides.mockResolvedValue({ video_generate: 'wan2.7-t2v' });
    mockedPost.mockResolvedValueOnce({ data: { output: { task_id: 'i2v-o' } } });
    mockedGet
      .mockResolvedValueOnce({ data: { output: { task_status: 'SUCCEEDED', video_url: 'https://x/i2v-o.mp4' } } })
      .mockResolvedValueOnce({ data: mp4() });
    const v = await generateVideo({ prompt: 'animate this still', reference: still });
    expect(mockedPost).toHaveBeenCalledTimes(1); // the fast primary serves; cog is never reached
    expect(mockedPost.mock.calls[0][0]).toBe(DASHSCOPE_SUBMIT);
    expect(mockedPost.mock.calls[0][1].model).toBe('wan2.7-i2v');
    expect(v.spec).toBe('wan2.7-i2v');
    expect(v.referenceMode).toBe('native');
  });

  it('an EXPLICIT animate seat (cogvideox-3) still leads the i2v run — wan2.7-i2v is appended as the fallback', async () => {
    setEnv({ DASHSCOPE_API_KEY: 'sk-dash', ZAI_API_KEY: ZAI_KEY });
    mockGetModelRoleOverrides.mockResolvedValue({ video_generate: 'cogvideox-3' });
    // The cog seat leg fails twice (cogvideox-3 retries once on a 5xx)…
    mockedPost
      .mockRejectedValueOnce(httpError(500, { message: 'cog down 1' }))
      .mockRejectedValueOnce(httpError(500, { message: 'cog down 2' }))
      .mockResolvedValueOnce({ data: { output: { task_id: 'i2v-b' } } });
    mockedGet
      .mockResolvedValueOnce({ data: { output: { task_status: 'SUCCEEDED', video_url: 'https://x/b.mp4' } } })
      .mockResolvedValueOnce({ data: mp4() });
    const v = await generateVideo({ prompt: 'animate this still', reference: still });
    expect(mockedPost).toHaveBeenCalledTimes(3); // cog submit + its one 5xx retry, then the i2v fallback
    expect(mockedPost.mock.calls[0][0]).toBe(ZAI_SUBMIT);
    expect(mockedPost.mock.calls[0][1].model).toBe('cogvideox-3');
    expect(mockedPost.mock.calls[1][0]).toBe(ZAI_SUBMIT);
    expect(mockedPost.mock.calls[1][1].model).toBe('cogvideox-3');
    expect(mockedPost.mock.calls[2][0]).toBe(DASHSCOPE_SUBMIT);
    expect(mockedPost.mock.calls[2][1].model).toBe('wan2.7-i2v');
    expect(mockedPost.mock.calls[2][1].input.media[0].type).toBe('first_frame');
    expect(v.spec).toBe('wan2.7-i2v');
    expect(v.substitutedFor).toBe('cogvideox-3');
  });

  it('a seat that IS the animate-chain primary is never re-appended — the i2v run set stays exactly 2 legs', async () => {
    // Review NIT-1 (ticket a3e6b358): pins the dedup skip — seat wan2.7-i2v
    // fails (retries: 0 → ONE POST), cogvideox-3 serves, and the animate
    // chain never duplicates the seat leg into the run set.
    setEnv({ DASHSCOPE_API_KEY: 'sk-dash', ZAI_API_KEY: ZAI_KEY });
    mockGetModelRoleOverrides.mockResolvedValue({ video_generate: 'wan2.7-i2v' });
    mockedPost
      .mockRejectedValueOnce(httpError(500, { message: 'i2v down' }))
      .mockResolvedValueOnce({ data: { id: 'z-dedup', task_status: 'PROCESSING' } });
    mockedGet
      .mockResolvedValueOnce({ data: { task_status: 'SUCCESS', video_result: [{ url: 'https://zai.example/dedup.mp4' }] } })
      .mockResolvedValueOnce({ data: mp4() });
    const v = await generateVideo({ prompt: 'animate this still', reference: still });
    expect(mockedPost).toHaveBeenCalledTimes(2); // wan2.7-i2v once (never duplicated), cog once
    expect(mockedPost.mock.calls[0][0]).toBe(DASHSCOPE_SUBMIT);
    expect(mockedPost.mock.calls[0][1].model).toBe('wan2.7-i2v');
    expect(mockedPost.mock.calls[1][0]).toBe(ZAI_SUBMIT);
    expect(mockedPost.mock.calls[1][1].model).toBe('cogvideox-3');
    expect(v.spec).toBe('cogvideox-3');
    expect(v.substitutedFor).toBe('wan2.7-i2v');
  });

  it('pollJob stops at the LEG deadline — a slow animate seat leaves the i2v fallback a real budget (not 1 poll)', async () => {
    // Measured pre-fix: cogvideox-3 polled ~568 s (148 s past its own
    // timeoutMs) until the CALL deadline hit 32 s; the i2v fallback then
    // submitted and died after ONE poll. Now cog is capped at min(its own
    // 600 s, the call deadline minus the 120 s fallback reserve) = 480 s and
    // i2v still gets ~2 minutes.
    setEnv({ DASHSCOPE_API_KEY: 'sk-dash', ZAI_API_KEY: ZAI_KEY });
    mockGetModelRoleOverrides.mockResolvedValue({ video_generate: 'cogvideox-3' });
    mockedPost
      .mockResolvedValueOnce({ data: { id: 'z-slow', task_status: 'PROCESSING' } })
      .mockResolvedValueOnce({ data: { output: { task_id: 'i2v-c' } } });
    const cogStatus = `${ZAI_RESULT}/z-slow`;
    mockedGet.mockImplementation(async (url: any) => {
      if (url === cogStatus) return { data: { task_status: 'PROCESSING' } };
      if (url === `${DASHSCOPE_TASKS}/i2v-c`) return { data: { output: { task_status: 'SUCCEEDED', video_url: 'https://x/i2v-c.mp4' } } };
      return { data: mp4() };
    });
    jest.useFakeTimers();
    try {
      const promise = generateVideo({ prompt: 'animate this still', reference: still }).catch(e => e);
      await jest.advanceTimersByTimeAsync(500_000); // past cog's 480 s reserve-capped leg deadline, inside the 600 s call
      const v: any = await promise;
      expect(v.spec).toBe('wan2.7-i2v');
      expect(v).not.toBeInstanceOf(Error);
      expect(mockedPost).toHaveBeenCalledTimes(2);
      expect(mockedPost.mock.calls[1][0]).toBe(DASHSCOPE_SUBMIT);
      expect(mockedPost.mock.calls[1][1].model).toBe('wan2.7-i2v');
      // cog polled ≤ ~91 times (480 s / 5 s) — NOT the 105–106 polls of the
      // call-deadline starvation.
      const cogPolls = mockedGet.mock.calls.filter(c => c[0] === cogStatus).length;
      expect(cogPolls).toBeGreaterThan(0);
      expect(cogPolls).toBeLessThanOrEqual(95);
    } finally { jest.useRealTimers(); }
  });

  it('never SUBMITS a leg the budget cannot carry past poll #1 (VIDEO_MIN_LEG_MS > the poll-#1 reserve)', async () => {
    setEnv({ ZAI_API_KEY: ZAI_KEY });
    // The invariant the starvation fix rests on.
    expect(VIDEO_MIN_LEG_MS).toBeGreaterThan(VIDEO_MIN_POLL_MS + VIDEO_POLL_TIMEOUT_MS);
    // A 50 s call budget is below the 60 s leg-start floor: refuse BEFORE any
    // paid submit (pre-fix this submitted a job, polled once, and timed out).
    const err: any = await generateVideo({ prompt: 'a clip', spec: 'cogvideox-3', timeoutMs: 50_000 }).catch(e => e);
    expect(err).toBeInstanceOf(VideoGenerationError);
    expect(err.code).toBe('timeout');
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

// ── Private port: the ops kill switch + the no-frontier lineup ──────────────
describe('VIDEO_GENERATION_DISABLED (ops kill switch) + the lineup', () => {
  afterEach(() => { delete process.env.VIDEO_GENERATION_DISABLED; });

  it('=1 refuses as unconfigured BEFORE any request — the tool / REST / Test all answer honestly', async () => {
    setEnv({ DASHSCOPE_API_KEY: 'sk-dash', ZAI_API_KEY: ZAI_KEY });
    process.env.VIDEO_GENERATION_DISABLED = '1';
    const err: any = await generateVideo({ prompt: 'a red fox running through snow' }).catch(e => e);
    expect(err).toBeInstanceOf(VideoGenerationError);
    expect(err.code).toBe('unconfigured');
    expect(String(err.message)).toContain('turned off on this instance');
    expect(mockedPost).not.toHaveBeenCalled();
    const probe = await probeVideoGenerate('wan2.7-t2v');
    expect(probe.ok).toBe(false);
    expect(probe.detail).toContain('turned off');
  });

  it('reads the switch per call (unset / 0 = on)', () => {
    expect(videoGenerationDisabled({})).toBe(false);
    expect(videoGenerationDisabled({ VIDEO_GENERATION_DISABLED: '0' })).toBe(false);
    expect(videoGenerationDisabled({ VIDEO_GENERATION_DISABLED: '1' })).toBe(true);
    expect(videoGenerationDisabled({ VIDEO_GENERATION_DISABLED: 'true' })).toBe(true);
  });

  it('no built-in leg is a frontier vendor (owner 2026-09-22): DashScope / Z.AI only', () => {
    for (const [id, b] of Object.entries(VIDEO_BUILT_INS)) {
      expect(['dashscope', 'zai']).toContain((b as any).provider);
      expect(id).not.toMatch(/sora|veo|gpt|gemini|grok|claude/i);
    }
  });
});

// ── a3e6b358 reopen 2: poll-time "Green net" content-safety refusals ─────────
// Replayed failure shape for DashScope t2v/i2v polling:
// the i2v chain itself worked, but one chat's flagged reference image produced
// five generic-'provider' rows: 2× "Green net check failed for image (input)"
// (each followed by a pointless paid cogvideox-3 submit that answered HTTP 400
// on the same image), 1× "image (output)" (whose cogvideox-3 fallback then
// DELIVERED the clip), and 2× the bare "status endpoint answered HTTP 400"
// rows with the refusal hidden in the discarded body. The pre-fix code
// classified ALL of these 'provider' — so the agent was told to "retry ONCE"
// and blind-retried the IDENTICAL flagged image (chat-528, two identical calls
// 20 s apart, each burning a paid Z.AI submit).

describe('a3e6b358 reopen 2 — poll-time Green-net content-safety refusals are classified, not generic provider failures', () => {
  const REF = { bytes: Buffer.from('fake-png-bytes'), mimeType: 'image/png' };

  it('a3e6b358: an INPUT image flag is TERMINAL — code refused, zero fallback submits, no leg warn', async () => {
    // Rows ab3c909b / a0be2910 (12:51:58, 12:52:21): "Green net check failed
    // for image (input): Input data may contain inappropriate content." The
    // fallback legs measured 2/2 refusing the same flagged image (the paid
    // cogvideox-3 submits that only answered 400) — so the chain stops, the
    // code is 'refused' (the tool layer then tells the agent NOT to retry the
    // same request), and the message names the image flag so the caller can
    // act on it instead of blind-retrying the same bytes.
    setEnv({ DASHSCOPE_API_KEY: 'sk-dash', ZAI_API_KEY: ZAI_KEY });
    mockedPost.mockResolvedValueOnce({ data: { output: { task_id: 'job-input-flag' } } });
    mockedGet.mockResolvedValueOnce({
      data: { output: { task_status: 'FAILED', message: 'Green net check failed for image (input): Input data may contain inappropriate content.' } },
    });
    let err: any;
    await generateVideo({ prompt: 'animate this still', reference: { ...REF } }).catch(e => { err = e; });
    expect(err).toBeInstanceOf(VideoGenerationError);
    expect(err.code).toBe('refused');
    expect(String(err.message)).toContain('content-safety grounds');
    expect(String(err.message)).toContain('image (input)');
    // Terminal: the Z.AI fallback was NEVER submitted (no paid 400-burn), and
    // a refusal is not a leg-failure warn (the chain-stop rethrows before it).
    expect(mockedPost.mock.calls.filter(c => c[0] === ZAI_SUBMIT)).toHaveLength(0);
    expect(mockWarn).not.toHaveBeenCalledWith(expect.stringContaining('video-generate: leg'));
  });

  it('a3e6b358: an OUTPUT flag stays fallback-eligible — the cogvideox-3 leg still delivers the clip', async () => {
    // Row 5fdc274a (12:54:29) → the 12:56:45 SUCCESS: the wan2.7-i2v render
    // finished but the OUTPUT clip was flagged, and the cogvideox-3 fallback
    // DELIVERED the video ~2 min later. The input-side terminal rule must not
    // kill this path — output flags keep the provider fallback semantics.
    setEnv({ DASHSCOPE_API_KEY: 'sk-dash', ZAI_API_KEY: ZAI_KEY });
    mockedPost
      .mockResolvedValueOnce({ data: { output: { task_id: 'job-output-flag' } } })
      .mockResolvedValueOnce({ data: { id: 'z-recovered', task_status: 'PROCESSING' } });
    mockedGet
      .mockResolvedValueOnce({ data: { output: { task_status: 'FAILED', message: 'Green net check failed for image (output): Output data may contain inappropriate content.' } } })
      .mockResolvedValueOnce({ data: { task_status: 'SUCCESS', video_result: [{ url: 'https://zai.example/recovered.mp4' }] } })
      .mockResolvedValueOnce({ data: mp4() });
    const v = await generateVideo({ prompt: 'animate this still too', reference: { ...REF } });
    expect(v.spec).toBe('cogvideox-3');
    expect(v.provider).toBe('zai');
    // The fallback-eligible leg failure still warns — honest observability.
    expect(mockWarn).toHaveBeenCalledWith(expect.stringContaining('video-generate: leg wan2.7-i2v (dashscope) failed'));
  });

  it('a3e6b358: a status-endpoint 400 whose BODY carries a content-safety refusal is a refusal (the live Zhipu 1301 shape)', async () => {
    // Rows 100a5e86 / 620eb865 (12:52:11, 12:52:34): cogvideox-3 jobs whose
    // status endpoint answered HTTP 400 with the refusal in the body — the
    // pre-fix throw discarded the body entirely, so neither the agent nor the
    // fleet row could see WHY.
    setEnv({ ZAI_API_KEY: ZAI_KEY });
    mockedPost.mockResolvedValueOnce({ data: { id: 'z-400-refusal', task_status: 'PROCESSING' } });
    mockedGet.mockRejectedValueOnce(httpError(400, { error: { code: '1301', message: 'content contains sensitive content' } }));
    let err: any;
    await generateVideo({ spec: 'cogvideox-3', prompt: 'a pinned zai render' }).catch(e => { err = e; });
    expect(err).toBeInstanceOf(VideoGenerationError);
    expect(err.code).toBe('refused');
    expect(String(err.message)).toContain('1301');
    expect(String(err.message)).toContain('sensitive content');
  });

  it('a3e6b358: a status-endpoint 400 whose BODY carries an OUTPUT flag stays fallback-eligible (review MINOR-1)', async () => {
    // The input/output doctrine must hold on the BODY path too: an output
    // flag delivered as a 4xx body (rather than a FAILED detail) must NOT
    // stop the fallback legs — only INPUT-side and code-carried refusals are
    // terminal. Hypothetical shape (no live row); pinned so the two paths
    // can never drift apart.
    setEnv({ ZAI_API_KEY: ZAI_KEY });
    mockedPost.mockResolvedValueOnce({ data: { id: 'z-400-output', task_status: 'PROCESSING' } });
    mockedGet.mockRejectedValueOnce(httpError(400, { code: 'InvalidParameter', message: 'Green net check failed for image (output): Output data may contain inappropriate content.' }));
    let err: any;
    await generateVideo({ spec: 'cogvideox-3', prompt: 'a pinned zai render' }).catch(e => { err = e; });
    expect(err).toBeInstanceOf(VideoGenerationError);
    expect(err.code).toBe('provider');
    expect(String(err.message)).toContain('image (output)');
  });

  it('a3e6b358: a status-endpoint 400 with a NON-refusal body stays provider-class but now carries the body text', async () => {
    // Same 4xx shape, different reason: the classification must not swallow
    // ordinary provider errors, and the body excerpt must survive into the
    // message (the pre-fix "status endpoint answered HTTP 400" was blind).
    setEnv({ ZAI_API_KEY: ZAI_KEY });
    mockedPost.mockResolvedValueOnce({ data: { id: 'z-400-other', task_status: 'PROCESSING' } });
    mockedGet.mockRejectedValueOnce(httpError(400, { error: { code: 'InvalidParameter', message: 'duration not supported' } }));
    let err: any;
    await generateVideo({ spec: 'cogvideox-3', prompt: 'a pinned zai render' }).catch(e => { err = e; });
    expect(err).toBeInstanceOf(VideoGenerationError);
    expect(err.code).toBe('provider');
    expect(String(err.message)).toContain('HTTP 400');
    expect(String(err.message)).toContain('duration not supported');
  });
});
