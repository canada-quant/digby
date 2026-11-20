/**
 * AGT-2 — the dependency-free MIME parser, over recorded-shape messages
 * (Gmail multipart/alternative + quoted-printable + encoded-word subject;
 * Outlook HTML-only base64 windows-1252; Apple Mail nested multipart/mixed
 * with an RFC 2231 filename and a binary attachment) plus targeted edge cases.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  decodeEncodedWords,
  decodeQuotedPrintable,
  htmlToText,
  parseAddressList,
  parseEmail,
  parseHeaders,
  parseParamHeader,
  stripQuotedReply,
} from './mime';

const fixture = (name: string) => readFileSync(join(__dirname, '__fixtures__', name));

describe('parseEmail — recorded shapes', () => {
  it('Gmail reply: prefers text/plain, decodes QP + RFC 2047 subject/name, reads the threading ids', () => {
    const m = parseEmail(fixture('gmail-alternative.eml'));
    expect(m.from).toEqual({ address: 'ana@example.com', name: 'Ana López' });
    expect(m.to).toEqual([{ address: 'digby@digby.example.test', name: 'Digby' }]);
    expect(m.subject).toBe('Re: Trip to Málaga — hotels');
    expect(m.messageId).toBe('<CAF0002-reply@mail.example.com>');
    expect(m.inReplyTo).toBe('<digby-reply-1@digby.example.test>');
    expect(m.references).toEqual(['<CAF0001-root@mail.example.com>', '<digby-reply-1@digby.example.test>']);
    expect(m.textSource).toBe('plain');
    expect(m.text).toContain('Ideally under €200.');
    expect(m.text).not.toContain('=E2'); // soft breaks + escapes decoded
    expect(m.attachments).toEqual([]);
    expect(m.date?.toISOString()).toBe('2026-11-19T17:20:01.000Z');
    // The quoted history comes off for the run.
    const fresh = stripQuotedReply(m.text);
    expect(fresh).toBe('Thanks! Can you also check flights from Lisbon on the 12th? Ideally under €200.\n\nAna');
  });

  it('Outlook HTML-only: base64 windows-1252 → text with script/style/head dropped and entities decoded', () => {
    const m = parseEmail(fixture('outlook-html-only.eml'));
    expect(m.from).toEqual({ address: 'ben.carter@example.org', name: 'Ben Carter' });
    expect(m.textSource).toBe('html');
    expect(m.text).toContain('Can you summarise the Q3 numbers & flag anything odd? Café?');
    expect(m.text).not.toMatch(/alert\(1\)|color:red|<p>/);
    // Outlook's "From: / Sent:" history block is cut.
    expect(stripQuotedReply(m.text)).toBe('Hi Digby,\nCan you summarise the Q3 numbers & flag anything odd? Café?\nBen');
  });

  it('Apple Mail nested multipart/mixed: plain body + attachments (RFC 2231 name, text kept for CSV, binary size only)', () => {
    const m = parseEmail(fixture('apple-mixed-attachments.eml'));
    expect(m.text).toBe('Here is my budget sheet and a screenshot. Does December look OK?');
    expect(m.textSource).toBe('plain');
    expect(m.messageId).toBe('<5A1B2C3D-0000-4000-8000-000000000001@example.net>');
    expect(m.attachments).toHaveLength(2);
    expect(m.attachments[0]).toEqual({ filename: 'résumé budget.csv', contentType: 'text/csv', size: 31, text: 'name,amount\nrent,1200\nfood,450\n' });
    expect(m.attachments[1]).toMatchObject({ filename: 'screenshot.png', contentType: 'image/png', size: 29 });
    expect(m.attachments[1].text).toBeUndefined();
  });

  it('CRLF and LF line endings parse identically', () => {
    const lf = fixture('apple-mixed-attachments.eml').toString('utf8');
    const crlf = Buffer.from(lf.replace(/\n/g, '\r\n'), 'utf8');
    const a = parseEmail(lf);
    const b = parseEmail(crlf);
    expect(b.text).toBe(a.text);
    expect(b.attachments.map((x) => [x.filename, x.size])).toEqual(a.attachments.map((x) => [x.filename, x.size]));
  });
});

describe('parseEmail — edge cases', () => {
  it('single-part 8bit latin1 body decodes by its charset', () => {
    const raw = Buffer.concat([
      Buffer.from('From: x@example.com\nSubject: hi\nContent-Type: text/plain; charset=iso-8859-1\nContent-Transfer-Encoding: 8bit\n\n', 'latin1'),
      Buffer.from([0x63, 0x61, 0x66, 0xe9]), // "café" in latin1
    ]);
    expect(parseEmail(raw).text).toBe('café');
  });

  it('an unknown charset falls back to UTF-8 instead of throwing', () => {
    const raw = 'From: x@example.com\nContent-Type: text/plain; charset=x-made-up\n\nhello ✓';
    expect(parseEmail(raw).text).toBe('hello ✓');
  });

  it('no body, no headers, garbage → an empty result, never a throw', () => {
    expect(parseEmail('').text).toBe('');
    expect(parseEmail('just one line with no headers').from).toBeNull();
    const deep = `Content-Type: multipart/mixed; boundary=b\n\n${'--b\nContent-Type: multipart/mixed; boundary=b\n\n'.repeat(40)}`;
    expect(() => parseEmail(deep)).not.toThrow();
  });

  it('a multipart with a missing boundary parameter yields no body rather than garbage', () => {
    const m = parseEmail('From: x@example.com\nContent-Type: multipart/alternative\n\n--x\nContent-Type: text/plain\n\nhi\n--x--');
    expect(m.text).toBe('');
  });
});

describe('header helpers', () => {
  it('unfolds continuation lines and keeps repeated headers in order', () => {
    const h = parseHeaders('Received: a\n b\nReceived: c\nSubject: one\n\ttwo');
    expect(h.get('received')).toEqual(['a b', 'c']);
    expect(h.get('subject')).toEqual(['one two']);
  });

  it('decodes adjacent encoded words without the whitespace between them', () => {
    expect(decodeEncodedWords('=?UTF-8?Q?caf=C3=A9?= =?UTF-8?Q?_ol=C3=A9?=')).toBe('café olé');
    expect(decodeEncodedWords('=?ISO-8859-1?B?Y2Fm6Q==?=')).toBe('café');
    expect(decodeEncodedWords('plain')).toBe('plain');
  });

  it('quoted-printable: soft line breaks and escapes', () => {
    expect(decodeQuotedPrintable('a=\r\nb=3Dc').toString('utf8')).toBe('ab=c');
  });

  it('params: quotes, case, RFC 2231 continuations', () => {
    expect(parseParamHeader('Text/Plain; Charset="UTF-8"; format=flowed')).toEqual({ value: 'text/plain', params: { charset: 'UTF-8', format: 'flowed' } });
    expect(parseParamHeader('attachment; filename*0="long "; filename*1="name.txt"').params.filename).toBe('long name.txt');
    expect(parseParamHeader("attachment; filename*=iso-8859-1'en'caf%E9.txt").params.filename).toBe('café.txt');
  });

  it('address lists: display names with commas, bare addresses, comments', () => {
    expect(parseAddressList('"Doe, Jane" <JANE@example.com>, bob@example.com (Bob), <c@example.com>')).toEqual([
      { address: 'jane@example.com', name: 'Doe, Jane' },
      { address: 'bob@example.com' },
      { address: 'c@example.com' },
    ]);
  });

  it('htmlToText keeps line structure and decodes numeric entities', () => {
    expect(htmlToText('<p>a&#233;</p><ul><li>one</li><li>two</li></ul>x&nbsp;y&#x2014;z')).toBe('aé\n• one\n• two\nx y—z');
  });

  it('stripQuotedReply leaves an un-quoted message alone and never empties a quote-only reply', () => {
    expect(stripQuotedReply('just a note')).toBe('just a note');
    expect(stripQuotedReply('> only quoted')).toBe('> only quoted');
    expect(stripQuotedReply('top\n\n-----Original Message-----\nold')).toBe('top');
    expect(stripQuotedReply('On Tue, 18 Nov 2026 at 10:00, Digby\n<digby@example.test> wrote:\n> old')).toBe('On Tue, 18 Nov 2026 at 10:00, Digby\n<digby@example.test> wrote:\n> old');
    expect(stripQuotedReply('new text\nOn Tue, 18 Nov 2026 at 10:00, Digby\n<digby@example.test> wrote:\n> old')).toBe('new text');
  });
});
