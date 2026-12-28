import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeMobileUnreadResume,
  cursorFromMobileRow,
  mergeReadCursors,
  parseReadCursorMap,
  serializeReadCursorMap,
  type MobileReadCursorRow,
} from './read-cursor';

const R = (id: string, sec: number, role: 'user' | 'assistant' = 'assistant'): MobileReadCursorRow => ({
  id,
  key: id,
  role,
  timestamp: new Date(Date.UTC(2026, 11, 8, 10, 0, sec)).toISOString(),
});

describe('mobile read-cursor', () => {
  it('opens at bottom on first visit or when already caught up', () => {
    const rows = [R('m1', 1, 'user'), R('m2', 5, 'assistant')];
    assert.equal(computeMobileUnreadResume(rows, null).mode, 'bottom');
    assert.equal(computeMobileUnreadResume(rows, cursorFromMobileRow(rows[1])).mode, 'bottom');
  });

  it('resumes at the first unread row when session ran more while away', () => {
    const rows = [R('m1', 1, 'user'), R('m2', 5), R('m3', 15), R('m4', 25)];
    const plan = computeMobileUnreadResume(rows, cursorFromMobileRow(rows[1]));
    assert.deepEqual(plan, {
      mode: 'unread',
      firstUnreadKey: 'm3',
      firstUnreadIndex: 2,
      unreadCount: 2,
      cursorBeforePage: false,
    });
  });

  it('falls back to timestamp when cursor predates loaded page', () => {
    const rows = [R('m51', 51), R('m52', 52)];
    const plan = computeMobileUnreadResume(rows, {
      lastReadMessageId: 'm10',
      lastReadAt: new Date(Date.UTC(2026, 11, 8, 10, 0, 10)).toISOString(),
      updatedAt: new Date(Date.UTC(2026, 11, 8, 10, 0, 11)).toISOString(),
    });
    assert.deepEqual(plan, {
      mode: 'unread',
      firstUnreadKey: 'm51',
      firstUnreadIndex: 0,
      unreadCount: 2,
      cursorBeforePage: true,
    });
  });

  it('merges cursors monotonically and round-trips map serialization', () => {
    const older = cursorFromMobileRow(R('m2', 5))!;
    const newer = cursorFromMobileRow(R('m5', 25))!;
    assert.deepEqual(mergeReadCursors(older, newer), newer);
    assert.deepEqual(mergeReadCursors(newer, older), newer);
    const json = serializeReadCursorMap({ c1: older, c2: newer });
    const parsed = parseReadCursorMap(json);
    assert.equal(parsed.c1.lastReadMessageId, 'm2');
    assert.equal(parsed.c2.lastReadMessageId, 'm5');
  });
});
