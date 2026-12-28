import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { CrossModelChat, Project, SharedProject } from '@digby/api';
import {
  buildFolderTree,
  buildSidebarChatTree,
  folderBreadcrumbs,
  groupChatTreesByDate,
  groupSidebarChatsByParent,
  mergeProjectChats,
} from './folder-tree';

function mkProject(id: string, name: string, extra: Partial<Project> = {}): Project {
  return { id, name, ...extra };
}

function mkChat(id: string, projectId: string | null = null, extra: Partial<CrossModelChat> = {}): CrossModelChat {
  return {
    id,
    title: id,
    mode: 'auto',
    projectId,
    messages: [],
    createdAt: '2026-11-30T10:00:00Z',
    updatedAt: '2026-11-30T10:00:00Z',
    ...extra,
  };
}

describe('folder-tree', () => {
  it('nests subfolders, hides user-space/framework/archived, and separates ungrouped chats', () => {
    const owned: Project[] = [
      mkProject('p-user', 'Personal', { isUserSpace: true }),
      mkProject('p-fw', 'Framework', { isFrameworkProject: true }),
      mkProject('p-arch', 'Old', { archivedAt: '2026-11-01T00:00:00Z' }),
      mkProject('p-work', 'Work'),
      mkProject('p-sub', 'Q4 Launch', { parentId: 'p-work' }),
    ];
    const shared: SharedProject[] = [
      { ...mkProject('p-shared', 'Team Ops'), ownerName: 'Alex', memberRole: 'editor' },
    ];
    const chats: CrossModelChat[] = [
      mkChat('c-root', null),
      mkChat('c-userspace', 'p-user'),
      mkChat('c-sub', 'p-sub'),
      mkChat('c-shared', 'p-shared'),
    ];

    const res = buildFolderTree(owned, shared, chats);
    assert.deepEqual(res.tree.map((n) => n.project.id), ['p-shared', 'p-work']);
    const workNode = res.tree.find((n) => n.project.id === 'p-work')!;
    assert.deepEqual(workNode.children.map((c) => c.project.id), ['p-sub']);
    assert.deepEqual(workNode.children[0].chats.map((c) => c.id), ['c-sub']);
    assert.deepEqual(res.ungroupedChats.map((c) => c.id), ['c-root', 'c-userspace']);
    assert.deepEqual(
      folderBreadcrumbs('p-sub', res.visibleProjects).map((p) => p.name),
      ['Work', 'Q4 Launch']
    );
  });

  it('hides ONLY fleet/framework/archived sessions while keeping user project supervisors and child sessions visible', () => {
    const owned: Project[] = [
      mkProject('p-user', 'Personal', { isUserSpace: true }),
      mkProject('p-fw', 'Digby Framework', { isFrameworkProject: true }),
      mkProject('p-fleet', 'Fleet Ops'),
      mkProject('p-arch', 'Archived Folder', { archivedAt: '2026-11-01T00:00:00Z' }),
      mkProject('p-normal', 'User Project'),
    ];
    const chats: CrossModelChat[] = [
      mkChat('c-normal', 'p-normal', { updatedAt: '2026-12-03T10:00:00Z' }),
      mkChat('c-userspace', 'p-user'),
      mkChat('c-fw-session', 'p-fw'),
      mkChat('c-fw-child', 'p-fw', { parentChatId: 'c-fw-session' }),
      mkChat('c-fleet-project-chat', 'p-fleet'),
      mkChat('c-fleet-hidden-id', null),
      mkChat('c-supervisor', null, { isSupervisor: true }),
      mkChat('c-proj-supervisor', 'p-normal', { isProjectSupervisor: true, updatedAt: '2026-12-03T11:00:00Z' }),
      mkChat('c-child-worker', 'p-normal', { parentChatId: 'c-normal', updatedAt: '2026-12-03T12:00:00Z' }),
      mkChat('c-sup-child', 'p-normal', { parentChatId: 'c-proj-supervisor', updatedAt: '2026-12-03T11:30:00Z' }),
      mkChat('c-unfiled-subspawn', null, { parentChatId: 'c-child-worker', updatedAt: '2026-12-03T12:15:00Z' }),
      mkChat('c-archived-folder-chat', 'p-arch'),
    ];

    const res = buildFolderTree(owned, [], chats, {
      chatIds: ['c-fleet-hidden-id'],
      projectIds: ['p-fleet'],
    });
    assert.deepEqual(res.tree.map((n) => n.project.id), ['p-normal']);
    // User project supervisor, child sessions, and un-filed sub-spawns of folder chats are ALL preserved
    assert.deepEqual(res.tree[0].chats.map((c) => c.id), [
      'c-unfiled-subspawn',
      'c-child-worker',
      'c-sup-child',
      'c-proj-supervisor',
      'c-normal',
    ]);
    assert.deepEqual(res.ungroupedChats.map((c) => c.id), ['c-userspace']);
  });

  it('recursively nests multi-level sub-sessions and sub-spawns (parent -> sub-session -> sub-spawn)', () => {
    const chats: CrossModelChat[] = [
      mkChat('sup', 'p1', { isProjectSupervisor: true, updatedAt: '2026-12-03T09:00:00Z' }),
      mkChat('lane-1', 'p1', { displayParentChatId: 'sup', updatedAt: '2026-12-03T12:00:00Z' }),
      mkChat('sub-1', 'p1', { parentChatId: 'lane-1', updatedAt: '2026-12-03T12:05:00Z' }),
      mkChat('sub-spawn-1', 'p1', { parentChatId: 'sub-1', updatedAt: '2026-12-03T12:10:00Z' }),
      mkChat('orphan', 'p1', { parentChatId: 'missing-parent', updatedAt: '2026-12-03T11:00:00Z' }),
      mkChat('plain', 'p1', { updatedAt: '2026-12-03T10:00:00Z' }),
    ];

    const tree = buildSidebarChatTree(chats);
    assert.deepEqual(tree.map((n) => n.chat.id), ['sup', 'orphan', 'plain']);
    assert.equal(tree[0].descendantCount, 3);
    assert.deepEqual(tree[0].children.map((c) => c.chat.id), ['lane-1']);
    assert.equal(tree[0].children[0].descendantCount, 2);
    assert.deepEqual(tree[0].children[0].children.map((c) => c.chat.id), ['sub-1']);
    assert.deepEqual(tree[0].children[0].children[0].children.map((c) => c.chat.id), ['sub-spawn-1']);

    const flatGroups = groupSidebarChatsByParent(chats);
    assert.deepEqual(flatGroups[0].children.map((c) => c.id), ['lane-1', 'sub-1', 'sub-spawn-1']);
  });

  it('keeps parent + child sub-sessions nested together across date bucket boundaries', () => {
    const now = new Date('2026-12-03T15:00:00Z');
    const chats: CrossModelChat[] = [
      mkChat('parent-old', null, { updatedAt: '2026-12-01T10:00:00Z' }),
      mkChat('child-today', null, { parentChatId: 'parent-old', updatedAt: '2026-12-03T14:00:00Z' }),
      mkChat('subspawn-today', null, { parentChatId: 'child-today', updatedAt: '2026-12-03T14:30:00Z' }),
      mkChat('solo-older', null, { updatedAt: '2026-11-10T10:00:00Z' }),
    ];

    const sections = groupChatTreesByDate(chats, now);
    assert.deepEqual(sections.map((s) => s.key), ['today', 'older']);
    // Parent bubbles into Today with its child & sub-spawn nested underneath (never split apart!)
    assert.deepEqual(sections[0].roots.map((r) => r.chat.id), ['parent-old']);
    assert.deepEqual(sections[0].roots[0].children.map((c) => c.chat.id), ['child-today']);
    assert.deepEqual(sections[0].roots[0].children[0].children.map((c) => c.chat.id), ['subspawn-today']);
    assert.deepEqual(sections[1].roots.map((r) => r.chat.id), ['solo-older']);
  });

  it('mergeProjectChats merges expanded folder chats while preserving existing live flags and lineage', () => {
    const existing: CrossModelChat[] = [
      mkChat('c1', 'p1', { running: true, title: 'Live lane', parentChatId: 'c2' }),
    ];
    const incoming: CrossModelChat[] = [
      mkChat('c1', null, { title: 'Live lane' }),
      mkChat('c2', null, { title: 'Older project session', isProjectSupervisor: true }),
    ];
    const merged = mergeProjectChats(existing, 'p1', incoming);
    assert.equal(merged.length, 2);
    const c1 = merged.find((c) => c.id === 'c1')!;
    const c2 = merged.find((c) => c.id === 'c2')!;
    assert.equal(c1.running, true);
    assert.equal(c1.projectId, 'p1');
    assert.equal(c1.parentChatId, 'c2');
    assert.equal(c2.projectId, 'p1');
    assert.equal(c2.isProjectSupervisor, true);
  });
});
