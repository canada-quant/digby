/**
 * Digby Lite (roadmap SEC-5) — the one-container edition: backend, frontend,
 * an embedded PostgreSQL and the in-process Redis store, nothing else.
 *
 * Leaf on purpose (no runtime imports): instance-setup, the coding routes and the
 * platform service read it without pulling config/env into their import graph.
 * The Lite supervisor (lite/supervisor.ts) sets DIGBY_LITE=1; the full stack
 * never does, so every branch on it is inert there.
 */

import type { RequestHandler } from 'express';

export const LITE_HELP = '/help/digby-lite';

export function isDigbyLite(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.DIGBY_LITE === '1';
}

/** Why a feature that needs an extra container is unavailable — user-safe, no env names. */
export const LITE_CODING_UNAVAILABLE =
  'Server-side Docker coding sandboxes are not part of Digby Lite: they need the full self-host stack. ' +
  'You can still run coding sessions on your own machine with `digby code --local` or `digby acp`, or see Help → Digby Lite to move to the full stack.';

/**
 * Express middleware: answer 503 with the Lite explanation instead of letting
 * a container-backed feature start and then fail. A no-op outside Lite.
 */
export function rejectInLite(message: string): RequestHandler {
  return (_req, res, next) => {
    if (!isDigbyLite()) { next(); return; }
    res.status(503).json({ error: message, code: 'LITE_UNAVAILABLE', help: LITE_HELP });
  };
}
