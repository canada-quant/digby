/**
 * A minimal tar writer / reader (ENG-11 tree sync). Pure Node, no dependency
 * and no local `tar` binary: the backend image is Alpine (busybox tar) while
 * remote targets run GNU tar, and the sync must not depend on either's quirks.
 *
 * Writer: POSIX ustar, with a pax extended header ('x', `path=`) for names that
 * do not fit the 100+155 ustar fields; regular files, directories, symlinks;
 * padded to a whole 10240-byte record. Reader: ustar / pax 'x' path / GNU 'L'
 * long names; regular files and symlinks are returned, everything else is
 * skipped. Entry names are relative and are validated by the CALLER before
 * anything touches the disk (tree-sync.ts safeRelPath).
 */

export interface TarEntryIn {
  name: string;
  type: 'file' | 'dir' | 'symlink';
  data?: Buffer;
  mode?: number;
  mtimeSec?: number;
  linkTarget?: string;
}

export interface TarEntryOut {
  name: string;
  type: 'file' | 'symlink';
  data: Buffer;
  mode: number;
  mtimeSec: number;
  linkTarget?: string;
}

const BLOCK = 512;
const RECORD = 10240;

function octal(n: number, width: number): string {
  // width includes the trailing NUL
  return n.toString(8).padStart(width - 1, '0') + '\0';
}

function header(name: string, prefix: string, opts: { size: number; mode: number; mtimeSec: number; typeflag: string; linkname?: string }): Buffer {
  const h = Buffer.alloc(BLOCK, 0);
  h.write(name, 0, 100, 'utf8');
  h.write(octal(opts.mode & 0o7777, 8), 100, 8, 'ascii');
  h.write(octal(0, 8), 108, 8, 'ascii'); // uid
  h.write(octal(0, 8), 116, 8, 'ascii'); // gid
  h.write(octal(opts.size, 12), 124, 12, 'ascii');
  h.write(octal(Math.max(0, Math.floor(opts.mtimeSec)), 12), 136, 12, 'ascii');
  h.write('        ', 148, 8, 'ascii'); // checksum placeholder
  h.write(opts.typeflag, 156, 1, 'ascii');
  if (opts.linkname) h.write(opts.linkname, 157, 100, 'utf8');
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  if (prefix) h.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += h[i];
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return h;
}

/** Split a path into ustar (prefix, name) or null when it does not fit. */
function splitUstar(p: string): { prefix: string; name: string } | null {
  if (Buffer.byteLength(p) <= 100) return { prefix: '', name: p };
  for (let i = p.length - 1; i > 0; i--) {
    if (p[i] !== '/') continue;
    const prefix = p.slice(0, i);
    const name = p.slice(i + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100 && name.length > 0) return { prefix, name };
  }
  return null;
}

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body) + 1;
  for (;;) {
    const s = `${len}${body}`;
    const actual = Buffer.byteLength(s);
    if (actual === len) return s;
    len = actual;
  }
}

function padTo(buf: Buffer[], size: number): void {
  const rem = size % BLOCK;
  if (rem) buf.push(Buffer.alloc(BLOCK - rem, 0));
}

