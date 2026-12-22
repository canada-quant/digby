import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

/**
 * Clean public URLs for the Digby app.
 *
 *   /                → /digby            (rewrite — the chat home)
 *   /account …       → /digby/account …  (rewrite, see APP_SUB_PATHS)
 *
 * Direct GET/HEAD requests for internal `/digby…` or legacy `/crossmodel…`
 * URLs (old bookmarks, stored agent links, OAuth callbacks) 308-redirect to
 * their clean root twin with query string intact.
 * Top-level routes (/login, /setup, /help, /privacy, /terms) pass straight through.
 */

/** App screens served from app/digby/<segment>. */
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

const INTERNAL_PREFIXES = ['/digby', '/crossmodel'] as const;

/** Top-level pages that live outside app/digby (next.config.ts also redirects these for client navigations). */
const MOVED_PAGES: Record<string, string> = {
  '/digby/privacy': '/privacy',
  '/digby/terms': '/terms',
  '/crossmodel/privacy': '/privacy',
  '/crossmodel/terms': '/terms',
};

const SKIP_PREFIXES = ['/login', '/setup', '/api', '/v1', '/a2a', '/.well-known', '/_next', '/help'];

function matchesSegment(pathname: string, segment: string): boolean {
  return pathname === `/${segment}` || pathname.startsWith(`/${segment}/`);
}

/** The clean public path for an internal /digby… or legacy /crossmodel… pathname, or null when it has none. */
export function cleanPathFor(pathname: string): string | null {
  if (MOVED_PAGES[pathname]) return MOVED_PAGES[pathname];
  for (const prefix of INTERNAL_PREFIXES) {
    if (pathname === prefix || pathname === `${prefix}/`) return '/';
    if (pathname.startsWith(`${prefix}/`)) {
      const rest = pathname.slice(prefix.length); // "/account/…"
      return APP_SUB_PATHS.some((seg) => matchesSegment(rest, seg)) ? rest : null;
    }
  }
  return null;
}

const INTERNAL_REWRITE_HEADER = 'x-digby-internal-rewrite';

function internalRewrite(request: NextRequest, pathname: string): NextResponse {
  const url = request.nextUrl.clone();
  url.pathname = pathname;
  // Next.js standalone on HOSTNAME=127.0.0.1 (e.g. Digby Lite) constructs
  // nextUrl with hostname "localhost" while comparing against server hostname
  // "127.0.0.1"; matching the bind host keeps the rewrite internal instead of
  // looping back through proxy() as an external request.
  if (process.env.HOSTNAME === '127.0.0.1' && url.hostname === 'localhost') {
    url.hostname = '127.0.0.1';
  }
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set(INTERNAL_REWRITE_HEADER, '1');
  return NextResponse.rewrite(url, { request: { headers: requestHeaders } });
}

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (INTERNAL_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))) {
    if (request.headers.get(INTERNAL_REWRITE_HEADER) === '1') {
      return NextResponse.next();
    }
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

  // Root → the chat home.
  if (pathname === '/') {
    return internalRewrite(request, '/digby');
  }

  // App screens → their internal routes.
  if (APP_SUB_PATHS.some((seg) => matchesSegment(pathname, seg))) {
    return internalRewrite(request, `/digby${pathname}`);
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    // Match all paths except static files, images, and Next.js internals
    '/((?!_next/static|_next/image|favicon.ico|.*\\.png|.*\\.jpg|.*\\.ico|.*\\.svg|.*\\.gif|.*\\.xml|.*\\.txt|.*\\.webmanifest).*)',
  ],
};
