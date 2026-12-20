/**
 * CHAT-13 — who said what: POST /transcribe with diarize: true, and
 * GET /speech/capabilities.
 *
 * Pins (driven through the REAL speech.ts; axios is the network boundary):
 *   - diarize on a self-hosted STT seat whose server advertises diarization →
 *     { text, speakers, segments, turns, speakersReason: null }, and the
 *     request carries diarize=true + the hints;
 *   - diarize on a hosted seat (DashScope) → the plain request, speakers: null,
 *     speakersReason 'hosted_provider' — no probe, no diarize field;
 *   - diarize on a self-hosted server without the feature → speakers: null,
 *     'seat_unsupported';
 *   - bad hints → 400 before any request;
 *   - ghost rules unchanged: a ghost chat on a hosted seat is still 409 with
 *     nothing sent; on a self-hosted diarizing seat it gets speakers;
 *   - default-off parity: without diarize the body is exactly
 *     { success, text } and the STT request is the legacy one (no probe);
 *   - GET /speech/capabilities answers { diarization, reason, maxSpeakers }.
 *
 * Handlers are called UNBOUND, the way Express calls them.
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
import { resetSpeechCapabilityCache } from './speech';

const mockedPost = axios.post as jest.Mock;
const mockedGet = axios.get as jest.Mock;

const AUDIO_B64 = Buffer.from('meeting-bytes').toString('base64');
const OWN_CHAT = '00000000-0000-4000-8000-000000000001';
const DASHSCOPE_HOST = 'dashscope-intl.aliyuncs.com';
const CAPS_ON = { data: { object: 'audio.capabilities', diarization: { enabled: true, method: 'embedding-clustering', max_speakers: 16 } } };
const DIARIZED = {
  data: {
    task: 'transcribe', language: 'en', duration: 9, text: 'Hello there. Hi, how are you?',
    speakers: ['S1', 'S2'],
    segments: [
      { speaker: 'S1', start: 0.5, end: 1.4, text: 'Hello there.' },
      { speaker: 'S2', start: 4, end: 5.3, text: 'Hi, how are you?' },
    ],
    turns: [{ speaker: 'S1', start: 0.4, end: 3.1 }, { speaker: 'S2', start: 3.6, end: 6.5 }],
  },
};

function makeRes() {
  const res: any = { statusCode: 200, body: undefined };
  res.status = jest.fn((c: number) => { res.statusCode = c; return res; });
  res.json = jest.fn((b: any) => { res.body = b; return res; });
  return res;
}
const req = (body: Record<string, unknown>, userId = 'u1') => ({ user: { id: userId }, body, headers: {}, on: jest.fn() }) as any;
async function call(fn: any, r: any) {
  const res = makeRes();
  const next = jest.fn();
  await (fn as (...a: any[]) => Promise<unknown>).call(undefined, r, res, next);
  return { res, next };
}
const hostsReached = () => [...mockedPost.mock.calls, ...mockedGet.mock.calls].map(([url]) => new URL(url).hostname);
const formOf = (call: any[]) => call[1].getBuffer().toString('binary') as string;

const ENV_KEYS = ['DASHSCOPE_API_KEY', 'STT_BASE_URL', 'STT_API_KEY', 'SOVEREIGN_EGRESS_ALLOW_HOSTS'] as const;
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  jest.clearAllMocks();
  mockedPost.mockReset();
  mockedGet.mockReset();
  resetSpeechCapabilityCache();
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.DASHSCOPE_API_KEY = 'test-key'; // the hosted fallback is AVAILABLE in every test
  mockOverrides.mockResolvedValue({});
  mockResolveRegistry.mockResolvedValue(null);
  mockGetChatAccess.mockImplementation(async (chatId: string) => (chatId === OWN_CHAT ? { access: 'owner', exists: true } : { access: 'none', exists: false }));
  mockFindChat.mockResolvedValue({ ghostMode: false });
});
afterEach(() => {
  for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
});

describe('POST /transcribe diarize: true', () => {
  it('self-hosted STT that supports it → speakers, segments and turns; the hint reaches the server', async () => {
    process.env.STT_BASE_URL = 'http://stt:5092/v1';
    mockedGet.mockResolvedValueOnce(CAPS_ON);
    mockedPost.mockResolvedValueOnce(DIARIZED);
    const { res } = await call(controller.transcribeAudio, req({ audio: AUDIO_B64, filename: 'standup.m4a', mimeType: 'audio/mp4', diarize: true, numSpeakers: 2 }));
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      success: true,
      text: 'Hello there. Hi, how are you?',
      speakers: ['S1', 'S2'],
      segments: DIARIZED.data.segments,
      turns: DIARIZED.data.turns,
      speakersReason: null,
    });
    const body = formOf(mockedPost.mock.calls[0]);
    expect(body).toMatch(/name="diarize"\r\n\r\ntrue/);
    expect(body).toMatch(/name="num_speakers"\r\n\r\n2/);
    expect(body).toContain('filename="standup.m4a"');
    expect(hostsReached()).toEqual(['stt', 'stt']);
  });

  it('hosted seat (DashScope) → plain transcript, speakers: null with the reason; no probe, no diarize field', async () => {
    mockedPost.mockResolvedValueOnce({ data: { choices: [{ message: { content: 'cloud words' } }] } });
    const { res } = await call(controller.transcribeAudio, req({ audio: AUDIO_B64, diarize: true }));
    expect(res.body).toEqual({ success: true, text: 'cloud words', speakers: null, segments: null, turns: null, speakersReason: 'hosted_provider' });
    expect(mockedGet).not.toHaveBeenCalled();
    expect(JSON.stringify(mockedPost.mock.calls[0][1])).not.toMatch(/diariz|speaker/i);
  });

  it('self-hosted server without the feature → speakers: null, seat_unsupported', async () => {
    process.env.STT_BASE_URL = 'http://stt:5092/v1';
    mockedGet.mockRejectedValueOnce(new Error('Request failed with status code 404'));
    mockedPost.mockResolvedValueOnce({ data: 'plain words' });
    const { res } = await call(controller.transcribeAudio, req({ audio: AUDIO_B64, diarize: true }));
    expect(res.body).toEqual({ success: true, text: 'plain words', speakers: null, segments: null, turns: null, speakersReason: 'seat_unsupported' });
    expect(formOf(mockedPost.mock.calls[0])).not.toContain('diarize');
  });

  it.each([
    [{ numSpeakers: 0 }],
    [{ numSpeakers: 40 }],
    [{ maxSpeakers: 'lots' }],
    [{ minSpeakers: 4, maxSpeakers: 2 }],
  ])('a bad hint %j is a 400 before any request', async (hint) => {
    process.env.STT_BASE_URL = 'http://stt:5092/v1';
    const { res } = await call(controller.transcribeAudio, req({ audio: AUDIO_B64, diarize: true, ...hint }));
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toMatch(/Speakers/);
    expect(mockedPost).not.toHaveBeenCalled();
    expect(mockedGet).not.toHaveBeenCalled();
  });

  it('hints are ignored (and never validated) without diarize: true', async () => {
    mockedPost.mockResolvedValueOnce({ data: { choices: [{ message: { content: 'words' } }] } });
    const { res } = await call(controller.transcribeAudio, req({ audio: AUDIO_B64, numSpeakers: 99 }));
    expect(res.body).toEqual({ success: true, text: 'words' });
  });

  it('ghost chat + hosted seat → still 409 GHOST_SPEECH_REFUSED, nothing sent', async () => {
    mockFindChat.mockResolvedValue({ ghostMode: true });
    const { res } = await call(controller.transcribeAudio, req({ audio: AUDIO_B64, chatId: OWN_CHAT, diarize: true }));
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('GHOST_SPEECH_REFUSED');
    expect(mockedPost).not.toHaveBeenCalled();
    expect(mockedGet).not.toHaveBeenCalled();
  });

  it('ghost chat + self-hosted diarizing STT → speakers, and DashScope is never reached', async () => {
    mockFindChat.mockResolvedValue({ ghostMode: true });
    process.env.STT_BASE_URL = 'http://stt:5092/v1';
    mockedGet.mockResolvedValueOnce(CAPS_ON);
    mockedPost.mockResolvedValueOnce(DIARIZED);
    const { res } = await call(controller.transcribeAudio, req({ audio: AUDIO_B64, chatId: OWN_CHAT, diarize: true }));
    expect(res.body.speakers).toEqual(['S1', 'S2']);
    expect(hostsReached()).not.toContain(DASHSCOPE_HOST);
  });
});

describe('default-off parity', () => {
  it('without diarize the answer is exactly { success, text } and the STT request is the legacy one', async () => {
    process.env.STT_BASE_URL = 'http://stt:5092/v1';
    mockedPost.mockResolvedValueOnce({ data: 'legacy words' });
    const { res } = await call(controller.transcribeAudio, req({ audio: AUDIO_B64 }));
    expect(res.body).toEqual({ success: true, text: 'legacy words' });
    expect(mockedGet).not.toHaveBeenCalled();
    const body = formOf(mockedPost.mock.calls[0]);
    expect(body).toMatch(/name="response_format"\r\n\r\ntext/);
    expect(body).not.toContain('diarize');
  });

  it('diarize: false (or a non-boolean) is the same as leaving it out', async () => {
    process.env.STT_BASE_URL = 'http://stt:5092/v1';
    mockedPost.mockResolvedValue({ data: 'legacy words' });
    for (const diarize of [false, 'true', 1]) {
      const { res } = await call(controller.transcribeAudio, req({ audio: AUDIO_B64, diarize }));
      expect(res.body).toEqual({ success: true, text: 'legacy words' });
    }
    expect(mockedGet).not.toHaveBeenCalled();
  });
});

describe('GET /speech/capabilities', () => {
  it('reports diarization for the seat that answers first — codes only, never a host or key', async () => {
    const hosted = await call(controller.speechCapabilities, req({}));
    expect(hosted.res.body).toEqual({ success: true, data: { diarization: false, reason: 'hosted_provider', maxSpeakers: null } });

    process.env.STT_BASE_URL = 'http://stt:5092/v1';
    process.env.STT_API_KEY = 'stt-secret';
    mockedGet.mockResolvedValueOnce(CAPS_ON);
    const on = await call(controller.speechCapabilities, req({}));
    expect(on.res.body).toEqual({ success: true, data: { diarization: true, reason: null, maxSpeakers: 16 } });
    expect(mockedGet.mock.calls[0][0]).toBe('http://stt:5092/v1/audio/capabilities');
    expect(JSON.stringify(on.res.body)).not.toMatch(/stt:5092|stt-secret/);

    delete process.env.STT_BASE_URL;
    delete process.env.DASHSCOPE_API_KEY;
    const none = await call(controller.speechCapabilities, req({}));
    expect(none.res.body.data).toEqual({ diarization: false, reason: 'not_configured', maxSpeakers: null });
  });
});
