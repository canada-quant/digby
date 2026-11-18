/**
 * `Cache-Control: no-store` for the API (hardening, 2026-11-18).
 *
 * WHY: measured on the live instance, `GET /api/crossmodel/chats` and
 * `GET /api/auth/me` answered 200 with NO `Cache-Control` at all. With no
 * explicit directive, browsers and shared proxies may apply HEURISTIC
 * freshness — so a per-user JSON body (chat list, account record) can be
 * served from cache: stale after logout, and cross-user behind a caching
 * proxy that keys on the URL alone (`Vary: Origin` does not separate two
 * users on one origin).
 *
 * The default is a plain `no-store` header set BEFORE the route handlers, so
 * a route that deliberately wants caching still wins by setting its own value
 * in the handler (runs later). `GET /api/crossmodel/branding/me` relies on
 * exactly that: it sends `private, max-age=60, must-revalidate`.
 */

import type { NextFunction, Request, Response } from 'express';

export function apiNoStore(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Cache-Control', 'no-store');
  next();
}
