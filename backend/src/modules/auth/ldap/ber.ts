/**
 * BER — the subset of ASN.1 Basic Encoding Rules that LDAPv3 needs (RFC 4511
 * §5.1, X.690). Written here so directory sign-in adds no npm dependency.
 *
 * WHAT IS SUPPORTED, AND WHAT IS REFUSED
 *   - Single-octet identifiers only. LDAP never uses the high-tag-number form
 *     (tag number >= 31), so an identifier of 0x1f/0x3f/... is refused rather
 *     than half-parsed.
 *   - Definite lengths only, in the short form or a long form of at most four
 *     length octets. RFC 4511 forbids the indefinite form; a 5+-octet length
 *     could only describe a message no directory sends.
 *   - Encoding always uses the minimal length form and minimal two's-complement
 *     integers (DER-style), which is what every server accepts.
 *
 * DECODING IS BOUNDED. `readElement` takes a maximum element size and throws
 * before it waits for (or allocates) more than that, so a hostile or broken
 * server cannot make the client buffer an unbounded message. An incomplete
 * element returns null — the caller waits for more bytes — and malformed input
 * throws BerError, never returns a partial value.
 */

export class BerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BerError';
  }
}

// Universal tags used by LDAP.
export const BER_BOOLEAN = 0x01;
export const BER_INTEGER = 0x02;
export const BER_OCTET_STRING = 0x04;
export const BER_NULL = 0x05;
export const BER_ENUMERATED = 0x0a;
export const BER_SEQUENCE = 0x30;
export const BER_SET = 0x31;

/** One decoded TLV. `value` is a view onto the input buffer (not a copy). */
export interface BerElement {
  /** The identifier octet, e.g. 0x30 for SEQUENCE or 0x61 for a BindResponse. */
  tag: number;
  constructed: boolean;
  tagClass: 'universal' | 'application' | 'context' | 'private';
  tagNumber: number;
  /** Contents octets. */
  value: Buffer;
  /** Header + contents: how many bytes this element occupied. */
  byteLength: number;
}

const CLASSES = ['universal', 'application', 'context', 'private'] as const;

// ── Encoding ────────────────────────────────────────────────────────────────

/** A definite length, minimal form. */
export function encodeLength(length: number): Buffer {
  if (!Number.isInteger(length) || length < 0) throw new BerError(`invalid length ${length}`);
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  let n = length;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n = Math.floor(n / 256);
  }
  if (bytes.length > 4) throw new BerError(`length ${length} is too large to encode`);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

export function encodeTLV(tag: number, value: Buffer): Buffer {
  if (!Number.isInteger(tag) || tag < 0 || tag > 0xff || (tag & 0x1f) === 0x1f) {
    throw new BerError(`unsupported tag 0x${tag.toString(16)}`);
  }
  return Buffer.concat([Buffer.from([tag]), encodeLength(value.length), value]);
}

/** Minimal two's-complement INTEGER (or ENUMERATED, with tag 0x0a). */
export function encodeInteger(n: number, tag: number = BER_INTEGER): Buffer {
  if (!Number.isSafeInteger(n)) throw new BerError(`integer ${n} is not a safe integer`);
  const bytes: number[] = [];
  let v = n;
  // Emit little-endian bytes until the remaining value is pure sign extension
  // AND the top bit of the last emitted byte already carries that sign.
  for (;;) {
    const byte = ((v % 256) + 256) % 256;
    bytes.unshift(byte);
    v = Math.floor(v / 256);
    if ((v === 0 && (byte & 0x80) === 0) || (v === -1 && (byte & 0x80) !== 0)) break;
  }
  return encodeTLV(tag, Buffer.from(bytes));
}

export function encodeEnumerated(n: number): Buffer {
  return encodeInteger(n, BER_ENUMERATED);
}

export function encodeBoolean(b: boolean, tag: number = BER_BOOLEAN): Buffer {
  return encodeTLV(tag, Buffer.from([b ? 0xff : 0x00]));
}