export function writeTar(entries: TarEntryIn[]): Buffer {
  const out: Buffer[] = [];
  for (const e of entries) {
    const isDir = e.type === 'dir';
    const nm = isDir && !e.name.endsWith('/') ? `${e.name}/` : e.name;
    const data = e.type === 'file' ? (e.data ?? Buffer.alloc(0)) : Buffer.alloc(0);
    const mode = e.mode ?? (isDir ? 0o755 : 0o644);
    const mtimeSec = e.mtimeSec ?? Math.floor(Date.now() / 1000);
    const typeflag = e.type === 'file' ? '0' : isDir ? '5' : '2';
    let split = splitUstar(nm);
    const longLink = e.type === 'symlink' && Buffer.byteLength(e.linkTarget ?? '') > 100;
    if (!split || longLink) {
      let pax = '';
      if (!split) pax += paxRecord('path', nm);
      if (longLink) pax += paxRecord('linkpath', e.linkTarget ?? '');
      const paxBuf = Buffer.from(pax, 'utf8');
      out.push(header('PaxHeader', '', { size: paxBuf.length, mode: 0o644, mtimeSec, typeflag: 'x' }), paxBuf);
      padTo(out, paxBuf.length);
      split = split ?? { prefix: '', name: nm.slice(-100) };
    }
    out.push(header(split.name, split.prefix, {
      size: data.length, mode, mtimeSec, typeflag,
      linkname: e.type === 'symlink' ? (longLink ? '' : (e.linkTarget ?? '')) : undefined,
    }));
    if (data.length) { out.push(data); padTo(out, data.length); }
  }
  out.push(Buffer.alloc(BLOCK * 2, 0));
  let total = out.reduce((n, b) => n + b.length, 0);
  const rem = total % RECORD;
  if (rem) { out.push(Buffer.alloc(RECORD - rem, 0)); total += RECORD - rem; }
  return Buffer.concat(out, total);
}

function cstr(buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len);
  const nul = slice.indexOf(0);
  return (nul >= 0 ? slice.subarray(0, nul) : slice).toString('utf8');
}

function parseOctal(buf: Buffer, start: number, len: number): number {
  // GNU base-256 for big numbers (high bit set)
  if (buf[start] & 0x80) {
    let v = 0;
    for (let i = start + 1; i < start + len; i++) v = v * 256 + buf[i];
    return v;
  }
  const s = cstr(buf, start, len).trim();
  return s ? parseInt(s, 8) : 0;
}

function parsePax(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < data.length) {
    const sp = data.indexOf(0x20, i);
    if (sp < 0) break;
    const len = parseInt(data.subarray(i, sp).toString('ascii'), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const rec = data.subarray(sp + 1, i + len - 1).toString('utf8');
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

export function readTar(buf: Buffer, opts: { maxEntries?: number } = {}): TarEntryOut[] {
  const out: TarEntryOut[] = [];
  let off = 0;
  let pendingPath: string | null = null;
  let pendingLink: string | null = null;
  const max = opts.maxEntries ?? 200_000;
  while (off + BLOCK <= buf.length) {
    const h = buf.subarray(off, off + BLOCK);
    if (h.every((b) => b === 0)) break;
    const size = parseOctal(h, 124, 12);
    const typeflag = String.fromCharCode(h[156] || 0x30);
    const dataStart = off + BLOCK;
    const data = buf.subarray(dataStart, dataStart + size);
    off = dataStart + Math.ceil(size / BLOCK) * BLOCK;
    if (typeflag === 'x') {
      const pax = parsePax(data);
      if (pax.path) pendingPath = pax.path;
      if (pax.linkpath) pendingLink = pax.linkpath;
      continue;
    }
    if (typeflag === 'g') continue;
    if (typeflag === 'L') { pendingPath = cstr(data, 0, data.length); continue; }
    if (typeflag === 'K') { pendingLink = cstr(data, 0, data.length); continue; }
    const prefix = cstr(h, 345, 155);
    const nameField = cstr(h, 0, 100);
    const name = pendingPath ?? (prefix ? `${prefix}/${nameField}` : nameField);
    const linkTarget = pendingLink ?? cstr(h, 157, 100);
    pendingPath = null; pendingLink = null;
    const mode = parseOctal(h, 100, 8);
    const mtimeSec = parseOctal(h, 136, 12);
    if (typeflag === '0' || typeflag === '\0' || typeflag === '7') {
      out.push({ name: name.replace(/^\.\//, ''), type: 'file', data: Buffer.from(data), mode, mtimeSec });
    } else if (typeflag === '2') {
      out.push({ name: name.replace(/^\.\//, ''), type: 'symlink', data: Buffer.alloc(0), mode, mtimeSec, linkTarget });
    }
    if (out.length >= max) break;
  }
  return out;
}
