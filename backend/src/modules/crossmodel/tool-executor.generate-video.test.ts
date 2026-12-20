/**
 * generate_video tool (owner 2026-11-16: "add a video generation model as an
 * option for the endpoints … and display videos in chat ui") — the ToolCache
 * dispatch around the leaf provider client (./video-generate, mocked here).
 * Pins:
 *   - anonymous → the document sign-in message, no provider call;
 *   - argument validation (prompt length, aspect whitelist, 4–15 s duration)
 *     runs BEFORE any slot/provider work;
 *   - success persists ONE GeneratedFile row (sniffed mp4, base64 data, the
 *     RUN's chatId, prompt+model+duration in textContent), attaches one
 *     `AttachedVideo` with the fileId, records the video_generation metric,
 *     and the result names the File id + the do-not-embed rule — never base64,
 *     never a provider URL;
 *   - caps are consumed BEFORE the provider call and REFUNDED on every failure;
 *   - a reference still rides the SAME resolver as generate_image;
 *   - every provider error class gets its own model-facing sentence
 *     (refused / unconfigured / no-animate-leg / timeout / generic).
 * Scaffold: tool-executor.generate-image.test.ts.
 */
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const mockPrisma: any = {
  generatedFile: { create: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), update: jest.fn(), aggregate: jest.fn() },
  crossModelChat: { findFirst: jest.fn() },
  projectDocument: { findFirst: jest.fn(), findMany: jest.fn() },
  projectChunk: { findMany: jest.fn() },
  chatFile: { findMany: jest.fn(), findUnique: jest.fn() },
};
jest.mock('../../config/database', () => ({ __esModule: true, default: mockPrisma }));
const mockLoadAttachment: jest.Mock = jest.fn(async () => null);
jest.mock('./upload.controller', () => ({ __esModule: true, loadAttachment: (...a: any[]) => mockLoadAttachment(...a) }));
const mockGetChatAccess: jest.Mock = jest.fn(async () => ({ access: 'owner', exists: true }));
jest.mock('./crossmodel.service', () => ({ __esModule: true, default: { getChatAccess: (...a: any[]) => mockGetChatAccess(...a) } }));
jest.mock('./mcp-search', () => ({ __esModule: true, callMcpTool: jest.fn(async () => null), webToolsDegraded: jest.fn(() => false) }));
jest.mock('../digby/coding/web-pipe', () => ({ __esModule: true, runWebPipe: jest.fn() }));
jest.mock('../digby/coding/youtube-pipe', () => ({ __esModule: true, runYoutubePipe: jest.fn() }));

/** A minimal ISO-BMFF header the real sniffer reads as video/mp4. */
const MP4 = (() => { const b = Buffer.alloc(48, 9); b.writeUInt32BE(48, 0); b.write('ftyp', 4, 'ascii'); b.write('isom', 8, 'ascii'); return b; })();
const realSniff = (buf: Buffer): 'video/mp4' | 'video/webm' | 'video/quicktime' | null => {
  if (!buf || buf.length < 12) return null;
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp') return buf.subarray(8, 12).toString('ascii') === 'qt  ' ? 'video/quicktime' : 'video/mp4';
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'video/webm';
  return null;
};

const mockGenerateVideo: jest.Mock = jest.fn();
const describeVideoSubstitutionReal = (v: any): string => {
  if (!v?.substitutedFor) return '';
  const reason = v.substitutionReason === 'timeout' ? 'timed out' : v.substitutionReason === 'unavailable' ? 'was unavailable' : 'failed';
  return `served by ${v.spec} (fallback) — the seated model ${v.substitutedFor} ${reason} before the clip was rendered`;
};
jest.mock('./video-generate', () => ({
  __esModule: true,
  generateVideo: (...a: any[]) => mockGenerateVideo(...a),
  describeVideoSubstitution: (v: any) => describeVideoSubstitutionReal(v),
  sniffGeneratedVideoMime: (b: Buffer) => realSniff(b),
  VIDEO_ASPECTS: ['landscape', 'portrait', 'square'],
  VIDEO_MIN_DURATION_SEC: 4,
  VIDEO_MAX_DURATION_SEC: 15,
  VideoGenerationError: class VideoGenerationError extends Error { constructor(public code: string, message: string) { super(message); } },
}), { virtual: true });

