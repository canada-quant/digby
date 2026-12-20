/**
 * Speech in a ghost chat (2026-11-19, docs/GHOST_MODE.md) — POST /transcribe,
 * POST /tts and POST /tts/stream.
 *
 * GHOST_MODE.md promises that no part of a ghost conversation routes through a
 * model the admin did not designate, yet the mic (push-to-talk transcription)
 * and Read aloud called the instance's normal speech seats — the asr seat can
 * fall back to DashScope qwen3-asr-flash and the tts seat defaults to DashScope
 * qwen3-tts-flash. The routes now take an optional chatId; a ghost chat's
 * speech runs ONLY on a self-hosted seat with no fallback, else 409.
 *
 * Pins (driven through the REAL speech.ts — axios is the network boundary, so
 * "nothing reached a hosted provider" is asserted on the actual requests):
 *   - ghost chat + hosted seat → 409 { code: 'GHOST_SPEECH_REFUSED' } on all
 *     three routes, and NO request is made (the stream never starts NDJSON);
 *   - ghost chat + self-hosted seat → served on that seat; when it fails, the
 *     hosted fallback is never attempted;
 *   - a non-ghost chat and a request with no chatId → exactly today's chain
 *     (the DashScope leg still serves);
 *   - another user's chat id → the same 404 as a missing chat, whether or not
 *     that chat is ghost — its row (and so its posture) is never even read;
 *   - the client can only TIGHTEN: ghost:true alone refuses a hosted seat, and
 *     ghost:false never loosens a ghost chat;
 *   - GET /speech/ghost-status answers booleans only.
 *
 * Handlers are called UNBOUND, the way Express calls them (see
 * crossmodel.controller.queue-controls.ffbf1315.test.ts).
 */

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const mockFindChat: jest.Mock = jest.fn();
jest.mock('../../config/database', () => ({
  __esModule: true,
  default: { crossModelChat: { findUnique: (...a: any[]) => mockFindChat(...a) } },
}));
jest.mock('../../config/redis', () => ({ __esModule: true, default: {} }));

const mockGetChatAccess: jest.Mock = jest.fn();
jest.mock('./crossmodel.service', () => ({
  __esModule: true,
  default: { getChatAccess: (...a: any[]) => mockGetChatAccess(...a) },
}));
jest.mock('../digby/platform/platform.service', () => ({ __esModule: true, default: {} }));
jest.mock('./context.service', () => ({ __esModule: true, default: {} }));
jest.mock('./integrations/moonshot.integration', () => ({ __esModule: true, default: {} }));
jest.mock('./upload.controller', () => ({ __esModule: true, loadAttachment: jest.fn(), combineAttachments: jest.fn(() => null) }));
jest.mock('./feedback/feedback.service', () => ({ __esModule: true, FEEDBACK_TYPES: [] }));
jest.mock('./langgraph/memory.graph', () => ({ __esModule: true, updateContextAsync: jest.fn() }));
jest.mock('./integrations/qwen-kid.integration', () => ({ __esModule: true, streamKidResponse: jest.fn(), generateKidStatus: jest.fn() }));
jest.mock('./mcp-search', () => ({ __esModule: true, searchWithBrightData: jest.fn() }));
jest.mock('./browser-agent', () => ({ __esModule: true, runBrowserAgentSession: jest.fn() }));
jest.mock('../digby/chat-agent/chat-gate', () => ({
  __esModule: true,
  decideChatGate: jest.fn(),
  mapAttachmentForAgent: jest.fn(),
  chatWriteAccessGranted: jest.fn(),
  // The real predicate is trivial and pure: keep it live so the 404 path is real.
  chatReadAccessGranted: (a: { userId?: string | null; access: string; exists: boolean }) =>
    !!a.userId && !!a.exists && a.access !== 'none',
  streamAccessDeniedError: jest.fn(),
}));
jest.mock('./integration-context', () => ({ __esModule: true, buildIntegrationContext: jest.fn(), buildIntegrationContextBounded: jest.fn() }));
jest.mock('./rate-limit.service', () => ({
  __esModule: true,
  checkDeepResearchQuota: jest.fn(),
  reserveDeepResearchQuota: jest.fn(),
  refundDeepResearchQuota: jest.fn(),
  getDeepResearchDailyLimit: jest.fn(),
  getAllDeepResearchUsageToday: jest.fn(),
  invalidateLimitCache: jest.fn(),
}));
jest.mock('../digby/coding/coding-data.service', () => ({ __esModule: true, getChatCapability: jest.fn() }));
jest.mock('../digby/platform/loop-metrics.service', () => ({
  __esModule: true,
  queryLoopMetrics: jest.fn(),
  summarizeLoopMetrics: jest.fn(),
  queryLoopMetricOutcomes: jest.fn(),
  queryLoopMetricPayloadSizes: jest.fn(),
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: [],
}));

