/**
 * Fast synchronous probe of a local checkout for optional guide & skill paths
 * (`AGENTS.override.md`, `AGENTS.md`, `CLAUDE.md`, `.digby/notes/learnings.md`,
 * `.digby/rules`, `.digby/skills`, `.claude/skills`).
 *
 * Sent inside `ClientBinding.localHints` so the server only issues workspace RPCs
 * for roots that actually exist on disk — zero wasted round-trips on repos without
 * them. Never follows symlinks.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export interface LocalWorkspaceHints {
  guideFiles?: string[];
  skillRoots?: string[];
}

const GUIDE_FILE_CANDIDATES: readonly { rel: string; kind: 'file' | 'dir' }[] = [
  { rel: 'AGENTS.override.md', kind: 'file' },
  { rel: 'AGENTS.md', kind: 'file' },
  { rel: 'CLAUDE.md', kind: 'file' },
  { rel: 'GEMINI.md', kind: 'file' },
  { rel: '.gemini/GEMINI.md', kind: 'file' },
  { rel: '.github/copilot-instructions.md', kind: 'file' },
  { rel: '.digby/notes/learnings.md', kind: 'file' },
  { rel: '.digby/rules', kind: 'dir' },
];

const SKILL_ROOT_CANDIDATES: readonly string[] = [
  '.digby/skills',
  '.claude/skills',
  '.agents/skills',
  '.gemini/skills',
  '.cursor/skills',
  '.codex/skills',
  '.opencode/skills',
  '.windsurf/skills',
  '.github/skills',
];

function isRealEntry(root: string, rel: string, expected: 'file' | 'dir'): boolean {
  let cur = root;
  const parts = rel.split('/');
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch {
      return false;
    }
    if (st.isSymbolicLink()) return false;
    const last = i === parts.length - 1;
    if (!last && !st.isDirectory()) return false;
    if (last && (expected === 'dir' ? !st.isDirectory() : !st.isFile())) return false;
  }
  return true;
}

export function probeLocalWorkspaceHints(root: string): LocalWorkspaceHints | undefined {
  const guideFiles = GUIDE_FILE_CANDIDATES.filter((c) => isRealEntry(root, c.rel, c.kind)).map((c) => c.rel);
  const skillRoots = SKILL_ROOT_CANDIDATES.filter((rel) => isRealEntry(root, rel, 'dir'));
  if (!guideFiles.length && !skillRoots.length) return undefined;
  return {
    ...(guideFiles.length ? { guideFiles } : {}),
    ...(skillRoots.length ? { skillRoots } : {}),
  };
}
