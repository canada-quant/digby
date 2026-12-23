/**
 * Regression pin: checklist checkbox glyphs (☐/☑/☒/□/◻) must survive
 * toWinAnsi() as printable ASCII box markers in generated PDFs instead of
 * being stripped as pictograph emoji or emitted as '?'.
 */
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import zlib from 'zlib';
import { PDFDocument } from 'pdf-lib';
import { generateDocument, toWinAnsi } from './document-generator';

function inflatePdfStreams(buffer: Buffer): string {
  const chunks: string[] = [];
  let i = 0;
  for (;;) {
    const s = buffer.indexOf(Buffer.from('stream\n'), i);
    if (s === -1) break;
    const start = s + 7;
    const end = buffer.indexOf(Buffer.from('endstream'), start);
    if (end === -1) break;
    try {
      chunks.push(zlib.inflateSync(buffer.subarray(start, end)).toString('latin1'));
    } catch { /* not a deflated stream — skip */ }
    i = end + 9;
  }
  return chunks.join('\n');
}

function pdfStreamsContainText(streams: string, text: string): boolean {
  const hex = Buffer.from(text, 'latin1').toString('hex').toUpperCase();
  return streams.includes(`(${text})`) || streams.includes(hex);
}

function pdfStreamsCarryBoxMarker(streams: string): boolean {
  return pdfStreamsContainText(streams, '[') && pdfStreamsContainText(streams, ']');
}

describe('toWinAnsi — checklist checkbox glyphs', () => {
  it('transliterates the box family to printable ASCII instead of stripping it', () => {
    expect(toWinAnsi('\u2610 Storage water')).toBe('[ ] Storage water');
    expect(toWinAnsi('\u2611 packed')).toBe('[x] packed');
    expect(toWinAnsi('\u2612 skip')).toBe('[x] skip');
    expect(toWinAnsi('\u25A1 square')).toBe('[ ] square');
    expect(toWinAnsi('\u25FB rounded')).toBe('[ ] rounded');
  });

  it('still strips true pictograph emoji while keeping WinAnsi punctuation', () => {
    expect(toWinAnsi('Café 🚀 launch')).toBe('Café  launch');
    expect(toWinAnsi('⚠ \u26A0')).toBe('[!] [!]');
    expect(toWinAnsi('Alpha — Beta → Gamma')).toBe('Alpha — Beta -> Gamma');
  });
});

describe('generateDocument — PDF checklist keeps its checkboxes', () => {
  it('draws the box marker into the PDF text layer for ☐ list items', async () => {
    const content = [
      '## 1. Water',
      '',
      '- ☐ Storage water — ___ L total',
      '- ☐ Purification tablets or water filter',
      '',
      '- ☑ Already packed',
    ].join('\n');
    const doc = await generateDocument({ filename: 'checklist.pdf', title: 'Shopping Checklist', content });
    expect(doc.format).toBe('pdf');
    const loaded = await PDFDocument.load(doc.buffer);
    expect(loaded.getPageCount()).toBeGreaterThanOrEqual(1);
    const streams = inflatePdfStreams(doc.buffer);
    expect(pdfStreamsCarryBoxMarker(streams)).toBe(true);
    expect(pdfStreamsContainText(streams, '[x]')).toBe(true);
    expect(pdfStreamsContainText(streams, '?')).toBe(false);
    expect(doc.textContent).toContain('☐ Storage water');
  });
});