// The network boundary under speech.ts, and the two seams it reads the seats
// through (dynamic imports — the real modules pull config/database).
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn(), get: jest.fn() } }));
const mockOverrides: jest.Mock = jest.fn();
jest.mock('./model-endpoints/model-roles.service', () => ({
  __esModule: true,
  getModelRoleOverrides: (...a: any[]) => mockOverrides(...a),
}));
const mockResolveRegistry: jest.Mock = jest.fn();
jest.mock('./model-endpoints/model-endpoints.service', () => ({
  __esModule: true,
  resolveRegistryModel: (...a: any[]) => mockResolveRegistry(...a),
}));

import axios from 'axios';
import controller from './crossmodel.controller';

const mockedPost = axios.post as jest.Mock;
const mockedGet = axios.get as jest.Mock;

/** A self-hosted registry endpoint (a LAN address) and a hosted one. */
const SELF_HOSTED = { baseUrl: 'http://10.0.0.5:8000/v1', apiKey: 'test-key', model: 'local-speech', label: 'lab' };
const HOSTED = { baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key', model: 'cloud-speech', label: 'cloud' };
const DASHSCOPE_HOST = 'dashscope-intl.aliyuncs.com';
const AUDIO_B64 = Buffer.from('voice-bytes').toString('base64');
const OWN_CHAT = '00000000-0000-4000-8000-000000000001';
const OTHER_CHAT = '00000000-0000-4000-8000-000000000002';

/** One minimal WAV (44-byte header, no samples) — what DashScope's built-in voice returns. */
const WAV = (() => { const b = Buffer.alloc(44); b.write('RIFF', 0, 'ascii'); return b; })();

function makeRes() {
  const res: any = { statusCode: 200, body: undefined, frames: [] as string[], writableEnded: false, headersFlushed: false };
  res.status = jest.fn((c: number) => { res.statusCode = c; return res; });
  res.json = jest.fn((b: any) => { res.body = b; res.writableEnded = true; return res; });
  res.setHeader = jest.fn();
  res.flushHeaders = jest.fn(() => { res.headersFlushed = true; });
  res.write = jest.fn((chunk: string) => { res.frames.push(chunk); return true; });
  res.end = jest.fn(() => { res.writableEnded = true; });
  res.on = jest.fn();
  return res;
}
const lines = (res: any) => res.frames.map((f: string) => JSON.parse(f));
const req = (body: Record<string, unknown>, userId = 'u1') => ({ user: { id: userId }, body, headers: {}, on: jest.fn() }) as any;

/** Call a handler the way EXPRESS does: no receiver. */
async function call(fn: any, r: any) {
  const res = makeRes();
  const next = jest.fn();
  await (fn as (...a: any[]) => Promise<unknown>).call(undefined, r, res, next);
  return { res, next };
}

/** Every URL axios was asked to reach. */
const hostsReached = () => [...mockedPost.mock.calls, ...mockedGet.mock.calls].map(([url]) => new URL(url).hostname);

/** Chats: OWN_CHAT is the caller's; OTHER_CHAT belongs to someone else. */
function chats({ ownGhost = false, otherGhost = false }: { ownGhost?: boolean; otherGhost?: boolean } = {}) {
  mockGetChatAccess.mockImplementation(async (chatId: string) => {
    if (chatId === OWN_CHAT) return { access: 'owner', exists: true };
    if (chatId === OTHER_CHAT) return { access: 'none', exists: true };
    return { access: 'none', exists: false };
  });
  mockFindChat.mockImplementation(async ({ where }: any) => {
    if (where.id === OWN_CHAT) return { ghostMode: ownGhost };
    if (where.id === OTHER_CHAT) return { ghostMode: otherGhost };
    return null;
  });
}

/** The seats: `hosted` = only the built-in DashScope legs; otherwise an asr + tts override on `endpoint`. */
function seats(kind: 'hosted' | 'self-hosted' | 'hosted-override') {
  mockOverrides.mockResolvedValue(kind === 'hosted' ? {} : { asr: 'lab:local-speech', tts: 'lab:local-speech' });
  mockResolveRegistry.mockResolvedValue(kind === 'self-hosted' ? SELF_HOSTED : kind === 'hosted-override' ? HOSTED : null);
}

const ENV_KEYS = ['DASHSCOPE_API_KEY', 'STT_BASE_URL', 'SOVEREIGN_EGRESS_ALLOW_HOSTS'] as const;
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  jest.clearAllMocks();
  mockedPost.mockReset();
  mockedGet.mockReset();
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.DASHSCOPE_API_KEY = 'test-key'; // the hosted fallback is AVAILABLE in every test
  chats();
  seats('hosted');
});
afterEach(() => {
  for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
});