const mockCounters = new Map<string, number>();
const mockRedis = {
  incr: jest.fn(async (k: string) => { const n = (mockCounters.get(k) ?? 0) + 1; mockCounters.set(k, n); return n; }),
  decr: jest.fn(async (k: string) => { const n = (mockCounters.get(k) ?? 0) - 1; mockCounters.set(k, n); return n; }),
  expire: jest.fn(async () => 1),
};
jest.mock('../../config/redis', () => ({ __esModule: true, default: mockRedis }));

jest.mock('../digby/platform/rate-slots', () => ({
  __esModule: true,
  HOUR_KEY_TTL: 2 * 3600,
  DAY_KEY_TTL: 2 * 86_400,
  rateKeys: (prefix: string, userId: string, sessionId: string, now = new Date()) => {
    const iso = now.toISOString();
    return { dayKey: `${prefix}:user:${userId}:${iso.slice(0, 10)}`, hourKey: `${prefix}:chat:${sessionId}:${iso.slice(0, 13)}` };
  },
  consumeRateSlots: async (redis: any, slots: Array<{ key: string; cap: number; ttlSec: number; scope: string }>) => {
    const taken: string[] = [];
    for (const slot of slots) {
      const n = await redis.incr(slot.key);
      await redis.expire(slot.key, slot.ttlSec);
      taken.push(slot.key);
      if (n > slot.cap) {
        for (const k of taken) await redis.decr(k).catch(() => {});
        return { ok: false, scope: slot.scope, cap: slot.cap };
      }
    }
    return { ok: true };
  },
}), { virtual: true });

const mockRecordLoopMetric: jest.Mock = jest.fn();
jest.mock('../digby/platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: (...a: any[]) => mockRecordLoopMetric(...a),
  LOOP_METRIC_KINDS: { VIDEO_GENERATION: 'video_generation', IMAGE_GENERATION: 'image_generation' },
}));

import {
  ToolCache, validateGenerateVideoArgs, storeGeneratedVideo, generatedVideoCaption,
  preflightVideoQuota, VIDEO_QUOTA_ESTIMATE_BYTES, takeVideoGenerationSlots,
} from './tool-executor';

const SIGN_IN_MSG = 'Document tools need a signed-in account. Ask the user to sign in, then try again.';
const RUN_CHAT = '11111111-aaaa-4bbb-8ccc-000000000001';
const flush = () => new Promise((r) => setImmediate(r));

const okVideo = (over: Partial<any> = {}) => ({
  bytes: MP4, mimeType: 'video/mp4', width: 1344, height: 768, durationSec: 5, model: 'wan2.7-t2v', provider: 'dashscope',
  spec: 'wan2.7-t2v', latencyMs: 67_400, referenceMode: 'none', ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockCounters.clear();
  delete process.env.VIDEO_CHAT_HOURLY_CAP;
  delete process.env.VIDEO_USER_DAILY_CAP;
  mockPrisma.crossModelChat.findFirst.mockResolvedValue(null);
  mockPrisma.generatedFile.aggregate.mockResolvedValue({ _count: { _all: 1 }, _sum: { size: 1024 } });
  mockPrisma.generatedFile.create.mockImplementation(async ({ data }: any) => ({ id: 'file-v1', ...data }));
  mockPrisma.generatedFile.findFirst.mockResolvedValue(null);
  mockLoadAttachment.mockResolvedValue(null);
  mockGenerateVideo.mockResolvedValue(okVideo());
});

