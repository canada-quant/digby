/**
 * Deck generator (roadmap CHAT-12: "No slide-deck output"). A deck is
 * generated for real, unzipped with the CHAT-8 reader, and checked part by
 * part: content types, relationships, well-formed XML, slide / notes / media
 * counts — then read back through extractPptxTextFromBuffer, which is also
 * what the Files preview shows. Bounds are apply-or-reject and each refusal
 * names the field. No binary fixture, no dependency: PNG/JPEG bytes are built
 * here.
 */
import { deflateSync, inflateRawSync } from 'zlib';
import {
  generateDeck, normalizeDeck, deckImageIds, deckImageRef, imagePixelSize, sniffDeckImage, xmlEscape,
  DECK_LIMITS, DECK_THEMES, PPTX_MIME, type DeckImage,
} from './deck-generator';
import { writeZip, crc32 } from './zip-writer';
import { extractPptxTextFromBuffer, readZipEntries } from './pptx-extract';
import { generateDocument, isDeckRequest } from './document-generator';

jest.mock('../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

// ── Fixtures ──────────────────────────────────────────────────────────────────

/** Bit-by-bit CRC-32 — independent of zip-writer's table implementation. */
function refCrc(buf: Buffer): number {
  let c = ~0;
  for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
  return ~c >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(refCrc(td));
  return Buffer.concat([len, td, crc]);
}

/** A real (decodable) RGB PNG of w×h. */
function png(w: number, h: number): Buffer {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h, 0x7f);
  for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
}

/** JPEG markers up to SOF0 (enough for the sniff + size read; never decoded here). */
function jpeg(w: number, h: number): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 0xff, w >> 8, w & 0xff, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.from([0xff, 0xd9])]);
}

interface Part { data: Buffer; method: number }

/** Unzip with the CHAT-8 central-directory reader; every entry's CRC is verified. */
function unzip(buf: Buffer): Map<string, Part> {
  const out = new Map<string, Part>();
  for (const e of readZipEntries(buf)) {
    const lo = e.localOffset;
    expect(buf.readUInt32LE(lo)).toBe(0x04034b50);
    const start = lo + 30 + buf.readUInt16LE(lo + 26) + buf.readUInt16LE(lo + 28);
    const raw = buf.subarray(start, start + e.compressedSize);
    const data = e.method === 8 ? inflateRawSync(raw) : Buffer.from(raw);
    expect(data.length).toBe(e.uncompressedSize);
    expect(refCrc(data)).toBe(buf.readUInt32LE(lo + 14));
    out.set(e.name, { data, method: e.method });
  }
  return out;
}

const ENTITY = /&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/;

/** Structural XML check: one root, balanced tags, quoted attributes, no raw '&' or '<' in text. */
function assertWellFormed(name: string, xml: string): void {
  if (!xml.startsWith('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>')) throw new Error(`${name}: missing XML declaration`);
  const body = xml.replace(/^<\?xml[^>]*\?>\s*/, '');
  const stack: string[] = [];
  let roots = 0;
  const re = /<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[\w:.-]+="[^"<]*")*)\s*(\/?)>|([^<]+)|(<)/g;
  for (const m of body.matchAll(re)) {
    if (m[6]) throw new Error(`${name}: stray '<' near ${body.slice(m.index ?? 0, (m.index ?? 0) + 40)}`);
    if (m[5] !== undefined) {
      if (ENTITY.test(m[5])) throw new Error(`${name}: raw '&' in text`);
      if (!stack.length && m[5].trim()) throw new Error(`${name}: text outside the root`);
      continue;
    }
    const [, close, tag, attrs, self] = m;
    if (attrs && ENTITY.test(attrs)) throw new Error(`${name}: raw '&' in an attribute of <${tag}>`);
    if (close) {
      const open = stack.pop();
      if (open !== tag) throw new Error(`${name}: </${tag}> closes <${open}>`);
    } else {
      if (!stack.length) roots++;
      if (!self) stack.push(tag);
    }
  }
  if (stack.length) throw new Error(`${name}: unclosed <${stack.join('> <')}>`);
  if (roots !== 1) throw new Error(`${name}: ${roots} root elements`);
}

