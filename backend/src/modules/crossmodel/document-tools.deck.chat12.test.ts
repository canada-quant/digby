/**
 * CHAT-12 — the deck path through the document tools: create_document /
 * update_document with format pptx → the REAL deck generator → a GeneratedFile
 * row (prisma mocked at the boundary, document-tools.test.ts conventions).
 * Images embed only from the user's own stored files: a generated image they
 * own, a durable chat upload they can read, or a live staging upload they own
 * — never a URL, never someone else's file.
 */

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockPrisma: any = {
  generatedFile: { create: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), update: jest.fn(), aggregate: jest.fn() },
  projectDocument: { findFirst: jest.fn(), findMany: jest.fn() },
  projectChunk: { findMany: jest.fn() },
  chatFile: { findMany: jest.fn(), findUnique: jest.fn(async () => null) },
  crossModelChat: { findFirst: jest.fn(async () => null) },
};
jest.mock('../../config/database', () => ({ __esModule: true, default: mockPrisma }));

const mockLoadAttachment: jest.Mock = jest.fn(async () => null);
jest.mock('./upload.controller', () => ({ __esModule: true, loadAttachment: (...a: any[]) => mockLoadAttachment(...a) }));
// Durable chat uploads authorize through the chat-files byte routes' rule (read access to the chat).
const mockGetChatAccess: jest.Mock = jest.fn(async () => ({ access: 'owner', exists: true }));
jest.mock('./crossmodel.service', () => ({ __esModule: true, default: { getChatAccess: (...a: any[]) => mockGetChatAccess(...a) } }));
jest.mock('./mcp-search', () => ({ __esModule: true, callMcpTool: jest.fn(async () => null), webToolsDegraded: jest.fn(() => false) }));
jest.mock('../digby/coding/web-pipe', () => ({ __esModule: true, runWebPipe: jest.fn() }));
jest.mock('../digby/coding/youtube-pipe', () => ({ __esModule: true, runYoutubePipe: jest.fn() }));

import { deflateSync, inflateRawSync } from 'zlib';
import { ToolCache, TOOL_DEFINITIONS } from './tool-executor';
import { extractPptxTextFromBuffer, readZipEntries } from './pptx-extract';

function crc(buf: Buffer): number {
  let c = ~0;
  for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
  return ~c >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
  return Buffer.concat([len, td, c]);
}
function png(w: number, h: number): Buffer {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h, 0x40);
  for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
/** Part name → bytes of a stored pptx. */
function parts(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  for (const e of readZipEntries(buf)) {
    const start = e.localOffset + 30 + buf.readUInt16LE(e.localOffset + 26) + buf.readUInt16LE(e.localOffset + 28);
    const raw = buf.subarray(start, start + e.compressedSize);
    out.set(e.name, e.method === 8 ? inflateRawSync(raw) : Buffer.from(raw));
  }
  return out;
}

const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const IMG = png(640, 360);
const GEN_IMAGE = { id: 'gen-img', userId: 'u1', filename: 'image-fox.png', format: 'png', mimeType: 'image/png', size: IMG.length, data: IMG.toString('base64') };
const SLIDES = [
  { layout: 'bullets', title: 'Why now', bullets: ['Costs fell 40%', 'Demand doubled'], notes: 'Keep it to a minute.' },
  { layout: 'image', title: 'The product', image: 'gen-img', caption: 'Home screen' },
];

const created = () => mockPrisma.generatedFile.create.mock.calls[0][0].data;

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.generatedFile.aggregate.mockResolvedValue({ _count: { _all: 1 }, _sum: { size: 1024 } });
  mockPrisma.generatedFile.create.mockResolvedValue({ id: 'deck-1' });
  // Only the owner's own generated image resolves (the where clause carries userId).
  mockPrisma.generatedFile.findFirst.mockImplementation(async ({ where }: any) => (where.id === GEN_IMAGE.id && where.userId === GEN_IMAGE.userId ? GEN_IMAGE : null));
  mockPrisma.chatFile.findUnique.mockResolvedValue(null);
  mockLoadAttachment.mockResolvedValue(null);
  mockGetChatAccess.mockResolvedValue({ access: 'owner', exists: true });
});

