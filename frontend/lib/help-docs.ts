/**
 * Server-side reader for the committed help content (content/help/, generated
 * by scripts/sync-help-docs.mjs — the Docker build context is frontend/ only,
 * so repo-root docs/ is unavailable at image build time). Imported ONLY by the
 * /help server components; the Dockerfile copies content/ into the standalone
 * runtime image so these reads work in production.
 */

import { readFileSync } from 'fs';
import path from 'path';
import type { HelpDocMeta, HelpIndexEntry, HelpManifest } from './help-types';
import { isSelfHostedBuild } from '@/lib/site/instance';

const CONTENT_DIR = path.join(process.cwd(), 'content', 'help');

// Module-level cache — the corpus is ~60KB and identical for every request;
// content only changes on deploy (the files are committed build artifacts).
let manifestCache: HelpManifest | null = null;
const contentCache = new Map<string, string>();

export function getHelpManifest(): HelpManifest {
  if (!manifestCache) {
    manifestCache = JSON.parse(
      readFileSync(path.join(CONTENT_DIR, 'manifest.json'), 'utf8'),
    ) as HelpManifest;
  }
  return manifestCache;
}

/**
 * Help docs that describe the CLOUD product, not the operator's instance.
 *
 * Self-Hosted release audit §1 (todo 3c01f38c, L2 R2–R7): a self-host served
 * every help doc, including pages about desktop binaries that sign into
 * digby.ai, a one-line installer that pipes a tarball from digby.ai, and the
 * backend API reference for our hosted service. On the operator's server those
 * pages document software they do not run and a mailbox that is not theirs.
 *
 * Deliberately an explicit LIST, not a heuristic on the markdown: a typo here
 * is caught by the suite (every name must correspond to a real shipped doc).
 * MCP, platform API and self-host docs stay — they describe what a self-hoster
 * actually runs.
 */
export const CLOUD_CLIENT_HELP_SLUGS: string[] = [
  'macos-app',
  'imessage-agent',
  'imessage-agent-install',
  'api-reference',
];

/**
 * The docs a build serves. PURE (env is a parameter) so both halves are
 * executable in a test. Production returns the manifest untouched, in order.
 */
export function visibleHelpDocs<T extends { slug: string }>(
  docs: T[],
  env: Record<string, string | undefined> = process.env,
): T[] {
  if (!isSelfHostedBuild(env)) return docs;
  return docs.filter((d) => !CLOUD_CLIENT_HELP_SLUGS.includes(d.slug));
}

const SLUG_RE = /^[a-z0-9-]+$/;

/**
 * Is this one slug served by THIS build? The scalar twin of
 * `visibleHelpDocs`, for callers that hold a single slug rather than the list.
 */
export function isHelpDocVisible(
  slug: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!isSelfHostedBuild(env)) return true;
  return !CLOUD_CLIENT_HELP_SLUGS.includes(slug);
}

/**
 * The meta for one doc, or null when this build does not serve it.
 *
 * The visibility guard lives HERE (review round 3, blocking finding 2), not at
 * the call site. It previously sat in a compound expression in
 * `app/help/[slug]/page.tsx` — `meta && visible.some(...)` — so the page was
 * correct only by accident of that `&&`: any other consumer of this resolver,
 * or any refactor that dropped the clause, silently re-served `/help/macos-app`
 * on a self-host while the 21-test suite stayed green (it exercised
 * `visibleHelpDocs` in isolation and never through this function).
 */
export function getHelpDocMeta(slug: string): HelpDocMeta | null {
  if (!SLUG_RE.test(slug)) return null;
  if (!isHelpDocVisible(slug)) return null;
  return getHelpManifest().docs.find((d) => d.slug === slug) ?? null;
}

export function getHelpDocContent(slug: string): string | null {
  if (!SLUG_RE.test(slug)) return null;
  const cached = contentCache.get(slug);
  if (cached !== undefined) return cached;
  const meta = getHelpDocMeta(slug);
  if (!meta) return null;
  try {
    const content = readFileSync(path.join(CONTENT_DIR, meta.filename), 'utf8');
    contentCache.set(slug, content);
    return content;
  } catch {
    return null;
  }
}

/** Manifest entries + raw markdown for the index page's client-side search. */
export function getHelpIndex(): HelpIndexEntry[] {
  const entries: HelpIndexEntry[] = [];
  for (const meta of getHelpManifest().docs) {
    const content = getHelpDocContent(meta.slug);
    if (content != null) entries.push({ ...meta, content });
  }
  return entries;
}
