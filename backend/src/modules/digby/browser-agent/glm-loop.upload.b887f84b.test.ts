/**
 * Ticket b887f84b — the browser sub-agent's `upload` action at loop level:
 * offered to the model; a non-capable driver is refused with a plain "not
 * supported" reason (bytes never resolved); a capable driver receives the
 * resolved bytes and the model-facing source ids are not echoed back.
 */
jest.mock('../../../utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../upload.controller', () => ({ __esModule: true, loadAttachment: jest.fn(async () => null) }));
jest.mock('../mcp-search', () => ({ __esModule: true, callMcpTool: jest.fn(async () => null), webToolsDegraded: jest.fn(() => false) }));
jest.mock('../coding/web-pipe', () => ({ __esModule: true, runWebPipe: jest.fn() }));
jest.mock('../coding/youtube-pipe', () => ({ __esModule: true, runYoutubePipe: jest.fn() }));
jest.mock('./router', () => ({
  selectBrowserDriver: jest.fn(),
  selectLocalFallbackDriver: jest.fn(async () => null),
  freshLocalBrowserStatus: jest.fn(async () => ({ available: false })),
  BrowserDriverSelection: {},
}));
jest.mock('./glm-client', () => ({ glmChat: jest.fn(), stripThink: (s: string) => s }));
jest.mock('./upload-source', () => {
  const actual = jest.requireActual('./upload-source');
  return { ...actual, makePrismaUploadResolver: jest.fn(async () => ({
    findGeneratedFile: async (id: string, uid: string) => (id === 'file-ok' && uid === 'u1'
      ? { filename: 'photo.png', mimeType: 'image/png', data: Buffer.from([1, 2, 3]) }
      : null),
    findChatFile: async () => null,
    // Conductor re-review: a url source resolves through a stubbed guarded fetch (no network).
    fetchBuffer: async () => ({ status: 200, contentType: 'application/pdf', buffer: Buffer.from('%PDF-1.4'), finalUrl: 'https://bucket.s3.amazonaws.com/o/report.pdf' }),
  })) };
});
jest.mock('./desktop-sidebar-relay', () => ({
  clearBrowserLiveActivityToken: jest.fn(), clientBrowserDisplayName: () => 'Safari', freshDesktopSidebarStatus: jest.fn(),
  getBrowserLiveActivityToken: jest.fn(async () => null), isClientBrowserPlatformMobile: () => false,
}));
jest.mock('../push/push.service', () => ({ sendApnsLiveActivityUpdate: jest.fn(async () => {}) }));

import { glmChat } from './glm-client';
import { selectBrowserDriver } from './router';
import { runBrowserAgentSession, uploadSourceLabel } from './glm-loop';
import { __setControlStoreForTests, memoryControlStore } from './run-control';
import { getBrowserLiveActivityToken } from './desktop-sidebar-relay';
import * as pushService from '../push/push.service';
const sendApnsLiveActivityUpdate = (pushService as unknown as { sendApnsLiveActivityUpdate: jest.Mock }).sendApnsLiveActivityUpdate;

beforeEach(() => {
  jest.clearAllMocks();
  (glmChat as jest.Mock).mockReset();
  (selectBrowserDriver as jest.Mock).mockReset();
  __setControlStoreForTests(memoryControlStore());
});

afterAll(() => {
  __setControlStoreForTests(null);
});

const mkDriver = (kind: 'hosted' | 'desktop', uploadCapable: boolean) => {
  const executed: any[] = [];
  const toolResults: string[] = [];
  let n = 0;
  (glmChat as jest.Mock).mockImplementation(async (opts: any) => {
    const hasTools = Array.isArray(opts.tools) && opts.tools.length > 0;
    if (hasTools) {
      const uploadTool = opts.tools.find((t: any) => t.function?.name === 'upload');
      if (!uploadTool) return { tool_calls: [{ id: 'x', type: 'function', function: { name: 'done', arguments: JSON.stringify({ message: 'NO UPLOAD TOOL OFFERED' }) } }] };
      n += 1;
      if (n === 1) {
        return { tool_calls: [{ id: 't1', type: 'function', function: { name: 'upload', arguments: JSON.stringify({ fileId: 'file-ok' }) } }] };
      }
    }
    const last = opts.messages.filter((m: any) => m.role === 'tool').map((m: any) => m.content as string);
    toolResults.push(...last);
    return { content: `done after ${executed.length} actions` };
  });
  const driver = {
    kind,
    isAvailable: jest.fn(async () => true),
    close: jest.fn(async () => {}),
    execute: jest.fn(async (action: any) => {
      executed.push(action);
      return { ok: true, driver: kind, action: action.name, url: 'https://form.example/', content: 'ok' };
    }),
    takeoverCapable: () => true,
    ...(uploadCapable ? { uploadCapable: () => true } : {}),
  };
  return { driver, executed, toolResults };
};