/** Resolve a relationship target against the part that owns the .rels file. */
function resolveTarget(relsName: string, target: string): string {
  const owner = relsName.replace(/_rels\/([^/]+)\.rels$/, '$1');
  const base = owner.includes('/') ? owner.slice(0, owner.lastIndexOf('/') + 1) : '';
  const segs: string[] = [];
  for (const s of (relsName === '_rels/.rels' ? target : base + target).split('/')) {
    if (s === '..') segs.pop(); else if (s && s !== '.') segs.push(s);
  }
  return segs.join('/');
}

const IMG = png(800, 500);
const OUTLINE = {
  filename: 'q3-review.pptx',
  title: 'Q3 Business Review',
  subtitle: 'Prepared by Digby',
  slides: [
    { layout: 'section', title: 'Where we are', subtitle: 'Three numbers that matter' },
    { layout: 'bullets', title: 'Revenue grew 42%', bullets: ['- **Revenue** up 42%', 'Churn down to 3.4%', '  Onboarding rewrite'], notes: 'Lead with the churn fix.\nThen margin.' },
    { layout: 'two-column', title: 'Worked / did not', columns: [{ heading: 'Worked', bullets: ['Annual plans'] }, { heading: 'Did not', bullets: ['Webinars'] }] },
    { layout: 'image', title: 'The new flow', image: 'img-1', caption: 'Step 2', bullets: ['Three steps, not seven'] },
    { layout: 'quote', quote: 'Opened it twice.', attribution: 'A customer', notes: 'Read slowly.' },
    { layout: 'table', title: 'At a glance', table: { header: ['Metric', 'Q3'], rows: [['Revenue', 1.7], ['NPS', 44]] }, notes: 'Unaudited.' },
    { title: 'Next quarter', bullets: ['Ship SSO'] },
  ],
};
const images = () => new Map<string, DeckImage>([['img-1', { bytes: IMG, name: 'flow.png' }]]);
const NOW = new Date('2026-11-19T12:00:00Z');

// ── zip-writer ────────────────────────────────────────────────────────────────

describe('zip-writer', () => {
  it('writes an archive the CHAT-8 reader lists, stored and deflated, with correct CRCs', () => {
    const zip = writeZip([
      { name: 'a.xml', data: '<a>hello hello hello</a>' },
      { name: 'media/b.png', data: IMG, store: true },
    ]);
    const parts = unzip(zip);
    expect([...parts.keys()]).toEqual(['a.xml', 'media/b.png']);
    expect(parts.get('a.xml')!.method).toBe(8);
    expect(parts.get('a.xml')!.data.toString()).toBe('<a>hello hello hello</a>');
    expect(parts.get('media/b.png')!.method).toBe(0);
    expect(parts.get('media/b.png')!.data.equals(IMG)).toBe(true);
    expect(crc32(IMG)).toBe(refCrc(IMG));
  });

  it('refuses duplicate, absolute and backslash names', () => {
    expect(() => writeZip([{ name: 'a', data: 'x' }, { name: 'a', data: 'y' }])).toThrow(/duplicate/);
    expect(() => writeZip([{ name: '/a', data: 'x' }])).toThrow(/invalid/);
    expect(() => writeZip([{ name: 'a\\b', data: 'x' }])).toThrow(/invalid/);
  });
});

// ── The package ───────────────────────────────────────────────────────────────

