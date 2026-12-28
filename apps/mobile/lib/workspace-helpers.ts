/**
 * Pure helpers for the right-hand chat WorkspacePanel drawer — mirroring:
 *   - frontend/lib/workspace-sections.ts (tab ids & canonical order)
 *   - frontend/lib/worktree-sort.ts (Recent vs A–Z directory sorting)
 *   - frontend/app/digby/components/ChatFilesSection.tsx (unified newest-first list)
 */

import type {
  CanvasDocumentSummary,
  ChatFileMeta,
  CodingPlanTodo,
  GeneratedFileMeta,
  WorktreeTreeEntry,
} from '@digby/api';

export type WorkspaceTabId = 'overview' | 'files' | 'schedules' | 'browser' | 'settings';
export type WorktreeSortMode = 'recent' | 'name';

export function workspaceTabsForChat(opts: { hasWorkspace: boolean }): WorkspaceTabId[] {
  const tabs: WorkspaceTabId[] = [];
  if (opts.hasWorkspace) tabs.push('overview');
  tabs.push('files', 'schedules', 'browser', 'settings');
  return tabs;
}

export type UnifiedChatFile =
  | {
      kind: 'canvas';
      key: string;
      id: string;
      title: string;
      subtitle: string;
      updatedAt: number;
      canvas: CanvasDocumentSummary;
    }
  | {
      kind: 'upload';
      key: string;
      id: string;
      title: string;
      subtitle: string;
      updatedAt: number;
      file: ChatFileMeta;
    }
  | {
      kind: 'generated';
      key: string;
      id: string;
      title: string;
      subtitle: string;
      updatedAt: number;
      file: GeneratedFileMeta;
    };

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

function epochOf(iso?: string | null): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

export function mergeChatFiles(input: {
  uploads: ChatFileMeta[];
  generated: GeneratedFileMeta[];
  canvases: CanvasDocumentSummary[];
}): UnifiedChatFile[] {
  const out: UnifiedChatFile[] = [];

  for (const c of input.canvases) {
    out.push({
      kind: 'canvas',
      key: `canvas:${c.id}`,
      id: c.id,
      title: c.title || 'Untitled',
      subtitle: [c.language || c.type || 'document', `v${c.version || 1}`].filter(Boolean).join(' · '),
      updatedAt: epochOf(c.updatedAt || c.createdAt),
      canvas: c,
    });
  }

  for (const f of input.uploads) {
    out.push({
      kind: 'upload',
      key: `upload:${f.id}`,
      id: f.id,
      // Defensive: the server row's filename is a required string, but a
      // malformed/legacy row must never reach a render-path `title.toLowerCase()`
      // (or the sort below) as undefined — that throws a TypeError and crashes
      // the Files tab (ticket 441c71f6).
      title: (typeof f.filename === 'string' && f.filename) || 'Untitled',
      subtitle: `${formatBytes(f.sizeBytes)}`,
      updatedAt: epochOf(f.createdAt),
      file: f,
    });
  }

  for (const g of input.generated) {
    out.push({
      kind: 'generated',
      key: `generated:${g.id}`,
      id: g.id,
      title: (typeof g.title === 'string' && g.title) || (typeof g.filename === 'string' && g.filename) || 'Untitled',
      subtitle: [g.format?.toUpperCase(), formatBytes(g.sizeBytes)].filter(Boolean).join(' · '),
      updatedAt: epochOf(g.createdAt),
      file: g,
    });
  }

  out.sort((a, b) => b.updatedAt - a.updatedAt || (a.title || '').localeCompare(b.title || ''));
  return out;
}

export function sortWorktreeEntries(
  entries: WorktreeTreeEntry[],
  mode: WorktreeSortMode = 'recent'
): WorktreeTreeEntry[] {
  const copy = Array.isArray(entries) ? [...entries] : [];
  const nameOf = (e: WorktreeTreeEntry) => (typeof e?.name === 'string' ? e.name : '');
  if (mode === 'name') {
    copy.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
      return nameOf(a).localeCompare(nameOf(b), undefined, { sensitivity: 'base' });
    });
    return copy;
  }
  // 'recent': most recently modified first, with dirs-first & A-Z tiebreak
  copy.sort((a, b) => {
    const am = a.mtime ?? -1;
    const bm = b.mtime ?? -1;
    if (am !== bm) return bm - am;
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return nameOf(a).localeCompare(nameOf(b), undefined, { sensitivity: 'base' });
  });
  return copy;
}

export function nextTodoStatus(status: CodingPlanTodo['status']): CodingPlanTodo['status'] {
  if (status === 'pending') return 'in_progress';
  if (status === 'in_progress') return 'done';
  return 'pending';
}
