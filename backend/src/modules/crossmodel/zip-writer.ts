/**
 * Minimal ZIP writer (roadmap CHAT-12: the deck generator's container).
 *
 * An Office Open XML file (.pptx/.docx/.xlsx) is a ZIP of XML parts. This
 * writes one with Node's own zlib — the twin of the CHAT-8 reader in
 * pptx-extract.ts — so the deck generator needs no new dependency and runs
 * fully offline.
 *
 * Scope is deliberately narrow: classic (non-ZIP64) archives, no data
 * descriptors, no encryption, no comments, ASCII part names. Entries are
 * deflated unless `store` is set (already-compressed media: PNG/JPEG). The
 * timestamp is fixed (1980-01-01, the DOS epoch) so the same input always
 * produces the same bytes — tests can compare archives byte for byte.
 */
import { deflateRawSync } from 'zlib';

export interface ZipInput {
  /** Part name inside the archive, '/'-separated, no leading slash. */
  name: string;
  data: Buffer | string;
  /** Store without compression (method 0) — for already-compressed media. */
  store?: boolean;
}

/** ZIP32 limits: 65,535 entries, 4 GiB per field. Generated decks are far below both. */
const MAX_ENTRIES = 0xffff;
const MAX_FIELD = 0xffffffff;

// DOS date for 1980-01-01 (year 0 since 1980, month 1, day 1), time 00:00:00.
const DOS_DATE = (0 << 9) | (1 << 5) | 1;
const DOS_TIME = 0;

let CRC_TABLE: Uint32Array | null = null;
function crcTable(): Uint32Array {
  if (CRC_TABLE) return CRC_TABLE;
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  CRC_TABLE = t;
  return t;
}

/** CRC-32 (IEEE 802.3), as the ZIP headers require. */
export function crc32(buf: Buffer): number {
  const t = crcTable();
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = t[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Build a ZIP archive from the entries, in the order given. */
export function writeZip(entries: ZipInput[]): Buffer {
  if (entries.length > MAX_ENTRIES) throw new Error(`zip: too many entries (${entries.length})`);
  const seen = new Set<string>();
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    if (!e.name || e.name.startsWith('/') || e.name.includes('\\') || seen.has(e.name)) {
      throw new Error(`zip: invalid or duplicate entry name "${e.name}"`);
    }
    seen.add(e.name);
    const raw = typeof e.data === 'string' ? Buffer.from(e.data, 'utf8') : e.data;
    const method = e.store ? 0 : 8;
    const data = method === 8 ? deflateRawSync(raw) : raw;
    if (raw.length > MAX_FIELD || data.length > MAX_FIELD || offset > MAX_FIELD) {
      throw new Error('zip: entry too large for a ZIP32 archive');
    }
    const name = Buffer.from(e.name, 'utf8');
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header signature
    local.writeUInt16LE(20, 4); // version needed to extract (2.0)
    local.writeUInt16LE(0, 6); // general purpose flags
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28); // extra field length

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // central directory header signature
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed to extract
    central.writeUInt16LE(0, 8); // flags
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    // extra (30), comment (32), disk (34), internal attrs (36), external attrs (38) stay 0
    central.writeUInt32LE(offset, 42);

    locals.push(local, name, data);
    centrals.push(central, name);
    offset += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // end of central directory signature
  eocd.writeUInt16LE(entries.length, 8); // entries on this disk
  eocd.writeUInt16LE(entries.length, 10); // entries total
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}