describe('generateDeck — a real .pptx package', () => {
  const deck = generateDeck(normalizeDeck(OUTLINE), images(), NOW);
  const parts = unzip(deck.buffer);
  const text = (n: string) => parts.get(n)!.data.toString('utf8');

  it('counts: 8 slides (opening title slide + 7), 3 with notes, 1 embedded image', () => {
    expect(deck).toMatchObject({ slideCount: 8, notesCount: 3, imageCount: 1, title: 'Q3 Business Review' });
    expect([...parts.keys()].filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n))).toHaveLength(8);
    expect([...parts.keys()].filter(n => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(n)).sort())
      .toEqual(['ppt/notesSlides/notesSlide3.xml', 'ppt/notesSlides/notesSlide6.xml', 'ppt/notesSlides/notesSlide7.xml']);
  });

  it('has every required OOXML part, with [Content_Types].xml first', () => {
    expect(readZipEntries(deck.buffer)[0].name).toBe('[Content_Types].xml');
    for (const n of [
      '_rels/.rels', 'docProps/core.xml', 'docProps/app.xml', 'ppt/presentation.xml', 'ppt/_rels/presentation.xml.rels',
      'ppt/slideMasters/slideMaster1.xml', 'ppt/slideMasters/_rels/slideMaster1.xml.rels', 'ppt/theme/theme1.xml', 'ppt/theme/theme2.xml',
      'ppt/notesMasters/notesMaster1.xml', 'ppt/presProps.xml', 'ppt/viewProps.xml', 'ppt/tableStyles.xml',
      ...[1, 2, 3, 4, 5, 6].map(i => `ppt/slideLayouts/slideLayout${i}.xml`),
    ]) expect(parts.has(n)).toBe(true);
  });

  it('content types: every Override names a real part, and every part has a type', () => {
    const ct = text('[Content_Types].xml');
    const overrides = new Map([...ct.matchAll(/<Override PartName="\/([^"]+)" ContentType="([^"]+)"\/>/g)].map(m => [m[1], m[2]]));
    const defaults = new Set([...ct.matchAll(/<Default Extension="([^"]+)"/g)].map(m => m[1]));
    for (const part of overrides.keys()) expect(parts.has(part)).toBe(true);
    for (const name of parts.keys()) {
      if (name === '[Content_Types].xml') continue;
      expect(overrides.has(name) || defaults.has(name.split('.').pop()!)).toBe(true);
    }
    expect(overrides.get('ppt/presentation.xml')).toBe('application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml');
    expect(overrides.get('ppt/slides/slide1.xml')).toBe('application/vnd.openxmlformats-officedocument.presentationml.slide+xml');
    expect(overrides.get('ppt/notesSlides/notesSlide3.xml')).toBe('application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml');
    expect([...defaults].sort()).toEqual(['jpeg', 'png', 'rels', 'xml']);
  });

  it('every XML part is well-formed', () => {
    for (const [name, part] of parts) if (/\.(xml|rels)$/.test(name)) assertWellFormed(name, part.data.toString('utf8'));
  });

  it('every relationship resolves to a part, and every r:id / r:embed a slide uses is declared', () => {
    for (const [name, part] of parts) {
      if (!name.endsWith('.rels')) continue;
      const rels = [...part.data.toString('utf8').matchAll(/<Relationship Id="([^"]+)" Type="[^"]+" Target="([^"]+)"\/>/g)];
      expect(rels.length).toBeGreaterThan(0);
      for (const [, , target] of rels) expect({ rels: name, target: resolveTarget(name, target), exists: parts.has(resolveTarget(name, target)) }).toMatchObject({ exists: true });
      const owner = name.replace(/_rels\/([^/]+)\.rels$/, '$1');
      const ids = new Set(rels.map(r => r[1]));
      for (const m of text(owner).matchAll(/r:(?:id|embed)="([^"]+)"/g)) expect(ids.has(m[1])).toBe(true);
    }
  });

  it('presentation.xml: 16:9, one sldId per slide in order, a notes master', () => {
    const pres = text('ppt/presentation.xml');
    expect(pres).toContain('<p:sldSz cx="12192000" cy="6858000"/>');
    expect([...pres.matchAll(/<p:sldId id="(\d+)" r:id="(rId\d+)"\/>/g)].map(m => m[1])).toEqual(['256', '257', '258', '259', '260', '261', '262', '263']);
    expect(pres).toMatch(/<p:notesMasterIdLst><p:notesMasterId r:id="rId\d+"\/><\/p:notesMasterIdLst>/);
  });

  it('slides sit on real layouts with real placeholders (editable decks)', () => {
    const layoutOf = (i: number) => /slideLayout(\d)\.xml/.exec(text(`ppt/slides/_rels/slide${i}.xml.rels`))![1];
    expect([1, 2, 3, 4, 5, 6, 7, 8].map(layoutOf)).toEqual(['1', '3', '2', '4', '5', '5', '5', '2']);
    expect(text('ppt/slides/slide1.xml')).toContain('<p:ph type="ctrTitle"/>');
    expect(text('ppt/slides/slide1.xml')).toContain('<p:ph type="subTitle" idx="1"/>');
    expect(text('ppt/slides/slide3.xml')).toContain('<p:ph type="title"/>');
    expect(text('ppt/slides/slide4.xml')).toContain('<p:ph sz="half" idx="2"/>');
    // sub-bullets are a real second outline level; markers never reach the slide
    expect(text('ppt/slides/slide3.xml')).toContain('lvl="1"');
    expect(text('ppt/slides/slide3.xml')).not.toContain('- ');
    expect(text('ppt/slides/slide3.xml')).not.toContain('**');
    expect(text('ppt/slides/slide3.xml')).toMatch(/<a:rPr lang="en-US" sz="\d+" b="1" dirty="0">[^]*?<a:t>Revenue<\/a:t>/);
  });

  it('notes slides hang off the notes master and their slide', () => {
    const rels = text('ppt/notesSlides/_rels/notesSlide3.xml.rels');
    expect(rels).toContain('Target="../notesMasters/notesMaster1.xml"');
    expect(rels).toContain('Target="../slides/slide3.xml"');
    expect(text('ppt/slides/_rels/slide3.xml.rels')).toContain('Target="../notesSlides/notesSlide3.xml"');
    expect(text('ppt/notesSlides/notesSlide3.xml')).toContain('<p:ph type="body" idx="1"/>');
  });

  it('embeds the image bytes verbatim, STORED, with alt text and the aspect ratio kept', () => {
    const media = [...parts.keys()].filter(n => n.startsWith('ppt/media/'));
    expect(media).toEqual(['ppt/media/image1.png']);
    expect(parts.get('ppt/media/image1.png')!.data.equals(IMG)).toBe(true);
    expect(parts.get('ppt/media/image1.png')!.method).toBe(0);
    const s5 = text('ppt/slides/slide5.xml');
    expect(s5).toMatch(/<p:cNvPr id="\d+" name="Picture \d+" descr="Step 2"\/>/);
    const ext = /<p:pic>[^]*?<a:ext cx="(\d+)" cy="(\d+)"\/>/.exec(s5)!;
    expect(Number(ext[1]) / Number(ext[2])).toBeCloseTo(800 / 500, 2);
  });

  it('docProps carry the title, app.xml the slide and notes counts', () => {
    expect(text('docProps/core.xml')).toContain('<dc:title>Q3 Business Review</dc:title>');
    expect(text('docProps/core.xml')).toContain('2026-11-19T12:00:00Z');
    expect(text('docProps/app.xml')).toContain('<Slides>8</Slides><Notes>3</Notes>');
  });

  it('round-trips through the CHAT-8 extractor: slide text in order, notes attached', () => {
    expect(extractPptxTextFromBuffer(deck.buffer)).toBe([
      'Slide 1\nQ3 Business Review\nPrepared by Digby',
      'Slide 2\nWhere we are\nThree numbers that matter',
      'Slide 3\nRevenue grew 42%\nRevenue up 42%\nChurn down to 3.4%\nOnboarding rewrite\nNotes: Lead with the churn fix. Then margin.',
      'Slide 4\nWorked / did not\nWorked\nAnnual plans\nDid not\nWebinars',
      'Slide 5\nThe new flow\nThree steps, not seven\nStep 2',
      'Slide 6\n“Opened it twice.”\n— A customer\nNotes: Read slowly.',
      'Slide 7\nAt a glance\nMetric\nQ3\nRevenue\n1.7\nNPS\n44\nNotes: Unaudited.',
      'Slide 8\nNext quarter\nShip SSO',
    ].join('\n\n'));
  });

  it('is deterministic: the same outline + timestamp gives the same bytes', () => {
    expect(generateDeck(normalizeDeck(OUTLINE), images(), NOW).buffer.equals(deck.buffer)).toBe(true);
  });
});

