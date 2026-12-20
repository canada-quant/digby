/**
 * Attachments on Gmail write tools (ticket 0b5808cf): the backend resolver that
 * turns agent-facing attachment specs ({messageId, filename} mailbox fetch /
 * {fileId} generated file / {chatFileId} chat upload / inline base64) into the
 * normalized {filename, mimeType, base64} the MCP write tool consumes — and the
 * refusal contract: ONE unresolvable item and NO email is sent or drafted.
 */
export {};
process.env.GOOGLE_MCP_API_KEY = 'test-key';
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const mockGetAllValidTokens = jest.fn();
const mockHasGoogleConnected = jest.fn();
jest.mock('./token-manager', () => ({ __esModule: true, getAllValidTokens: (...a: any[]) => mockGetAllValidTokens(...a), hasGoogleConnected: (...a: any[]) => mockHasGoogleConnected(...a) }));
const mockPost = jest.fn();
jest.mock('axios', () => ({ __esModule: true, default: { post: (...a: any[]) => mockPost(...a) } }));
jest.mock('../pdf-extract', () => ({ __esModule: true, extractPdfText: jest.fn() }));
jest.mock('mammoth', () => ({ __esModule: true, extractRawText: jest.fn() }));
jest.mock('../../digby/coding/view-image', () => ({ __esModule: true, detectImageMime: jest.fn() }));
const mockScopeRow = jest.fn();
const mockGeneratedFileFindFirst = jest.fn();
const mockChatFileFindFirst = jest.fn();
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    googleOAuthToken: { findFirst: (...a: any[]) => mockScopeRow(...a) },
    generatedFile:    { findFirst: (...a: any[]) => mockGeneratedFileFindFirst(...a) },
    chatFile:         { findFirst: (...a: any[]) => mockChatFileFindFirst(...a) },
  },
}));

const gm = require('./google-mcp') as typeof import('./google-mcp');
const G = 'https://www.googleapis.com/auth/';
const ALL = [
  `${G}gmail.readonly`, `${G}gmail.send`, `${G}calendar.events`, `${G}drive.readonly`,
  `${G}documents.readonly`, `${G}spreadsheets.readonly`, `${G}documents`, `${G}spreadsheets`,
  `${G}presentations`, `${G}drive.file`, `${G}gmail.compose`, `${G}gmail.modify`,
  `${G}gmail.insert`, `${G}gmail.messages.delete`, `${G}gmail.settings.basic`, `${G}gmail.settings.sharing`,
];

function sse(text: string) {
  return async (_url: string, body: any) => {
    const payload = { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text }] } };
    const handlers: Record<string, (...a: any[]) => void> = {};
    const stream = { on(ev: string, cb: any) { handlers[ev] = cb; if (ev === 'data') setImmediate(() => { handlers['data']?.(Buffer.from(`data: ${JSON.stringify(payload)}\n`)); handlers['end']?.(); }); return stream; }, destroy() {} };
    return { data: stream };
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockHasGoogleConnected.mockResolvedValue(true);
  mockGetAllValidTokens.mockResolvedValue([{ token: 't1', label: 'Personal', email: 'p@x.com' }]);
  mockScopeRow.mockResolvedValue({ scopes: ALL });
});

