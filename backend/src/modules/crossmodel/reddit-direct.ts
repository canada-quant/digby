/**
 * reddit-direct — Digby's OWN reddit reader (2026-11-15).
 *
 * THE FINDING: Bright Data's Web Unlocker CAN fetch www.reddit.com's real
 * server HTML (measured 2026-11-15: 617 KB, real post links) — what fails is
 * BrightData's own `data_format: markdown` conversion of that HTML (a 123-char
 * shell). Reddit simultaneously defeats every OTHER chat-tool path: old.reddit
 * soft-blocks to the homepage, the .json endpoints answer empty, plain HTTP
 * 403s, and the cloud browser gets a reCAPTCHA ("not for bots"). The content
 * is in the raw HTML — new reddit's server render carries every post as a
 * `<shreddit-post>` element with STRUCTURED attributes (title, author, score,
 * comment-count, permalink, created-timestamp) and every comment as a
 * `<shreddit-comment>` element with its body in the rtjson-content div.
 *
 * So this module is a LOCAL parser for that HTML — the "own dataset" route:
 * one normal unlocker request per page (the same meter as any scrape — NOT
 * Bright Data's per-record-billed Reddit product), fetch raw, parse locally,
 * render a compact markdown document that satisfies the scrape_as_markdown
 * contract verbatim.
 *
 * HONEST LIMITS (stated, not hidden):
 *   - www.reddit.com only (old.reddit soft-blocks; .json answers empty);
 *   - the parser is shape-coupled to new reddit's server HTML — when reddit
 *     changes the components the parse yields nothing, and the caller falls
 *     back to the refusal guidance (never a silent fake);
 *   - comment threads return the server-rendered top slice (nested
 *     load-more comments are not in the first response).
 */

const POST_TAG_RE = /<shreddit-post\b[^>]*>/g;
const COMMENT_TAG_RE = /<shreddit-comment\b[^>]*>/g;

export interface RedditPost {
  id: string;
  title: string;
  author: string;
  score: number;
  comments: number;
  permalink: string;
  created: string;
  postType: string;
  domain: string;
}

export interface RedditComment {
  id: string;
  author: string;
  depth: number;
  created: string;
  permalink: string;
  body: string;
}

function attr(tag: string, name: string): string {
  const m = tag.match(new RegExp(name + '="([^"]*)"', 'i'));
  return m ? decodeEntities(m[1]) : '';
}

/** The few entities reddit's HTML actually uses in attribute values. */
function decodeEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** True when a URL is a www.reddit.com page this parser can attempt. */
export function isRedditScrapeUrl(url: string): boolean {
  try {
    const u = new URL(url);
    const h = u.hostname.toLowerCase();
    return h === 'www.reddit.com' || h === 'reddit.com';
  } catch { return false; }
}

/** Parse the feed posts out of a subreddit page's HTML. */
export function parseRedditFeed(html: string): RedditPost[] {
  const out: RedditPost[] = [];
  for (const m of html.matchAll(POST_TAG_RE)) {
    const tag = m[0];
    const title = attr(tag, 'post-title');
    if (!title) continue; // ad/promo slots have no post-title
    const permalink = attr(tag, 'permalink');
    out.push({
      id: attr(tag, 'id'),
      title,
      author: attr(tag, 'author'),
      score: Number(attr(tag, 'score')) || 0,
      comments: Number(attr(tag, 'comment-count')) || 0,
      permalink: permalink.startsWith('http') ? permalink : `https://www.reddit.com${permalink}`,
      created: attr(tag, 'created-timestamp'),
      postType: attr(tag, 'post-type'),
      domain: attr(tag, 'domain'),
    });
  }
  return out;
}

/**
 * Parse ONE comment's body: the text lives in the rtjson-content div that
 * follows the <shreddit-comment> tag (inside slot="comment"). Paragraphs
 * become blank-line-separated text; list items get a leading dash.
 */
function parseCommentBody(html: string, tagEnd: number): string {
  const window = html.slice(tagEnd, tagEnd + 20_000);
  const slot = window.indexOf('slot="comment"');
  if (slot < 0) return '';
  const inner = window.slice(slot, slot + 15_000);
  const m = inner.match(/-post-rtjson-content"[^>]*>([\s\S]*?)<\/div>/);
  if (!m) return '';
  let raw = m[1].replace(/<(script|style)[\s\S]*?<\/\1>/g, '');
  raw = raw
    .replace(/<p[^>]*>([\s\S]*?)<\/p>/g, (_all, p: string) => `\n\n${stripTags(p)}`)
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/g, (_all, li: string) => `\n- ${stripTags(li)}`)
    .replace(/<blockquote[^>]*>/g, '\n> ');
  return decodeEntities(stripTags(raw)).trim();
}

