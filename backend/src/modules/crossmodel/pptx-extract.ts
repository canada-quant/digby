/**
 * PPTX → text (ported from the public repo's #84, roadmap CHAT-8: "PPTX uploads
 * aren't read").
 *
 * A .pptx is a ZIP of XML parts. Slide text lives in `ppt/slides/slideN.xml`
 * (DrawingML runs `<a:t>` grouped in paragraphs `<a:p>`), speaker notes in
 * `ppt/notesSlides/notesSlideK.xml`. This reads the ZIP central directory with
 * Node's own zlib — no new dependency — and returns the slides in order:
 *
 *   Slide 1
 *   <paragraph>
 *   <paragraph>
 *   Notes: <speaker notes>
 *
 * Production adaptations over the public cut:
 *   - Slide ORDER comes from the deck's own `p:sldIdLst` (presentation.xml +
 *     its rels) and each slide's notes from that slide's rels — generators such
 *     as python-pptx (what coding lanes build decks with) keep part names after
 *     a reorder and number notes parts in creation order, so file numbers alone
 *     mislabel slides and attach notes to the wrong slide. File-number order is
 *     the fallback when the deck carries no usable sldIdLst / rels.
 *   - XML is scanned with linear indexOf loops, never `[\s\S]*?` regexes, so a
 *     hostile part full of unclosed `<a:p` / `<a:t` tags cannot go quadratic on
 *     the event loop.
 *   - Inflation is bounded by the REMAINING total budget per entry (not checked
 *     after the fact), so a deck of many bomb entries stops at the total cap.
 *
 * Bounds: only stored/deflate entries, at most 2,000 entries, at most 8 MB
 * inflated per XML part and 64 MB in total; anything else is skipped, never
 * trusted. Leaf module (zlib only) — safe to import anywhere.
 */
import { inflateRawSync } from 'zlib';

export const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

const MAX_ENTRIES = 2_000;
const MAX_PART_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;

interface ZipEntry { name: string; method: number; compressedSize: number; uncompressedSize: number; localOffset: number }

/** Read the central directory. Throws on a buffer that is not a ZIP. */
export function readZipEntries(buf: Buffer): ZipEntry[] {
  // End of central directory record: signature 0x06054b50, within the last 64 KB + 22 bytes.
  const minEocd = Math.max(0, buf.length - 0xffff - 22);
  let eocd = -1;
  for (let i = buf.length - 22; i >= minEocd; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip archive');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  if (count > MAX_ENTRIES) throw new Error('too many zip entries');
  const entries: ZipEntry[] = [];
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error('corrupt central directory');
    const method = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const uncompressedSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, Math.min(buf.length, p + 46 + nameLen));
    entries.push({ name, method, compressedSize, uncompressedSize, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** Inflate one entry within `limit` bytes, or null when unsupported / over the bound. */
function readEntry(buf: Buffer, e: ZipEntry, limit: number): Buffer | null {
  if (limit <= 0 || e.uncompressedSize > limit) return null;
  const lo = e.localOffset;
  if (lo + 30 > buf.length || buf.readUInt32LE(lo) !== 0x04034b50) return null;
  const start = lo + 30 + buf.readUInt16LE(lo + 26) + buf.readUInt16LE(lo + 28);
  const data = buf.subarray(start, start + e.compressedSize);
  if (e.method === 0) return data.length <= limit ? Buffer.from(data) : null;
  if (e.method === 8) {
    // maxOutputLength stops the inflater itself — a header that lies about the
    // uncompressed size cannot make it produce more than `limit` bytes.
    try { return inflateRawSync(data, { maxOutputLength: limit }); } catch { return null; }
  }
  return null;
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      // fromCodePoint throws past U+10FFFF — one bad entity must not sink the deck.
      // Wave-10: also drop NUL (cp === 0) and UTF-16 surrogates (0xD800..0xDFFF),
      // which are illegal in XML 1.0 and reject Postgres UTF-8 writes (22P05).
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)
        ? String.fromCodePoint(cp)
        : '';
    }
    return XML_ENTITIES[e.toLowerCase()] ?? '';
  });
}

/** True when the char after a tag name ends the name (`>`, `/` or whitespace) —
 *  so `<a:p` never matches `<a:pPr`, nor `<a:t` `<a:tbl` / `<a:tab`. */
function endsTagName(code: number): boolean {
  return code === 62 || code === 47 || code === 32 || code === 9 || code === 10 || code === 13;
}

/** Inner contents of every `<tag …>…</tag>` in order — a LINEAR scan (each
 *  char visited a bounded number of times); an unclosed element ends the scan. */
function elementBodies(xml: string, tag: string): string[] {
  const open = `<${tag}`;
  const close = `</${tag}>`;
  const out: string[] = [];
  let i = 0;
  for (;;) {
    const s = xml.indexOf(open, i);
    if (s < 0) break;
    if (!endsTagName(xml.charCodeAt(s + open.length))) { i = s + open.length; continue; }
    const gt = xml.indexOf('>', s + open.length);
    if (gt < 0) break;
    if (xml.charCodeAt(gt - 1) === 47) { out.push(''); i = gt + 1; continue; } // <tag … /> — empty
    const e = xml.indexOf(close, gt + 1);
    if (e < 0) break;
    out.push(xml.slice(gt + 1, e));
    i = e + close.length;
  }
  return out;
}

