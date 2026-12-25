/**
 * Phase 3 consolidation pins:
 *   - CodingFilesTabs (nested Files | Worktree sub-tab bar) is retired on web & mobile
 *   - ChatFilesSectionView compactEmpty renders a compact strip above inline Workspace files
 *   - WorktreeTree uses monochrome Folder icons and "Workspace files" heading (zero FolderGit2)
 */

import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { ChatFilesSectionView } from './ChatFilesSection';

const COMP_DIR = __dirname;
const ROOT_DIR = join(__dirname, '../../../..');

describe('Phase 3 — Unified Files pane & Worktree merge', () => {
  it('retires CodingFilesTabs.tsx and removes nested Files | Worktree sub-tabs on web and mobile', () => {
    expect(existsSync(join(COMP_DIR, 'CodingFilesTabs.tsx'))).toBe(false);
    const codeSessionSrc = readFileSync(join(COMP_DIR, 'CodeSessionView.tsx'), 'utf8');
    expect(codeSessionSrc).not.toContain('CodingFilesTabs');
    expect(codeSessionSrc).toContain('data-unified-files-pane');
    expect(codeSessionSrc).toContain('<WorktreeTree');

    const worktreeSrc = readFileSync(join(COMP_DIR, 'WorktreeTree.tsx'), 'utf8');
    expect(worktreeSrc).not.toContain('FolderGit2');
    expect(worktreeSrc).toContain('Workspace files');
    expect(worktreeSrc).toContain('data-workspace-files-section');

    const mobilePanelPath = join(ROOT_DIR, 'apps/mobile/components/FrontierWorkspacePanel.tsx');
    if (existsSync(mobilePanelPath)) {
      const mobileSrc = readFileSync(mobilePanelPath, 'utf8');
      expect(mobileSrc).not.toContain('filesSubTab');
      expect(mobileSrc).not.toContain('FolderGit2');
    }
  });

  it('compactEmpty renders a single-line empty strip so Workspace files stay above the fold', () => {
    const compact = renderToStaticMarkup(createElement(ChatFilesSectionView, {
      uploads: [],
      generated: [],
      docs: [],
      status: 'ready',
      compactEmpty: true,
      onNewFile: () => {},
    }));
    expect(compact).toContain('data-chat-files-compact-empty');
    expect(compact).toContain('No chat files yet');
    expect(compact).not.toContain('py-12');

    const plain = renderToStaticMarkup(createElement(ChatFilesSectionView, {
      uploads: [],
      generated: [],
      docs: [],
      status: 'ready',
      onNewFile: () => {},
    }));
    expect(plain).toContain('No files yet');
    expect(plain).not.toContain('data-chat-files-compact-empty');
  });
});
