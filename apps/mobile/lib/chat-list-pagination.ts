/**
 * Chat-list pagination (ticket d63ac05c, defect 1: "i cant open older chats").
 *
 * The mobile chat list used to fetch ONE page (`{ page: 1, limit: 50 }`) and
 * stop — no load-more, no envelope, no way to reach anything past the 50
 * most-recent chats. For a daily user with hundreds of chats, every
 * conversation older than that window was unreachable: "chats weeks old"
 * is exactly the row past position 50. These pure helpers drive the paged
 * list so 100+ chats are all reachable:
 *
 *   load()      → page 1 (pull-to-refresh / focus / foreground re-sync)
 *   loadMore()  → the next page, MERGED (deduped by id) onto accumulated rows
 *   onEndReached + a footer affordance both fire loadMore()
 *
 * The SDK's listPage() returns the backend's honest `pagination` envelope
 * (`{ page, limit, total, pages }`); when an older backend answers a bare
 * array with no envelope, hasMoreChats falls back to the page-full heuristic
 * (rows === limit ⇒ maybe one more page) — it over-asks a single empty page
 * at the end and can never HIDE a row.
 */

import type { CrossModelChat } from '@digby/api';

/**
 * Append one page's rows to the accumulated list, deduped by chat id.
 * (Later pages can overlap when a chat moved between fetches; server
 * ordering is newest-first and is preserved as-is.)
 */
export function mergeChatPages(prev: CrossModelChat[], next: CrossModelChat[]): CrossModelChat[] {
  if (!next.length) return prev;
  const ids = new Set(prev.map((c) => c.id));
  const fresh = next.filter((c) => !ids.has(c.id));
  return fresh.length ? [...prev, ...fresh] : prev;
}

/**
 * Is there a next page after this one?
 *
 * Envelope first: `page < pages` is the backend's honest total (it computed
 * `Math.ceil(total / limit)`). Heuristic fallback for envelope-less
 * responses: a FULL page (rows === limit) might have a successor — the
 * walk over-asks once at the end and lands on an empty/short page, it never
 * silently stops with rows hidden.
 */
export function hasMoreChats(page: {
  /** The page number just loaded (1-based). */
  page: number;
  /** Rows the just-loaded page actually returned. */
  loaded: number;
  /** The page size that was requested. */
  limit: number;
  /** Total page count from the backend envelope, when present. */
  pages?: number;
}): boolean {
  if (page.pages != null && Number.isFinite(page.pages)) return page.page < page.pages;
  return page.limit > 0 && page.loaded >= page.limit;
}