// Conductor review of main product line: a pre-signed source URL's signature must never
// reach the chat transcript / APNs payload through the progress label.
describe('b887f84b uploadSourceLabel never echoes a URL query', () => {
  it('reduces a signed url to host/basename', () => {
    const label = uploadSourceLabel({ url: 'https://bucket.s3.amazonaws.com/o/report.pdf?X-Amz-Signature=abc123&X-Amz-Credential=AKIA%2Fsecret' });
    expect(label).toBe('bucket.s3.amazonaws.com/report.pdf');
    expect(label).not.toMatch(/Signature|Credential|\?/);
  });
  it('prefers an explicit filename, falls back on an unparsable url', () => {
    expect(uploadSourceLabel({ fileName: 'photo.png', url: 'https://h/x?sig=1' })).toBe('photo.png');
    expect(uploadSourceLabel({ url: 'not a url?sig=1' })).toBe('a file');
    expect(uploadSourceLabel({})).toBe('a file');
  });
  // Conductor re-review of 709e96fa: the model supplies fileName — a signed URL,
  // a path or junk must never reach the label verbatim.
  const SIGNED = 'https://bucket.s3.amazonaws.com/o/r.pdf?X-Amz-Signature=SIGSECRET123';
  it('never echoes a raw model-supplied fileName', () => {
    expect(uploadSourceLabel({ fileName: 'https://bucket.s3.amazonaws.com/o/r.pdf?X-Amz-Signature=SIGSECRET123' })).toBe('a file');
    expect(uploadSourceLabel({ fileName: SIGNED, url: SIGNED })).toBe('bucket.s3.amazonaws.com/r.pdf');
    expect(uploadSourceLabel({ fileName: '/etc/passwd/secret.pdf' })).toBe('secret.pdf');
    expect(uploadSourceLabel({ fileName: 'report.pdf?sig=1' })).toBe('a file');
    expect(uploadSourceLabel({ fileName: '<script>alert(1)</script>' })).toBe('a file');
    expect(uploadSourceLabel({ fileName: 'r'.repeat(200) + '.pdf' })).toBe('a file');
  });
  it('rejects a trailing newline / control / line-separator in fileName (absolute end anchor)', () => {
    for (const bad of ['report.pdf\n', 'report.pdf\r', 'report.pdf\r\n', 'report.pdf\u2028', 'report.pdf\u2029', 'report.pdf\u0000']) {
      expect(uploadSourceLabel({ fileName: bad })).toBe('a file');
    }
  });
  it('labels id-based uploads generically — never the raw id', () => {
    expect(uploadSourceLabel({ fileId: 'file_abc123?X-Amz-Signature=SECRET' })).toBe('a generated file');
    expect(uploadSourceLabel({ chatFileId: 'cf_hello\nworld' })).toBe('a chat upload');
  });
});

