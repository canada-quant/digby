import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

import { isGatedCityPath } from '@/lib/site/gated-city-slugs';
import { isSelfHostedBuild } from '@/lib/site/instance';

/**
 * Clean public URLs for the Digby app (owner 2026-10-14: "remove the exposed
 * routes of digby.ai/crossmodel … crossmodel was the old name").
 *
 * The chat app still LIVES under app/crossmodel/* on disk; users and crawlers
 * only ever see the clean paths:
 *
 *   /                → /crossmodel            (rewrite — the chat home)
 *   /account …       → /crossmodel/account …  (rewrite, see APP_SUB_PATHS)
 *
 * and a GET of a legacy /crossmodel… URL (old bookmarks, emails, OAuth
 * callbacks, stored agent links, search-engine results) is 308'd to its clean
 * twin with the query string intact. Client-side navigations get the same 308
 * (Next strips the RSC markers before the proxy runs, verified against
 * `next start` 2026-10-14) and the app router follows it; the rewrites above
 * never re-enter the proxy, so the internal /crossmodel target is unaffected.
 *
 * Marketing / SEO pages (/about, /features, /private-ai …) and the legal pages
 * (/privacy, /terms) are real top-level routes under app/(site) and pass
 * straight through.
 */

/** App screens served from app/crossmodel/<segment>. */
export const APP_SUB_PATHS = [
  'account',
  'admin',
  'agents',
  'assistants',
  'files',
  'instances',
  'management',
  'notes',
  'profile',
  'projects',
  'shared',
] as const;

/** Legacy pages that moved OUT of app/crossmodel (next.config.ts also redirects these for client navigations). */
const MOVED_PAGES: Record<string, string> = {
  '/crossmodel/privacy': '/privacy',
  '/crossmodel/terms': '/terms',
};

const SKIP_PREFIXES = ['/dashboard', '/login', '/api', '/_next', '/help'];

function matchesSegment(pathname: string, segment: string): boolean {
  return pathname === `/${segment}` || pathname.startsWith(`/${segment}/`);
}

/** The clean public path for a legacy /crossmodel… pathname, or null when it has none. */
export function cleanPathFor(pathname: string): string | null {
  if (MOVED_PAGES[pathname]) return MOVED_PAGES[pathname];
  if (pathname === '/crossmodel' || pathname === '/crossmodel/') return '/';
  if (!pathname.startsWith('/crossmodel/')) return null;
  const rest = pathname.slice('/crossmodel'.length); // "/account/…"
  return APP_SUB_PATHS.some((seg) => matchesSegment(rest, seg)) ? rest : null;
}

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (pathname === '/crossmodel' || pathname.startsWith('/crossmodel/')) {
    const clean = cleanPathFor(pathname);
    const method = request.method.toUpperCase();
    if (clean && (method === 'GET' || method === 'HEAD')) {
      const url = request.nextUrl.clone();
      url.pathname = clean;
      return NextResponse.redirect(url, 308);
    }
    return NextResponse.next();
  }

  if (SKIP_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`))) {
    return NextResponse.next();
  }

  // Request-time gate for the generated city × sector pages (L2/R2–R7).
  //
  // Those pages are statically prerendered (`(site)/[slug]` is SSG with
  // `dynamicParams = false`), so anything the page set decided at BUILD time is
  // baked into the HTML. A from-source build passes
  // `--build-arg DIGBY_INSTANCE=selfhost`, so its prerender is already clean —
  // but a published/airgap install pulls a PREBUILT image (built once, with no
  // instance arg) and sets DIGBY_INSTANCE only as a runtime env. Measured on a
  // prod-built image started with DIGBY_INSTANCE=selfhost: `/ai-legal-victoria`
  // returned 200 and still served "AWS Canada Central". The build-time gate is
  // inert on the path `install.sh` actually produces, so it is enforced here —
  // the one seam that reads runtime env for a prerendered route.
  //
  // A 404, not a redirect: the page does not exist on this instance, and
  // pointing it at a marketing page would keep the claim reachable.
  if (isSelfHostedBuild() && isGatedCityPath(pathname)) {
    return new NextResponse('Not Found', { status: 404 });
  }

  // Root → the chat home.
  if (pathname === '/') {
    const url = request.nextUrl.clone();
    url.pathname = '/crossmodel';
    return NextResponse.rewrite(url);
  }

  // App screens → their internal routes.
  if (APP_SUB_PATHS.some((seg) => matchesSegment(pathname, seg))) {
    const url = request.nextUrl.clone();
    url.pathname = `/crossmodel${pathname}`;
    return NextResponse.rewrite(url);
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    // Match all paths except static files, images, and Next.js internals
    '/((?!_next/static|_next/image|favicon.ico|.*\\.png|.*\\.jpg|.*\\.ico|.*\\.svg|.*\\.gif|.*\\.xml|.*\\.txt|.*\\.webmanifest).*)',
  ],
};