describe('ghost chat + hosted seat → 409, nothing leaves', () => {
  beforeEach(() => { chats({ ownGhost: true }); });

  it('POST /transcribe refuses with GHOST_SPEECH_REFUSED and sends no audio anywhere', async () => {
    const { res } = await call(controller.transcribeAudio, req({ audio: AUDIO_B64, chatId: OWN_CHAT }));
    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({ error: expect.stringContaining('would leave the private endpoint'), code: 'GHOST_SPEECH_REFUSED' });
    expect(mockedPost).not.toHaveBeenCalled();
  });

  it('POST /tts refuses the same way', async () => {
    const { res } = await call(controller.textToSpeech, req({ text: 'Read me.', chatId: OWN_CHAT }));
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('GHOST_SPEECH_REFUSED');
    expect(mockedPost).not.toHaveBeenCalled();
  });

  it('POST /tts/stream answers a JSON 409 BEFORE committing to the NDJSON stream', async () => {
    const { res } = await call(controller.textToSpeechStream, req({ text: 'Read me.', chatId: OWN_CHAT }));
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('GHOST_SPEECH_REFUSED');
    expect(res.flushHeaders).not.toHaveBeenCalled();
    expect(res.write).not.toHaveBeenCalled();
    expect(mockedPost).not.toHaveBeenCalled();
  });

  it('an admin-assigned override on a HOSTED model API is refused too', async () => {
    seats('hosted-override');
    const t = await call(controller.transcribeAudio, req({ audio: AUDIO_B64, chatId: OWN_CHAT }));
    const s = await call(controller.textToSpeechStream, req({ text: 'Read me.', chatId: OWN_CHAT }));
    expect([t.res.statusCode, s.res.statusCode]).toEqual([409, 409]);
    expect(mockedPost).not.toHaveBeenCalled();
  });

  it('ghost:false from the client never loosens a ghost chat (the row decides)', async () => {
    const { res } = await call(controller.transcribeAudio, req({ audio: AUDIO_B64, chatId: OWN_CHAT, ghost: false }));
    expect(res.statusCode).toBe(409);
    expect(mockedPost).not.toHaveBeenCalled();
  });

  it('ghost:true with no chat id (a ghost chat not created yet) can only tighten: refused on a hosted seat', async () => {
    chats();
    const { res } = await call(controller.transcribeAudio, req({ audio: AUDIO_B64, ghost: true }));
    expect(res.statusCode).toBe(409);
    expect(mockGetChatAccess).not.toHaveBeenCalled();
    expect(mockedPost).not.toHaveBeenCalled();
  });
});

