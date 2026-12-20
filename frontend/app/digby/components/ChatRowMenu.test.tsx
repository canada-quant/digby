/**
 * ChatRowMenu (2026-11-23 cleanup) — the ONE sidebar chat-row menu: one item order, owner gating in one place, and
 * never an empty menu (the folder-tree copy used to hide every item one by one and still show the trigger).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ChatRowMenu, { chatRowMenuItems } from './ChatRowMenu';

const LABELS = { moreOptions: 'More options', rename: 'Rename', share: 'Share', moveToFolder: 'Move to folder', archive: 'Archive', delete: 'Delete' };
const noop = () => {};

describe('chatRowMenuItems — the order and the gating', () => {
  it('an own ungrouped chat: Rename · Share · Move · Export · Archive · Delete', () => {
    expect(chatRowMenuItems({ canManage: true, isKid: false, canMove: true })).toEqual(['rename', 'share', 'move', 'export', 'archive', 'delete']);
  });

  it('a folder row offers no Move (a project lane is bound to its project)', () => {
    expect(chatRowMenuItems({ canManage: true, isKid: false, canMove: false })).toEqual(['rename', 'share', 'export', 'archive', 'delete']);
  });

  it('a kid account never exports', () => {
    expect(chatRowMenuItems({ canManage: true, isKid: true, canMove: true })).toEqual(['rename', 'share', 'move', 'archive', 'delete']);
  });

  it("someone else's chat has NO items — every action is owner-only server-side", () => {
    expect(chatRowMenuItems({ canManage: false, isKid: false, canMove: true })).toEqual([]);
  });
});

describe('ChatRowMenu', () => {
  it('renders the trigger for a chat the viewer manages', () => {
    const html = renderToStaticMarkup(createElement(ChatRowMenu, { chatId: 'c1', canManage: true, isKid: false, labels: LABELS, onRename: noop, onShare: noop, onMove: noop, onArchive: noop, onDelete: noop }));
    expect(html).toContain('data-chat-row-menu');
    expect(html).toContain('type="button"');
    expect(html).toContain('title="More options"');
    expect(html).toContain('aria-label="More options"');
  });

  it("renders NOTHING for someone else's chat — never an empty menu", () => {
    const html = renderToStaticMarkup(createElement(ChatRowMenu, { chatId: 'c1', canManage: false, isKid: false, labels: LABELS, onRename: noop, onShare: noop, onArchive: noop, onDelete: noop }));
    expect(html).toBe('');
  });
});
