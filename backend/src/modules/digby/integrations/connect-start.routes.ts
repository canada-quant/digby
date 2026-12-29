/**
 * In-chat Connect card start (ticket 7d5c9365, review fix).
 *
 * The card's button used to navigate to `/<provider>/auth?token=<session
 * token>` — the session token sat in a navigable URL (history, referrer,
 * proxy logs). Instead:
 *
 *   POST /integrations/connect/handoff  (authenticated, Authorization header)
 *        { id: <card id> } → { handoff } — a single-use 90 s id binding the
 *        card's owner, provider and return-to-chat target. The card must be
 *        the caller's own, pending, and a Connect card.
 *   GET  /integrations/connect/start?h=<handoff>
 *        consumes the id and runs the provider's own start route for that
 *        user. The id is the only thing in the URL and dies on first use.
 */

import { Router, type Request, type Response, type NextFunction } from 'express';
import { authenticate } from '../../../middleware/auth';
import { issueConnectHandoff, takeConnectHandoff, safeChatReturnTo } from './oauth-return';

const router = Router();

/** The provider start routes, by provider (lazy: these pull heavy dependencies). */
const STARTERS: Record<string, (req: Request, res: Response, next: NextFunction) => unknown> = {
  google: (req, res, next) => require('../google/google-oauth.controller').default.startAuth(req, res, next),
  microsoft: (req, res, next) => require('../microsoft/microsoft-oauth.controller').default.startAuth(req, res, next),
  slack: (req, res, next) => require('../slack/slack-oauth.controller').default.startAuth(req, res, next),
  asana: (req, res, next) => require('../asana/asana-oauth.controller').default.startAuth(req, res, next),
  x: (req, res, next) => require('../x/x-oauth.controller').default.startAuth(req, res, next),
  xero: (req, res, next) => require('../xero/xero-oauth.controller').default.startAuth(req, res, next),
};

router.post('/handoff', authenticate, async (req, res) => {
  try {
    const userId = (req as any).user?.id as string | undefined;
    const id = typeof req.body?.id === 'string' ? req.body.id.trim() : '';
    if (!userId || !id) {
      res.status(400).json({ error: 'A signed-in user and a card id are required.' });
      return;
    }
    // Integrations are adult-only (the Microsoft route's rejectChild, which the
    // fabricated req.user on /start would bypass): refuse a Digby Kids child here,
    // where the real authenticated user is on the request.
    if ((req as any).user?.isChild) {
      res.status(403).json({ error: 'Integrations are not available for child accounts.' });
      return;
    }
    const { getPendingConfirmation } = await import('../platform/pending-confirmations');
    const row = await getPendingConfirmation(id);
    const args = (row?.args && typeof row.args === 'object' ? row.args : {}) as Record<string, unknown>;
    // Only the card's own owner may start it, and only a pending Connect card.
    if (!row || row.tool !== 'connect_integration' || row.status !== 'pending' || row.userId !== userId || typeof args.href !== 'string') {
      res.status(404).json({ error: 'Connect card not found.' });
      return;
    }
    const returnTo = safeChatReturnTo(new URL(args.href, 'http://local').searchParams.get('returnTo'));
    const handoff = await issueConnectHandoff({ userId, provider: String(args.provider), returnTo });
    if (!handoff) {
      res.status(503).json({ error: 'Could not start the connection. Try again.' });
      return;
    }
    res.json({ handoff });
  } catch {
    res.status(500).json({ error: 'Could not start the connection.' });
  }
});

router.get('/start', async (req, res, next) => {
  try {
    const h = await takeConnectHandoff(req.query.h);
    if (!h) {
      res.status(400).json({ error: 'This Connect link has expired. Go back to the chat and press Continue again.' });
      return;
    }
    // The start routes read the user off req.user; the consumed handoff is the proof.
    (req as any).user = { id: h.userId };
    // Express 5: req.query is a getter, so the return target is bound by
    // replacing the query object itself (assigning a key is silently dropped).
    Object.defineProperty(req, 'query', { value: { ...req.query, returnTo: h.returnTo ?? '' }, configurable: true, enumerable: true });
    const start = STARTERS[h.provider];
    await start(req, res, next);
  } catch (err) {
    next(err);
  }
});

export default router;