describe('themes and text safety', () => {
  it.each(DECK_THEMES)('theme %s renders a valid deck', (theme) => {
    const d = generateDeck(normalizeDeck({ ...OUTLINE, theme }), images(), NOW);
    const parts = unzip(d.buffer);
    for (const [name, part] of parts) if (/\.(xml|rels)$/.test(name)) assertWellFormed(name, part.data.toString('utf8'));
    expect(parts.get('ppt/theme/theme1.xml')!.data.toString()).toContain(`name="Digby ${theme}"`);
  });

  it('dark theme: dark slide background, light text', () => {
    const d = generateDeck(normalizeDeck({ ...OUTLINE, theme: 'dark' }), images(), NOW);
    const s3 = unzip(d.buffer).get('ppt/slides/slide3.xml')!.data.toString();
    expect(s3).toContain('<p:bg><p:bgPr><a:solidFill><a:srgbClr val="0F172A">');
    expect(s3).toContain('<a:srgbClr val="E2E8F0">');
  });

  it('escapes markup and drops characters XML cannot carry, and the text still round-trips', () => {
    const title = 'R&D <beta> "quoted" \'single\' \u0001\uFFFE done';
    const d = generateDeck(normalizeDeck({ slides: [{ title, bullets: ['a < b && c > d'], notes: 'x & y' }] }), new Map(), NOW);
    const parts = unzip(d.buffer);
    for (const [name, part] of parts) if (/\.(xml|rels)$/.test(name)) assertWellFormed(name, part.data.toString('utf8'));
    expect(extractPptxTextFromBuffer(d.buffer)).toBe('Slide 1\nR&D <beta> "quoted" \'single\' done\na < b && c > d\nNotes: x & y');
    expect(xmlEscape('a\uD800b')).toBe('ab');
  });
});