describe('b887f84b upload result preview / failure error are static text', () => {
  const SIGNED = 'https://bucket.s3.amazonaws.com/o/report.pdf?X-Amz-Signature=SIGSECRET123&X-Amz-Credential=CREDSH';
  const run = async (content: string, error?: string) => {
    const executed: any[] = [];
    (glmChat as jest.Mock).mockImplementation(async (opts: any) => {
      if (Array.isArray(opts.tools) && opts.tools.length > 0) {
        return { tool_calls: [{ id: 't1', type: 'function', function: { name: 'upload', arguments: JSON.stringify({ url: SIGNED, fileName: SIGNED }) } }] };
      }
      return { content: 'done' };
    });
    const driver = {
      kind: 'hosted', isAvailable: jest.fn(async () => true), close: jest.fn(async () => {}),
      execute: jest.fn(async (action: any) => { executed.push(action); return { ok: !error, driver: 'hosted', action: action.name, url: 'https://form.example/', content, ...(error ? { error } : {}) }; }),
      takeoverCapable: () => true, uploadCapable: () => true,
    };
    (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver, kind: 'hosted', reason: 'test' });
    const events: Array<{ type: string; payload: any }> = [];
    await runBrowserAgentSession({
      userId: 'u1', chatId: null, sessionKey: 'user:u1', message: 'attach the report', maxSteps: 4, deadlineMs: 60000,
      sendEvent: (type: string, payload: any) => { events.push({ type, payload }); },
    });
    expect(executed.map((a) => a.name)).toContain('upload');
    return events;
  };
  it('a production-shaped `Uploaded: <name>` result is replaced by static text', async () => {
    const events = await run(`Uploaded: report.pdf?X-Amz-Signature=SIGSECRET123 (application/pdf, 10 bytes)\n\n[page snapshot]`);
    const obs = events.filter((e) => e.type === 'browser-observation' && e.payload.action === 'upload');
    expect(obs.length).toBeGreaterThan(0);
    expect(obs.every((e) => e.payload.preview === 'File attached.')).toBe(true);
    for (const e of events) expect(JSON.stringify(e.payload)).not.toContain('SIGSECRET123');
  });
  it('a `file input not found for <selector>` error is replaced by static text', async () => {
    const events = await run('', 'file input not found for input[name="secret#token"]');
    const obs = events.filter((e) => e.type === 'browser-observation' && e.payload.action === 'upload');
    expect(obs.length).toBeGreaterThan(0);
    expect(obs.every((e) => e.payload.preview === 'File could not be attached.')).toBe(true);
    for (const e of events) expect(JSON.stringify(e.payload)).not.toContain('secret#token');
  });
});

describe('b887f84b raw fileName / action.url never reach transparency payloads', () => {
  const SIGNED = 'https://bucket.s3.amazonaws.com/o/report.pdf?X-Amz-Signature=SIGSECRET123&X-Amz-Credential=CREDSH';
  it('progress, live-activity, confirm and observation carry neither fileName nor url', async () => {
    const executed: any[] = [];
    (glmChat as jest.Mock).mockImplementation(async (opts: any) => {
      if (Array.isArray(opts.tools) && opts.tools.length > 0) {
        return { tool_calls: [{ id: 't1', type: 'function', function: { name: 'upload', arguments: JSON.stringify({ url: SIGNED, fileName: SIGNED }) } }] };
      }
      return { content: 'done' };
    });
    const driver = {
      kind: 'hosted', isAvailable: jest.fn(async () => true), close: jest.fn(async () => {}),
      execute: jest.fn(async (action: any) => { executed.push(action); return { ok: true, driver: 'hosted', action: action.name, url: 'https://form.example/', content: 'ok' }; }),
      // live view with no url of its own: exercises the action.url fallback path
      liveView: jest.fn(async () => ({ screenshotBase64: 'AAAA', mime: 'image/png' })),
      takeoverCapable: () => true, uploadCapable: () => true,
    };
    (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver, kind: 'hosted', reason: 'test' });
    (getBrowserLiveActivityToken as jest.Mock).mockResolvedValue('apns-token');
    const events: Array<{ type: string; payload: any }> = [];
    await runBrowserAgentSession({
      userId: 'u1', chatId: null, sessionKey: 'user:u1', message: 'attach the report', maxSteps: 4, deadlineMs: 60000,
      sendEvent: (type: string, payload: any) => { events.push({ type, payload }); },
    });
    expect(executed.map((a) => a.name)).toContain('upload');
    expect(events.length).toBeGreaterThan(2);
    for (const e of events) {
      const s = JSON.stringify(e.payload);
      expect(s).not.toMatch(/X-Amz|SIGSECRET123|CREDSH|\?/);
    }
    const progress = events.find((e) => e.type === 'progress' && /^Attaching /.test(e.payload.message))!.payload.message;
    expect(progress).toBe('Attaching bucket.s3.amazonaws.com/report.pdf…');
    const apns = (sendApnsLiveActivityUpdate as jest.Mock).mock.calls.map((c) => JSON.stringify(c));
    expect(apns.length).toBeGreaterThan(0);
    for (const p of apns) expect(p).not.toMatch(/X-Amz|SIGSECRET123|CREDSH|\?/);
  });
});

