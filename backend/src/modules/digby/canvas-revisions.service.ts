/**
 * Canvas Revision History (SOTA Phase 4B).
 *
 * Persists version snapshots for any `CanvasDocument` in `ContextStoreEntry`
 * (`[canvasId, 'canvas-revisions'] / 'history'`) without requiring a Prisma
 * schema migration. Supports listing revisions and 1-click restoring any prior
 * version (creating a new monotonic version so history stays append-only).
 */

import prisma from '../../config/database';
import logger from '../../utils/logger';
import { storeGet, storePut } from './memory/context-store';
import { stripPgUnsafe } from './memory/text-utils';

export const CANVAS_REVISIONS_KEY = 'history';
export const MAX_CANVAS_REVISIONS = 25;
const MAX_REVISION_CONTENT_CHARS = 250_000;

export interface CanvasRevisionEntry {
  version: number;
  title: string;
  type: string;
  language: string | null;
  content: string;
  savedAt: string;
  savedBy: 'user' | 'assistant' | 'restore';
}

interface CanvasRevisionsDoc {
  v: 1;
  revisions: CanvasRevisionEntry[];
}

export function canvasRevisionsNamespace(canvasId: string): string[] {
  return [canvasId, 'canvas-revisions'];
}

function parseDoc(raw: unknown): CanvasRevisionsDoc {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { v: 1, revisions: [] };
  }
  const list = Array.isArray((raw as any).revisions) ? (raw as any).revisions : [];
  const revisions: CanvasRevisionEntry[] = [];
  for (const r of list) {
    if (!r || typeof r !== 'object') continue;
    const ver = Number((r as any).version);
    if (!Number.isInteger(ver) || ver < 1) continue;
    revisions.push({
      version: ver,
      title: String((r as any).title ?? ''),
      type: String((r as any).type ?? 'document'),
      language: typeof (r as any).language === 'string' ? (r as any).language : null,
      content: String((r as any).content ?? ''),
      savedAt: typeof (r as any).savedAt === 'string' ? (r as any).savedAt : new Date().toISOString(),
      savedBy: (r as any).savedBy === 'assistant' || (r as any).savedBy === 'restore' ? (r as any).savedBy : 'user',
    });
  }
  revisions.sort((a, b) => a.version - b.version);
  return { v: 1, revisions: revisions.slice(-MAX_CANVAS_REVISIONS) };
}

/** Pure helper — upsert a version snapshot into the bounded history list. */
export function appendRevisionToDoc(
  doc: CanvasRevisionsDoc,
  entry: Omit<CanvasRevisionEntry, 'savedAt'> & { savedAt?: string },
): CanvasRevisionsDoc {
  const safeContent = stripPgUnsafe(String(entry.content ?? '')).slice(0, MAX_REVISION_CONTENT_CHARS);
  const nextEntry: CanvasRevisionEntry = {
    version: entry.version,
    title: stripPgUnsafe(String(entry.title ?? '')).slice(0, 300),
    type: stripPgUnsafe(String(entry.type ?? 'document')).slice(0, 40),
    language: entry.language ? stripPgUnsafe(String(entry.language)).slice(0, 40) : null,
    content: safeContent,
    savedAt: entry.savedAt ?? new Date().toISOString(),
    savedBy: entry.savedBy,
  };
  const filtered = doc.revisions.filter((r) => r.version !== nextEntry.version);
  filtered.push(nextEntry);
  filtered.sort((a, b) => a.version - b.version);
  return { v: 1, revisions: filtered.slice(-MAX_CANVAS_REVISIONS) };
}

/** Record one or more revision snapshots for a canvas (best-effort). */
export async function recordCanvasRevisions(
  canvasId: string,
  entries: Array<Omit<CanvasRevisionEntry, 'savedAt'> & { savedAt?: string }>,
): Promise<boolean> {
  if (!canvasId || !entries.length) return false;
  if (!(prisma as any)?.contextStoreEntry?.findUnique || !(prisma as any)?.contextStoreEntry?.upsert) {
    return false;
  }
  try {
    const ns = canvasRevisionsNamespace(canvasId);
    let doc = parseDoc(await storeGet<unknown>(ns, CANVAS_REVISIONS_KEY));
    for (const e of entries) {
      doc = appendRevisionToDoc(doc, e);
    }
    await storePut(ns, CANVAS_REVISIONS_KEY, doc as unknown as Record<string, unknown>);
    return true;
  } catch (err: any) {
    logger.warn(`canvas-revisions: failed to record revision for ${canvasId}: ${err?.message ?? err}`);
    return false;
  }
}

/** List recorded revisions newest-first. */
export async function listCanvasRevisions(canvasId: string): Promise<CanvasRevisionEntry[]> {
  if (!canvasId) return [];
  const doc = parseDoc(await storeGet<unknown>(canvasRevisionsNamespace(canvasId), CANVAS_REVISIONS_KEY));
  return [...doc.revisions].sort((a, b) => b.version - a.version);
}

/** Look up a single recorded revision by version number. */
export async function getCanvasRevision(
  canvasId: string,
  version: number,
): Promise<CanvasRevisionEntry | null> {
  if (!canvasId || !Number.isInteger(version) || version < 1) return null;
  const doc = parseDoc(await storeGet<unknown>(canvasRevisionsNamespace(canvasId), CANVAS_REVISIONS_KEY));
  return doc.revisions.find((r) => r.version === version) ?? null;
}
