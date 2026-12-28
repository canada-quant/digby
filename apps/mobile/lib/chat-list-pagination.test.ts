/// <reference types="node" />
/**
 * Chat-list pagination pins — ticket d63ac05c defect 1 ("i cant open older
 * chats"): the mobile chat list fetched ONE page of 50 and stopped, so any
 * chat past that window was unreachable. The acceptance bar is a regression
 * test at 100+ chats: the pager below walks a 137-chat account (the owner's
 * real shape — a daily user since long) to the last row.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeChatPages, hasMoreChats } from './chat-list-pagination';
import type { CrossModelChat } from '@digby/api';

const PAGE_LIMIT = 50;

/** Minimal chat rows — only id matters to the pager. */
const chat = (id: number): CrossModelChat =>
  ({ id: `chat-${id}`, title: `c${id}` }) as unknown as CrossModelChat;

/** The page a backend serves for [offset, offset+limit) of `total` chats. */
const pageOf = (total: number, page: number, limit: number) => {
  const start = (page - 1) * limit;
  const chats = Array.from({ length: Math.max(0, Math.min(limit, total - start)) }, (_, i) => chat(start + i + 1));
  return { chats, pagination: { page, limit, total, pages: Math.ceil(total / limit) } };
};

test('REGRESSION (d63ac05c, 100+ chats): every chat of a 137-chat account is reachable by paging', () => {
  // The pre-fix screen fetched page 1 (50 rows) and had no load-more: chats
  // 51–137 were unreachable — "i cant open older chats". The pager must walk
  // to the last row.
  const total = 137;
  let list: CrossModelChat[] = [];
  let page = 1;
  let more = true;
  let guard = 0;
  while (more && guard++ < 20) {
    const served = pageOf(total, page, PAGE_LIMIT);
    list = page === 1 ? served.chats : mergeChatPages(list, served.chats);
    more = hasMoreChats({ page, loaded: served.chats.length, limit: PAGE_LIMIT, pages: served.pagination.pages });
    page += 1;
  }
  assert.equal(list.length, total, 'all 137 chats load — the oldest (chat-137, chat-100) included');
  assert.ok(list.some((c) => c.id === 'chat-137'), 'the OLDEST chat is reachable');
  assert.ok(list.some((c) => c.id === 'chat-100'), 'a chat past 100 is reachable');
  assert.equal(more, false, 'the walk terminates: no infinite load-more at the end');
  assert.equal(page, 4, '50+50+37 = 3 pages fetched, the 4th probe never runs');
});

test('REGRESSION (d63ac05c): hasMoreChats is true while pages remain — the exact pre-fix blind spot', () => {
  // Pre-fix, nothing in the client knew page 1 of 50 was not the whole list.
  const first = pageOf(137, 1, PAGE_LIMIT);
  assert.equal(
    hasMoreChats({ page: 1, loaded: first.chats.length, limit: PAGE_LIMIT, pages: first.pagination.pages }),
    true,
    'a 50-row page 1 of 137 chats MUST report more (older chats exist)',
  );
  const last = pageOf(137, 3, PAGE_LIMIT); // 37 rows
  assert.equal(
    hasMoreChats({ page: 3, loaded: last.chats.length, limit: PAGE_LIMIT, pages: last.pagination.pages }),
    false,
    'the final short page reports no more',
  );
  const exact = pageOf(100, 2, PAGE_LIMIT); // exactly 50 rows on the last page
  assert.equal(
    hasMoreChats({ page: 2, loaded: exact.chats.length, limit: PAGE_LIMIT, pages: exact.pagination.pages }),
    false,
    'an exactly-full LAST page (100 chats, 2 pages) reports no more — envelope, not heuristic',
  );
});

test('mergeChatPages dedupes by id (a chat that moved between fetches is not shown twice)', () => {
  const prev = [chat(1), chat(2), chat(3)];
  const next = [chat(3), chat(4), chat(5)];
  const merged = mergeChatPages(prev, next);
  assert.deepEqual(merged.map((c) => c.id), ['chat-1', 'chat-2', 'chat-3', 'chat-4', 'chat-5']);
  // A page with nothing new returns the accumulated list unchanged (same
  // reference — no re-render churn).
  assert.equal(mergeChatPages(prev, []), prev);
  assert.equal(mergeChatPages(merged, [chat(3)]), merged);
});

test('heuristic fallback: no envelope (older backend) never hides rows, only over-asks once', () => {
  // Older backend answers a bare array — pagination is undefined. A full
  // page (rows === limit) must still report more, or the pre-fix blind spot
  // comes back on deploy skew; the final probe returns a short page and ends.
  assert.equal(hasMoreChats({ page: 1, loaded: 50, limit: 50 }), true, 'full page without envelope → maybe more');
  assert.equal(hasMoreChats({ page: 4, loaded: 37, limit: 50 }), false, 'short page without envelope → done');
  assert.equal(hasMoreChats({ page: 4, loaded: 0, limit: 50 }), false, 'empty page without envelope → done');
  assert.equal(hasMoreChats({ page: 1, loaded: 10, limit: 0 }), false, 'limit 0 guard');
  // pages explicitly present beats the heuristic (envelope is server truth).
  assert.equal(hasMoreChats({ page: 2, loaded: 50, limit: 50, pages: 2 }), false);
});
