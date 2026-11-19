/**
 * Express request telemetry (roadmap SEC-6): one SERVER span + one
 * http.server.request.duration point per request, named by the ROUTE
 * TEMPLATE (`GET /api/crossmodel/chats/:id`) — never the raw path, so no chat
 * id, token, e-mail or query string reaches the collector.
 *
 * Mounted first in app.ts. While telemetry is off it is a bare `next()`.
 *
 * The request runs inside a TRACE SCOPE (utils/run-telemetry-context) so
 * every chat turn, model call, tool call and log line it starts correlates to
 * it. The scope's privacy facts resolve LAZILY: `authenticate` has not run
 * when this middleware does, so the user id / kid flag are read from req.user
 * when a span is emitted, and the ghost hint from the parsed body
 * (`ghost: true` / `ghostMode: true` — the per-send and create-chat flags).
 *
 * An inbound `traceparent` header is deliberately IGNORED: this is a public
 * endpoint, and a caller must not be able to choose the trace id or force
 * sampling. Health / drain probes are skipped (they would be most of the
 * volume and carry no signal).
 */
import type { NextFunction, Request, Response } from 'express';
import { runWithTraceScope, type TraceScope } from '../run-telemetry-context';
import { newRootScope, recordHttpRequest, telemetryActive } from './telemetry';

const SKIP_PATH = /^\/(?:api\/)?health\/?$|^\/drain-status(?:\/|$)|^\/favicon\.ico$/;
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

/** A path segment that is safe to keep in a route: a lowercase word, or a version like v2. Anything else becomes :param. */
const STATIC_SEGMENT = /^(?:[a-z][a-z_-]{0,40}|v\d{1,2})$/;

/**
 * The route template for a finished request: the router's mount path
 * (`req.baseUrl`, its segments re-checked so a parameterised mount can never
 * leak a value) plus the matched route's own pattern (`req.route.path`, which
 * Express keeps as the template). Null when no route matched.
 */
export function routeTemplate(baseUrl: unknown, routePath: unknown): string | null {
  const base = typeof baseUrl === 'string' ? baseUrl : '';
  const safeBase = base.split('/').filter(Boolean).map((seg) => (STATIC_SEGMENT.test(seg) ? seg : ':param')).join('/');
  const prefix = safeBase ? `/${safeBase}` : '';
  if (typeof routePath === 'string') {
    const p = routePath === '/' ? '' : routePath;
    return `${prefix}${p}` || '/';
  }
  if (routePath !== undefined && routePath !== null) return `${prefix}/(pattern)`;
  // No route matched: the request ended inside a router-level middleware
  // (the auth guard, a limiter) or fell through to the 404 handler.
  return prefix ? `${prefix}/*` : null;
}

function ghostHint(req: Request): boolean {
  const b = (req as { body?: unknown }).body as Record<string, unknown> | undefined;
  if (b && typeof b === 'object' && (b.ghost === true || b.ghost === 'true' || b.ghostMode === true)) return true;
  const q = req.query as Record<string, unknown> | undefined;
  return q?.ghost === 'true' || q?.ghost === '1';
}

export function httpTelemetryMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (!telemetryActive() || SKIP_PATH.test(req.path)) { next(); return; }
  let scope: TraceScope;
  try {
    scope = newRootScope({
      resolve: () => {
        const u = (req as { user?: { id?: unknown; isChild?: unknown } }).user;
        return { userId: typeof u?.id === 'string' ? u.id : null, kid: u?.isChild === true, ghost: ghostHint(req) };
      },
    });
  } catch {
    next();
    return;
  }
  const startMs = Date.now();
  let ended = false;
  const end = (aborted: boolean) => {
    if (ended) return;
    ended = true;
    try {
      // Freeze the lazily-resolved facts onto the scope and drop the closure: a detached chat run started by
      // this request keeps the scope chain alive for minutes, and must not keep the request (and its body) alive.
      const facts = scope.resolve?.();
      scope.resolve = undefined;
      if (facts?.userId && !scope.userId) scope.userId = facts.userId;
      if (facts?.kid === true) scope.kid = true;
      if (facts?.ghost === true) scope.ghost = true;
      const route = req.route as { path?: unknown } | undefined;
      recordHttpRequest(scope, {
        method: METHODS.has(req.method) ? req.method : '_OTHER',
        route: routeTemplate(req.baseUrl, route?.path),
        status: res.statusCode || 0,
        startMs,
        endMs: Date.now(),
        aborted,
      });
    } catch { /* telemetry never surfaces */ }
  };
  res.once('finish', () => end(false));
  res.once('close', () => end(!res.writableFinished));
  runWithTraceScope(scope, next);
}
