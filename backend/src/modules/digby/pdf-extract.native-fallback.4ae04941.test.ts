/**
 * Ticket 4ae04941 — Z.AI glm-5.3-flash native-PDF HTTP 400 fallback to rendered PNG pages.
 *
 * Production observed repeated:
 *   `pdf_ocr seat: glm-5.3-flash (ZAI direct (GLM-5.3 Flash)) failed — HTTP 400 —
 *    Failed to parse the file. Please check its accessibility and format.`
 * when `ocrWithProvider` sent raw PDF bytes via `{ type: 'file', file: { file_data } }`
 * and abandoned the provider without retrying rendered PNG pages (`ocrPagesWithProvider`).
 */

const mockSeatCompletion: jest.Mock = jest.fn();
const mockSeatProviderChain: jest.Mock = jest.fn();
const mockWarnSeatFailure: jest.Mock = jest.fn();
jest.mock('./seat-call', () => ({
  __esModule: true,
  seatCompletion: (...a: any[]) => mockSeatCompletion(...a),
  seatProviderChain: (...a: any[]) => mockSeatProviderChain(...a),
  providerKeyMissing: () => null,
  warnSeatFailure: (...a: any[]) => mockWarnSeatFailure(...a),
  imageUrlPart: (mime: string, b64: string) => ({ type: 'image_url', image_url: { url: `data:${mime};base64,${b64}` } }),
}));

const mockInfo: jest.Mock = jest.fn();
const mockWarn: jest.Mock = jest.fn();
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: (...a: any[]) => mockInfo(...a), warn: (...a: any[]) => mockWarn(...a), error: jest.fn(), debug: jest.fn() },
}));

let mockShotPages: Array<{ pageNumber: number; data: Uint8Array; width: number; height: number }> = [];
jest.mock('pdf-parse', () => ({
  PDFParse: class StubPdfParse {
    async getText() { return { pages: [{ num: 1, text: '' }] }; }
    async getScreenshot() { return { pages: mockShotPages, total: mockShotPages.length }; }
    async destroy() { /* noop */ }
  },
}));

jest.mock('../../config/redis', () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn() } }));
jest.mock('../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('./platform/loop-metrics.service', () => ({ __esModule: true, recordLoopMetric: jest.fn(), recordPlatformLoopMetric: jest.fn() }));

import { isNativePdfParseFailure, ocrPdfWithVision, PDF_OCR_DEFAULT_MODEL } from './pdf-extract';

const ZAI_NATIVE_PROVIDER: any = {
  model: PDF_OCR_DEFAULT_MODEL,
  label: 'ZAI direct (GLM-5.3 Flash)',
  url: 'https://api.z.ai/api/paas/v4/chat/completions',
  apiKey: 'k',
  supportsVision: true,
};

function makeAxios400(msg: string) {
  const err: any = new Error('Request failed with status code 400');
  err.response = { status: 400, data: { error: { message: msg } } };
  return err;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockSeatProviderChain.mockResolvedValue([ZAI_NATIVE_PROVIDER]);
  mockShotPages = [
    { pageNumber: 1, data: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]), width: 1400, height: 1800 },
  ];
});

describe('isNativePdfParseFailure (ticket 4ae04941)', () => {
  it('recognizes Axios HTTP 400 file-parse rejection from response.data.error.message', () => {
    expect(isNativePdfParseFailure(makeAxios400('Failed to parse the file. Please check its accessibility and format.'))).toBe(true);
  });

  it('does NOT misclassify auth/quota/billing HTTP 400 errors as PDF parse rejections', () => {
    expect(isNativePdfParseFailure(makeAxios400('Invalid API key or unauthorized'))).toBe(false);
    expect(isNativePdfParseFailure(makeAxios400('Your account quota has been exceeded'))).toBe(false);
  });

  it('does NOT misclassify HTTP 502/503/timeout errors as PDF parse rejections', () => {
    const err502: any = new Error('Request failed with status code 502');
    err502.response = { status: 502, data: { error: { message: 'Inference backend error' } } };
    expect(isNativePdfParseFailure(err502)).toBe(false);
  });
});

describe('ocrPdfWithVision — native PDF HTTP 400 recovers via rendered PNG pages', () => {
  it('retries rendered PNG pages on the SAME provider with zero warnSeatFailure when Z.AI rejects the raw PDF', async () => {
    mockSeatCompletion
      .mockRejectedValueOnce(makeAxios400('Failed to parse the file. Please check its accessibility and format.'))
      .mockResolvedValueOnce({ text: 'INVOICE #1042 — TOTAL $420.00 — RECOVERED VIA PNG PAGE', reasoning: '', toolCalls: [], finishReason: 'stop', hadReasoning: false });

    const out = await ocrPdfWithVision(Buffer.from('%PDF-1.4 fake'), 'scan.pdf');

    expect(out).toBe('INVOICE #1042 — TOTAL $420.00 — RECOVERED VIA PNG PAGE');
    expect(mockSeatCompletion).toHaveBeenCalledTimes(2);
    // Second call sent an image_url part, not a raw PDF file part
    const secondCallContent = mockSeatCompletion.mock.calls[1][1][0].content;
    expect(secondCallContent.some((p: any) => p.type === 'image_url')).toBe(true);
    expect(mockWarnSeatFailure).not.toHaveBeenCalled();
    expect(mockInfo.mock.calls.some((c) => String(c[0]).includes('recovered via 1 rendered page(s)'))).toBe(true);
  });

  it('does NOT retry PNG pages on HTTP 502 upstream errors and keeps warnSeatFailure', async () => {
    const err502: any = new Error('Request failed with status code 502');
    err502.response = { status: 502, data: { error: { message: 'Bad Gateway' } } };
    mockSeatCompletion.mockRejectedValueOnce(err502);

    const out = await ocrPdfWithVision(Buffer.from('%PDF-1.4 fake'), 'scan.pdf');

    expect(out).toBeNull();
    expect(mockSeatCompletion).toHaveBeenCalledTimes(1);
    expect(mockWarnSeatFailure).toHaveBeenCalledTimes(1);
  });

  it('emits warnSeatFailure if rendered PNG page fallback also fails', async () => {
    mockSeatCompletion
      .mockRejectedValueOnce(makeAxios400('Failed to parse the file.'))
      .mockRejectedValueOnce(new Error('timeout of 90000ms exceeded'));

    const out = await ocrPdfWithVision(Buffer.from('%PDF-1.4 fake'), 'scan.pdf');

    expect(out).toBeNull();
    expect(mockSeatCompletion).toHaveBeenCalledTimes(2);
    expect(mockWarnSeatFailure).toHaveBeenCalledTimes(1);
  });
});
