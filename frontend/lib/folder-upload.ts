/**
 * Client-side native folder intake & pure-TS ZIP packer (Phase 1 consolidation).
 *
 * Shared across plain chats, coding sessions, and supervisor chats:
 *  - Drag-and-drop directory walking via `webkitGetAsEntry()` — captures ALL
 *    entries synchronously BEFORE the first `await`, loops `readEntries()`
 *    until empty (defeating Chrome's 100-entry chunk limit), constructs
 *    relative paths cleanly from `entry.name` (avoiding leading-slash
 *    `entry.fullPath`), and prunes `.git`/`.digby`/`.env*`/`node_modules`
 *    BEFORE reading a single secret byte from disk.
 *  - `<input type="file" webkitdirectory>` folder picker collector.
 *  - Zero-dependency CRC32 store-mode PKZIP builder (`packFolderToZipFile`)
 *    producing a standard `.zip` File uploaded via multipart `FormData`.
 */

import {
  normalizeUploadRelPath,
  classifyUploadPath,
  sanitizeArchiveRootName,
} from './upload-path-policy';

export const CLIENT_MAX_FOLDER_FILES = 600;
export const CLIENT_MAX_FOLDER_BYTES = 30 * 1024 * 1024; // leaves headroom under 32 MiB server cap
export const CLIENT_MAX_FOLDER_FILE_BYTES = 10 * 1024 * 1024;

export interface SkippedUploadEntry {
  path: string;
  reason: string;
  category: 'security' | 'secret' | 'ignored' | 'oversize' | 'invalid';
}

export interface CollectedFolderFile {
  relPath: string;
  file: File;
}

export interface CollectedFolder {
  rootName: string;
  files: CollectedFolderFile[];
  totalBytes: number;
  skipped: SkippedUploadEntry[];
  skippedCount: number;
  truncatedError?: string;
}

export interface DroppedPayload {
  looseFiles: File[];
  folders: CollectedFolder[];
}

// Minimal structural types for browser FileSystemEntry API (non-standard DOM).
export interface FsEntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (cb: (f: File) => void, errCb?: (err: unknown) => void) => void;
  createReader?: () => {
    readEntries: (cb: (entries: FsEntryLike[]) => void, errCb?: (err: unknown) => void) => void;
  };
}

function readAllDirectoryEntries(dir: FsEntryLike): Promise<FsEntryLike[]> {
  return new Promise((resolve, reject) => {
    if (!dir.createReader) {
      resolve([]);
      return;
    }
    const reader = dir.createReader();
    const out: FsEntryLike[] = [];
    const nextBatch = () => {
      reader.readEntries(
        (batch) => {
          if (!batch || batch.length === 0) {
            resolve(out);
            return;
          }
          out.push(...batch);
          nextBatch();
        },
        (err) => reject(err),
      );
    };
    nextBatch();
  });
}

function entryToFile(entry: FsEntryLike): Promise<File> {
  return new Promise((resolve, reject) => {
    if (!entry.file) {
      reject(new Error(`Entry "${entry.name}" cannot be read as a file`));
      return;
    }
    entry.file(resolve, reject);
  });
}