describe('generate_video — gating + validation', () => {
  it('anonymous → the sign-in message, no provider call, no slot taken', async () => {
    const out = await new ToolCache(null).getOrExecute('generate_video', { prompt: 'a red fox running' });
    expect(out).toBe(SIGN_IN_MSG);
    expect(mockGenerateVideo).not.toHaveBeenCalled();
    expect(mockRedis.incr).not.toHaveBeenCalled();
  });

  it('short / oversized prompt → argument error before any slot or provider work', async () => {
    const tc = new ToolCache('u1', RUN_CHAT);
    expect(await tc.getOrExecute('generate_video', {})).toMatch(/needs a `prompt`/);
    expect(await tc.getOrExecute('generate_video', { prompt: 'ab' })).toMatch(/needs a `prompt`/);
    expect(await tc.getOrExecute('generate_video', { prompt: 'x'.repeat(2001) })).toMatch(/keep it under 2000/);
    expect(mockGenerateVideo).not.toHaveBeenCalled();
    expect(mockRedis.incr).not.toHaveBeenCalled();
  });

  it('bad aspect / out-of-range duration → typed argument errors', async () => {
    const tc = new ToolCache('u1', RUN_CHAT);
    expect(await tc.getOrExecute('generate_video', { prompt: 'a red fox', aspect: 'circle' })).toMatch(/invalid aspect "circle"/);
    expect(await tc.getOrExecute('generate_video', { prompt: 'a red fox', duration: 3 })).toMatch(/invalid duration 3/);
    expect(await tc.getOrExecute('generate_video', { prompt: 'a red fox', duration: 30 })).toMatch(/invalid duration 30/);
    expect(mockGenerateVideo).not.toHaveBeenCalled();
  });

  it('validateGenerateVideoArgs is pure and accepts the documented shape', () => {
    expect(validateGenerateVideoArgs({ prompt: ' a glacier at dawn ', aspect: 'portrait', duration: 10 }))
      .toEqual({ ok: true, input: { prompt: 'a glacier at dawn', aspect: 'portrait', duration: 10 } });
    expect(validateGenerateVideoArgs({ prompt: 'okay', duration: '5' })).toEqual({ ok: true, input: { prompt: 'okay', aspect: undefined, duration: 5 } });
  });
});

