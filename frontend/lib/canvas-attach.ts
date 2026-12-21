/**
 * Inline canvas cards (Digby Frontier redesign, 2026-10-06): which assistant
 * answer produced which canvas. Canvases are saved during a run and the
 * answer row persists at its end, so a canvas belongs to the FIRST assistant
 * row created at or after it (within a bounded window — a file someone made
 * by hand long before the next answer is never pinned to it). Pure.
 */
export interface AttachableMessage { id: string; role: string; createdAt?: string | null }
export interface AttachableCanvas { id: string; createdAt?: string | null }

/** Anything older than this before the next answer is not that answer's file. */
export const CANVAS_ATTACH_WINDOW_MS = 30 * 60 * 1000;
/** Clock skew allowance between the canvas save and the answer row stamp. */
const SKEW_MS = 5_000;

export function attachCanvasesToMessages<C extends AttachableCanvas>(
  messages: readonly AttachableMessage[],
  canvases: readonly C[],
): Map<string, C[]> {
  const out = new Map<string, C[]>();
  const answers = messages
    .filter((m) => m.role === 'assistant' && m.createdAt && Number.isFinite(Date.parse(m.createdAt)))
    .map((m) => ({ id: m.id, t: Date.parse(m.createdAt as string) }))
    .sort((a, b) => a.t - b.t);
  for (const c of canvases) {
    if (!c.createdAt) continue;
    const ct = Date.parse(c.createdAt);
    if (!Number.isFinite(ct)) continue;
    const hit = answers.find((a) => a.t >= ct - SKEW_MS);
    if (!hit || hit.t - ct > CANVAS_ATTACH_WINDOW_MS) continue;
    const list = out.get(hit.id) ?? [];
    list.push(c);
    out.set(hit.id, list);
  }
  return out;
}

export interface UpsertableCanvas {
  id: string;
  title: string;
  type: 'document' | 'code' | 'html' | 'react' | 'mermaid';
  language?: string | null;
  content: string;
  version: number;
  updatedAt?: string;
  createdAt?: string;
}

/**
 * Merge an incoming live SSE `canvas` event into the page's canvas list.
 * When `update_canvas` or `patch_canvas` pushes an updated version of an
 * already-open canvas (same `id`), replace it in place (preserving its
 * original `createdAt` so inline message cards stay pinned) instead of
 * appending a duplicate row.
 */
export function upsertCanvasItem<T extends UpsertableCanvas>(
  prev: readonly T[],
  incoming: {
    id?: string;
    title?: string;
    type?: string;
    language?: string | null;
    content?: string;
    version?: number;
    createdAt?: string;
    updatedAt?: string;
  },
  fallbackId: string,
  nowIso: string = new Date().toISOString(),
): { canvases: T[]; id: string } {
  const id = (typeof incoming.id === 'string' && incoming.id.trim()) || fallbackId;
  const idx = prev.findIndex((c) => c.id === id);
  if (idx !== -1) {
    const cur = prev[idx];
    const next = prev.slice();
    next[idx] = {
      ...cur,
      title: typeof incoming.title === 'string' && incoming.title.trim() ? incoming.title : cur.title,
      type: (incoming.type || cur.type) as T['type'],
      language: incoming.language !== undefined ? incoming.language : cur.language,
      content: typeof incoming.content === 'string' ? incoming.content : cur.content,
      version: typeof incoming.version === 'number' && Number.isFinite(incoming.version) ? incoming.version : cur.version + 1,
      updatedAt: incoming.updatedAt || nowIso,
    };
    return { canvases: next, id };
  }
  const created = {
    id,
    title: incoming.title || 'Untitled',
    type: (incoming.type || 'document') as T['type'],
    language: incoming.language ?? null,
    content: incoming.content || '',
    version: typeof incoming.version === 'number' && Number.isFinite(incoming.version) ? incoming.version : 1,
    createdAt: incoming.createdAt || nowIso,
    ...(incoming.updatedAt ? { updatedAt: incoming.updatedAt } : {}),
  } as T;
  return { canvases: [...prev, created], id };
}
