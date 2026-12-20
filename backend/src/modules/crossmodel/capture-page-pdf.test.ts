/**
 * capture_page_pdf (ticket 9a4ee7d5) — URL / raw-HTML → hosted-browser PDF
 * print → GeneratedFile row (the create_document / gmail-attachment fileId
 * currency). Same boundaries mocked per the document-tools.test.ts
 * convention (config/database, upload.controller, mcp-search + the coding
 * pipes, platform.service, image-describe) PLUS the session-browser-client
 * leaf the tool renders through.
 */

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockPrisma: any = {
  generatedFile: {
    create: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
    update: jest.fn(),
    aggregate: jest.fn(), // per-user storage quota (count + sum(size))
  },
  projectDocument: { findFirst: jest.fn(), findMany: jest.fn() },
  projectChunk: { findMany: jest.fn() },
  chatFile: { findMany: jest.fn() },
  crossModelChat: { findFirst: jest.fn(async () => null) },
};
jest.mock('../../config/database', () => ({ __esModule: true, default: mockPrisma }));

const mockLoadAttachment: jest.Mock = jest.fn(async () => null);
jest.mock('./upload.controller', () => ({
  __esModule: true,
  loadAttachment: (...a: any[]) => mockLoadAttachment(...a),
}));

jest.mock('./mcp-search', () => ({
  __esModule: true,
  callMcpTool: jest.fn(async () => null),
  webToolsDegraded: jest.fn(() => false),
}));
jest.mock('../digby/coding/web-pipe', () => ({ __esModule: true, runWebPipe: jest.fn() }));
jest.mock('../digby/coding/youtube-pipe', () => ({ __esModule: true, runYoutubePipe: jest.fn() }));
jest.mock('../digby/platform/platform.service', () => ({
  __esModule: true,
  getProjectAccess: jest.fn(async () => null),
}));
jest.mock('./image-describe', () => ({
  __esModule: true,
  answerImageQuestion: jest.fn(async () => ({ answer: 'described', model: 'x' })),
  describeImageWithVision: jest.fn(async () => 'described'),
  VISION_UTILITY_MODEL: 'glm-5.3-flash',
}));

// The hosted-browser leaf the tool renders through (ticket 9a4ee7d5). The mock
// keeps BROWSER_SERVICE_ENABLED honest (real env read) so the not-configured
// and kill-switch branches are real branch decisions, not mock returns.
const mockSessionBrowserAction: jest.Mock = jest.fn();
jest.mock('./browser-agent/session-browser-client', () => ({
  __esModule: true,
  sessionBrowserAction: (...a: any[]) => mockSessionBrowserAction(...a),
  BROWSER_SERVICE_ENABLED: () => process.env.BROWSER_SERVICE_ENABLED === '1',
  sessionBrowserToken: jest.fn(() => 'test-token'),
  sessionBrowserClose: jest.fn(async () => undefined),
  sessionBrowserAvailable: jest.fn(async () => true),
  sessionBrowserStreamConfig: jest.fn(() => null),
  __resetTokenCacheForTests: jest.fn(),
  __resetBrowserServiceWarnForTests: jest.fn(),
}));

import { ToolCache } from './tool-executor';
import { isWriteAckToolName, firedReplayUnsafeTool } from '../digby/chat-agent/tool-call-leak';
import { isWriteToolName } from '../digby/chat-agent/unbacked-claim';

const SIGN_IN_MSG = 'Document tools need a signed-in account. Ask the user to sign in, then try again.';

const PDF_BYTES = Buffer.from('%PDF-1.4 capture fixture');

/** A successful hosted-browser render, the shape core.ts answers for 'pdf'. */
const renderOk = (extra: Record<string, unknown> = {}) => ({
  ok: true,
  action: 'pdf',
  url: 'https://secure.example.com/orders/123',
  pdfBase64: PDF_BYTES.toString('base64'),
  pdfBytes: PDF_BYTES.length,
  mime: 'application/pdf',
  content: 'Order 123 — Receipt',
  truncated: false,
  ...extra,
});

beforeEach(() => {
  jest.clearAllMocks();
  process.env.BROWSER_SERVICE_ENABLED = '1';
  delete process.env.CAPTURE_PAGE_PDF_DISABLED;
  // Default: an account far below both quota caps (tests override per-case).
  // findMany feeds the quota refusal's oldest-file listing (af838df0) — a
  // bare jest.fn() would return undefined and die on `.catch`.
  mockPrisma.generatedFile.aggregate.mockResolvedValue({
    _count: { _all: 1 },
    _sum: { size: 1024 },
  });
  mockPrisma.generatedFile.findMany.mockResolvedValue([]);
});

