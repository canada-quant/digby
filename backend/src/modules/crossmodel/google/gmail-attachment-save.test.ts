/**
 * gmail_get_attachment saveTo:'file' (ticket 9fa35328): the backend persistence
 * that materializes a fetched attachment's ORIGINAL bytes as an owner-scoped
 * generatedFile row — the mailbox → fileId half of the loop the send-side
 * attachments resolver (ticket 0b5808cf / earlier change) consumes. Pins:
 *   - the insert routes through tool-executor's SEAM (review finding M1/B1):
 *     generatedFileQuotaError BEFORE the insert, createGeneratedFileRow (the
 *     e4d345a9 owner containment) for the insert itself — never a raw Prisma
 *     create, never a quota bypass;
 *   - the GMAIL_ATTACHMENT_SAVE_DISABLED kill switch (review finding M3 — the
 *     #541 doctrine: a DB-write path inside a Gmail READ tool must be
 *     instantly revertible from box env);
 *   - honest refusals for non-envelope (text-like / oversize / failed) and
 *     corrupted-base64 answers (a row must never store garbage bytes).
 */
export {};
process.env.GOOGLE_MCP_API_KEY = 'test-key';
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const mockGetAllValidTokens = jest.fn();
const mockHasGoogleConnected = jest.fn();
jest.mock('./token-manager', () => ({ __esModule: true, getAllValidTokens: (...a: any[]) => mockGetAllValidTokens(...a), hasGoogleConnected: (...a: any[]) => mockHasGoogleConnected(...a) }));
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn() } }));
jest.mock('../pdf-extract', () => ({ __esModule: true, extractPdfText: jest.fn() }));
jest.mock('mammoth', () => ({ __esModule: true, extractRawText: jest.fn() }));
jest.mock('../../digby/coding/view-image', () => ({ __esModule: true, detectImageMime: jest.fn() }));
// The generated-file SEAM (tool-executor): quota guard + owner-contained
// insert. Mocked here so this suite pins the WIRING (args + ordering); the
// guards' own behavior is pinned in tool-executor's suites.
const mockQuotaError = jest.fn();
const mockCreateGeneratedFileRow = jest.fn();
jest.mock('../tool-executor', () => ({
  __esModule: true,
  generatedFileQuotaError: (...a: any[]) => mockQuotaError(...a),
  createGeneratedFileRow: (...a: any[]) => mockCreateGeneratedFileRow(...a),
}));

const gm = require('./google-mcp') as typeof import('./google-mcp');

/** The exact envelope shape the gmail-mcp server emits for a binary attachment. */
function envelope(filename: string, mimeType: string, bytes: Buffer, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    filename, mimeType, size: bytes.length, encoding: 'base64',
    base64: bytes.toString('base64'), messageId: '1a0b126afa872422', attachmentId: 'att1',
    ...extra,
  });
}

const PDF = Buffer.from('%PDF-1.4 fake invoice — the Devanow FYE specimen shape');

beforeEach(() => {
  jest.clearAllMocks();
  mockHasGoogleConnected.mockResolvedValue(true);
  delete process.env.GMAIL_ATTACHMENT_SAVE_DISABLED;
  mockQuotaError.mockResolvedValue(null);
});

