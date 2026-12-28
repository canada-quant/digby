import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { CrossModelChat } from '@digby/api';
import { formatHeroDate, greetingPeriodForHour, groupChatsByDate } from './chat-groups';

function mkChat(id: string, updatedAt: string, archivedAt?: string | null): CrossModelChat {
  return {
    id,
    title: id,
    mode: 'auto',
    messages: [],
    createdAt: updatedAt,
    updatedAt,
    archivedAt: archivedAt ?? null,
  };
}

describe('chat-groups', () => {
  it('groups chats into today / yesterday / week / older and excludes archived', () => {
    const now = new Date(2026, 10, 30, 14, 0, 0); // Nov 30, 2026 14:00 local
    const today = new Date(2026, 10, 30, 9, 0, 0).toISOString();
    const yesterday = new Date(2026, 10, 29, 18, 0, 0).toISOString();
    const week = new Date(2026, 10, 25, 12, 0, 0).toISOString();
    const older = new Date(2026, 10, 1, 12, 0, 0).toISOString();

    const groups = groupChatsByDate(
      [
        mkChat('c-today', today),
        mkChat('c-archived', today, today),
        mkChat('c-yday', yesterday),
        mkChat('c-week', week),
        mkChat('c-older', older),
      ],
      now
    );

    assert.deepEqual(
      groups.map((g) => [g.key, g.chats.map((c) => c.id)]),
      [
        ['today', ['c-today']],
        ['yesterday', ['c-yday']],
        ['week', ['c-week']],
        ['older', ['c-older']],
      ]
    );
  });

  it('picks greeting periods accurately', () => {
    assert.equal(greetingPeriodForHour(8), 'morning');
    assert.equal(greetingPeriodForHour(13), 'afternoon');
    assert.equal(greetingPeriodForHour(20), 'evening');
  });

  it('formats hero date safely even when Intl.DateTimeFormat is absent', () => {
    const now = new Date(2026, 10, 30, 12, 0, 0);
    const prev = Intl.DateTimeFormat;
    try {
      (Intl as { DateTimeFormat?: unknown }).DateTimeFormat = undefined;
      assert.equal(formatHeroDate(now, 'en-CA'), 'Monday, November 30');
      assert.equal(formatHeroDate(now, 'fr-CA'), 'lundi 30 novembre');
    } finally {
      (Intl as { DateTimeFormat?: unknown }).DateTimeFormat = prev;
    }
  });
});