describe('generate_video — success path', () => {
  it('stores ONE GeneratedFile (mp4, sniffed mime, base64, run chatId), attaches the video, records the metric, returns the do-not-embed result', async () => {
    const tc = new ToolCache('u1', RUN_CHAT);
    const out = await tc.getOrExecute('generate_video', { prompt: 'A slow pan over a glacier at dawn, 35mm film', aspect: 'landscape', duration: 5 });

    expect(mockGenerateVideo).toHaveBeenCalledTimes(1);
    expect(mockGenerateVideo.mock.calls[0][0]).toEqual({
      prompt: 'A slow pan over a glacier at dawn, 35mm film', aspect: 'landscape', duration: 5, reference: undefined,
    });

    expect(mockPrisma.generatedFile.create).toHaveBeenCalledTimes(1);
    const row = mockPrisma.generatedFile.create.mock.calls[0][0].data;
    expect(row.userId).toBe('u1');
    expect(row.chatId).toBe(RUN_CHAT);
    expect(row.format).toBe('mp4');
    expect(row.mimeType).toBe('video/mp4');
    expect(row.size).toBe(MP4.length);
    expect(row.data).toBe(MP4.toString('base64'));
    expect(row.filename).toMatch(/^video-\d{8}-\d{6}-a-slow-pan-over-a-glacier-at-daw\.mp4$/);
    expect(row.textContent).toContain('prompt: "A slow pan over a glacier at dawn');
    expect(row.textContent).toContain('wan2.7-t2v (dashscope)');
    expect(row.textContent).toContain('1344×768');
    expect(row.textContent).toContain('5s');
    expect(row.textContent).toContain('aspect landscape');

    const vids = tc.takeAttachedVideos();
    expect(vids).toHaveLength(1);
    expect(vids[0]).toMatchObject({
      source: 'generated', fileId: 'file-v1', mediaType: 'video/mp4', data: MP4.toString('base64'),
      durationSec: 5, width: 1344, height: 768,
    });
    expect(vids[0].name).toMatch(/^Generated clip · 5s · 1344×768 · "A slow pan over a glacier at dawn, 35mm film"$/);
    expect(tc.takeAttachedVideos()).toEqual([]); // drained
    // The image queue is untouched — the two part types never cross.
    expect(tc.takeAttachedImages()).toEqual([]);

    expect(out).toContain('File id: file-v1');
    expect(out).toContain('ALREADY displayed in the chat');
    expect(out).toContain('/files');
    expect(out).toContain('do not embed it again');
    expect(out).toContain('1344×768 5s video/mp4');
    expect(out).toContain('wan2.7-t2v via dashscope');
    expect(out).not.toContain(MP4.toString('base64'));
    expect(out).not.toMatch(/https?:\/\//);
    expect(out).not.toMatch(/data:video\/|;base64,/);

    await flush();
    expect(mockRecordLoopMetric).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'video_generation', sessionId: RUN_CHAT, value: 67_400, unit: 'ms',
      meta: expect.objectContaining({ surface: 'tool', ok: true, model: 'wan2.7-t2v', provider: 'dashscope', aspect: 'landscape', durationSec: 5, referenceMode: 'none', bytes: MP4.length }),
    }));
  });

  it('the run\'s chat always wins over a model-supplied chatId', async () => {
    mockPrisma.crossModelChat.findFirst.mockResolvedValue({ id: '99999999-aaaa-4bbb-8ccc-000000000009' });
    const tc = new ToolCache('u1', RUN_CHAT);
    await tc.getOrExecute('generate_video', { prompt: 'a paper boat', chatId: '99999999-aaaa-4bbb-8ccc-000000000009' });
    expect(mockPrisma.generatedFile.create.mock.calls[0][0].data.chatId).toBe(RUN_CHAT);
  });

  it('a reference still rides the shared resolver and reaches the provider as sniffed bytes', async () => {
    const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('still')]);
    mockPrisma.generatedFile.findFirst.mockResolvedValue({ id: 'img-1', userId: 'u1', filename: 'fox.png', format: 'png', mimeType: 'image/png', data: PNG.toString('base64') });
    mockGenerateVideo.mockResolvedValue(okVideo({ referenceMode: 'native' }));
    const tc = new ToolCache('u1', RUN_CHAT);
    const out = await tc.getOrExecute('generate_video', { prompt: 'make the fox run', referenceFileId: 'img-1' });
    expect(mockGenerateVideo.mock.calls[0][0].reference).toEqual({ bytes: PNG, mimeType: 'image/png', name: 'fox.png' });
    expect(out).toContain('FIRST frame');
  });

  it('a substituted serve is stamped in the result (never a silent swap)', async () => {
    mockGenerateVideo.mockResolvedValue(okVideo({ model: 'cogvideox-3', provider: 'zai', spec: 'cogvideox-3', substitutedFor: 'wan2.7-t2v', substitutionReason: 'timeout' }));
    const tc = new ToolCache('u1', RUN_CHAT);
    const out = await tc.getOrExecute('generate_video', { prompt: 'a rescue render' });
    expect(out).toContain('NOTE: served by cogvideox-3 (fallback)');
    expect(out).toContain('wan2.7-t2v timed out');
    await flush();
    expect(mockRecordLoopMetric).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'video_generation',
      meta: expect.objectContaining({ substitutedFor: 'wan2.7-t2v', substitutionReason: 'timeout' }),
    }));
  });
});

