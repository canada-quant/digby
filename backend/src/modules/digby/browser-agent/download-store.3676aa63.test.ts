/**
 * Ticket 3676aa63 (item 1) — the `download` browser action's file store:
 * raw bytes fetched with the browser session's cookies → GeneratedFile row
 * (quota-checked, owner-resolved) → download link for the user.
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../tool-executor', () => ({
  __esModule: true,
  generatedFileQuotaError: jest.fn(async () => null),
  createGeneratedFileRow: jest.fn(async () => ({ id: 'gf-dl-1' })),
}));

import { generatedFileQuotaError, createGeneratedFileRow } from '../tool-executor';
import {
  BROWSER_DOWNLOAD_MAX_BYTES,
  browserDownloadFormat,
  browserDownloadPath,
  saveBrowserDownload,
} from './download-store';

const PDF = '%PDF-1.4 chase statement';
const PDF_B64 = Buffer.from(PDF).toString('base64');

describe('ticket 3676aa63 — download-store (browser download → GeneratedFile)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('persists the fetched bytes as a GeneratedFile row and returns its download link', async () => {
    const saved = await saveBrowserDownload({
      userId: 'u1',
      chatId: 'c1',
      filename: 'Chase Statement Nov 2026.pdf',
      mime: 'application/pdf',
      base64: PDF_B64,
    });
    expect(saved).toEqual({
      ok: true,
      fileId: 'gf-dl-1',
      filename: 'Chase Statement Nov 2026.pdf',
      bytes: Buffer.from(PDF).length,
      downloadPath: '/api/digby/generated-files/gf-dl-1/download',
    });
    expect(createGeneratedFileRow).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'u1',
      chatId: 'c1',
      filename: 'Chase Statement Nov 2026.pdf',
      format: 'pdf',
      mimeType: 'application/pdf',
      size: Buffer.from(PDF).length,
      data: PDF_B64,
    }));
  });

  it('derives the format from the filename or mime without being told', () => {
    expect(browserDownloadFormat('statement.pdf', 'application/octet-stream')).toBe('pdf');
    expect(browserDownloadFormat('statement', 'application/pdf')).toBe('pdf');
    expect(browserDownloadFormat('rows.csv', undefined)).toBe('csv');
    expect(browserDownloadFormat('report.xlsx', undefined)).toBe('xlsx');
    expect(browserDownloadFormat('page.html', undefined)).toBe('html');
    expect(browserDownloadFormat('photo.png', 'image/png')).toBe('png');
    expect(browserDownloadFormat('notes.md', undefined)).toBe('md');
    expect(browserDownloadFormat('mystery', undefined)).toBe('bin');
  });

  it('refuses empty or oversized payloads and a quota refusal — never creates a row', async () => {
    expect((await saveBrowserDownload({ userId: 'u1', filename: 'x.pdf', base64: '' })).ok).toBe(false);
    const big = Buffer.alloc(BROWSER_DOWNLOAD_MAX_BYTES + 1).toString('base64');
    expect((await saveBrowserDownload({ userId: 'u1', filename: 'x.bin', base64: big })).ok).toBe(false);
    expect(createGeneratedFileRow).not.toHaveBeenCalled();

    (generatedFileQuotaError as jest.Mock).mockResolvedValueOnce('Storage quota exceeded');
    const refused = await saveBrowserDownload({ userId: 'u1', filename: 'x.pdf', base64: PDF_B64 });
    expect(refused).toEqual({ ok: false, error: 'Storage quota exceeded' });
    expect(createGeneratedFileRow).not.toHaveBeenCalled();
  });

  it('browserDownloadPath is the canonical generated-file download route', () => {
    expect(browserDownloadPath('abc')).toBe('/api/digby/generated-files/abc/download');
  });
});