describe('saveGmailAttachmentAsGeneratedFile (ticket 9fa35328)', () => {
  it('saves an envelope through the tool-executor seam — quota checked first, insert shape exact — and returns the fileId manifest', async () => {
    mockCreateGeneratedFileRow.mockResolvedValueOnce({ id: 'gen-file-1' });

    const r = await gm.saveGmailAttachmentAsGeneratedFile('u1', envelope('Invoice-J4SDU3Q2-0001.pdf', 'application/pdf', PDF), { chatId: 'chat-2bf8393c' });

    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.file.id).toBe('gen-file-1');
      expect(r.file.filename).toBe('Invoice-J4SDU3Q2-0001.pdf');
      expect(r.file.mimeType).toBe('application/pdf');
      expect(r.file.bytes).toBe(PDF.length);
    }
    expect(mockQuotaError).toHaveBeenCalledTimes(1);
    expect(mockQuotaError).toHaveBeenCalledWith('u1', PDF.length, { newRow: true, surface: 'document' });
    // The row earlier change's write-side resolver reads back — exactly its findFirst contract.
    expect(mockCreateGeneratedFileRow).toHaveBeenCalledWith({
      userId: 'u1',
      chatId: 'chat-2bf8393c',
      filename: 'Invoice-J4SDU3Q2-0001.pdf',
      format: 'pdf',
      mimeType: 'application/pdf',
      size: PDF.length,
      data: PDF.toString('base64'),
    }, 'document');
  });

  it('chatId is null when no chat context is available; format falls back to "bin" for extensionless filenames', async () => {
    mockCreateGeneratedFileRow.mockResolvedValueOnce({ id: 'gen-file-2' });
    const r = await gm.saveGmailAttachmentAsGeneratedFile('u1', envelope('attachment', 'application/octet-stream', Buffer.from([0x50, 0x4b, 0x03, 0x04])));
    expect(r.ok).toBe(true);
    expect(mockCreateGeneratedFileRow).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'u1', chatId: null, format: 'bin', filename: 'attachment',
    }), 'document');
  });

  it('quota refusal (review M1/B1): the model-facing quota message is returned verbatim and NO row is inserted', async () => {
    mockQuotaError.mockResolvedValueOnce('Storage quota: this user has 100 generated files (the cap). delete_document …');
    const r = await gm.saveGmailAttachmentAsGeneratedFile('u1', envelope('x.pdf', 'application/pdf', PDF));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('Storage quota');
    expect(mockCreateGeneratedFileRow).not.toHaveBeenCalled();
  });

  it('kill switch (review M3, GMAIL_ATTACHMENT_SAVE_DISABLED): refuses before any quota or insert work', async () => {
    process.env.GMAIL_ATTACHMENT_SAVE_DISABLED = '1';
    const r = await gm.saveGmailAttachmentAsGeneratedFile('u1', envelope('x.pdf', 'application/pdf', PDF));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('disabled on this box');
    expect(mockQuotaError).not.toHaveBeenCalled();
    expect(mockCreateGeneratedFileRow).not.toHaveBeenCalled();
  });

  it('a non-envelope answer (text-like inline text) refuses — nothing is stored', async () => {
    const r = await gm.saveGmailAttachmentAsGeneratedFile('u1', 'Filename: notes.txt\nMimeType: text/plain\n\n── Content ──\nhello');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('re-call without saveTo');
    expect(mockCreateGeneratedFileRow).not.toHaveBeenCalled();
  });

  it('a corrupted-envelope answer (invalid base64) refuses rather than storing garbage bytes', async () => {
    const r = await gm.saveGmailAttachmentAsGeneratedFile('u1',
      JSON.stringify({ filename: 'x.pdf', mimeType: 'application/pdf', encoding: 'base64', base64: 'not!valid!base64!!' }));
    expect(r.ok).toBe(false);
    expect(mockCreateGeneratedFileRow).not.toHaveBeenCalled();
  });

  it('owner-unresolved (e4d345a9, thrown by createGeneratedFileRow): the honest sentence surfaces verbatim — never raw Prisma text', async () => {
    mockCreateGeneratedFileRow.mockRejectedValueOnce(Object.assign(
      new Error('File storage is unavailable for this session: its account could not be resolved, so nothing can be saved.'),
      { code: 'owner_unresolved' },
    ));
    const r = await gm.saveGmailAttachmentAsGeneratedFile('u1', envelope('x.pdf', 'application/pdf', PDF));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('File storage is unavailable');
    expect(mockQuotaError).toHaveBeenCalledTimes(1);
  });

  it('an unexpected insert failure surfaces its reason (never throws)', async () => {
    mockCreateGeneratedFileRow.mockRejectedValueOnce(new Error('db is on fire'));
    const r = await gm.saveGmailAttachmentAsGeneratedFile('u1', envelope('x.pdf', 'application/pdf', PDF));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('db is on fire');
  });

  it('preserves the envelope\'s whitespace-free contract: wrapped base64 still stores decoded-equal bytes', async () => {
    mockCreateGeneratedFileRow.mockResolvedValueOnce({ id: 'gen-file-3' });
    const wrapped = JSON.stringify({ filename: 'r.pdf', mimeType: 'application/pdf', encoding: 'base64', base64: PDF.toString('base64').replace(/(.{10})/g, '$1\n') });
    const r = await gm.saveGmailAttachmentAsGeneratedFile('u1', wrapped);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.file.bytes).toBe(PDF.length);
    expect(mockCreateGeneratedFileRow).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'u1', data: PDF.toString('base64'),
    }), 'document');
  });
});