describe('ghost chat + self-hosted seat → allowed, no hosted fallback', () => {
  beforeEach(() => { chats({ ownGhost: true }); seats('self-hosted'); });

  it('POST /transcribe runs on the self-hosted seat', async () => {
    mockedPost.mockResolvedValueOnce({ data: 'private words' });
    const { res } = await call(controller.transcribeAudio, req({ audio: AUDIO_B64, chatId: OWN_CHAT }));
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ success: true, text: 'private words' });
    expect(hostsReached()).toEqual(['10.0.0.5']);
  });

  it('POST /transcribe: the seat failing is a plain failure — DashScope is never tried', async () => {
    mockedPost.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const { res } = await call(controller.transcribeAudio, req({ audio: AUDIO_B64, chatId: OWN_CHAT }));
    expect(res.statusCode).toBe(500);
    expect(hostsReached()).toEqual(['10.0.0.5']);
    expect(hostsReached()).not.toContain(DASHSCOPE_HOST);
  });

  it('the self-hosted STT service (STT_BASE_URL) also serves a ghost chat, with no DashScope fallback', async () => {
    seats('hosted'); // no override — the env STT service is the first leg
    process.env.STT_BASE_URL = 'http://stt:5092/v1';
    mockedPost.mockRejectedValueOnce(new Error('socket hang up'));
    const { res } = await call(controller.transcribeAudio, req({ audio: AUDIO_B64, chatId: OWN_CHAT }));
    expect(res.statusCode).toBe(500);
    expect(hostsReached()).toEqual(['stt']);
  });

  it('POST /tts/stream streams the self-hosted voice', async () => {
    mockedPost.mockResolvedValueOnce({ data: Buffer.from('mp3-bytes'), headers: { 'content-type': 'audio/mpeg' } });
    const { res } = await call(controller.textToSpeechStream, req({ text: 'Read me.', chatId: OWN_CHAT }));
    expect(lines(res).map((l: any) => l.type)).toEqual(['chunk', 'done']);
    expect(lines(res)[0]).toMatchObject({ mimeType: 'audio/mpeg' });
    expect(hostsReached()).toEqual(['10.0.0.5']);
  });

  it('POST /tts/stream: the seat failing ends the stream with an error line — DashScope is never tried', async () => {
    mockedPost.mockRejectedValueOnce(new Error('HTTP 502'));
    const { res } = await call(controller.textToSpeechStream, req({ text: 'Read me.', chatId: OWN_CHAT }));
    expect(lines(res)).toEqual([{ type: 'error', message: 'HTTP 502' }]);
    expect(hostsReached()).toEqual(['10.0.0.5']);
  });

  it('POST /tts answers JSON audio from the self-hosted seat; failing, it never falls back', async () => {
    mockedPost.mockResolvedValueOnce({ data: Buffer.from('mp3-bytes'), headers: { 'content-type': 'audio/mpeg' } });
    const ok = await call(controller.textToSpeech, req({ text: 'Read me.', chatId: OWN_CHAT }));
    expect(ok.res.body).toMatchObject({ success: true, mimeType: 'audio/mpeg' });
    mockedPost.mockReset();
    mockedPost.mockRejectedValueOnce(new Error('HTTP 502'));
    const failed = await call(controller.textToSpeech, req({ text: 'Read me.', chatId: OWN_CHAT }));
    expect(failed.res.statusCode).toBe(500);
    expect(hostsReached()).toEqual(['10.0.0.5']);
  });

  it('SOVEREIGN_EGRESS_ALLOW_HOSTS is honoured the way the egress guard honours it', async () => {
    seats('hosted-override');
    process.env.SOVEREIGN_EGRESS_ALLOW_HOSTS = 'api.openai.com';
    mockedPost.mockResolvedValueOnce({ data: 'allowed words' });
    const { res } = await call(controller.transcribeAudio, req({ audio: AUDIO_B64, chatId: OWN_CHAT }));
    expect(res.body).toEqual({ success: true, text: 'allowed words' });
  });
});

