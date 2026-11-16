/**
 * reddit-direct — Digby's own reddit reader (2026-11-15). Pins on REAL
 * captured HTML (www.reddit.com via the unlocker, raw format — the fixtures
 * are trimmed from live captures, shape untouched).
 *
 * The contract: the parser extracts the STRUCTURED data from new reddit's
 * server HTML (shreddit-post attributes, rtjson comment bodies), renders a
 * compact markdown document for the scrape_as_markdown contract, and returns
 * NULL when the shape yields nothing (the caller falls back to the honest
 * refusal — never a fake empty success).
 */
import { readFileSync } from 'fs';
import * as path from 'path';
import {
  isRedditScrapeUrl, parseRedditFeed, parseRedditComments, parseRedditThreadPost,
  redditHtmlToMarkdown, renderFeedMarkdown,
} from './reddit-direct';

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() },
}));

const FEED = readFileSync(path.join(__dirname, '__fixtures__/reddit-feed.html'), 'utf8');
const THREAD = readFileSync(path.join(__dirname, '__fixtures__/reddit-thread.html'), 'utf8');

describe('reddit-direct — the feed parser', () => {
  it('extracts every shreddit-post with its structured attributes', () => {
    const posts = parseRedditFeed(FEED);
    expect(posts.length).toBeGreaterThanOrEqual(3);
    const p = posts[0];
    expect(p.title).toContain('Unbundling Multimodal Vision Encoding');
    expect(p.author).toBe('trungh98');
    expect(p.score).toBe(59);
    expect(p.comments).toBe(12);
    expect(p.permalink).toMatch(/^https:\/\/www\.reddit\.com\/r\/MachineLearning\/comments\//);
    expect(p.created).toMatch(/^2026-/);
  });

  it('HTML entities in titles decode (a title with quotes/entities round-trips)', () => {
    const posts = parseRedditFeed(FEED);
    for (const p of posts) expect(p.title).not.toMatch(/&amp;|&quot;|&#39;/);
  });

  it('the feed markdown satisfies the scrape contract: ranked posts, authors, scores, permalinks', () => {
    const md = renderFeedMarkdown(parseRedditFeed(FEED));
    expect(md).toContain('r/MachineLearning');
    expect(md).toMatch(/\*\*.*Unbundling Multimodal/);
    expect(md).toContain('u/trungh98');
    expect(md).toContain('59 points');
    expect(md).toContain('https://www.reddit.com/r/MachineLearning/comments/');
  });
});

describe('reddit-direct — the thread parser', () => {
  it('extracts the thread post AND comment bodies with real text', () => {
    const post = parseRedditThreadPost(THREAD);
    expect(post?.title).toContain('Unbundling Multimodal Vision Encoding');
    const comments = parseRedditComments(THREAD);
    expect(comments.length).toBeGreaterThanOrEqual(1);
    expect(comments[0].author).toBe('BosonCollider');
    // the body is REAL comment prose, not markup
    expect(comments[0].body).toContain('elephant in the room');
    expect(comments[0].body).not.toMatch(/<\w/);
  });

  it('redditHtmlToMarkdown routes feed vs thread by URL and renders both', () => {
    const feedMd = redditHtmlToMarkdown(FEED, 'https://www.reddit.com/r/MachineLearning/');
    expect(feedMd).toContain('top posts');
    const threadMd = redditHtmlToMarkdown(THREAD, 'https://www.reddit.com/r/MachineLearning/comments/1xx1k2o/x/');
    expect(threadMd).toContain('Unbundling Multimodal');
    expect(threadMd).toContain('elephant in the room');
  });

  it('a shape change yields NULL — the honest fallback, never a fake empty', () => {
    expect(redditHtmlToMarkdown('<html>whatever</html>', 'https://www.reddit.com/r/x/')).toBeNull();
    expect(redditHtmlToMarkdown('', 'https://www.reddit.com/r/x/comments/1/')).toBeNull();
  });
});

describe('reddit-direct — the URL gate', () => {
  it('www.reddit.com and reddit.com are ours; old.reddit and others are not', () => {
    expect(isRedditScrapeUrl('https://www.reddit.com/r/x/')).toBe(true);
    expect(isRedditScrapeUrl('https://reddit.com/r/x/')).toBe(true);
    expect(isRedditScrapeUrl('https://old.reddit.com/r/x/')).toBe(false);
    expect(isRedditScrapeUrl('https://example.com/')).toBe(false);
    expect(isRedditScrapeUrl('not a url')).toBe(false);
  });
});
