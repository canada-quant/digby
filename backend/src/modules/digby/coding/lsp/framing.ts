/**
 * LSP base protocol framing (ENG-13): JSON-RPC 2.0 messages over a byte stream,
 * each preceded by a `Content-Length: <bytes>\r\n\r\n` header block.
 *
 * The decoder is incremental (chunks split anywhere, several messages per chunk)
 * and bounded: a header block longer than `maxHeaderBytes` or a body longer than
 * `maxMessageBytes` is reported and discarded, never buffered. Bytes before a
 * header (a login shell's banner, a stray log line on stdout) are skipped, so one
 * noisy line does not wedge the stream.
 *
 * Pure leaf: Buffer only.
 */

/** The largest message body the decoder keeps (a references result on a big repo stays far below this). */
export const LSP_MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
/** The largest header block (the protocol defines two short headers). */
export const LSP_MAX_HEADER_BYTES = 8 * 1024;

const HEADER_END = Buffer.from('\r\n\r\n', 'ascii');
const CONTENT_LENGTH_RE = /(?:^|\n)[ \t]*content-length[ \t]*:[ \t]*(\d+)[ \t]*\r?(?:\n|$)/i;
/** A protocol header line ("Content-Type: …"). */
const HEADER_LINE_RE = /^[A-Za-z][\w-]*[ \t]*:/;
/** How a header block can start — a junk run's tail is kept only if it may be the start of one. */
const HEADER_STARTS = ['content-length:', 'content-type:'];

/** Frame one JSON-RPC message. */
export function encodeMessage(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body]);
}

export interface DecodeResult {
  messages: unknown[];
  /** One line per discarded header / body / junk run (never throws). */
  errors: string[];
}

export class MessageDecoder {
  private buf: Buffer = Buffer.alloc(0);
  /** Bytes of an over-cap body still to discard. */
  private skip = 0;
  private readonly maxMessageBytes: number;
  private readonly maxHeaderBytes: number;

  constructor(opts: { maxMessageBytes?: number; maxHeaderBytes?: number } = {}) {
    this.maxMessageBytes = opts.maxMessageBytes ?? LSP_MAX_MESSAGE_BYTES;
    this.maxHeaderBytes = opts.maxHeaderBytes ?? LSP_MAX_HEADER_BYTES;
  }

  /** Bytes held while waiting for the rest of a message. */
  get bufferedBytes(): number { return this.buf.length; }

  push(chunk: Buffer | string): DecodeResult {
    const out: DecodeResult = { messages: [], errors: [] };
    let data = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (this.skip > 0) {
      const n = Math.min(this.skip, data.length);
      this.skip -= n;
      data = data.subarray(n);
    }
    if (data.length) this.buf = this.buf.length ? Buffer.concat([this.buf, data]) : Buffer.from(data);

    for (;;) {
      if (this.skip > 0) {
        const n = Math.min(this.skip, this.buf.length);
        this.skip -= n;
        this.buf = this.buf.subarray(n);
        if (this.skip > 0) break;
      }
      if (!this.buf.length) break;
      const end = this.buf.indexOf(HEADER_END);
      if (end < 0) {
        if (this.buf.length > this.maxHeaderBytes) this.resync(out);
        break;
      }
      if (end > this.maxHeaderBytes) {
        // A long junk run that happens to end in a blank line: keep only what follows a real header start.
        this.resync(out);
        continue;
      }
      const header = this.buf.subarray(0, end).toString('latin1');
      const m = CONTENT_LENGTH_RE.exec(header);
      if (!m) {
        out.errors.push(`discarded a ${end}-byte header block with no Content-Length`);
        this.buf = this.buf.subarray(end + HEADER_END.length);
        continue;
      }
      const junk = header.slice(0, m.index).split(/\r?\n/).filter((l) => l.trim() && !HEADER_LINE_RE.test(l));
      if (junk.length) out.errors.push(`skipped ${junk.join('\n').length} bytes of non-protocol output before a header`);
      const len = Number(m[1]);
      const bodyStart = end + HEADER_END.length;
      if (!Number.isSafeInteger(len) || len > this.maxMessageBytes) {
        out.errors.push(`discarded a ${m[1]}-byte message (over the ${this.maxMessageBytes}-byte cap)`);
        this.buf = this.buf.subarray(bodyStart);
        this.skip = Number.isSafeInteger(len) ? len : 0;
        continue;
      }
      if (this.buf.length < bodyStart + len) break; // wait for the rest of the body
      const body = this.buf.subarray(bodyStart, bodyStart + len);
      this.buf = this.buf.subarray(bodyStart + len);
      try {
        out.messages.push(JSON.parse(body.toString('utf8')));
      } catch {
        out.errors.push(`discarded a ${len}-byte message that is not valid JSON`);
      }
    }
    // Never keep a large backing buffer alive for a small tail.
    if (this.buf.length && this.buf.byteOffset > 64 * 1024) this.buf = Buffer.from(this.buf);
    return out;
  }

  /** Drop bytes up to the next plausible header start (or all but a short tail that may hold one). */
  private resync(out: DecodeResult): void {
    const text = this.buf.toString('latin1');
    const next = text.slice(1).search(/content-length\s*:/i);
    if (next >= 0) {
      out.errors.push(`skipped ${next + 1} bytes of non-protocol output`);
      this.buf = this.buf.subarray(next + 1);
      return;
    }
    // Keep only a tail that could be the first bytes of a header split across chunks ("Content-Le").
    const lower = text.toLowerCase();
    let keep = 0;
    for (const start of HEADER_STARTS) {
      for (let k = Math.min(start.length - 1, lower.length); k > keep; k--) {
        if (lower.endsWith(start.slice(0, k))) { keep = k; break; }
      }
    }
    out.errors.push(`skipped ${this.buf.length - keep} bytes of non-protocol output`);
    this.buf = Buffer.from(this.buf.subarray(this.buf.length - keep));
  }
}