describe('non-ghost chat and no chat id → unchanged', () => {
  it('a non-ghost chat still runs the normal chain (the DashScope leg serves)', async () => {
    mockedPost.mockResolvedValueOnce({ data: { choices: [{ message: { content: 'normal words' } }] } });
    const { res } = await call(controller.transcribeAudio, req({ audio: AUDIO_B64, chatId: OWN_CHAT }));
    expect(res.body).toEqual({ success: true, text: 'normal words' });
    expect(hostsReached()).toEqual([DASHSCOPE_HOST]);
  });

  it('a non-ghost chat keeps the normal override → DashScope fallback for read-aloud', async () => {
    seats('self-hosted');
    mockedPost
      .mockRejectedValueOnce(new Error('HTTP 502'))
      .mockResolvedValueOnce({ data: { output: { audio: { data: WAV.toString('base64') } } } });
    const { res } = await call(controller.textToSpeechStream, req({ text: 'Read me.', chatId: OWN_CHAT }));
    expect(lines(res).map((l: any) => l.type)).toEqual(['chunk', 'done']);
    expect(hostsReached()).toEqual(['10.0.0.5', DASHSCOPE_HOST]);
  });

  it('no chat id: no chat lookup at all, and the hosted default serves exactly as before', async () => {
    mockedPost.mockResolvedValueOnce({ data: { choices: [{ message: { content: 'plain words' } }] } });
    const t = await call(controller.transcribeAudio, req({ audio: AUDIO_B64 }));
    expect(t.res.body).toEqual({ success: true, text: 'plain words' });
    mockedPost.mockResolvedValueOnce({ data: { output: { audio: { data: WAV.toString('base64') } } } });
    const s = await call(controller.textToSpeechStream, req({ text: 'Read me.' }));
    expect(lines(s.res).map((l: any) => l.type)).toEqual(['chunk', 'done']);
    expect(mockGetChatAccess).not.toHaveBeenCalled();
    expect(mockFindChat).not.toHaveBeenCalled();
  });
});

describe("another user's chat id → the uniform 404, never its ghost status", () => {
  it.each([
    ['transcribe', () => controller.transcribeAudio, { audio: AUDIO_B64 }],
    ['tts', () => controller.textToSpeech, { text: 'Read me.' }],
    ['tts/stream', () => controller.textToSpeechStream, { text: 'Read me.' }],
  ])('%s: a stranger\'s chat (ghost or not) answers exactly like a missing chat', async (_name, handler, body) => {
    const answers: Array<{ status: number; body: unknown }> = [];
    for (const [chatId, otherGhost] of [[OTHER_CHAT, true], [OTHER_CHAT, false], ['00000000-0000-4000-8000-00000000dead', false]] as const) {
      chats({ otherGhost });
      const { res } = await call(handler(), req({ ...body, chatId }));
      answers.push({ status: res.statusCode, body: res.body });
    }
    expect(answers).toEqual([
      { status: 404, body: { error: 'Chat not found' } },
      { status: 404, body: { error: 'Chat not found' } },
      { status: 404, body: { error: 'Chat not found' } },
    ]);
    expect(mockFindChat).not.toHaveBeenCalled(); // the row — and so its ghost flag — is never read
    expect(mockedPost).not.toHaveBeenCalled();
  });

  it('an unauthenticated request naming a chat is the same 404 (no lookup)', async () => {
    const r = { body: { audio: AUDIO_B64, chatId: OWN_CHAT }, headers: {}, on: jest.fn() } as any;
    const { res } = await call(controller.transcribeAudio, r);
    expect(res.statusCode).toBe(404);
    expect(mockGetChatAccess).not.toHaveBeenCalled();
  });

  it('a non-string chatId is a 400', async () => {
    const { res } = await call(controller.transcribeAudio, req({ audio: AUDIO_B64, chatId: 42 }));
    expect(res.statusCode).toBe(400);
    expect(mockedPost).not.toHaveBeenCalled();
  });
});

describe('GET /speech/ghost-status', () => {
  it('answers booleans only — hosted defaults are false, self-hosted seats true', async () => {
    const hosted = await call(controller.ghostSpeechStatus, req({}));
    expect(hosted.res.body).toEqual({ success: true, data: { asrSelfHosted: false, ttsSelfHosted: false } });
    seats('self-hosted');
    const own = await call(controller.ghostSpeechStatus, req({}));
    expect(own.res.body).toEqual({ success: true, data: { asrSelfHosted: true, ttsSelfHosted: true } });
    expect(JSON.stringify(own.res.body)).not.toContain('10.0.0.5');
    expect(mockedPost).not.toHaveBeenCalled();
  });
});
