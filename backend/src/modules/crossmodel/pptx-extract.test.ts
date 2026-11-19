/**
 * PPTX extraction (roadmap CHAT-8). The fixture is a real ZIP built here (stored
 * and deflated entries) with the parts a .pptx carries, so the reader is
 * exercised end to end without a binary fixture or a new dependency.
 */
import { deflateRawSync } from 'zlib';
import { drawingMlParagraphs, extractPptxTextFromBuffer, readZipEntries } from './pptx-extract';
import { extractPptxText } from './text-extract';

jest.mock('../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

function crc32(buf: Buffer): number {
  let c = ~0;
  for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
  return ~c >>> 0;
}

/** Minimal ZIP writer: method 8 (deflate) unless `store` lists the name. */
function zip(files: Record<string, string>, store: string[] = []): Buffer {
  const locals: Buffer[] = []; const centrals: Buffer[] = []; let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text, 'utf8');
    const method = store.includes(name) ? 0 : 8;
    const data = method === 8 ? deflateRawSync(raw) : raw;
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10); central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24); central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const slide = (...paras: string[][]) =>
  `<?xml version="1.0"?><p:sld xmlns:a="a" xmlns:p="p"><p:cSld><p:spTree>${
    paras.map(runs => `<p:sp><p:txBody><a:p>${runs.map(r => `<a:r><a:rPr lang="en-US"/><a:t>${r}</a:t></a:r>`).join('')}</a:p></p:txBody></p:sp>`).join('')
  }</p:spTree></p:cSld></p:sld>`;

const DECK = zip({
  '[Content_Types].xml': '<Types/>',
  'ppt/presentation.xml': '<p:presentation/>',
  'ppt/slides/slide10.xml': slide(['Appendix']),
  'ppt/slides/slide2.xml': slide(['Revenue grew ', '42%'], ['Costs &amp; risks']),
  'ppt/slides/slide1.xml': slide(['Q3 review']),
  'ppt/notesSlides/notesSlide2.xml': slide(['Mention the churn fix.'], ['2']),
}, ['ppt/slides/slide1.xml']);

describe('pptx-extract', () => {
  it('reads every entry of the central directory (stored and deflated)', () => {
    expect(readZipEntries(DECK).map(e => e.name)).toContain('ppt/slides/slide1.xml');
  });

  it('extracts slides in NUMERIC order with their speaker notes', () => {
    expect(extractPptxTextFromBuffer(DECK)).toBe([
      'Slide 1\nQ3 review',
      'Slide 2\nRevenue grew 42%\nCosts & risks\nNotes: Mention the churn fix.',
      'Slide 10\nAppendix',
    ].join('\n\n'));
  });

  it('joins runs within a paragraph and decodes XML entities', () => {
    expect(drawingMlParagraphs('<a:p><a:r><a:t>a &lt;b&gt; </a:t></a:r><a:r><a:t xml:space="preserve">&#233;t&#xe9;</a:t></a:r></a:p><a:p></a:p>'))
      .toEqual(['a <b> été']);
  });

  it('throws on a buffer that is not a ZIP, and on a ZIP with no slides', () => {
    expect(() => extractPptxTextFromBuffer(Buffer.from('plain text'))).toThrow(/not a zip/);
    expect(() => extractPptxTextFromBuffer(zip({ 'word/document.xml': '<w/>' }))).toThrow(/no slides/);
  });

  it('text-extract wrapper never throws: a bracketed note on failure', async () => {
    await expect(extractPptxText(DECK)).resolves.toContain('Slide 2');
    await expect(extractPptxText(Buffer.from('nope'))).resolves.toBe('[PPTX text extraction failed]');
  });
});
