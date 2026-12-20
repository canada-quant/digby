/**
 * Canonical API URL prefix (`/api/digby`) and single-source mount helper.
 *
 * `app.ts` mounts every Digby router, limiter, and auth guard through `mountApi`
 * so the mount order and prefix stay centrally defined and enforced by
 * `api-prefixes.test.ts`.
 */
import type { Application, RequestHandler } from 'express';

/** The canonical API prefix used across routes, OAuth callbacks, and OpenAPI. */
export const CANONICAL_API_PREFIX = '/api/digby';
export const EXTERNAL_API_PREFIX = '/api/digby';

/** Served API prefixes in mount order. */
export const API_PREFIXES = [CANONICAL_API_PREFIX] as const;

export type ApiPrefix = (typeof API_PREFIXES)[number];

/**
 * Mount the middleware stack at `subPath` under `API_PREFIXES`.
 *
 *   mountApi(app, '', digbyRoutes)            // /api/digby
 *   mountApi(app, '/platform', platformRoutes) // /api/digby/platform
 *   mountApi(app, '', authenticate)           // single auth guard
 */
export const mountApi = (
  app: Application,
  subPath: string,
  ...handlers: RequestHandler[]
): void => {
  for (const prefix of API_PREFIXES) {
    app.use(`${prefix}${subPath}`, ...handlers);
  }
};
