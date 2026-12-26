/**
 * Unified Session helpers — one session birth path and additive workspace
 * capabilities across plain and repo-backed folders (zero mode split).
 *
 * Pure module: no React/DOM dependencies so both page.tsx and CodeSessionView
 * (plus Vitest unit suites) share one canonical implementation.
 */

import type { CodingMessage, MessagePart } from './api/coding';

/** Canvas-item id prefix for read-only worktree previews (shared by WorktreeTree,
 *  CodeSessionView, and page.tsx so page.tsx can lazy-load WorktreeTree without
 *  pulling it into the initial Home bundle). */
export const WORKTREE_CANVAS_PREFIX = 'worktree:';

export interface FolderRepoLike {
  name?: string;
  repoUrl?: string | null;
  repoProvider?: string | null;
}

export interface FolderRepoContext {
  /** Compact human-readable repo slug (e.g. "exampleorg/digby") or provider fallback. */
  label: string;
  provider: string | null;
}

/** Normalize a GitHub/GitLab/SSH/HTTPS repo URL into a concise "owner/repo" slug. */
export function shortRepoLabel(repoUrl: string | null | undefined, repoProvider?: string | null): string | null {
  const raw = (repoUrl ?? '').trim();
  if (raw) {
    // Handle SCP-style SSH URLs: git@github.com:org/repo.git
    const sshMatch = raw.match(/^[^@/\s]+@[^:/\s]+:(.+)$/);
    let pathPart = sshMatch ? sshMatch[1] : raw;
    if (!sshMatch && (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || /^[a-z0-9.-]+\.[a-z]{2,}\//i.test(raw))) {
      try {
        const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
        if (u.pathname && u.pathname !== '/') pathPart = u.pathname;
      } catch {
        // Keep raw path fallback
      }
    }
    const cleaned = pathPart
      .replace(/^\/+|\/+$/g, '')
      .replace(/\.git$/i, '');
    if (cleaned) {
      const segs = cleaned.split('/').filter(Boolean);
      return segs.length >= 2 ? `${segs[segs.length - 2]}/${segs[segs.length - 1]}` : segs[0];
    }
  }
  const prov = (repoProvider ?? '').trim();
  if (!prov) return null;
  if (prov.toLowerCase() === 'github') return 'GitHub repo';
  if (prov.toLowerCase() === 'local') return 'Workspace';
  return `${prov} repo`;
}

/** Resolve the nearest workspace repo context from a root→leaf folder breadcrumb chain. */
export function extractRepoContext(folderPath: readonly FolderRepoLike[] | null | undefined): FolderRepoContext | null {
  if (!Array.isArray(folderPath) || folderPath.length === 0) return null;
  for (let i = folderPath.length - 1; i >= 0; i--) {
    const f = folderPath[i];
    if (!f) continue;
    if (f.repoUrl || f.repoProvider) {
      const label = shortRepoLabel(f.repoUrl, f.repoProvider);
      if (label) return { label, provider: f.repoProvider ?? null };
    }
  }
  return null;
}

/** Find the newest spawned coding sub-session id (`task.kind === 'session'`) in a
 *  unified chat's live parts or message history, so the right-hand Files panel can
 *  surface that worker's live WorktreeTree additively without leaving the chat. */
export function latestChildWorktreeSessionId(
  messages: readonly Pick<CodingMessage, 'parts'>[] | null | undefined,
  liveParts: readonly MessagePart[] | null | undefined,
): string | null {
  const fromParts = (parts: readonly MessagePart[] | null | undefined): string | null => {
    if (!Array.isArray(parts) || parts.length === 0) return null;
    for (let i = parts.length - 1; i >= 0; i--) {
      const p: any = parts[i];
      if (p?.type === 'task' && p.task?.kind === 'session' && typeof p.task.childChatId === 'string' && p.task.childChatId.trim()) {
        return p.task.childChatId.trim();
      }
    }
    return null;
  };
  const liveHit = fromParts(liveParts);
  if (liveHit) return liveHit;
  if (!Array.isArray(messages) || messages.length === 0) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const hit = fromParts(messages[i]?.parts);
    if (hit) return hit;
  }
  return null;
}

/** Exclude transient read-only worktree file previews when mapping inline Canvas cards to messages. */
export function nonWorktreeCanvases<T extends { id: string; readOnly?: boolean }>(
  files: readonly T[] | null | undefined,
  prefix: string = WORKTREE_CANVAS_PREFIX,
): T[] {
  if (!Array.isArray(files) || files.length === 0) return [];
  return files.filter((f) => !!f && !f.readOnly && !f.id.startsWith(prefix));
}

/** Worktree file extension → CanvasPanel type ('html' / 'mermaid' / 'code'). */
export function worktreeCanvasTypeForPath(path: string): 'html' | 'mermaid' | 'code' {
  const ext = (path.split('.').pop() || '').toLowerCase();
  if (ext === 'html' || ext === 'htm') return 'html';
  if (ext === 'mmd' || ext === 'mermaid') return 'mermaid';
  return 'code';
}

/** Extension → canvas code-language for the read-only worktree viewer's type badge. */
export function worktreeLanguageForPath(path: string): string | null {
  const ext = (path.split('.').pop() || '').toLowerCase();
  const map: Record<string, string> = {
    ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
    js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
    py: 'python', rs: 'rust', go: 'go', java: 'java', kt: 'kotlin', swift: 'swift',
    sql: 'sql', sh: 'bash', bash: 'bash', zsh: 'bash',
    css: 'css', scss: 'css', html: 'html', htm: 'html',
    md: 'markdown', markdown: 'markdown', json: 'json',
    yml: 'yaml', yaml: 'yaml', c: 'c', h: 'c',
    cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp',
    cs: 'csharp', php: 'php', rb: 'ruby',
  };
  return map[ext] ?? null;
}
