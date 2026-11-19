/**
 * PPTX → text (roadmap CHAT-8: "PPTX uploads aren't read").
 *
 * A .pptx is a ZIP of XML parts. Slide text lives in `ppt/slides/slideN.xml`
 * (DrawingML runs `<a:t>` grouped in paragraphs `<a:p>`), speaker notes in
 * `ppt/notesSlides/notesSlideN.xml`. This reads the ZIP central directory with
 * Node's own zlib — no new dependency — and returns the slides in order:
 *
 *   Slide 1
 *   <paragraph>
 *   <paragraph>
 *   Notes: <speaker notes>
 *
 * Bounded against hostile archives: only stored/deflate entries, at most 2,000
 * entries, at most 8 MB inflated per XML part and 64 MB in total; anything else
 * is skipped, never trusted.
 */
import { inflateRawSync } from 'zlib';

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
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    entries.push({ name, method, compressedSize, uncompressedSize, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** Inflate one entry, or null when it is unsupported or over the size bounds. */
function readEntry(buf: Buffer, e: ZipEntry): Buffer | null {
  if (e.uncompressedSize > MAX_PART_BYTES) return null;
  const lo = e.localOffset;
  if (lo + 30 > buf.length || buf.readUInt32LE(lo) !== 0x04034b50) return null;
  const start = lo + 30 + buf.readUInt16LE(lo + 26) + buf.readUInt16LE(lo + 28);
  const data = buf.subarray(start, start + e.compressedSize);
  if (e.method === 0) return data.length <= MAX_PART_BYTES ? Buffer.from(data) : null;
  if (e.method === 8) {
    try { return inflateRawSync(data, { maxOutputLength: MAX_PART_BYTES }); } catch { return null; }
  }
  return null;
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    }
    return XML_ENTITIES[e.toLowerCase()] ?? '';
  });
}

/** DrawingML paragraphs → text lines (runs joined, empty paragraphs dropped). */
export function drawingMlParagraphs(xml: string): string[] {
  const out: string[] = [];
  for (const para of xml.match(/<a:p\b[\s\S]*?<\/a:p>/g) ?? []) {
    const runs = [...para.matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)].map(m => decodeXml(m[1]));
    const line = runs.join('').replace(/\s+/g, ' ').trim();
    if (line) out.push(line);
  }
  return out;
}

const slideNo = (name: string, re: RegExp): number => Number(re.exec(name)?.[1] ?? NaN);

/** The deck's text, slide by slide, with speaker notes. Throws on a non-ZIP. */
export function extractPptxTextFromBuffer(buf: Buffer): string {
  const entries = readZipEntries(buf);
  const SLIDE = /^ppt\/slides\/slide(\d+)\.xml$/;
  const NOTES = /^ppt\/notesSlides\/notesSlide(\d+)\.xml$/;
  let total = 0;
  const read = (e: ZipEntry): string => {
    const data = readEntry(buf, e);
    if (!data || total + data.length > MAX_TOTAL_BYTES) return '';
    total += data.length;
    return data.toString('utf8');
  };
  const notes = new Map<number, string[]>();
  for (const e of entries.filter(x => NOTES.test(x.name))) {
    // A notes part repeats the slide's own placeholders; keep the body text only.
    const lines = drawingMlParagraphs(read(e)).filter(l => !/^\d+$/.test(l));
    if (lines.length) notes.set(slideNo(e.name, NOTES), lines);
  }
  const slides = entries
    .filter(x => SLIDE.test(x.name))
    .sort((a, b) => slideNo(a.name, SLIDE) - slideNo(b.name, SLIDE));
  if (!slides.length) throw new Error('no slides in archive');
  const blocks: string[] = [];
  for (const e of slides) {
    const n = slideNo(e.name, SLIDE);
    const lines = drawingMlParagraphs(read(e));
    const note = notes.get(n);
    blocks.push([`Slide ${n}`, ...lines, ...(note ? [`Notes: ${note.join(' ')}`] : [])].join('\n'));
  }
  return blocks.join('\n\n');
}
