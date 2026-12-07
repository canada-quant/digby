/**
 * Canvas / generated-document read-back adapter (ported from the main product line).
 *
 * Re-reads the durable row the client fetch path serves after `update_canvas`,
 * `patch_canvas`, or `update_document` and compares the written bytes so tool
 * receipts report verified / mismatch / unverifiable state honestly.
 *
 * Pure lazy Prisma leaf (only `node:crypto` loads eagerly) so account-tools
 * stays safe to import in keyless unit tests without DATABASE_URL.
 */

import { createHash } from 'crypto';

export type ReadBackStatus = 'verified' | 'mismatch' | 'unverifiable';

export interface ReadBackResult {
  status: ReadBackStatus;
  checkedAt: string;
  mismatches: string[];
  observedVersion?: number;
  summary: string;
}

export interface ReadBackDeps {
  readCanvas?: (canvasId: string) => Promise<{ content: string; title: string; version: number } | null>;
  readDocument?: (fileId: string) => Promise<{ data: string; size: number; textContent: string | null } | null>;
}

export const DEFAULT_READBACK_TIMEOUT_MS = 4_000;

export function defaultRuntimeDeps(): ReadBackDeps {
  return {
    readCanvas: async (canvasId) => (await import('../../../config/database')).default.canvasDocument.findUnique({
      where: { id: canvasId },
      select: { content: true, title: true, version: true },
    }),
    readDocument: async (fileId) => (await import('../../../config/database')).default.generatedFile.findUnique({
      where: { id: fileId },
      select: { data: true, size: true, textContent: true },
    }),
  };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('read-back timeout')), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function auditCanvasUpdateReadback(input: {
  canvasId: string;
  expected: { content?: string; title?: string };
  expectedVersion: number;
  timeoutMs?: number;
  now?: Date;
  deps?: ReadBackDeps;
}): Promise<ReadBackResult> {
  const checkedAt = (input.now ?? new Date()).toISOString();
  const timeoutMs = input.timeoutMs ?? DEFAULT_READBACK_TIMEOUT_MS;
  const deps = input.deps ?? defaultRuntimeDeps();
  const read = deps.readCanvas ?? defaultRuntimeDeps().readCanvas!;
  try {
    const row = await withTimeout(read(input.canvasId), timeoutMs);
    if (!row || typeof row !== 'object') {
      return {
        status: 'mismatch', checkedAt, mismatches: ['row_missing'],
        summary: 'Read-back MISMATCH: the canvas row vanished after the update returned success — re-open the canvas and report the discrepancy, never that the update is confirmed.',
      };
    }
    if (typeof row.version === 'number' && row.version > input.expectedVersion) {
      return {
        status: 'verified', checkedAt, mismatches: [], observedVersion: row.version,
        summary: `Read-back verified: this write landed and a NEWER version (v${row.version}) supersedes it — v${row.version} is the stored version; the user sees it after a refresh or reopen, not necessarily in an already-open panel.`,
      };
    }
    const mismatches: string[] = [];
    if (input.expected.content !== undefined && row.content !== input.expected.content) mismatches.push('content');
    if (input.expected.title !== undefined && row.title !== input.expected.title) mismatches.push('title');
    if (mismatches.length > 0) {
      return {
        status: 'mismatch', checkedAt, mismatches,
        ...(typeof row.version === 'number' ? { observedVersion: row.version } : {}),
        summary: `Read-back MISMATCH: the stored canvas row's ${mismatches.join(' + ')} differs from what was written — the canvas the user opens will NOT show this update. Tell the user to re-open or refresh the canvas and to report the discrepancy.`,
      };
    }
    return {
      status: 'verified', checkedAt, mismatches: [],
      ...(typeof row.version === 'number' ? { observedVersion: row.version } : {}),
      summary: `Read-back verified: re-read the stored row and it matches what was written (v${input.expectedVersion}).`,
    };
  } catch {
    return {
      status: 'unverifiable', checkedAt, mismatches: [],
      summary: 'Read-back could not confirm the stored canvas row (read failed or timed out) — the write itself reported success; do not claim the stored version was double-checked.',
    };
  }
}

export async function auditDocumentUpdateReadback(input: {
  fileId: string;
  expected: { bytes: Buffer; textContent?: string | null };
  timeoutMs?: number;
  now?: Date;
  deps?: ReadBackDeps;
}): Promise<ReadBackResult> {
  const checkedAt = (input.now ?? new Date()).toISOString();
  const timeoutMs = input.timeoutMs ?? DEFAULT_READBACK_TIMEOUT_MS;
  const deps = input.deps ?? defaultRuntimeDeps();
  const read = deps.readDocument ?? defaultRuntimeDeps().readDocument!;
  try {
    const row = await withTimeout(read(input.fileId), timeoutMs);
    if (!row || typeof row !== 'object') {
      return {
        status: 'mismatch', checkedAt, mismatches: ['row_missing'],
        summary: 'Read-back MISMATCH: the file row vanished after the update returned success — re-open the file and report the discrepancy, never that the update is confirmed.',
      };
    }
    const stored = Buffer.from(String(row.data ?? ''), 'base64');
    const mismatches: string[] = [];
    if (!stored.equals(input.expected.bytes)) mismatches.push('data');
    if (typeof row.size === 'number' && row.size !== input.expected.bytes.length) mismatches.push('size');
    if (input.expected.textContent !== undefined && input.expected.textContent !== null
      && (row.textContent ?? null) !== input.expected.textContent) mismatches.push('textContent');
    if (mismatches.length > 0) {
      return {
        status: 'mismatch', checkedAt, mismatches,
        summary: `Read-back MISMATCH: the stored file row's ${mismatches.join(' + ')} differs from what was written — the file the user downloads will NOT match this update. Tell the user to re-open the file and to report the discrepancy.`,
      };
    }
    const sha = createHash('sha256').update(stored).digest('hex').slice(0, 12);
    return {
      status: 'verified', checkedAt, mismatches: [],
      summary: `Read-back verified: re-read ${stored.length} bytes from storage (sha256 ${sha}…) — the bytes the download link serves match what was written.`,
    };
  } catch {
    return {
      status: 'unverifiable', checkedAt, mismatches: [],
      summary: 'Read-back could not confirm the stored file row (read failed or timed out) — the write itself reported success; do not claim the stored bytes were double-checked.',
    };
  }
}
