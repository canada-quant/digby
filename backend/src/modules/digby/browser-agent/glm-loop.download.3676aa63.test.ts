/**
 * Ticket 3676aa63 (item 1) — a browser_task step that SAVES a file straight
 * from its URL, so a page whose Download button throws cannot block it.
 *
 * Incident (2026-12-24, Chase Statements & Documents in the in-app sidebar
 * browser): clicking a statement's Download button threw a JavaScript exception
 * that blanked the page ("Could not read page content: A JavaScript exception
 * occurred"); loading the doc URL with download=true failed the same way; only
 * the row link's viewer tab rendered the PDF in <embed>. browser_task had no
 * way to save the document, so the year-end statement PDFs were never pulled.
 *
 * The fix replayed here:
 *   1. glm-loop.ts exposes a model tool `download` (url only) — a direct
 *      authenticated byte fetch with the browser session's own cookies
 *      (hosted: context.request; sidebar: native URLSession), never page JS;
 *   2. the observation's base64 is minted into a GeneratedFile via
 *      download-store.ts and NEVER reaches the model — the tool result carries
 *      the saved file's name, byte count, fileId and download link instead;
 *   3. a driver that cannot fetch bytes (cloud/local) gets a plain refusal and
 *      the driver is never called with the action.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('./glm-client', () => ({
  __esModule: true,
  glmChat: jest.fn(),
  stripThink: (s: string | null | undefined) => {
    const text = s || '';
    const m = text.match(/^\s*<think>([\s\S]*?)<\/think>\s*([\s\S]*)$/);
    if (m) return m[2].trim();
    if (/^\s*<think>/.test(text)) return '';
    return text;
  },
}));
jest.mock('./router', () => ({
  __esModule: true,
  selectBrowserDriver: jest.fn(),
  selectLocalFallbackDriver: jest.fn(),
}));
jest.mock('./download-store', () => ({
  __esModule: true,
  saveBrowserDownload: jest.fn(async (input: any) => ({
    ok: true,
    fileId: 'gf-dl-1',
    filename: input.filename,
    bytes: Buffer.from(input.base64, 'base64').length,
    downloadPath: '/api/digby/generated-files/gf-dl-1/download',
  })),
}));

import { glmChat } from './glm-client';
import { selectBrowserDriver } from './router';
import { BROWSER_TOOL_SCHEMA, runBrowserAgentSession } from './glm-loop';
import { saveBrowserDownload } from './download-store';

const DOC_URL = 'https://secure.chase.com/web/auth/dashboard#/dashboard/statements/docKey=abc123';
const STATEMENT = '%PDF-1.4 chase statement 2026-11';
const BASE64 = Buffer.from(STATEMENT).toString('base64');

const mkDriver = (over: { downloadCapable?: boolean; obs?: Record<string, unknown> } = {}) => ({
  kind: 'hosted' as const,
  isAvailable: jest.fn(async () => true),
  ...(over.downloadCapable === false ? {} : { downloadCapable: jest.fn(() => true) }),
  execute: jest.fn(async (action: any) => ({
    ok: true,
    driver: 'hosted',
    action: action.name,
    url: action.url || DOC_URL,
    ...(over.obs || {}),
  })),
  close: jest.fn(async () => {}),
});

const turn = (id: string, name: string, args: any) => ({
  content: '',
  tool_calls: [{ id, function: { name, arguments: JSON.stringify(args) } }],
});

const selected = (driver: any) =>
  (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver, kind: driver.kind, reason: 'driving the browser' });

const runSession = (maxSteps = 6) =>
  runBrowserAgentSession({
    userId: 'u1',
    chatId: 'c1',
    message: 'save the November statement PDF',
    maxSteps,
    deadlineMs: 120000,
    sendEvent: () => {},
  } as any);

beforeEach(() => jest.clearAllMocks());

describe('ticket 3676aa63 — the download tool', () => {
  it('is a model-facing tool in the browser schema (url required)', () => {
    const tool = (BROWSER_TOOL_SCHEMA as any[]).find((t) => t?.function?.name === 'download');
    expect(tool).toBeTruthy();
    expect(tool.function.parameters.required).toEqual(['url']);
  });

  it('fetches the URL through the driver, saves the bytes as a GeneratedFile, and gives the model the link — never the base64', async () => {
    const driver = mkDriver({
      obs: {
        downloadBase64: BASE64,
        downloadBytes: Buffer.from(STATEMENT).length,
        downloadFilename: 'Chase Statement Nov 2026.pdf',
        downloadMime: 'application/pdf',
      },
    });
    selected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(turn('d1', 'download', { url: DOC_URL }))
      .mockResolvedValueOnce(turn('d2', 'done', { message: 'Saved the November statement PDF.' }));

    const r = await runSession();

    // the driver got the download action with the doc URL — never a click
    expect(driver.execute).toHaveBeenCalledWith(expect.objectContaining({ name: 'download', url: DOC_URL }));
    // the bytes were minted into a file row
    expect(saveBrowserDownload).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'u1',
      chatId: 'c1',
      filename: 'Chase Statement Nov 2026.pdf',
      mime: 'application/pdf',
      base64: BASE64,
    }));
    // the tool result the model saw: the saved file + link, not the bytes
    const toolMsgs = (glmChat as jest.Mock).mock.calls
      .map((c: any[]) => c[0]?.messages || [])
      .flat()
      .filter((m: any) => m?.role === 'tool' && typeof m.content === 'string');
    const joined = toolMsgs.map((m: any) => m.content).join('\n');
    expect(joined).toContain('SAVED FILE: "Chase Statement Nov 2026.pdf"');
    expect(joined).toContain('/api/digby/generated-files/gf-dl-1/download');
    expect(joined).not.toContain(BASE64);
    expect(r.finalResponse).toContain('Saved the November statement PDF.');
  });

  it('a driver without downloadCapable gets a plain refusal and its execute is never called', async () => {
    const driver = mkDriver({ downloadCapable: false });
    selected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(turn('d1', 'download', { url: DOC_URL }))
      .mockResolvedValueOnce(turn('d2', 'done', { message: 'Cannot save files on this browser.' }));

    const r = await runSession();

    expect(driver.execute).not.toHaveBeenCalled();
    expect(saveBrowserDownload).not.toHaveBeenCalled();
    const toolMsgs = (glmChat as jest.Mock).mock.calls
      .map((c: any[]) => c[0]?.messages || [])
      .flat()
      .filter((m: any) => m?.role === 'tool' && typeof m.content === 'string');
    expect(toolMsgs.map((m: any) => m.content).join('\n')).toMatch(/Saving a file is not supported/);
    expect(r.finalResponse).toContain('Cannot save files on this browser.');
  });

  it('a failed save (quota) tells the model the bytes were fetched but could not be saved', async () => {
    (saveBrowserDownload as jest.Mock).mockResolvedValueOnce({ ok: false, error: 'Storage quota exceeded' });
    const driver = mkDriver({ obs: { downloadBase64: BASE64, downloadBytes: 24, downloadFilename: 's.pdf', downloadMime: 'application/pdf' } });
    selected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(turn('d1', 'download', { url: DOC_URL }))
      .mockResolvedValueOnce(turn('d2', 'done', { message: 'The file could not be saved (quota).' }));

    await runSession();

    const toolMsgs = (glmChat as jest.Mock).mock.calls
      .map((c: any[]) => c[0]?.messages || [])
      .flat()
      .filter((m: any) => m?.role === 'tool' && typeof m.content === 'string');
    expect(toolMsgs.map((m: any) => m.content).join('\n')).toContain('could not be saved: Storage quota exceeded');
  });
});