/** The raw opening tags `<tag …>` (attributes included) in order — linear. */
function openTags(xml: string, tag: string): string[] {
  const open = `<${tag}`;
  const out: string[] = [];
  let i = 0;
  for (;;) {
    const s = xml.indexOf(open, i);
    if (s < 0) break;
    if (!endsTagName(xml.charCodeAt(s + open.length))) { i = s + open.length; continue; }
    const gt = xml.indexOf('>', s + open.length);
    if (gt < 0) break;
    out.push(xml.slice(s, gt + 1));
    i = gt + 1;
  }
  return out;
}

function attr(tagXml: string, name: string): string | null {
  const m = new RegExp(`(?:^|\\s)${name.replace(':', '\\:')}\\s*=\\s*"([^"]*)"`).exec(tagXml);
  return m ? decodeXml(m[1]) : null;
}

/** DrawingML paragraphs → text lines (runs joined, empty paragraphs dropped). */
export function drawingMlParagraphs(xml: string): string[] {
  const out: string[] = [];
  for (const para of elementBodies(xml, 'a:p')) {
    const line = elementBodies(para, 'a:t').map(decodeXml).join('').replace(/\s+/g, ' ').trim();
    if (line) out.push(line);
  }
  return out;
}

/** Resolve a rels Target against the part that owns the rels (`dir` = that part's folder). */
function resolvePart(dir: string, target: string): string {
  const segs = target.startsWith('/') ? [] : dir.split('/').filter(Boolean);
  for (const seg of target.replace(/^\//, '').split('/')) {
    if (seg === '..') segs.pop();
    else if (seg && seg !== '.') segs.push(seg);
  }
  return segs.join('/');
}

/** rId → resolved part name, for the relationships of the part `owner` (e.g. ppt/slides/slide3.xml). */
function relsOf(owner: string, read: (name: string) => string): Map<string, { type: string; part: string }> {
  const slash = owner.lastIndexOf('/');
  const dir = owner.slice(0, slash + 1);
  const relsXml = read(`${dir}_rels/${owner.slice(slash + 1)}.rels`);
  const map = new Map<string, { type: string; part: string }>();
  for (const tag of openTags(relsXml, 'Relationship')) {
    const id = attr(tag, 'Id');
    const target = attr(tag, 'Target');
    if (!id || !target || attr(tag, 'TargetMode') === 'External') continue;
    map.set(id, { type: attr(tag, 'Type') ?? '', part: resolvePart(dir, target) });
  }
  return map;
}

const slideNo = (name: string, re: RegExp): number => Number(re.exec(name)?.[1] ?? NaN);

/** The deck's text, slide by slide, with speaker notes. Throws on a non-ZIP or a ZIP with no slides. */
export function extractPptxTextFromBuffer(buf: Buffer): string {
  const entries = readZipEntries(buf);
  const byName = new Map(entries.map((e) => [e.name, e]));
  const SLIDE = /^ppt\/slides\/slide(\d+)\.xml$/;
  const NOTES = /^ppt\/notesSlides\/notesSlide(\d+)\.xml$/;
  let total = 0;
  const read = (name: string): string => {
    const e = byName.get(name);
    if (!e) return '';
    const data = readEntry(buf, e, Math.min(MAX_PART_BYTES, MAX_TOTAL_BYTES - total));
    if (!data) return '';
    total += data.length;
    return data.toString('utf8');
  };

  const slideParts = entries.map((e) => e.name).filter((n) => SLIDE.test(n));
  if (!slideParts.length) throw new Error('no slides in archive');

  // Order: the deck's own sldIdLst (what the viewer shows), else file numbers.
  const presRels = relsOf('ppt/presentation.xml', read);
  const ordered: string[] = [];
  for (const tag of openTags(read('ppt/presentation.xml'), 'p:sldId')) {
    const part = presRels.get(attr(tag, 'r:id') ?? '')?.part;
    if (part && SLIDE.test(part) && byName.has(part) && !ordered.includes(part)) ordered.push(part);
  }
  const fromDeckOrder = ordered.length > 0;
  const slides = fromDeckOrder
    ? ordered
    : [...slideParts].sort((a, b) => slideNo(a, SLIDE) - slideNo(b, SLIDE));

  // Notes: the slide's own rels name its notes part. Only a slide with NO rels
  // at all (a hand-built archive — every real slide has a layout rel) falls
  // back to the matching file number; a slide whose rels name no notes HAS no
  // notes (python-pptx numbers notes parts in creation order, so notesSlide1
  // can belong to slide 3).
  const notesByNumber = new Map(entries.filter((e) => NOTES.test(e.name)).map((e) => [slideNo(e.name, NOTES), e.name]));
  const blocks: string[] = [];
  slides.forEach((part, idx) => {
    const n = fromDeckOrder ? idx + 1 : slideNo(part, SLIDE);
    const lines = drawingMlParagraphs(read(part));
    const rels = relsOf(part, read);
    let notesPart: string | undefined;
    for (const rel of rels.values()) {
      if (/\/notesSlide$/.test(rel.type) && NOTES.test(rel.part)) { notesPart = rel.part; break; }
    }
    if (rels.size === 0) notesPart = notesByNumber.get(slideNo(part, SLIDE));
    // A notes part repeats the slide's own placeholders (the slide number); keep the body text only.
    const note = notesPart ? drawingMlParagraphs(read(notesPart)).filter((l) => !/^\d+$/.test(l)) : [];
    blocks.push([`Slide ${n}`, ...lines, ...(note.length ? [`Notes: ${note.join(' ')}`] : [])].join('\n'));
  });
  return blocks.join('\n\n');
}