describe('generate_video — caps + failures', () => {
  it('consumes a slot BEFORE the provider call and refunds it on a provider failure', async () => {
    mockGenerateVideo.mockRejectedValue(Object.assign(new Error('boom'), { code: 'provider' }));
    const tc = new ToolCache('u1', RUN_CHAT);
    const out = await tc.getOrExecute('generate_video', { prompt: 'a failing render' });
    expect(out).toMatch(/Video generation failed/);
    expect(mockRedis.incr).toHaveBeenCalledTimes(2); // hour + day
    expect(mockRedis.decr).toHaveBeenCalledTimes(2); // refunded
  });

  it('refuses at the chat-hourly cap without calling the provider', async () => {
    process.env.VIDEO_CHAT_HOURLY_CAP = '1';
    const tc = new ToolCache('u1', RUN_CHAT);
    await tc.getOrExecute('generate_video', { prompt: 'first clip' });
    const out = await tc.getOrExecute('generate_video', { prompt: 'second clip' });
    expect(out).toMatch(/already generated 1 videos this hour/);
    expect(mockGenerateVideo).toHaveBeenCalledTimes(1);
  });

  it('a storage-quota refusal runs BEFORE the slots and the paid call', async () => {
    mockPrisma.generatedFile.aggregate.mockResolvedValue({ _count: { _all: 100 }, _sum: { size: 1024 } });
    const tc = new ToolCache('u1', RUN_CHAT);
    const out = await tc.getOrExecute('generate_video', { prompt: 'a clip' });
    expect(out).toMatch(/Storage quota reached/);
    expect(out).toContain('Do not retry generate_video');
    expect(mockRedis.incr).not.toHaveBeenCalled();
    expect(mockGenerateVideo).not.toHaveBeenCalled();
  });

  it('every provider error class gets its own model-facing sentence', async () => {
    const tc = new ToolCache('u1', RUN_CHAT);
    const cases: Array<[string, RegExp]> = [
      ['refused', /content policy/],
      ['unconfigured', /not configured on this Digby/],
      ['no-animate-leg', /no animate-capable video model/],
      ['timeout', /timed out/],
      ['provider', /You may retry ONCE/],
    ];
    for (const [code, re] of cases) {
      mockGenerateVideo.mockRejectedValueOnce(Object.assign(new Error('detail'), { code }));
      const out = await tc.getOrExecute('generate_video', { prompt: `a ${code} render` });
      expect(out).toMatch(re);
    }
  });

  it('a rate-slot outage fails OPEN (allowed, nothing refunded)', async () => {
    mockRedis.incr.mockRejectedValueOnce(new Error('redis down'));
    const tc = new ToolCache('u1', RUN_CHAT);
    const out = await tc.getOrExecute('generate_video', { prompt: 'a clip while redis is down' });
    expect(out).toContain('File id: file-v1');
  });
});

describe('generate_video — storage helpers', () => {
  it('storeGeneratedVideo refuses an unsupported container', async () => {
    await expect(storeGeneratedVideo('u1', null, { ...okVideo(), bytes: Buffer.from('not-a-video-at-all'), mimeType: 'video/ogg' } as any, { prompt: 'x' }))
      .rejects.toThrow(/Unsupported generated video type/);
  });

  it('the quota estimate is a real clip size and the caption carries duration + size', async () => {
    expect(VIDEO_QUOTA_ESTIMATE_BYTES).toBe(8 * 1024 * 1024);
    expect(generatedVideoCaption({ durationSec: 10, width: 768, height: 1344 }, 'a tall clip')).toBe('Generated clip · 10s · 768×1344 · "a tall clip"');
  });

  it('takeVideoGenerationSlots meters under its own "video" prefix', async () => {
    const slots = await takeVideoGenerationSlots('u1', RUN_CHAT);
    expect(slots.ok).toBe(true);
    const keys = [...mockCounters.keys()];
    expect(keys.every((k) => k.startsWith('video:'))).toBe(true);
    if (slots.ok) await slots.refund();
    expect([...mockCounters.values()].every((n) => n === 0)).toBe(true);
  });

  it('preflightVideoQuota returns null with room and a message when full', async () => {
    expect(await preflightVideoQuota('u1')).toBeNull();
    mockPrisma.generatedFile.aggregate.mockResolvedValue({ _count: { _all: 100 }, _sum: { size: 1024 } });
    expect(await preflightVideoQuota('u1')).toMatch(/Storage quota reached/);
  });
});