describe('runGoogleWriteTool attachments', () => {
  it('resolves the mailbox form via gmail_get_attachment on the SAME account, then writes with normalized base64', async () => {
    const pdfBytes = Buffer.from('%PDF-1.4 fake invoice');
    const envelope = JSON.stringify({ filename: 'invoice.pdf', mimeType: 'application/pdf', size: pdfBytes.length, encoding: 'base64', base64: pdfBytes.toString('base64'), messageId: 'm1', attachmentId: 'att1' });
    mockPost.mockImplementationOnce(sse(envelope)).mockImplementationOnce(sse('Draft created — draftId r-77'));

    const r = await gm.runGoogleWriteTool('u', 'gmail_create_draft', {
      to: 'accountant@firm.example', subject: 'Package', body: 'Attached is the package.',
      attachments: [{ messageId: 'm1', filename: 'invoice.pdf' }],
    });

    expect(r.ok).toBe(true);
    if (r.ok) expect(r.text).toContain('r-77');

    // First MCP call: the attachment fetch, on the write account's token.
    const fetchCall = mockPost.mock.calls[0];
    expect(fetchCall[1].params.name).toBe('gmail_get_attachment');
    expect(fetchCall[1].params.arguments).toEqual({ messageId: 'm1', filename: 'invoice.pdf' });
    expect(fetchCall[2].headers['X-Google-Token']).toBe('t1');
    // Second MCP call: the write, with the RESOLVED normalized attachment.
    const writeCall = mockPost.mock.calls[1];
    expect(writeCall[1].params.name).toBe('gmail_create_draft');
    expect(writeCall[1].params.arguments.attachments).toEqual([
      { filename: 'invoice.pdf', mimeType: 'application/pdf', base64: pdfBytes.toString('base64') },
    ]);
    expect(writeCall[2].headers['X-Google-Token']).toBe('t1');
  });

  it('resolves { fileId } from prisma.generatedFile (owner-scoped) without any fetch MCP call', async () => {
    const docB64 = Buffer.from('xlsx bytes').toString('base64');
    mockGeneratedFileFindFirst.mockResolvedValueOnce({ filename: 'q3-report.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', data: docB64 });
    mockPost.mockImplementationOnce(sse('Draft created — draftId r-78'));

    const r = await gm.runGoogleWriteTool('u', 'gmail_create_draft', {
      to: 'a@b.c', subject: 's', body: 'b',
      attachments: [{ fileId: 'gen-1' }],
    });

    expect(r.ok).toBe(true);
    expect(mockGeneratedFileFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'gen-1', userId: 'u' } }));
    // Exactly ONE MCP call — the write itself; the file bytes came from Postgres.
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost.mock.calls[0][1].params.arguments.attachments).toEqual([
      { filename: 'q3-report.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', base64: docB64 },
    ]);
  });

  it('falls back to chatFile when a fileId misses generatedFile (the add_knowledge_file nicety)', async () => {
    mockGeneratedFileFindFirst.mockResolvedValueOnce(null);
    const receipt = Buffer.from('receipt bytes');
    mockChatFileFindFirst.mockResolvedValueOnce({ filename: 'receipt.pdf', mimeType: 'application/pdf', data: receipt });
    mockPost.mockImplementationOnce(sse('Draft created — draftId r-79'));

    const r = await gm.runGoogleWriteTool('u', 'gmail_create_draft', { to: 'a@b.c', subject: 's', body: 'b', attachments: [{ fileId: 'chat-1' }] });

    expect(r.ok).toBe(true);
    expect(mockPost.mock.calls[0][1].params.arguments.attachments).toEqual([
      { filename: 'receipt.pdf', mimeType: 'application/pdf', base64: receipt.toString('base64') },
    ]);
  });

  it('resolves { chatFileId } from prisma.chatFile (bytea → base64)', async () => {
    const bytes = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
    mockChatFileFindFirst.mockResolvedValueOnce({ filename: 'upload.bin', mimeType: 'application/octet-stream', data: bytes });
    mockPost.mockImplementationOnce(sse('Draft created — draftId r-80'));

    const r = await gm.runGoogleWriteTool('u', 'gmail_create_draft', { to: 'a@b.c', subject: 's', body: 'b', attachments: [{ chatFileId: 'cf-1' }] });

    expect(r.ok).toBe(true);
    expect(mockChatFileFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'cf-1', userId: 'u' } }));
    expect(mockPost.mock.calls[0][1].params.arguments.attachments).toEqual([
      { filename: 'upload.bin', mimeType: 'application/octet-stream', base64: bytes.toString('base64') },
    ]);
  });

  it('passes an inline { filename, base64 } item through and defaults its mimeType', async () => {
    mockPost.mockImplementationOnce(sse('Draft created — draftId r-81'));
    const r = await gm.runGoogleWriteTool('u', 'gmail_create_draft', {
      to: 'a@b.c', subject: 's', body: 'b',
      attachments: [{ filename: 'notes.txt', base64: Buffer.from('hello').toString('base64'), mimeType: 'text/plain' }],
    });
    expect(r.ok).toBe(true);
    expect(mockPost.mock.calls[0][1].params.arguments.attachments).toEqual([
      { filename: 'notes.txt', mimeType: 'text/plain', base64: Buffer.from('hello').toString('base64') },
    ]);
  });

  it('ONE unresolvable item refuses the whole write — no MCP write call, reason attachment_failed', async () => {
    // First item's mailbox fetch answers "not found" (a real gmail_get_attachment text answer).
    mockPost.mockImplementationOnce(sse('Could not find that attachment in message m9. Available: other.pdf (attachmentId: att-x)'));

    const r = await gm.runGoogleWriteTool('u', 'gmail_create_draft', {
      to: 'a@b.c', subject: 's', body: 'Attached is…',
      attachments: [{ messageId: 'm9', filename: 'missing.pdf' }],
    });

    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe('attachment_failed');
      expect(r.text).toContain('nothing was sent or drafted');
      expect(r.text).toContain('did not return raw bytes');
    }
    // The fetch happened; the WRITE never did.
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost.mock.calls[0][1].params.name).toBe('gmail_get_attachment');
  });

  it('a text-like (non-envelope) mailbox attachment refuses instead of attaching garbage', async () => {
    mockPost.mockImplementationOnce(sse('Filename: notes.txt\nMimeType: text/plain\n\n── Content ──\nsome text'));
    const r = await gm.runGoogleWriteTool('u', 'gmail_create_draft', {
      to: 'a@b.c', subject: 's', body: 'b', attachments: [{ messageId: 'm1', filename: 'notes.txt' }],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) { expect(r.reason).toBe('attachment_failed'); expect(r.text).toContain('did not return raw bytes'); }
    expect(mockPost).toHaveBeenCalledTimes(1); // the fetch only — no write
  });

  it('gmail_manage_draft action=send with attachments refuses with update-first guidance', async () => {
    const r = await gm.runGoogleWriteTool('u', 'gmail_manage_draft', {
      action: 'send', draftId: 'r-1', attachments: [{ fileId: 'x' }],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) { expect(r.reason).toBe('attachment_failed'); expect(r.text).toContain('action=update'); }
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('refuses attachments on a write tool that does not accept them (no silent strip)', async () => {
    const r = await gm.runGoogleWriteTool('u', 'gmail_modify_labels', {
      action: 'create_label', name: 'X', attachments: [{ fileId: 'f1' }],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe('attachment_failed');
      expect(r.text).toContain('gmail_modify_labels does not accept attachments');
    }
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('extends the write-call MCP timeout when attachments are present (large uploads outlast 25s)', async () => {
    const pdfBytes = Buffer.from('%PDF-1.4 x');
    const envelope = JSON.stringify({ filename: 'a.pdf', mimeType: 'application/pdf', size: pdfBytes.length, encoding: 'base64', base64: pdfBytes.toString('base64') });
    mockPost.mockImplementationOnce(sse(envelope)).mockImplementationOnce(sse('Draft created — draftId r-83'));

    const r = await gm.runGoogleWriteTool('u', 'gmail_create_draft', {
      to: 'a@b.c', subject: 's', body: 'b', attachments: [{ messageId: 'm1', filename: 'a.pdf' }],
    });
    expect(r.ok).toBe(true);
    expect(mockPost.mock.calls[0][2].timeout).toBe(25000); // the attachment fetch keeps the default
    expect(mockPost.mock.calls[1][2].timeout).toBe(120000); // the payload-bearing write is extended
  });

  it('keeps the default MCP timeout on writes without attachments', async () => {
    mockPost.mockImplementationOnce(sse('Draft created — draftId r-84'));
    const r = await gm.runGoogleWriteTool('u', 'gmail_create_draft', { to: 'a@b.c', subject: 's', body: 'b' });
    expect(r.ok).toBe(true);
    expect(mockPost.mock.calls[0][2].timeout).toBe(25000);
  });

  it('resolves [] as no attachments (same as omitting the parameter)', async () => {
    const direct = await gm.resolveGmailWriteAttachments('u', { token: 't1', label: 'Personal' }, []);
    expect(direct.ok).toBe(true);
    if (direct.ok) expect(direct.attachments).toEqual([]);
  });

  it('says "exists but has no stored content" when a generatedFile row has empty data', async () => {
    mockGeneratedFileFindFirst.mockResolvedValueOnce({ filename: 'empty.pdf', mimeType: 'application/pdf', data: '' });
    const r = await gm.runGoogleWriteTool('u', 'gmail_create_draft', {
      to: 'a@b.c', subject: 's', body: 'b', attachments: [{ fileId: 'gen-empty' }],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) { expect(r.reason).toBe('attachment_failed'); expect(r.text).toContain('exists but has no stored content'); }
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('rejects ambiguous source forms and over-cap counts', async () => {
    const both = await gm.runGoogleWriteTool('u', 'gmail_create_draft', {
      to: 'a@b.c', subject: 's', body: 'b', attachments: [{ messageId: 'm1', fileId: 'f1', filename: 'x' }],
    });
    expect(both.ok).toBe(false);
    if (!both.ok) expect(both.text).toContain('exactly ONE source form');

    const tooMany = await gm.runGoogleWriteTool('u', 'gmail_create_draft', {
      to: 'a@b.c', subject: 's', body: 'b',
      attachments: Array.from({ length: 11 }, (_, i) => ({ fileId: `f${i}` })),
    });
    expect(tooMany.ok).toBe(false);
    if (!tooMany.ok) expect(tooMany.text).toContain('Too many attachments');
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('without attachments the params pass through untouched', async () => {
    mockPost.mockImplementationOnce(sse('Draft created — draftId r-82'));
    const r = await gm.runGoogleWriteTool('u', 'gmail_create_draft', { to: 'a@b.c', subject: 's', body: 'b' });
    expect(r.ok).toBe(true);
    expect(mockPost.mock.calls[0][1].params.arguments).toEqual({ to: 'a@b.c', subject: 's', body: 'b' });
  });
});