afterEach(() => {
  delete process.env.CAPTURE_PAGE_PDF_DISABLED;
  delete process.env.BROWSER_SERVICE_ENABLED;
});

describe('anonymous access', () => {
  it('returns the sign-in message, no render and no prisma work', async () => {
    const out = await new ToolCache(null).getOrExecute('capture_page_pdf', { url: 'https://example.com/' });
    expect(out).toBe(SIGN_IN_MSG);
    expect(mockSessionBrowserAction).not.toHaveBeenCalled();
    expect(mockPrisma.generatedFile.create).not.toHaveBeenCalled();
  });
});

describe('capture_page_pdf', () => {
  it('needs exactly one of url or html', async () => {
    const neither = await new ToolCache('u1').getOrExecute('capture_page_pdf', {});
    expect(neither).toContain('needs a `url`');
    const both = await new ToolCache('u1').getOrExecute('capture_page_pdf', {
      url: 'https://example.com/', html: '<p>x</p>',
    });
    expect(both).toContain('exactly one of `url` or `html`');
    expect(mockSessionBrowserAction).not.toHaveBeenCalled();
    expect(mockPrisma.generatedFile.create).not.toHaveBeenCalled();
  });

  it('rejects non-http(s) URLs before any render', async () => {
    const out = await new ToolCache('u1').getOrExecute('capture_page_pdf', { url: 'file:///etc/passwd' });
    expect(out).toContain('must be a full http(s) URL');
    expect(mockSessionBrowserAction).not.toHaveBeenCalled();
  });

  it('says the hosted browser is unavailable when BROWSER_SERVICE_ENABLED is off', async () => {
    process.env.BROWSER_SERVICE_ENABLED = '';
    const out = await new ToolCache('u1').getOrExecute('capture_page_pdf', { url: 'https://example.com/' });
    expect(out).toContain('unavailable on this instance');
    expect(out).toContain('browser_task');
    expect(mockSessionBrowserAction).not.toHaveBeenCalled();
    expect(mockPrisma.generatedFile.create).not.toHaveBeenCalled();
  });

  it('kill switch CAPTURE_PAGE_PDF_DISABLED=1 answers a disabled message, no render', async () => {
    process.env.CAPTURE_PAGE_PDF_DISABLED = '1';
    const out = await new ToolCache('u1').getOrExecute('capture_page_pdf', { url: 'https://example.com/' });
    expect(out).toContain('disabled on this box (CAPTURE_PAGE_PDF_DISABLED)');
    expect(mockSessionBrowserAction).not.toHaveBeenCalled();
    expect(mockPrisma.generatedFile.create).not.toHaveBeenCalled();
  });

  it('passes the service failure through without a DB write', async () => {
    mockSessionBrowserAction.mockResolvedValueOnce({
      ok: false, action: 'pdf', error: 'blocked url: private IP', errorCode: 'invalid_request',
    });
    const out = await new ToolCache('u1').getOrExecute('capture_page_pdf', { url: 'https://example.com/' });
    expect(out).toContain('capture_page_pdf failed: blocked url: private IP');
    expect(mockPrisma.generatedFile.create).not.toHaveBeenCalled();
  });

  it('url: renders in the user context, persists the exact PDF bytes, returns the fileId manifest', async () => {
    mockSessionBrowserAction.mockResolvedValueOnce(renderOk());
    mockPrisma.generatedFile.create.mockResolvedValue({ id: 'file-pdf-1' });

    const out = await new ToolCache('u1').getOrExecute('capture_page_pdf', {
      url: 'https://secure.example.com/orders/123',
      filename: 'order-receipt.pdf',
    });

    // Rendered in the USER'S OWN persistent hosted-browser context.
    expect(mockSessionBrowserAction).toHaveBeenCalledWith(
      'user:u1',
      { name: 'pdf', url: 'https://secure.example.com/orders/123' },
      150_000,
    );

    expect(mockPrisma.generatedFile.create).toHaveBeenCalledTimes(1);
    const arg = mockPrisma.generatedFile.create.mock.calls[0][0];
    expect(arg.data).toMatchObject({
      userId: 'u1',
      chatId: null,
      format: 'pdf',
      mimeType: 'application/pdf',
      size: PDF_BYTES.length,
      textContent: 'Order 123 — Receipt',
    });
    // The stored bytes are the render, byte-exact.
    expect(Buffer.from(arg.data.data, 'base64').equals(PDF_BYTES)).toBe(true);
    // The caller's filename is honored (datestamped, .pdf forced).
    expect(arg.data.filename).toMatch(/^order-receipt-\d{4}-\d{2}-\d{2}\.pdf$/);

    expect(out).toContain(`Captured order-receipt-`);
    expect(out).toContain(`(${PDF_BYTES.length} bytes`);
    expect(out).toContain('from https://secure.example.com/orders/123');
    expect(out).toContain('File id: file-pdf-1');
    expect(out).toContain('attachments {fileId}');
    expect(out).toContain('/api/crossmodel/generated-files/file-pdf-1/download');
  });

  it('html: injects the document (no url), defaults the filename, keeps clipped text', async () => {
    mockSessionBrowserAction.mockResolvedValueOnce(renderOk({ url: 'about:blank', content: 'Order 99' }));
    mockPrisma.generatedFile.create.mockResolvedValue({ id: 'file-pdf-2' });

    const out = await new ToolCache('u1', 'chat-7').getOrExecute('capture_page_pdf', {
      html: '<html><body><p>Order 99</p></body></html>',
    });

    expect(mockSessionBrowserAction).toHaveBeenCalledWith('user:u1', { name: 'pdf', html: '<html><body><p>Order 99</p></body></html>' }, 150_000);
    const arg = mockPrisma.generatedFile.create.mock.calls[0][0];
    expect(arg.data).toMatchObject({
      userId: 'u1',
      chatId: 'chat-7', // the RUN's chat always wins (no chatId arg)
      format: 'pdf',
    });
    expect(arg.data.filename).toMatch(/^capture-\d{4}-\d{2}-\d{2}\.pdf$/);
    expect(arg.data.textContent).toBe('Order 99');
    expect(out).toContain('File id: file-pdf-2');
    expect(out).not.toContain('from about:blank'); // no fake "from" line for injected HTML
  });

  it('sanitizes hostile filenames: path separators stripped, .pdf forced', async () => {
    mockSessionBrowserAction.mockResolvedValueOnce(renderOk());
    mockPrisma.generatedFile.create.mockResolvedValue({ id: 'file-pdf-3' });

    await new ToolCache('u1').getOrExecute('capture_page_pdf', {
      url: 'https://example.com/', filename: '../../etc/passwd.txt',
    });

    const arg = mockPrisma.generatedFile.create.mock.calls[0][0];
    expect(arg.data.filename).not.toContain('/');
    expect(arg.data.filename).not.toContain('..');
    expect(arg.data.filename).toMatch(/\.pdf$/);
  });

  it('enforces the per-user quota BEFORE the row is written', async () => {
    mockPrisma.generatedFile.aggregate.mockResolvedValueOnce({
      _count: { _all: 100 }, // the 100-row cap
      _sum: { size: 1024 },
    });
    mockSessionBrowserAction.mockResolvedValueOnce(renderOk());

    const out = await new ToolCache('u1').getOrExecute('capture_page_pdf', { url: 'https://example.com/' });

    expect(out).toContain('Storage quota reached');
    expect(out).toContain('100 generated files');
    expect(mockPrisma.generatedFile.create).not.toHaveBeenCalled();
  });

  it('an empty PDF render is refused, never stored', async () => {
    mockSessionBrowserAction.mockResolvedValueOnce(renderOk({ pdfBase64: Buffer.from('').toString('base64') }));
    const out = await new ToolCache('u1').getOrExecute('capture_page_pdf', { url: 'https://example.com/' });
    expect(out).toContain('no PDF bytes');
    expect(mockPrisma.generatedFile.create).not.toHaveBeenCalled();
  });

  it('review MAJOR-4: classified as a write/replay-unsafe tool so a leak-retry replay cannot duplicate the row', async () => {
    // tool-call-leak: DOCUMENT_WRITE_TOOLS → REPLAY_UNSAFE_TOOLS (whole-
    // orchestration replay would insert a SECOND uncapped GeneratedFile row —
    // the earlier-ref duplicate-row class) and WRITE_ACK_TOOLS (the manifest is a
    // write ack, not a grounding read).
    expect(isWriteAckToolName('capture_page_pdf')).toBe(true);
    expect(firedReplayUnsafeTool([
      { type: 'tool_call', name: 'search_memory', args: {} },
      { type: 'tool_call', name: 'capture_page_pdf', args: { url: 'https://example.com/' } },
    ])).toBe('capture_page_pdf');
    // unbacked-claim: "I saved the page as a PDF" is a BACKED claim via the tool.
    expect(isWriteToolName('capture_page_pdf')).toBe(true);
    // And the non-string html input is rejected up front (review MINOR-6).
    const badType = await new ToolCache('u1').getOrExecute('capture_page_pdf', { html: { evil: 'object' } });
    expect(badType).toContain('`html` must be a string');
    expect(mockSessionBrowserAction).not.toHaveBeenCalled();
  });
});
