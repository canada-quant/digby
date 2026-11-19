/**
 * GET /api/crossmodel/generated-files/:id/preview-text (CHAT-12): the text the
 * Files preview modal shows for a generated document. A deck is read back
 * from its stored bytes with the CHAT-8 extractor (slide by slide, speaker
 * notes attached); docx/xlsx through the upload extractors; everything else is
 * the stored text rendering. Owner only (404 otherwise, never leaked); images
 * and videos 415. Scaffold: generated-files.inline.test.ts (fake req/res,
 * mocked prisma).
 */

const mockFindUnique = jest.fn();
const mockPrisma: any = { generatedFile: { findUnique: (...a: any[]) => mockFindUnique(...a) } };
jest.mock('../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../middleware/auth', () => ({ AuthRequest: {} }));
jest.mock('./chat-files.controller', () => ({
  __esModule: true,
  mimeEssence: (m: string) => m.split(';', 1)[0].trim().toLowerCase(),
}));
// The office extractors (mammoth / exceljs) are the upload path's — stubbed so
// this suite pins the routing, not those libraries.
const mockExtractDocx = jest.fn(async () => 'docx text');
const mockExtractXlsx = jest.fn(async () => '[Sheet: S]\na\t1');
jest.mock('./text-extract', () => ({
  __esModule: true,
  extractDocxText: (...a: any[]) => (mockExtractDocx as any)(...a),
  extractXlsxText: (...a: any[]) => (mockExtractXlsx as any)(...a),
}));

import { previewTextGeneratedFile, GENERATED_PREVIEW_MAX_CHARS } from './generated-files.controller';
import { generateDeck, normalizeDeck } from './deck-generator';

const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const deck = generateDeck(normalizeDeck({
  title: 'Board update',
  slides: [{ title: 'Revenue', bullets: ['Up 42%'], notes: 'Say why.' }],
}), new Map(), new Date('2026-11-19T00:00:00Z'));

const ROW = { id: 'g1', userId: 'u-owner', filename: 'board.pptx', format: 'pptx', mimeType: PPTX_MIME, size: deck.buffer.length, data: deck.buffer.toString('base64'), textContent: 'stale text' };

const mkReq = (over: any = {}): any => ({ params: { id: 'g1' }, user: { id: 'u-owner' }, headers: {}, ...over });
const mkRes = (): any => {
  const res: any = {
    statusCode: 200,
    body: undefined as any,
    status: jest.fn((c: number) => { res.statusCode = c; return res; }),
    json: jest.fn((b: any) => { res.body = b; return res; }),
  };
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  mockFindUnique.mockResolvedValue(ROW);
});

describe('generated-file preview-text', () => {
  it('a deck previews slide by slide from its STORED BYTES (the CHAT-8 extractor), notes attached', async () => {
    const res = mkRes();
    await previewTextGeneratedFile(mkReq(), res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      success: true,
      data: { text: 'Slide 1\nBoard update\n\nSlide 2\nRevenue\nUp 42%\nNotes: Say why.', truncated: false },
    });
  });

  it('a damaged deck falls back to the stored text rendering instead of failing', async () => {
    mockFindUnique.mockResolvedValue({ ...ROW, data: Buffer.from('not a zip').toString('base64') });
    const res = mkRes();
    await previewTextGeneratedFile(mkReq(), res);
    expect(res.body.data.text).toBe('stale text');
  });

  it('docx / xlsx read back through the upload extractors', async () => {
    mockFindUnique.mockResolvedValue({ ...ROW, format: 'docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
    let res = mkRes();
    await previewTextGeneratedFile(mkReq(), res);
    expect(res.body.data.text).toBe('docx text');
    mockFindUnique.mockResolvedValue({ ...ROW, format: 'xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    res = mkRes();
    await previewTextGeneratedFile(mkReq(), res);
    expect(res.body.data.text).toBe('[Sheet: S]\na\t1');
  });

  it('txt / md / csv / json / pdf return the stored text rendering (no PDF parse, no vision call)', async () => {
    for (const [format, mimeType] of [['md', 'text/markdown'], ['pdf', 'application/pdf'], ['json', 'application/json']]) {
      mockFindUnique.mockResolvedValue({ ...ROW, format, mimeType, data: Buffer.from('%PDF-1.4').toString('base64'), textContent: `${format} rendering` });
      const res = mkRes();
      await previewTextGeneratedFile(mkReq(), res);
      expect(res.body.data).toEqual({ text: `${format} rendering`, truncated: false });
    }
    expect(mockExtractDocx).not.toHaveBeenCalled();
  });

  it('caps at 50,000 chars with the truncated flag', async () => {
    mockFindUnique.mockResolvedValue({ ...ROW, format: 'txt', mimeType: 'text/plain', textContent: 'x'.repeat(GENERATED_PREVIEW_MAX_CHARS + 5) });
    const res = mkRes();
    await previewTextGeneratedFile(mkReq(), res);
    expect(res.body.data.text).toHaveLength(GENERATED_PREVIEW_MAX_CHARS);
    expect(res.body.data.truncated).toBe(true);
  });

  it("another user's file and a missing file are the same 404", async () => {
    let res = mkRes();
    await previewTextGeneratedFile(mkReq({ user: { id: 'u-other' } }), res);
    expect(res.statusCode).toBe(404);
    mockFindUnique.mockResolvedValue(null);
    res = mkRes();
    await previewTextGeneratedFile(mkReq(), res);
    expect(res.statusCode).toBe(404);
  });

  it('images and videos 415 — they preview from the inline route', async () => {
    for (const mimeType of ['image/png', 'video/mp4']) {
      mockFindUnique.mockResolvedValue({ ...ROW, mimeType });
      const res = mkRes();
      await previewTextGeneratedFile(mkReq(), res);
      expect(res.statusCode).toBe(415);
    }
  });
});
