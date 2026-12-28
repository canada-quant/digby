import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatBytes,
  mergeChatFiles,
  nextTodoStatus,
  sortWorktreeEntries,
  workspaceTabsForChat,
} from './workspace-helpers';

test('workspaceTabsForChat matches web workspace-sections.ts canonical order', () => {
  assert.deepEqual(workspaceTabsForChat({ hasWorkspace: true }), [
    'overview',
    'files',
    'schedules',
    'browser',
    'settings',
  ]);
  assert.deepEqual(workspaceTabsForChat({ hasWorkspace: false }), [
    'files',
    'schedules',
    'browser',
    'settings',
  ]);
});

test('mergeChatFiles unifies canvases, uploads, and generated files newest-first', () => {
  const merged = mergeChatFiles({
    uploads: [
      {
        id: 'u1',
        filename: 'spec.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 2048,
        createdAt: '2026-11-30T12:00:00Z',
        uploadId: null,
      },
    ],
    generated: [
      {
        id: 'g1',
        filename: 'report.docx',
        format: 'docx',
        sizeBytes: 15360,
        createdAt: '2026-11-30T15:00:00Z',
      },
    ],
    canvases: [
      {
        id: 'c1',
        title: 'Architecture notes',
        type: 'markdown',
        version: 2,
        content: '# Notes',
        createdAt: '2026-11-30T10:00:00Z',
        updatedAt: '2026-11-30T18:00:00Z',
      },
    ],
  });
  assert.deepEqual(
    merged.map((m) => m.key),
    ['canvas:c1', 'generated:g1', 'upload:u1']
  );
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(formatBytes(1024 * 1024 * 2.5), '2.5 MB');
});

test('sortWorktreeEntries sorts by recent mtime or dirs-first A-Z', () => {
  const entries = [
    { name: 'zeta.ts', path: 'zeta.ts', type: 'file' as const, mtime: 300 },
    { name: 'alpha.ts', path: 'alpha.ts', type: 'file' as const, mtime: 100 },
    { name: 'src', path: 'src', type: 'dir' as const, mtime: 200 },
  ];
  assert.deepEqual(
    sortWorktreeEntries(entries, 'recent').map((e) => e.name),
    ['zeta.ts', 'src', 'alpha.ts']
  );
  assert.deepEqual(
    sortWorktreeEntries(entries, 'name').map((e) => e.name),
    ['src', 'alpha.ts', 'zeta.ts']
  );
});

test('mergeChatFiles tolerates malformed rows so the Files render path cannot throw (ticket 441c71f6)', () => {
  const merged = mergeChatFiles({
    uploads: [
      {
        id: 'u-malformed',
        filename: undefined as unknown as string,
        mimeType: 'application/pdf',
        sizeBytes: 10,
        createdAt: '2026-11-30T12:00:00Z',
        uploadId: null,
      },
    ],
    generated: [
      {
        id: 'g-malformed',
        filename: undefined as unknown as string,
        title: undefined as unknown as string,
        format: 'docx',
        sizeBytes: 10,
        createdAt: '2026-11-30T12:00:00Z',
      },
    ],
    canvases: [
      {
        id: 'c-malformed',
        title: undefined as unknown as string,
        type: 'markdown',
        version: 1,
        content: '',
        createdAt: '2026-11-30T12:00:00Z',
        updatedAt: '2026-11-30T12:00:00Z',
      },
    ],
  });
  assert.equal(merged.length, 3);
  for (const item of merged) {
    assert.equal(typeof item.title, 'string');
    assert.ok(item.title.length > 0);
    // the render path does title.toLowerCase() — must not throw
    assert.doesNotThrow(() => item.title.toLowerCase());
  }
});

test('sortWorktreeEntries tolerates entries missing a name', () => {
  const entries = [
    { name: undefined as unknown as string, path: 'x', type: 'file' as const, mtime: 5 },
    { name: 'a.ts', path: 'a.ts', type: 'file' as const, mtime: 9 },
  ];
  assert.doesNotThrow(() => sortWorktreeEntries(entries, 'name'));
  assert.doesNotThrow(() => sortWorktreeEntries(entries, 'recent'));
  assert.equal(sortWorktreeEntries(entries, 'name').length, 2);
});

test('nextTodoStatus cycles pending -> in_progress -> done -> pending', () => {
  assert.equal(nextTodoStatus('pending'), 'in_progress');
  assert.equal(nextTodoStatus('in_progress'), 'done');
  assert.equal(nextTodoStatus('done'), 'pending');
});