async function collectDirectoryEntry(rootEntry: FsEntryLike): Promise<CollectedFolder> {
  const rootName = sanitizeArchiveRootName(rootEntry.name || 'folder');
  const files: CollectedFolderFile[] = [];
  const skipped: SkippedUploadEntry[] = [];
  const seenKeys = new Set<string>();
  let skippedCount = 0;
  let totalBytes = 0;
  let truncatedError: string | undefined;

  const pushSkipped = (path: string, reason: string, category: SkippedUploadEntry['category']) => {
    skippedCount++;
    if (skipped.length < 50) skipped.push({ path, reason, category });
  };

  const walk = async (dir: FsEntryLike, prefixSegments: string[]): Promise<void> => {
    if (truncatedError) return;
    const children = await readAllDirectoryEntries(dir);
    for (const child of children) {
      if (truncatedError) return;
      const segs = [...prefixSegments, child.name];
      const rawRel = segs.join('/');
      const norm = normalizeUploadRelPath(rawRel);
      if (!norm.ok) {
        pushSkipped(rawRel, norm.reason, 'invalid');
        continue;
      }
      const verdict = classifyUploadPath(norm.segments, child.isDirectory);
      if (verdict.action === 'skip') {
        pushSkipped(norm.relPath, verdict.reason, verdict.category);
        continue;
      }
      if (child.isDirectory) {
        await walk(child, norm.segments);
      } else if (child.isFile) {
        if (files.length >= CLIENT_MAX_FOLDER_FILES) {
          truncatedError = `Folder "${rootName}" has more than ${CLIENT_MAX_FOLDER_FILES} files after excluding build/dependency folders.`;
          return;
        }
        if (seenKeys.has(norm.collisionKey)) {
          pushSkipped(norm.relPath, 'duplicate or case-colliding path', 'invalid');
          continue;
        }
        let f: File;
        try {
          f = await entryToFile(child);
        } catch {
          pushSkipped(norm.relPath, 'could not read file (locked or cloud placeholder)', 'invalid');
          continue;
        }
        if (f.size > CLIENT_MAX_FOLDER_FILE_BYTES) {
          pushSkipped(norm.relPath, `file exceeds ${Math.round(CLIENT_MAX_FOLDER_FILE_BYTES / (1024 * 1024))} MB limit`, 'oversize');
          continue;
        }
        if (totalBytes + f.size > CLIENT_MAX_FOLDER_BYTES) {
          truncatedError = `Folder "${rootName}" exceeds the ${Math.round(CLIENT_MAX_FOLDER_BYTES / (1024 * 1024))} MB folder upload limit.`;
          return;
        }
        seenKeys.add(norm.collisionKey);
        totalBytes += f.size;
        files.push({ relPath: norm.relPath, file: f });
      }
    }
  };

  await walk(rootEntry, [rootName]);
  return { rootName, files, totalBytes, skipped, skippedCount, truncatedError };
}

/**
 * Synchronously snapshot all dropped items before any `await`, then walk any
 * dropped directories recursively. Safe across Chrome, Safari, Firefox, and WKWebView.
 */
export async function extractDroppedPayload(dataTransfer: DataTransfer): Promise<DroppedPayload> {
  const items = dataTransfer.items ? Array.from(dataTransfer.items) : [];
  const entries: Array<{ entry: FsEntryLike | null; fallbackFile: File | null }> = [];

  // CRITICAL: synchronous capture before the first `await`!
  for (const item of items) {
    if (item.kind !== 'file') continue;
    const webkitEntry =
      typeof (item as unknown as { webkitGetAsEntry?: () => FsEntryLike | null }).webkitGetAsEntry === 'function'
        ? (item as unknown as { webkitGetAsEntry: () => FsEntryLike | null }).webkitGetAsEntry()
        : null;
    entries.push({ entry: webkitEntry, fallbackFile: item.getAsFile() });
  }

  if (entries.length === 0) {
    return { looseFiles: Array.from(dataTransfer.files || []), folders: [] };
  }

  const looseFiles: File[] = [];
  const folders: CollectedFolder[] = [];

  for (const { entry, fallbackFile } of entries) {
    if (entry && entry.isDirectory) {
      folders.push(await collectDirectoryEntry(entry));
    } else if (entry && entry.isFile) {
      try {
        looseFiles.push(await entryToFile(entry));
      } catch {
        if (fallbackFile) looseFiles.push(fallbackFile);
      }
    } else if (fallbackFile) {
      looseFiles.push(fallbackFile);
    }
  }

  return { looseFiles, folders };
}

/**
 * Collect files from `<input type="file" webkitdirectory>`, preserving relative
 * paths and pruning `.git`/`.digby`/`.env*`/`node_modules` client-side.
 */
