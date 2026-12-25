import { deflateRawSync } from 'zlib';
import { writeZip, crc32 } from './zip-writer';
import {
  ArchiveValidationError,
  validateAndSanitizeZipArchive,
  listCleanArchiveEntries,
  readCleanArchiveEntry,
  searchCleanArchive,
} from './archive-upload.service';

/** Helper to craft raw malicious ZIPs with custom central/local headers for security fuzzing. */
function buildRawZip(
  entries: Array<{
    name: string;
    localName?: string;
    data: Buffer;
    method?: number;
    flags?: number;
    declaredUncompressed?: number;
    crcOverride?: number;
    versionMadeBy?: number;
    externalAttr?: number;
    overlapNext?: boolean;
  }>,
): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  let prevOffset = 0;

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const method = e.method ?? 8;
    const flags = e.flags ?? 0;
    const compressed = method === 8 ? deflateRawSync(e.data) : e.data;
    const nameBuf = Buffer.from(e.name, 'utf8');
    const localNameBuf = Buffer.from(e.localName ?? e.name, 'utf8');
    const crc = e.crcOverride ?? crc32(e.data);
    const uncompressedSize = e.declaredUncompressed ?? e.data.length;

    const myOffset = e.overlapNext && i > 0 ? prevOffset : offset;
    if (!(e.overlapNext && i > 0)) {
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(flags, 6);
      local.writeUInt16LE(method, 8);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(compressed.length, 18);
      local.writeUInt32LE(uncompressedSize, 22);
      local.writeUInt16LE(localNameBuf.length, 26);
      local.writeUInt16LE(0, 28);
      locals.push(local, localNameBuf, compressed);
      prevOffset = offset;
      offset += 30 + localNameBuf.length + compressed.length;
    }

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(e.versionMadeBy ?? 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(uncompressedSize, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(e.externalAttr ?? 0, 38);
    central.writeUInt32LE(myOffset, 42);
    centrals.push(central, nameBuf);
  }

  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

describe('archive-upload.service (Phase 1 hardened folder/ZIP validator)', () => {
  it('validates a normal folder archive, strips .git/.env/node_modules, rebuilds clean ZIP, and supports read/search', () => {
    const raw = writeZip([
      { name: 'demo-app/README.md', data: '# Demo App\nHello Digby!\n' },
      { name: 'demo-app/src/index.ts', data: 'export const greet = (n: string) => `Hi ${n}`;\n' },
      { name: 'demo-app/.env', data: 'SECRET_KEY=super-secret-value\n' },
      { name: 'demo-app/.git/config', data: '[core]\nfsmonitor = evil.sh\n' },
      { name: 'demo-app/.digby/secrets/key', data: 'should-not-survive\n' },
      { name: 'demo-app/node_modules/lodash/index.js', data: 'module.exports = {};' },
      { name: 'demo-app/.DS_Store', data: Buffer.from([0x00, 0x01, 0x02]) },
    ]);

    const res = validateAndSanitizeZipArchive(raw, 'demo-app.zip');
    expect(res.filename).toBe('demo-app.zip');
    expect(res.manifest.rootName).toBe('demo-app');
    expect(res.manifest.fileCount).toBe(2);
    expect(res.manifest.entries.map((e) => e.path)).toEqual([
      'demo-app/README.md',
      'demo-app/src/index.ts',
    ]);
    expect(res.manifest.skippedCount).toBe(5);
    // Rebuilt clean ZIP must NEVER contain secret bytes or .git/.env!
    expect(res.cleanZip.toString('utf8')).not.toContain('super-secret-value');
    expect(res.cleanZip.toString('utf8')).not.toContain('fsmonitor');

    // On-demand listing, reading, and search against the clean stored ZIP:
    const tree = listCleanArchiveEntries(res.cleanZip, res.filename);
    expect(tree.fileCount).toBe(2);
    const entry = readCleanArchiveEntry(res.cleanZip, 'demo-app/src/index.ts');
    expect(entry.ok).toBe(true);
    if (entry.ok) {
      expect(entry.isText).toBe(true);
      expect(entry.bytes.toString('utf8')).toContain('export const greet');
    }
    const hits = searchCleanArchive(res.cleanZip, 'GREET');
    expect(hits.hits).toEqual([
      { path: 'demo-app/src/index.ts', line: 1, snippet: 'export const greet = (n: string) => `Hi ${n}`;' },
    ]);
  });

  it('rejects zip-slip path traversal entries', () => {
    const raw = buildRawZip([{ name: '../evil.sh', data: Buffer.from('echo pwned') }]);
    expect(() => validateAndSanitizeZipArchive(raw, 'bad.zip')).toThrow(ArchiveValidationError);
  });

  it('rejects encrypted ZIP entries', () => {
    const raw = buildRawZip([{ name: 'a.txt', data: Buffer.from('secret'), flags: 0x01 }]);
    expect(() => validateAndSanitizeZipArchive(raw, 'enc.zip')).toThrow(/Encrypted/);
  });

  it('rejects local-vs-central filename differential (parser differential attack)', () => {
    const raw = buildRawZip([{ name: 'innocent.txt', localName: '../evil.txt', data: Buffer.from('hi') }]);
    expect(() => validateAndSanitizeZipArchive(raw, 'diff.zip')).toThrow(/filename mismatch/);
  });

  it('rejects overlapping-entry ZIP bombs (Fifield zbsm class)', () => {
    // Entry 1 declares compressedSize overlapping Entry 2's valid local header!
    const e1Name = Buffer.from('a.txt', 'utf8');
    const e2Name = Buffer.from('b.txt', 'utf8');
    const e2Data = Buffer.from('hello');
    const e2Local = Buffer.alloc(30);
    e2Local.writeUInt32LE(0x04034b50, 0);
    e2Local.writeUInt16LE(20, 4);
    e2Local.writeUInt16LE(0, 8);
    e2Local.writeUInt32LE(crc32(e2Data), 14);
    e2Local.writeUInt32LE(e2Data.length, 18);
    e2Local.writeUInt32LE(e2Data.length, 22);
    e2Local.writeUInt16LE(e2Name.length, 26);

    const e2Full = Buffer.concat([e2Local, e2Name, e2Data]);
    // Entry 1's raw stored data literally encompasses Entry 2's local header + data
    const e1Data = Buffer.concat([Buffer.from('pad'), e2Full]);
    const e1Local = Buffer.alloc(30);
    e1Local.writeUInt32LE(0x04034b50, 0);
    e1Local.writeUInt16LE(20, 4);
    e1Local.writeUInt16LE(0, 8);
    e1Local.writeUInt32LE(crc32(e1Data), 14);
    e1Local.writeUInt32LE(e1Data.length, 18);
    e1Local.writeUInt32LE(e1Data.length, 22);
    e1Local.writeUInt16LE(e1Name.length, 26);

    const e1Offset = 0;
    const e2Offset = 30 + e1Name.length + 3; // inside e1's data!
    const locals = Buffer.concat([e1Local, e1Name, e1Data]);

    const mkCd = (name: Buffer, data: Buffer, offset: number) => {
      const c = Buffer.alloc(46);
      c.writeUInt32LE(0x02014b50, 0);
      c.writeUInt16LE(20, 4);
      c.writeUInt16LE(20, 6);
      c.writeUInt16LE(0, 10);
      c.writeUInt32LE(crc32(data), 16);
      c.writeUInt32LE(data.length, 20);
      c.writeUInt32LE(data.length, 24);
      c.writeUInt16LE(name.length, 28);
      c.writeUInt32LE(offset, 42);
      return Buffer.concat([c, name]);
    };
    const cd = Buffer.concat([mkCd(e1Name, e1Data, e1Offset), mkCd(e2Name, e2Data, e2Offset)]);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(2, 8);
    eocd.writeUInt16LE(2, 10);
    eocd.writeUInt32LE(cd.length, 12);
    eocd.writeUInt32LE(locals.length, 16);
    const raw = Buffer.concat([locals, cd, eocd]);

    expect(() => validateAndSanitizeZipArchive(raw, 'overlap.zip')).toThrow(/overlapping entries/);
  });

  it('rejects high-ratio zip bombs (actual decompressed ratio > 100:1)', () => {
    // 2 MB of zeros compresses to ~2 KB (~1000:1 ratio).
    const bomb = Buffer.alloc(2 * 1024 * 1024, 0x41);
    const raw = writeZip([{ name: 'bomb.txt', data: bomb }]);
    expect(() => validateAndSanitizeZipArchive(raw, 'bomb.zip')).toThrow(/compression ratio/);
  });

  it('rejects lying declared uncompressed sizes', () => {
    const raw = buildRawZip([
      { name: 'lie.txt', data: Buffer.from('hello world'), declaredUncompressed: 5 },
    ]);
    expect(() => validateAndSanitizeZipArchive(raw, 'lie.zip')).toThrow(/size mismatch/);
  });

  it('rejects CRC-32 mismatch', () => {
    const raw = buildRawZip([
      { name: 'badcrc.txt', data: Buffer.from('hello'), crcOverride: 0xdeadbeef },
    ]);
    expect(() => validateAndSanitizeZipArchive(raw, 'crc.zip')).toThrow(/CRC-32/);
  });

  it('rejects case-fold collisions and file-vs-directory prefix collisions', () => {
    const caseCollide = buildRawZip([
      { name: 'app/Readme.md', data: Buffer.from('a') },
      { name: 'app/readme.md', data: Buffer.from('b') },
    ]);
    expect(() => validateAndSanitizeZipArchive(caseCollide, 'case.zip')).toThrow(/Duplicate or case-colliding/);

    const prefixCollide = buildRawZip([
      { name: 'app/src', data: Buffer.from('file') },
      { name: 'app/src/index.ts', data: Buffer.from('nested') },
    ]);
    expect(() => validateAndSanitizeZipArchive(prefixCollide, 'prefix.zip')).toThrow(/File\/directory path collision/);
  });

  it('skips Unix symlink entries cleanly instead of materializing them', () => {
    const symlinkMode = (0o120777 << 16) >>> 0;
    const raw = buildRawZip([
      { name: 'app/link', data: Buffer.from('/etc/passwd'), versionMadeBy: (3 << 8) | 20, externalAttr: symlinkMode },
      { name: 'app/real.txt', data: Buffer.from('safe') },
    ]);
    const res = validateAndSanitizeZipArchive(raw, 'sym.zip');
    expect(res.manifest.entries.map((e) => e.path)).toEqual(['app/real.txt']);
    expect(res.manifest.skippedCount).toBe(1);
    expect(res.manifest.skipped[0]?.reason).toContain('symlink');
  });

  it('accepts GP bit-3 streaming ZIPs with 16-byte (macOS Finder / zip CLI) and 12-byte data descriptors', () => {
    function buildBit3Zip(withSignature: boolean, corruptDescriptor = false): Buffer {
      const nameBuf = Buffer.from('proj/hello.txt', 'utf8');
      const data = Buffer.from('hello from macOS Finder zip!\n');
      const compressed = deflateRawSync(data);
      const crc = crc32(data);

      // Local header has bit 3 set (0x08) and zeroed crc/sizes
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(0x08, 6);
      local.writeUInt16LE(8, 8);
      local.writeUInt32LE(0, 14);
      local.writeUInt32LE(0, 18);
      local.writeUInt32LE(0, 22);
      local.writeUInt16LE(nameBuf.length, 26);

      const desc = Buffer.alloc(withSignature ? 16 : 12);
      let off = 0;
      if (withSignature) {
        desc.writeUInt32LE(0x08074b50, 0);
        off = 4;
      }
      desc.writeUInt32LE(corruptDescriptor ? 0x12345678 : crc, off);
      desc.writeUInt32LE(compressed.length, off + 4);
      desc.writeUInt32LE(data.length, off + 8);

      const localBlock = Buffer.concat([local, nameBuf, compressed, desc]);

      const central = Buffer.alloc(46);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE(20, 4);
      central.writeUInt16LE(20, 6);
      central.writeUInt16LE(0x08, 8);
      central.writeUInt16LE(8, 10);
      central.writeUInt32LE(crc, 16);
      central.writeUInt32LE(compressed.length, 20);
      central.writeUInt32LE(data.length, 24);
      central.writeUInt16LE(nameBuf.length, 28);
      central.writeUInt32LE(0, 42);
      const cd = Buffer.concat([central, nameBuf]);

      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(1, 8);
      eocd.writeUInt16LE(1, 10);
      eocd.writeUInt32LE(cd.length, 12);
      eocd.writeUInt32LE(localBlock.length, 16);
      return Buffer.concat([localBlock, cd, eocd]);
    }

    const res16 = validateAndSanitizeZipArchive(buildBit3Zip(true), 'finder.zip');
    expect(res16.manifest.fileCount).toBe(1);
    expect(res16.manifest.entries[0]?.path).toBe('proj/hello.txt');

    const res12 = validateAndSanitizeZipArchive(buildBit3Zip(false), 'stream.zip');
    expect(res12.manifest.fileCount).toBe(1);

    expect(() => validateAndSanitizeZipArchive(buildBit3Zip(true, true), 'bad-desc.zip'))
      .toThrow(/data descriptor/);
  });

  it('handles 0-byte deflated empty files (e.g., __init__.py) cleanly as text across validate/list/read/search', () => {
    const raw = writeZip([
      { name: 'pkg/__init__.py', data: Buffer.alloc(0) },
      { name: 'pkg/main.py', data: 'print("ok")\n' },
    ]);
    const res = validateAndSanitizeZipArchive(raw, 'pkg.zip');
    expect(res.manifest.fileCount).toBe(2);
    const tree = listCleanArchiveEntries(res.cleanZip, res.filename);
    const initEntry = tree.entries.find((e) => e.path === 'pkg/__init__.py');
    expect(initEntry).toEqual({ path: 'pkg/__init__.py', size: 0, isText: true });

    const readEmpty = readCleanArchiveEntry(res.cleanZip, 'pkg/__init__.py');
    expect(readEmpty.ok).toBe(true);
    if (readEmpty.ok) {
      expect(readEmpty.bytes.length).toBe(0);
      expect(readEmpty.isText).toBe(true);
    }

    const hits = searchCleanArchive(res.cleanZip, 'print');
    expect(hits.hits).toHaveLength(1);
    expect(hits.filesScanned).toBe(2);
  });

  it('hard-strips embedded bare git repositories (HEAD + objects/ + refs/) even without a .git name', () => {
    const raw = writeZip([
      { name: 'proj/README.md', data: '# Clean\n' },
      { name: 'proj/evil-bare/HEAD', data: 'ref: refs/heads/main\n' },
      { name: 'proj/evil-bare/config', data: '[core]\nfsmonitor = pwn.sh\n' },
      { name: 'proj/evil-bare/objects/info/packs', data: '' },
      { name: 'proj/evil-bare/refs/heads/main', data: 'deadbeef\n' },
    ]);
    const res = validateAndSanitizeZipArchive(raw, 'bare.zip');
    expect(res.manifest.entries.map((e) => e.path)).toEqual(['proj/README.md']);
    expect(res.manifest.skippedCount).toBe(4);
    expect(res.cleanZip.toString('utf8')).not.toContain('fsmonitor');
  });

  it('rejects Unicode case-fold collisions like ſ (U+017F) vs s', () => {
    const raw = buildRawZip([
      { name: 'app/ſrc.txt', data: Buffer.from('a') },
      { name: 'app/src.txt', data: Buffer.from('b') },
    ]);
    expect(() => validateAndSanitizeZipArchive(raw, 'fold.zip')).toThrow(/Duplicate or case-colliding/);
  });

  it('rejects header-masked (bit 13) and strong-encrypted (bit 6) ZIP entries', () => {
    const raw = buildRawZip([{ name: 'a.txt', data: Buffer.from('hi'), flags: 0x2000 }]);
    expect(() => validateAndSanitizeZipArchive(raw, 'masked.zip')).toThrow(/Encrypted or header-masked/);
  });
});
