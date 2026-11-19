/**
 * ENG-13 — LSP base-protocol framing (lsp/framing.ts): Content-Length frames
 * encode and decode across split / partial chunks, several messages per chunk,
 * multi-byte UTF-8 cut mid-character, and the bounded recovery paths (junk
 * before a header, an over-cap body, bad JSON, a header with no length).
 */

import { encodeMessage, MessageDecoder } from './framing';

const msg = (n: number, extra: Record<string, unknown> = {}) => ({ jsonrpc: '2.0', id: n, method: 'm', params: { n, ...extra } });

describe('encodeMessage', () => {
  it('frames JSON with a byte (not character) Content-Length', () => {
    const buf = encodeMessage({ text: 'héllo 😀' });
    const s = buf.toString('utf8');
    const body = JSON.stringify({ text: 'héllo 😀' });
    expect(s.startsWith(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n`)).toBe(true);
    expect(Buffer.byteLength(body, 'utf8')).toBeGreaterThan(body.length); // multi-byte really counted
    expect(s.endsWith(body)).toBe(true);
  });
});

describe('MessageDecoder', () => {
  it('decodes one whole frame', () => {
    const d = new MessageDecoder();
    expect(d.push(encodeMessage(msg(1)))).toEqual({ messages: [msg(1)], errors: [] });
    expect(d.bufferedBytes).toBe(0);
  });

  it('decodes a frame fed one byte at a time (header and body split everywhere)', () => {
    const d = new MessageDecoder();
    const frame = encodeMessage(msg(7, { s: 'ünïcødé ✓ 漢字 😀' }));
    const got: unknown[] = [];
    for (let i = 0; i < frame.length; i++) {
      const r = d.push(frame.subarray(i, i + 1));
      expect(r.errors).toEqual([]);
      got.push(...r.messages);
      if (i < frame.length - 1) expect(r.messages).toEqual([]);
    }
    expect(got).toEqual([msg(7, { s: 'ünïcødé ✓ 漢字 😀' })]);
  });

  it('decodes several messages arriving in ONE chunk, and a trailing partial one later', () => {
    const d = new MessageDecoder();
    const third = encodeMessage(msg(3));
    const chunk = Buffer.concat([encodeMessage(msg(1)), encodeMessage(msg(2)), third.subarray(0, 10)]);
    expect(d.push(chunk).messages).toEqual([msg(1), msg(2)]);
    expect(d.bufferedBytes).toBe(10);
    expect(d.push(third.subarray(10)).messages).toEqual([msg(3)]);
  });

  it('a chunk boundary inside the \\r\\n\\r\\n separator still decodes', () => {
    const d = new MessageDecoder();
    const frame = encodeMessage(msg(4));
    const sep = frame.indexOf('\r\n\r\n');
    expect(d.push(frame.subarray(0, sep + 2)).messages).toEqual([]);
    expect(d.push(frame.subarray(sep + 2)).messages).toEqual([msg(4)]);
  });

  it('accepts other headers in any case (Content-Type, content-length)', () => {
    const d = new MessageDecoder();
    const body = JSON.stringify(msg(5));
    const raw = `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
    expect(d.push(raw)).toEqual({ messages: [msg(5)], errors: [] });
  });

  it('skips a banner line printed on stdout before the first header', () => {
    const d = new MessageDecoder();
    const r = d.push(Buffer.concat([Buffer.from('Welcome to bash!\n'), encodeMessage(msg(6))]));
    expect(r.messages).toEqual([msg(6)]);
    expect(r.errors.join(' ')).toMatch(/skipped \d+ bytes of non-protocol output/);
  });

  it('discards an over-cap body WITHOUT buffering it, then keeps decoding', () => {
    const d = new MessageDecoder({ maxMessageBytes: 64 });
    const big = encodeMessage({ jsonrpc: '2.0', method: 'big', params: { s: 'x'.repeat(500) } });
    const errors: string[] = [];
    const messages: unknown[] = [];
    // in three pieces so the skip spans chunks
    for (const piece of [big.subarray(0, 100), big.subarray(100, 300), Buffer.concat([big.subarray(300), encodeMessage(msg(8))])]) {
      const r = d.push(piece);
      errors.push(...r.errors);
      messages.push(...r.messages);
      expect(d.bufferedBytes).toBeLessThan(64);
    }
    expect(errors.join(' ')).toMatch(/over the 64-byte cap/);
    expect(messages).toEqual([msg(8)]);
  });

  it('drops invalid JSON and a header block with no Content-Length, and recovers', () => {
    const d = new MessageDecoder();
    const r = d.push(Buffer.concat([
      Buffer.from('Content-Length: 5\r\n\r\n{nope'),
      Buffer.from('X-Other: 1\r\n\r\n'),
      encodeMessage(msg(9)),
    ]));
    expect(r.messages).toEqual([msg(9)]);
    expect(r.errors).toEqual([
      'discarded a 5-byte message that is not valid JSON',
      'discarded a 10-byte header block with no Content-Length',
    ]);
  });

  it('bounds a header that never ends (endless junk) instead of buffering it forever', () => {
    const d = new MessageDecoder({ maxHeaderBytes: 128 });
    const r = d.push(Buffer.from('y'.repeat(1000)));
    expect(r.messages).toEqual([]);
    expect(r.errors.length).toBe(1);
    expect(d.bufferedBytes).toBeLessThanOrEqual(32);
    expect(d.push(encodeMessage(msg(10))).messages).toEqual([msg(10)]);
  });
});