describe('create_document pptx → GeneratedFile row', () => {
  it('persists a real deck (format, mime, size, bytes, slide-by-slide text) and reports slides + notes', async () => {
    const out = await new ToolCache('u1', 'chat-1').getOrExecute('create_document', {
      filename: 'pitch.pptx', title: 'Pitch', subtitle: 'Seed round', theme: 'ocean', slides: SLIDES,
    });
    expect(mockPrisma.generatedFile.create).toHaveBeenCalledTimes(1);
    const row = created();
    expect(row).toMatchObject({ userId: 'u1', chatId: 'chat-1', filename: 'pitch.pptx', format: 'pptx', mimeType: PPTX_MIME });
    const bytes = Buffer.from(row.data, 'base64');
    expect(row.size).toBe(bytes.length);
    expect(row.textContent).toBe(extractPptxTextFromBuffer(bytes));
    expect(row.textContent).toBe([
      'Slide 1\nPitch\nSeed round',
      'Slide 2\nWhy now\nCosts fell 40%\nDemand doubled\nNotes: Keep it to a minute.',
      'Slide 3\nThe product\nHome screen',
    ].join('\n\n'));
    expect(out).toContain(`Created pitch.pptx (pptx, 3 slides, 1 with speaker notes, ${bytes.length} bytes)`);
    expect(out).toContain('File id: deck-1');
    expect(out).toContain('slide by slide');
    expect(out).toContain('Download link (render as-is): /api/crossmodel/generated-files/deck-1/download');
  });

  it('embeds a generated image the user owns — byte for byte', async () => {
    await new ToolCache('u1').getOrExecute('create_document', { filename: 'pitch.pptx', slides: SLIDES });
    expect(mockPrisma.generatedFile.findFirst).toHaveBeenCalledWith({ where: { id: 'gen-img', userId: 'u1' } });
    const p = parts(Buffer.from(created().data, 'base64'));
    expect(p.get('ppt/media/image1.png')!.equals(IMG)).toBe(true);
    expect(p.get('ppt/slides/slide2.xml')!.toString()).toContain('descr="Home screen"');
  });

  it("someone else's generated image reads as not found (no existence leak) and nothing is saved", async () => {
    const out = await new ToolCache('u2').getOrExecute('create_document', { filename: 'pitch.pptx', slides: SLIDES });
    expect(out).toMatch(/^\[tool_error code=invalid_arguments retryable=true\]/);
    expect(out).toContain('Slide image "gen-img" is not one of this user\'s files');
    expect(out).toContain('never fetched from a URL');
    expect(mockPrisma.generatedFile.create).not.toHaveBeenCalled();
  });

  it('embeds a durable chat upload the user can read; refuses one they cannot', async () => {
    mockPrisma.chatFile.findUnique.mockImplementation(async ({ where, select }: any) => {
      if (where.id !== 'cf-1') return null;
      return select.data ? { data: new Uint8Array(IMG) } : { chatId: 'chat-9', filename: 'photo.png', mimeType: 'image/png', sizeBytes: IMG.length };
    });
    await new ToolCache('u1').getOrExecute('create_document', { filename: 'a.pptx', slides: [{ layout: 'image', image: 'cf-1' }] });
    expect(parts(Buffer.from(created().data, 'base64')).get('ppt/media/image1.png')!.equals(IMG)).toBe(true);

    mockPrisma.generatedFile.create.mockClear();
    mockGetChatAccess.mockResolvedValueOnce({ access: 'none', exists: true });
    const out = await new ToolCache('u2').getOrExecute('create_document', { filename: 'a.pptx', slides: [{ layout: 'image', image: 'cf-1' }] });
    expect(out).toContain('is not one of this user\'s files');
    expect(mockPrisma.generatedFile.create).not.toHaveBeenCalled();
  });

  it('embeds a live staging upload the user owns; another account\'s upload is not found', async () => {
    mockLoadAttachment.mockImplementation(async (id: string) => (id === 'up-1'
      ? { ownerUserId: 'u1', type: 'image', base64: IMG.toString('base64'), mimeType: 'image/png', filename: 'shot.png' }
      : null));
    await new ToolCache('u1').getOrExecute('create_document', { filename: 'a.pptx', slides: [{ layout: 'image', image: 'up-1' }] });
    expect(parts(Buffer.from(created().data, 'base64')).get('ppt/media/image1.png')!.equals(IMG)).toBe(true);

    mockPrisma.generatedFile.create.mockClear();
    const out = await new ToolCache('u2').getOrExecute('create_document', { filename: 'a.pptx', slides: [{ layout: 'image', image: 'up-1' }] });
    expect(out).toContain('is not one of this user\'s files');
    expect(mockPrisma.generatedFile.create).not.toHaveBeenCalled();
  });

  it('refuses a non-image file, a non-PNG/JPEG image and a URL — before anything is stored', async () => {
    mockPrisma.generatedFile.findFirst.mockImplementation(async ({ where }: any) => {
      if (where.id === 'doc-1') return { ...GEN_IMAGE, id: 'doc-1', filename: 'notes.docx', format: 'docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
      if (where.id === 'gif-1') return { ...GEN_IMAGE, id: 'gif-1', filename: 'anim.gif', format: 'gif', mimeType: 'image/gif', data: Buffer.from('GIF89a......').toString('base64'), size: 12 };
      return null;
    });
    const run = (image: string) => new ToolCache('u1').getOrExecute('create_document', { filename: 'a.pptx', slides: [{ layout: 'image', image }] });
    expect(await run('doc-1')).toContain('is notes.docx (a docx file), not an image');
    expect(await run('gif-1')).toContain('is not a PNG or JPEG (it is image/gif)');
    expect(await run('https://example.com/x.png')).toContain('URLs are never fetched');
    expect(mockPrisma.generatedFile.create).not.toHaveBeenCalled();
    expect(mockLoadAttachment).not.toHaveBeenCalledWith('https://example.com/x.png');
  });

  it('refuses an oversize generated image from its recorded size, before decoding it', async () => {
    mockPrisma.generatedFile.findFirst.mockImplementation(async () => ({ ...GEN_IMAGE, size: 6 * 1024 * 1024 }));
    const out = await new ToolCache('u1').getOrExecute('create_document', { filename: 'a.pptx', slides: SLIDES });
    expect(out).toContain('is 6.0 MB — a deck image must be 5 MB or smaller');
  });

  it('outline errors come back as a correctable invalid_arguments result', async () => {
    const out = await new ToolCache('u1').getOrExecute('create_document', { filename: 'a.pptx', content: '# A\n- b' });
    expect(out).toMatch(/^\[tool_error code=invalid_arguments retryable=true\] Tool call failed: A pptx deck needs `slides`: outline the deck first/);
    const many = await new ToolCache('u1').getOrExecute('create_document', { filename: 'a.pptx', slides: Array.from({ length: 61 }, () => ({ title: 't' })) });
    expect(many).toContain('Too many slides (61 > 60 cap)');
    expect(mockPrisma.generatedFile.create).not.toHaveBeenCalled();
  });

  it('a docx with slides ignores them (no image lookups, the old path unchanged)', async () => {
    await new ToolCache('u1').getOrExecute('create_document', { filename: 'a.docx', content: 'hello', slides: SLIDES });
    expect(created()).toMatchObject({ format: 'docx' });
    expect(mockPrisma.generatedFile.findFirst).not.toHaveBeenCalled();
  });

  it('anonymous runs get the sign-in message and nothing is generated', async () => {
    const out = await new ToolCache(null).getOrExecute('create_document', { filename: 'a.pptx', slides: SLIDES });
    expect(out).toBe('Document tools need a signed-in account. Ask the user to sign in, then try again.');
    expect(mockPrisma.generatedFile.create).not.toHaveBeenCalled();
  });
});

describe('update_document on a deck', () => {
  it('regenerates the deck in place from a new outline', async () => {
    const existing = { id: 'deck-1', userId: 'u1', filename: 'pitch.pptx', format: 'pptx', mimeType: PPTX_MIME, size: 1000, data: '', textContent: '' };
    mockPrisma.generatedFile.findFirst.mockImplementation(async ({ where }: any) => (where.id === 'deck-1' ? existing : where.id === 'gen-img' ? GEN_IMAGE : null));
    const out = await new ToolCache('u1').getOrExecute('update_document', {
      fileId: 'deck-1', title: 'Pitch v2', slides: [...SLIDES, { layout: 'quote', quote: 'Ship it.' }],
    });
    expect(mockPrisma.generatedFile.update).toHaveBeenCalledTimes(1);
    const data = mockPrisma.generatedFile.update.mock.calls[0][0].data;
    const bytes = Buffer.from(data.data, 'base64');
    expect(data.size).toBe(bytes.length);
    expect(data.textContent).toBe(extractPptxTextFromBuffer(bytes));
    expect(data.textContent).toContain('Slide 1\nPitch v2');
    expect(data.textContent).toContain('Slide 4\n“Ship it.”');
    expect(out).toContain('Updated pitch.pptx (pptx, 4 slides, 1 with speaker notes');
  });
});

describe('the tool schema offers the deck', () => {
  const tool = (name: string) => TOOL_DEFINITIONS.find(t => t.function.name === name)!.function as any;

  it('create_document: pptx in the format enum, the slides outline, subtitle and theme; outline-first guidance', () => {
    const fn = tool('create_document');
    expect(fn.parameters.properties.format.enum).toContain('pptx');
    expect(fn.parameters.properties.slides.items.properties.layout.enum).toEqual(['title', 'bullets', 'two-column', 'image', 'quote', 'section', 'table']);
    expect(Object.keys(fn.parameters.properties.slides.items.properties)).toEqual(expect.arrayContaining(['title', 'bullets', 'notes', 'image', 'table', 'columns', 'quote']));
    expect(fn.parameters.properties.theme.enum).toEqual(['light', 'dark', 'ocean', 'forest']);
    expect(fn.description).toContain('SLIDE DECK');
    expect(fn.description).toContain('OUTLINE FIRST');
    expect(fn.description).toContain('never URLs');
    // The per-slide guidance rides the slides parameter (the top-level text is held to the 800-char budget).
    expect(fn.parameters.properties.slides.description).toContain('one point per slide');
    expect(fn.parameters.properties.slides.description).toContain('speaker notes');
  });

  it('update_document takes the same slides schema (one object — they cannot drift)', () => {
    expect(tool('update_document').parameters.properties.slides).toBe(tool('create_document').parameters.properties.slides);
  });
});