// ── Outline validation + bounds ───────────────────────────────────────────────

describe('normalizeDeck — outline rules and bounds (apply-or-reject)', () => {
  const s = (over: Record<string, unknown> = {}) => ({ title: 'T', bullets: ['b'], ...over });

  it('needs slides, and says to outline first', () => {
    expect(() => normalizeDeck({ title: 'x' })).toThrow(/needs `slides`: outline the deck first/);
    expect(() => normalizeDeck({ slides: [] })).toThrow(/needs `slides`/);
    expect(() => normalizeDeck({ slides: 'nope' })).toThrow(/must be an array/);
  });

  it('opens with a title slide from title + subtitle unless slide 1 already is one', () => {
    expect(normalizeDeck({ title: 'Deck', subtitle: 'Sub', slides: [s()] }).slides.map(x => x.layout)).toEqual(['title', 'bullets']);
    const own = normalizeDeck({ title: 'Deck', subtitle: 'Sub', slides: [{ layout: 'title', title: 'Mine' }, s()] });
    expect(own.slides.map(x => x.layout)).toEqual(['title', 'bullets']);
    expect(own.slides[0]).toMatchObject({ title: 'Mine', subtitle: 'Sub' });
    expect(normalizeDeck({ slides: [s()] }).slides).toHaveLength(1);
    expect(normalizeDeck({ filename: 'plan.pptx', slides: [s()] }).title).toBe('plan');
  });

  it('infers the layout from the fields when it is omitted', () => {
    const o = normalizeDeck({ slides: [{ image: 'f1' }, { table: [['a'], ['1']] }, { quote: 'q' }, { columns: [{ bullets: ['a'] }, { bullets: ['b'] }] }, s()] });
    expect(o.slides.map(x => x.layout)).toEqual(['image', 'table', 'quote', 'two-column', 'bullets']);
  });

  it(`caps slides at ${DECK_LIMITS.slides}, counting the opening title slide`, () => {
    expect(normalizeDeck({ slides: Array.from({ length: 60 }, () => s()) }).slides).toHaveLength(60);
    expect(() => normalizeDeck({ slides: Array.from({ length: 61 }, () => s()) })).toThrow(/Too many slides \(61 > 60 cap\)/);
    expect(() => normalizeDeck({ title: 'Deck', slides: Array.from({ length: 60 }, () => s()) })).toThrow(/counting the opening title slide/);
  });

  it('caps every text field and names it', () => {
    expect(() => normalizeDeck({ slides: [s({ title: 'x'.repeat(201) })] })).toThrow(/slides\[0\]\.title is 201 characters \(max 200\)/);
    expect(() => normalizeDeck({ slides: [s({ bullets: ['x'.repeat(501)] })] })).toThrow(/slides\[0\]\.bullets\[0\] is 501 characters \(max 500\)/);
    expect(() => normalizeDeck({ slides: [s({ bullets: Array.from({ length: 13 }, (_, i) => `b${i}`) })] })).toThrow(/13 bullets \(max 12\)/);
    expect(() => normalizeDeck({ slides: [s({ notes: 'n'.repeat(5001) })] })).toThrow(/slides\[0\]\.notes is 5001 characters/);
    expect(() => normalizeDeck({ slides: [s({ layout: 'quote', quote: 'q'.repeat(801) })] })).toThrow(/quote is 801 characters/);
    expect(() => normalizeDeck({ title: 't'.repeat(201), slides: [s()] })).toThrow(/^title is 201 characters/);
    expect(() => normalizeDeck({ slides: [s({ title: { nested: true } })] })).toThrow(/slides\[0\]\.title must be text/);
  });

  it('caps the text one slide carries (a wall of bullets, a dense table, bullets beside an image)', () => {
    const b = (n: number, len: number) => Array.from({ length: n }, (_, i) => `${i}`.padEnd(len, 'x'));
    expect(normalizeDeck({ slides: [s({ bullets: b(10, 150) })] }).slides[0].bullets).toHaveLength(10);
    expect(() => normalizeDeck({ slides: [s({ bullets: b(10, 151) })] })).toThrow(/slides\[0\] carries 1510 characters of slide text \(max 1500\) — .*move the detail into notes/);
    expect(() => normalizeDeck({ slides: [{ layout: 'image', image: 'f', bullets: b(4, 151) }] })).toThrow(/carries 604 characters of slide text \(max 600 beside an image\)/);
    expect(() => normalizeDeck({ slides: [{ layout: 'two-column', columns: [{ heading: 'A', bullets: b(6, 130) }, { heading: 'B', bullets: b(6, 130) }] }] })).toThrow(/carries 1562 characters/);
    expect(() => normalizeDeck({ slides: [{ layout: 'table', table: { rows: Array.from({ length: 15 }, () => b(8, 13)) } }] })).toThrow(/carries 1560 characters/);
  });

  it('caps tables (rows, columns, cell length)', () => {
    const rows = (n: number, c = 2) => Array.from({ length: n }, () => Array.from({ length: c }, () => 'v'));
    expect(() => normalizeDeck({ slides: [{ layout: 'table', table: { header: ['a', 'b'], rows: rows(16) } }] })).toThrow(/16 rows \(max 15\)/);
    expect(() => normalizeDeck({ slides: [{ layout: 'table', table: { rows: rows(2, 9) } }] })).toThrow(/9 columns \(max 8\)/);
    expect(() => normalizeDeck({ slides: [{ layout: 'table', table: { rows: [['x'.repeat(201)]] } }] })).toThrow(/rows\[0\]\[0\] is 201 characters/);
    expect(normalizeDeck({ slides: [{ layout: 'table', table: { header: ['a', 'b', 'c'], rows: [['1']] } }] }).slides[0].table)
      .toEqual({ header: ['a', 'b', 'c'], rows: [['1', '', '']] });
  });

  it('refuses unknown layouts / themes and slides missing what their layout needs', () => {
    expect(() => normalizeDeck({ slides: [s({ layout: 'chart' })] })).toThrow(/"chart" is not a layout — use one of title, bullets, two-column, image, quote, section, table/);
    expect(() => normalizeDeck({ theme: 'neon', slides: [s()] })).toThrow(/theme "neon" is not a deck theme/);
    expect(() => normalizeDeck({ slides: [{ layout: 'image', title: 'x' }] })).toThrow(/image slide — set image/);
    expect(() => normalizeDeck({ slides: [{ layout: 'section' }] })).toThrow(/section slide — it needs a title/);
    expect(() => normalizeDeck({ slides: [{ layout: 'table', title: 'x' }] })).toThrow(/table slide — set table/);
    expect(() => normalizeDeck({ slides: [{ layout: 'two-column', columns: [{ bullets: [] }] }] })).toThrow(/exactly two/);
    expect(() => normalizeDeck({ slides: [{ layout: 'bullets' }] })).toThrow(/slides\[0\] is empty/);
  });

  it('never accepts a URL as an image — Digby file ids only', () => {
    for (const url of ['https://example.com/a.png', 'http://x/y.jpg', 'data:image/png;base64,AAAA', 'file:///etc/passwd', '//cdn.example/a.png']) {
      expect(() => normalizeDeck({ slides: [{ layout: 'image', image: url }] })).toThrow(/URLs are never fetched/);
    }
    expect(deckImageIds([{ image: 'f1' }, { image: 'https://x/y.png' }, { image: 'f1' }, { image: ' f2 ' }, null, 'junk'])).toEqual(['f1', 'f2']);
    expect(deckImageIds('nope')).toEqual([]);
  });

  it("a Digby file route is taken as the stored file's id (nothing fetched) — list_chat_uploads hands those out", () => {
    const id = '11111111-2222-3333-4444-555555555555';
    for (const ref of [`/api/crossmodel/files/${id}/inline`, `/api/crossmodel/generated-files/${id}/download`, `https://app.example/api/crossmodel/generated-files/${id}/inline?token=x`]) {
      expect(deckImageRef(ref)).toBe(id);
      expect(normalizeDeck({ slides: [{ layout: 'image', image: ref }] }).slides[0].image).toBe(id);
      expect(deckImageIds([{ image: ref }])).toEqual([id]);
    }
    // Any other URL is still refused — only Digby's own route shape maps to an id.
    expect(() => normalizeDeck({ slides: [{ layout: 'image', image: `https://evil.example/api/crossmodel/other/${id}/inline` }] })).toThrow(/URLs are never fetched/);
  });
});