function stripTags(s: string): string {
  return s.replace(/<[^>]+>/g, '');
}

/** Parse the comments out of a thread page's HTML. */
export function parseRedditComments(html: string): RedditComment[] {
  const out: RedditComment[] = [];
  for (const m of html.matchAll(COMMENT_TAG_RE)) {
    const tag = m[0];
    const author = attr(tag, 'author');
    if (!author) continue; // ad slots
    const body = parseCommentBody(html, (m.index ?? 0) + tag.length);
    if (!body) continue;
    out.push({
      id: attr(tag, 'thingId'),
      author,
      depth: Number(attr(tag, 'depth')) || 0,
      created: attr(tag, 'created'),
      permalink: attr(tag, 'permalink'),
      body,
    });
  }
  return out;
}

/** The thread's own post (a thread page carries one <shreddit-post>). */
export function parseRedditThreadPost(html: string): RedditPost | null {
  for (const m of html.matchAll(POST_TAG_RE)) {
    const title = attr(m[0], 'post-title');
    if (title) {
      const tag = m[0];
      const permalink = attr(tag, 'permalink');
      return {
        id: attr(tag, 'id'), title, author: attr(tag, 'author'),
        score: Number(attr(tag, 'score')) || 0, comments: Number(attr(tag, 'comment-count')) || 0,
        permalink: permalink.startsWith('http') ? permalink : `https://www.reddit.com${permalink}`,
        created: attr(tag, 'created-timestamp'), postType: attr(tag, 'post-type'), domain: attr(tag, 'domain'),
      };
    }
  }
  return null;
}

const ageOf = (iso: string): string => {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const h = Math.round((Date.now() - t) / 3_600_000);
  if (h < 1) return 'just now';
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
};

/** Render a feed page as the compact markdown the scrape contract expects. */
export function renderFeedMarkdown(posts: RedditPost[]): string {
  const lines = posts.map((p, i) =>
    `${i + 1}. **${p.title}** — u/${p.author} · ${p.score} points · ${p.comments} comments · ${ageOf(p.created)} · ${p.postType === 'link' ? p.domain : p.postType}\n   ${p.permalink}`);
  return `# r/${subredditOf(posts)} — top posts (parsed from reddit's server HTML)\n\n${lines.join('\n\n')}\n`;
}

function subredditOf(posts: RedditPost[]): string {
  const m = posts[0]?.permalink?.match(/^https:\/\/www\.reddit\.com\/r\/([^/]+)\//);
  return m ? m[1] : '';
}

/** Render a thread page: the post + the server-rendered comment slice. */
export function renderThreadMarkdown(post: RedditPost | null, comments: RedditComment[]): string {
  const head = post
    ? `# ${post.title}\n\nu/${post.author} · ${post.score} points · ${post.comments} comments · ${ageOf(post.created)}\n${post.permalink}\n`
    : '# reddit thread\n';
  const cs = comments.map(c => {
    const indent = '  '.repeat(Math.min(c.depth, 4));
    return `${indent}- **u/${c.author}** (${ageOf(c.created)}):\n${indent}  ${c.body.replace(/\n/g, `\n${indent}  `)}`;
  });
  return `${head}\n## Comments (${comments.length} shown — the server-rendered top slice)\n\n${cs.join('\n\n') || '(no comments parsed)'}\n`;
}

/**
 * The entry the scrape path calls: raw www.reddit.com HTML -> markdown.
 * Returns null when the parse yields nothing (the caller then falls back to
 * the honest refusal — never a fake empty success).
 */
export function redditHtmlToMarkdown(html: string, url: string): string | null {
  const isThread = /\/comments\//.test(url);
  if (isThread) {
    const post = parseRedditThreadPost(html);
    const comments = parseRedditComments(html);
    if (!post && comments.length === 0) return null;
    return renderThreadMarkdown(post, comments);
  }
  const posts = parseRedditFeed(html);
  if (posts.length === 0) return null;
  return renderFeedMarkdown(posts);
}