/** OCTET STRING; a JS string is encoded as UTF-8 (LDAPString, RFC 4511 §4.1.2). */
export function encodeOctetString(s: string | Buffer, tag: number = BER_OCTET_STRING): Buffer {
  return encodeTLV(tag, Buffer.isBuffer(s) ? s : Buffer.from(s, 'utf8'));
}

export function encodeNull(tag: number = BER_NULL): Buffer {
  return encodeTLV(tag, Buffer.alloc(0));
}

export function encodeSequence(children: Buffer[], tag: number = BER_SEQUENCE): Buffer {
  return encodeTLV(tag, Buffer.concat(children));
}

export function encodeSet(children: Buffer[], tag: number = BER_SET): Buffer {
  return encodeTLV(tag, Buffer.concat(children));
}

// ── Decoding ────────────────────────────────────────────────────────────────

/**
 * Read one element starting at `offset`.
 *
 * Returns null when `buf` does not yet hold the whole element (read more and
 * call again). Throws BerError on malformed input or when the element would
 * exceed `maxElementBytes`.
 */
export function readElement(buf: Buffer, offset = 0, maxElementBytes = Number.MAX_SAFE_INTEGER): BerElement | null {
  if (offset >= buf.length) return null;
  const tag = buf[offset];
  if ((tag & 0x1f) === 0x1f) throw new BerError(`high-tag-number identifier 0x${tag.toString(16)} is not used by LDAP`);
  if (offset + 1 >= buf.length) return null;

  const first = buf[offset + 1];
  let length: number;
  let headerBytes: number;
  if (first < 0x80) {
    length = first;
    headerBytes = 2;
  } else {
    const n = first & 0x7f;
    if (n === 0) throw new BerError('indefinite length is forbidden in LDAP (RFC 4511 §5.1)');
    if (n > 4) throw new BerError(`a ${n}-octet length is larger than any LDAP message`);
    if (offset + 2 + n > buf.length) return null;
    length = 0;
    for (let i = 0; i < n; i++) length = length * 256 + buf[offset + 2 + i];
    headerBytes = 2 + n;
  }

  if (headerBytes + length > maxElementBytes) {
    throw new BerError(`element of ${headerBytes + length} bytes exceeds the ${maxElementBytes}-byte limit`);
  }
  const end = offset + headerBytes + length;
  if (end > buf.length) return null;

  return {
    tag,
    constructed: (tag & 0x20) !== 0,
    tagClass: CLASSES[tag >> 6],
    tagNumber: tag & 0x1f,
    value: buf.subarray(offset + headerBytes, end),
    byteLength: headerBytes + length,
  };
}

/** Every element inside a constructed value. Trailing garbage or a truncated child throws. */
export function readChildren(value: Buffer): BerElement[] {
  const out: BerElement[] = [];
  let offset = 0;
  while (offset < value.length) {
    const el = readElement(value, offset);
    if (!el) throw new BerError('truncated element inside a constructed value');
    out.push(el);
    offset += el.byteLength;
  }
  return out;
}

/** INTEGER / ENUMERATED contents → number. Refuses values outside the safe-integer range. */
export function decodeInteger(el: BerElement): number {
  const v = el.value;
  if (v.length === 0) throw new BerError('empty INTEGER');
  if (v.length > 6) throw new BerError('INTEGER too large');
  // Seeding with -1 sign-extends a negative value through the loop.
  let n = v[0] & 0x80 ? -1 : 0;
  for (const byte of v) n = n * 256 + byte;
  return n;
}

export function decodeBoolean(el: BerElement): boolean {
  if (el.value.length !== 1) throw new BerError('BOOLEAN must be one octet');
  return el.value[0] !== 0;
}

export function decodeString(el: BerElement): string {
  return el.value.toString('utf8');
}

/** Assert an element's tag, with a readable error. */
export function expectTag(el: BerElement | undefined, tag: number, what: string): BerElement {
  if (!el) throw new BerError(`missing ${what}`);
  if (el.tag !== tag) {
    throw new BerError(`expected ${what} (tag 0x${tag.toString(16)}), got tag 0x${el.tag.toString(16)}`);
  }
  return el;
}