// Conductor re-review of 1d80e2d2: the signed source URL must not reach the chat
// transcript / APNs payload through `reasoning` either — on ANY of the four
// transparency paths (progress, Live Activity, confirm, browser-observation).
describe('b887f84b signed upload URL never leaks via reasoning', () => {
  const SIGNED = 'https://bucket.s3.amazonaws.com/o/report.pdf?X-Amz-Signature=SIGSECRET123&X-Amz-Credential=CREDSH';
  const mkSignedDriver = () => {
    const executed: any[] = [];
    (glmChat as jest.Mock).mockImplementation(async (opts: any) => {
      if (Array.isArray(opts.tools) && opts.tools.length > 0) {
        return { tool_calls: [{ id: 't1', type: 'function', function: { name: 'upload', arguments: JSON.stringify({ url: SIGNED, reasoning: `Attaching ${SIGNED} now` }) } }] };
      }
      return { content: 'done' };
    });
    const driver = {
      kind: 'hosted', isAvailable: jest.fn(async () => true), close: jest.fn(async () => {}),
      execute: jest.fn(async (action: any) => { executed.push(action); return { ok: true, driver: 'hosted', action: action.name, url: 'https://form.example/', content: 'ok' }; }),
      takeoverCapable: () => true, uploadCapable: () => true,
    };
    return { driver, executed };
  };

  it('progress, live-activity, confirm and observation carry no query or signature', async () => {
    const { driver } = mkSignedDriver();
    (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver, kind: 'hosted', reason: 'test' });
    (getBrowserLiveActivityToken as jest.Mock).mockResolvedValue('apns-token');
    const events: Array<{ type: string; payload: any }> = [];
    await runBrowserAgentSession({
      userId: 'u1', chatId: null, sessionKey: 'user:u1', message: 'attach the report', maxSteps: 4, deadlineMs: 60000,
      sendEvent: (type: string, payload: any) => { events.push({ type, payload }); },
    });
    const relevant = events.filter((e) => e.payload?.action === 'upload' || e.type === 'progress');
    expect(relevant.length).toBeGreaterThan(0);
    expect(relevant.map((e) => e.type)).toEqual(expect.arrayContaining(['progress', 'browser-observation']));
    for (const e of relevant) {
      expect(JSON.stringify(e.payload)).not.toMatch(/X-Amz|SIGSECRET123|CREDSH|\?/);
      if (e.payload?.action === 'upload') expect(e.payload.reasoning).toBeUndefined();
    }
    const progress = relevant.find((e) => e.type === 'progress' && /^Attaching /.test(e.payload.message))!.payload.message;
    expect(progress).toContain('bucket.s3.amazonaws.com/report.pdf');
    const apns = (sendApnsLiveActivityUpdate as jest.Mock).mock.calls.map((c) => JSON.stringify(c[1]));
    expect(apns.length).toBeGreaterThan(0);
    for (const p of apns) expect(p).not.toMatch(/X-Amz|SIGSECRET123|CREDSH|\?/);
  });
});

describe('b887f84b upload action at loop level', () => {
  it('a non-capable driver is refused with a plain not-supported reason and no bytes are resolved', async () => {
    const { driver, executed } = mkDriver('desktop', false);
    (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver, kind: 'desktop', reason: 'test' });
    const r = await runBrowserAgentSession({ userId: 'u1', chatId: null, message: 'attach the photo', maxSteps: 4, deadlineMs: 60000, sendEvent: () => {} });
    expect(executed.map((a) => a.name)).not.toContain('upload');
    expect(r.finalResponse).not.toContain('NO UPLOAD TOOL OFFERED');
  });

  it('a capable driver receives the resolved bytes under uploadFile', async () => {
    const { driver, executed } = mkDriver('hosted', true);
    (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver, kind: 'hosted', reason: 'test' });
    await runBrowserAgentSession({ userId: 'u1', chatId: null, sessionKey: 'user:u1', message: 'attach the photo', maxSteps: 4, deadlineMs: 60000, sendEvent: () => {} });
    const up = executed.find((a) => a.name === 'upload');
    expect(up).toBeTruthy();
    expect(up.uploadFile).toEqual({ name: 'photo.png', mimeType: 'image/png', dataBase64: Buffer.from([1, 2, 3]).toString('base64') });
  });
});
