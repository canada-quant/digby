import { describe, expect, it } from 'vitest';
import {
  WORKTREE_CANVAS_PREFIX,
  extractRepoContext,
  latestChildWorktreeSessionId,
  nonWorktreeCanvases,
  shortRepoLabel,
  worktreeCanvasTypeForPath,
  worktreeLanguageForPath,
} from './unified-session';

describe('unified-session helpers', () => {
  it('shortRepoLabel normalizes HTTPS, SSH, .git, and bare slugs cleanly', () => {
    expect(shortRepoLabel('https://github.com/exampleorg/digby.git')).toBe('exampleorg/digby');
    expect(shortRepoLabel('https://github.com/exampleorg/app-ui/')).toBe('exampleorg/app-ui');
    expect(shortRepoLabel('git@github.com:exampleorg/site.git')).toBe('exampleorg/site');
    expect(shortRepoLabel('exampleorg/digby')).toBe('exampleorg/digby');
    expect(shortRepoLabel(null, 'github')).toBe('GitHub repo');
    expect(shortRepoLabel('', 'local')).toBe('Workspace');
    expect(shortRepoLabel(null, null)).toBeNull();
  });

  it('extractRepoContext picks the nearest (leaf-most) repo-backed folder in a breadcrumb chain', () => {
    expect(extractRepoContext([
      { name: 'Parent', repoUrl: 'https://github.com/exampleorg/site.git', repoProvider: 'github' },
      { name: 'Subfolder', repoUrl: null, repoProvider: null },
    ])).toEqual({ label: 'exampleorg/site', provider: 'github' });

    expect(extractRepoContext([
      { name: 'Parent', repoUrl: 'https://github.com/org/parent', repoProvider: 'github' },
      { name: 'Child', repoUrl: 'https://github.com/org/child', repoProvider: 'github' },
    ])).toEqual({ label: 'org/child', provider: 'github' });

    expect(extractRepoContext([{ name: 'Plain Folder' }])).toBeNull();
    expect(extractRepoContext([])).toBeNull();
  });

  it('latestChildWorktreeSessionId prefers newest live session task, falling back to newest persisted history task', () => {
    const history = [
      { parts: [{ type: 'task', task: { kind: 'session', childChatId: 'child-old' } }] as any },
      { parts: [{ type: 'task', task: { kind: 'continuation', childChatId: 'not-a-session' } }] as any },
      { parts: [{ type: 'task', task: { kind: 'session', childChatId: 'child-newer' } }] as any },
    ];
    expect(latestChildWorktreeSessionId(history, [])).toBe('child-newer');
    expect(
      latestChildWorktreeSessionId(history, [
        { type: 'task', task: { kind: 'session', childChatId: 'child-live' } } as any,
      ]),
    ).toBe('child-live');
    expect(latestChildWorktreeSessionId([{ parts: [{ type: 'text', text: 'hi' }] as any }], [])).toBeNull();
  });

  it('nonWorktreeCanvases strips transient readOnly worktree previews while preserving real canvases', () => {
    const items = [
      { id: 'c-1', readOnly: false },
      { id: `${WORKTREE_CANVAS_PREFIX}src/index.ts`, readOnly: true },
      { id: `${WORKTREE_CANVAS_PREFIX}README.md` },
      { id: 'c-2' },
    ];
    expect(nonWorktreeCanvases(items).map((x) => x.id)).toEqual(['c-1', 'c-2']);
  });

  it('worktreeCanvasTypeForPath and worktreeLanguageForPath map file extensions consistently', () => {
    expect(worktreeCanvasTypeForPath('site/index.HTML')).toBe('html');
    expect(worktreeCanvasTypeForPath('docs/flow.mmd')).toBe('mermaid');
    expect(worktreeCanvasTypeForPath('src/app.ts')).toBe('code');
    expect(worktreeLanguageForPath('src/app.tsx')).toBe('typescript');
    expect(worktreeLanguageForPath('README.md')).toBe('markdown');
    expect(worktreeLanguageForPath('unknown.bin')).toBeNull();
  });
});