export function collectDirectoryInputFiles(fileList: FileList | File[]): CollectedFolder | null {
  const raw = Array.from(fileList);
  if (raw.length === 0) return null;

  const firstRel = (raw[0] as File & { webkitRelativePath?: string }).webkitRelativePath || raw[0].name;
  const rootName = sanitizeArchiveRootName(firstRel.split('/')[0] || 'folder');

  const files: CollectedFolderFile[] = [];
  const skipped: SkippedUploadEntry[] = [];
  const seenKeys = new Set<string>();
  let skippedCount = 0;
  let totalBytes = 0;
  let truncatedError: string | undefined;

  const pushSkipped = (path: string, reason: string, category: SkippedUploadEntry['category']) => {
    skippedCount++;
    if (skipped.length < 50) skipped.push({ path, reason, category });
  };

  for (const f of raw) {
    const rawRel = ((f as File & { webkitRelativePath?: string }).webkitRelativePath || `${rootName}/${f.name}`).replace(/^\/+/, '');
    const norm = normalizeUploadRelPath(rawRel);
    if (!norm.ok) {
      pushSkipped(rawRel, norm.reason, 'invalid');
      continue;
    }
    const verdict = classifyUploadPath(norm.segments, false);
    if (verdict.action === 'skip') {
      pushSkipped(norm.relPath, verdict.reason, verdict.category);
      continue;
    }
    if (seenKeys.has(norm.collisionKey)) {
      pushSkipped(norm.relPath, 'duplicate or case-colliding path', 'invalid');
      continue;
    }
    if (f.size > CLIENT_MAX_FOLDER_FILE_BYTES) {
      pushSkipped(norm.relPath, `file exceeds ${Math.round(CLIENT_MAX_FOLDER_FILE_BYTES / (1024 * 1024))} MB limit`, 'oversize');
      continue;
    }
    if (files.length >= CLIENT_MAX_FOLDER_FILES) {
      truncatedError = `Folder "${rootName}" has more than ${CLIENT_MAX_FOLDER_FILES} files after excluding build/dependency folders.`;
      break;
    }
    if (totalBytes + f.size > CLIENT_MAX_FOLDER_BYTES) {
      truncatedError = `Folder "${rootName}" exceeds the ${Math.round(CLIENT_MAX_FOLDER_BYTES / (1024 * 1024))} MB folder upload limit.`;
      break;
    }
    seenKeys.add(norm.collisionKey);
    totalBytes += f.size;
    files.push({ relPath: norm.relPath, file: f });
  }

  return { rootName, files, totalBytes, skipped, skippedCount, truncatedError };
}

// ── Pure-TS CRC-32 + PKZIP store-mode packer (zero dependencies) ─────────────

let CRC_TABLE: Uint32Array | null = null;
function crcTable(): Uint32Array {
  if (CRC_TABLE) return CRC_TABLE;
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  CRC_TABLE = t;
  return t;
}

export function crc32Bytes(buf: Uint8Array): number {
  const t = crcTable();
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = t[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const DOS_DATE = (0 << 9) | (1 << 5) | 1;
const DOS_TIME = 0;
const UTF8_FLAG = 0x0800;

/**
 * Pack a collected folder into a standard PKZIP store-mode `.zip` File so the
 * browser transmits ONE clean multipart archive rather than hundreds of JSON
 * base64 requests. Server re-validates and deflates/sanitizes into the durable archive.
 */
export async function packFolderToZipFile(folder: CollectedFolder): Promise<File> {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;

  // Read all files cleanly before assembling bytes.
  const loaded: Array<{ relPath: string; bytes: Uint8Array }> = [];
  for (const item of folder.files) {
    const ab = await item.file.arrayBuffer();
    loaded.push({ relPath: item.relPath, bytes: new Uint8Array(ab) });
  }

  for (const { relPath, bytes } of loaded) {
    const name = enc.encode(relPath);
    const crc = crc32Bytes(bytes);

    const local = new Uint8Array(30);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, UTF8_FLAG, true);
    lv.setUint16(8, 0, true); // method 0 = store
    lv.setUint16(10, DOS_TIME, true);
    lv.setUint16(12, DOS_DATE, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, bytes.byteLength, true);
    lv.setUint32(22, bytes.byteLength, true);
    lv.setUint16(26, name.byteLength, true);
    lv.setUint16(28, 0, true);

    const central = new Uint8Array(46);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, UTF8_FLAG, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, DOS_TIME, true);
    cv.setUint16(14, DOS_DATE, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, bytes.byteLength, true);
    cv.setUint32(24, bytes.byteLength, true);
    cv.setUint16(28, name.byteLength, true);
    cv.setUint32(42, offset, true);

    locals.push(local, name, bytes);
    centrals.push(central, name);
    offset += 30 + name.byteLength + bytes.byteLength;
  }

  let cdSize = 0;
  for (const c of centrals) cdSize += c.byteLength;

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, loaded.length, true);
  ev.setUint16(10, loaded.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const parts = [...locals, ...centrals, eocd];
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.byteLength;
  }

  return new File([out], `${folder.rootName}.zip`, { type: 'application/zip' });
}