describe('images — sniffed, sized, capped', () => {
  const one = (image: string) => normalizeDeck({ slides: [{ layout: 'image', image }] });

  it('reads pixel sizes from PNG IHDR and JPEG SOF0', () => {
    expect(sniffDeckImage(IMG)).toBe('image/png');
    expect(imagePixelSize(IMG, 'image/png')).toEqual({ w: 800, h: 500 });
    const j = jpeg(640, 480);
    expect(sniffDeckImage(j)).toBe('image/jpeg');
    expect(imagePixelSize(j, 'image/jpeg')).toEqual({ w: 640, h: 480 });
    expect(sniffDeckImage(Buffer.from('GIF89a'))).toBeNull();
  });

  it('embeds a JPEG as image/jpeg', () => {
    const d = generateDeck(one('j'), new Map([['j', { bytes: jpeg(640, 480) }]]), NOW);
    expect([...unzip(d.buffer).keys()]).toContain('ppt/media/image1.jpeg');
  });

  it('one media part for an image used on several slides', () => {
    const d = generateDeck(normalizeDeck({ slides: [{ layout: 'image', image: 'a' }, { layout: 'image', image: 'a' }] }), new Map([['a', { bytes: IMG }]]), NOW);
    expect([...unzip(d.buffer).keys()].filter(n => n.startsWith('ppt/media/'))).toEqual(['ppt/media/image1.png']);
    expect(d.imageCount).toBe(1);
  });

  it('refuses an unresolved id, a non-PNG/JPEG payload, an oversize image, too many images, too many total bytes', () => {
    expect(() => generateDeck(one('missing'), new Map(), NOW)).toThrow(/slides\[0\]\.image "missing" could not be resolved/);
    expect(() => generateDeck(one('g'), new Map([['g', { bytes: Buffer.from('GIF89a......'), name: 'anim.gif' }]]), NOW)).toThrow(/\(anim\.gif\) is not a PNG or JPEG/);
    const big = Buffer.concat([IMG, Buffer.alloc(DECK_LIMITS.imageBytes)]);
    expect(() => generateDeck(one('b'), new Map([['b', { bytes: big }]]), NOW)).toThrow(/MB \(max 5 MB per image\)/);
    const many = Array.from({ length: 21 }, (_, i) => ({ layout: 'image', image: `i${i}` }));
    const manyImgs = new Map(many.map(x => [x.image, { bytes: IMG }]));
    expect(() => generateDeck(normalizeDeck({ slides: many }), manyImgs, NOW)).toThrow(/Too many images \(max 20/);
    const four = Array.from({ length: 4 }, (_, i) => ({ layout: 'image', image: `h${i}` }));
    const heavy = new Map(four.map(x => [x.image, { bytes: Buffer.concat([IMG, Buffer.alloc(3.5 * 1024 * 1024)]) }]));
    expect(() => generateDeck(normalizeDeck({ slides: four }), heavy, NOW)).toThrow(/total more than 12 MB/);
  });
});

// ── document-generator: pptx alongside docx / pdf / xlsx ──────────────────────

describe('generateDocument pptx (the create_document / update_document path)', () => {
  it('format pptx: the deck buffer, the pptx mime, slide-by-slide textContent from the read-back, deck counts', async () => {
    const doc = await generateDocument({ filename: 'q3-review.pptx', title: OUTLINE.title, subtitle: OUTLINE.subtitle, slides: OUTLINE.slides, images: images() });
    expect(doc).toMatchObject({ format: 'pptx', mimeType: PPTX_MIME, deck: { slides: 8, notes: 3, images: 1 } });
    expect(doc.textContent).toBe(extractPptxTextFromBuffer(doc.buffer));
    expect(doc.textContent.startsWith('Slide 1\nQ3 Business Review')).toBe(true);
  });

  it('an explicit format wins over the extension, like every other format', async () => {
    expect(isDeckRequest('deck.pptx')).toBe(true);
    expect(isDeckRequest('deck.docx', 'pptx')).toBe(true);
    expect(isDeckRequest('deck.PPTX')).toBe(true);
    expect(isDeckRequest('deck.pptx', 'pdf')).toBe(false);
    const doc = await generateDocument({ filename: 'deck', format: 'pptx', slides: [{ title: 'Only' }] });
    expect(doc.format).toBe('pptx');
  });

  it('content without slides is refused with the outline-first instruction', async () => {
    await expect(generateDocument({ filename: 'deck.pptx', content: '# Slide one\n- a' })).rejects.toThrow(/needs `slides`: outline the deck first/);
  });

  it('the unsupported-format refusal now lists pptx', async () => {
    await expect(generateDocument({ filename: 'a.key' })).rejects.toThrow(/allowed: txt, md, csv, json, xlsx, docx, pdf, pptx/);
  });
});
