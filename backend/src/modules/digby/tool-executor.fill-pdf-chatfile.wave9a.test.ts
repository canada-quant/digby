/**
 * Wave 9A P1 #7: fill_pdf_form falls back to durable ChatFile
 * (`where: { chatId, uploadId }`) when the transient Redis upload blob expired
 * or was evicted (e.g. long queue dwell before Turn 2 runs).
 */

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockPrisma: any = {
  generatedFile: {
    findFirst: jest.fn(),
    aggregate: jest.fn(async () => ({ _sum: { size: 0 }, _count: { id: 0 } })),
    count: jest.fn(async () => 0),
    create: jest.fn(async ({ data }: any) => ({ id: 'gf-filled-1', ...data })),
  },
  chatFile: {
    findFirst: jest.fn(),
  },
  user: {
    findUnique: jest.fn(async () => ({ role: 'USER' })),
  },
};

const mockLoadAttachment = jest.fn(async () => null);
const mockFillPdfForm = jest.fn(async (buf: Buffer, _fields: Record<string, string>) => ({
  buffer: Buffer.concat([buf, Buffer.from('-filled')]),
  missing: [] as string[],
}));

jest.mock('../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('./upload.controller', () => ({
  __esModule: true,
  loadAttachment: (...a: any[]) => (mockLoadAttachment as any)(...a),
}));
jest.mock('./document-generator', () => ({
  __esModule: true,
  generateDocument: jest.fn(),
  fillPdfForm: (...a: any[]) => (mockFillPdfForm as any)(...a),
  listPdfFormFields: jest.fn(async () => []),
}));
jest.mock('./platform/platform.service', () => ({ __esModule: true, getProjectAccess: jest.fn() }));
jest.mock('./digby.service', () => ({ __esModule: true, default: { getChatAccess: jest.fn() } }));
jest.mock('./mcp-search', () => ({ __esModule: true, callMcpTool: jest.fn(async () => null), webToolsDegraded: jest.fn(() => false) }));
jest.mock('./coding/web-pipe', () => ({ __esModule: true, runWebPipe: jest.fn() }));
jest.mock('./coding/youtube-pipe', () => ({ __esModule: true, runYoutubePipe: jest.fn() }));
jest.mock('./memory/context-store', () => ({ __esModule: true, storeGet: jest.fn(async () => null), storeSet: jest.fn(async () => undefined) }));

import { ToolCache } from './tool-executor';

describe('Wave 9A P1 #7 — fill_pdf_form ChatFile durable fallback', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockLoadAttachment.mockResolvedValue(null);
    mockPrisma.chatFile.findFirst.mockResolvedValue(null);
    mockPrisma.generatedFile.aggregate.mockResolvedValue({ _sum: { size: 0 }, _count: { id: 0 } });
    mockPrisma.generatedFile.count.mockResolvedValue(0);
    mockPrisma.generatedFile.create.mockImplementation(async ({ data }: any) => ({ id: 'gf-filled-1', ...data }));
  });

  it('recovers PDF bytes from ChatFile (chatId + uploadId) when Redis loadAttachment returns null', async () => {
    const pdfBytes = Buffer.from('%PDF-1.7 mock form template');
    mockPrisma.chatFile.findFirst.mockResolvedValueOnce({
      filename: 'intake-form.pdf',
      mimeType: 'application/pdf',
      data: pdfBytes,
    });

    const cache = new ToolCache('u1', 'chat-pdf-1');
    const out = await cache.getOrExecute('fill_pdf_form', {
      uploadId: 'up-pdf-1',
      fields: { full_name: 'Ada Lovelace' },
    });

    expect(mockLoadAttachment).toHaveBeenCalledWith('up-pdf-1');
    expect(mockPrisma.chatFile.findFirst).toHaveBeenCalledWith({
      where: { chatId: 'chat-pdf-1', uploadId: 'up-pdf-1' },
      select: { filename: true, mimeType: true, data: true },
    });
    expect(mockFillPdfForm).toHaveBeenCalledWith(pdfBytes, { full_name: 'Ada Lovelace' });
    expect(out).toContain('intake-form-filled.pdf');
    expect(out).toContain('gf-filled-1');
  });

  it('refuses a non-PDF ChatFile row cleanly and returns expired error when neither Redis nor ChatFile holds the upload', async () => {
    mockPrisma.chatFile.findFirst.mockResolvedValueOnce({
      filename: 'notes.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      data: Buffer.from('PK'),
    });
    const cache = new ToolCache('u1', 'chat-pdf-2');
    const wrongType = await cache.getOrExecute('fill_pdf_form', {
      uploadId: 'up-docx',
      fields: { a: 'b' },
    });
    expect(wrongType).toContain('is not a PDF');
    expect(mockFillPdfForm).not.toHaveBeenCalled();

    const missing = await cache.getOrExecute('fill_pdf_form', {
      uploadId: 'up-missing',
      fields: { a: 'b' },
    });
    expect(missing).toContain('expired or was not found');
  });
});
