/**
 * SUP-4 — the meeting endpoints. Same auth as every other route: a bearer
 * token = HMAC(BROWSER_SERVICE_SECRET, "ctx:" + sessionId), verified in
 * constant time; the session id is `meeting:<meeting id>`.
 *
 *   POST /v1/meeting/start   { sessionId, platform, url, botName, announce?, wakeWords?,
 *                              lobbyTimeoutMs?, aloneTimeoutMs?, emptyTimeoutMs?, maxDurationMs?,
 *                              captions?, audioFallback?, audioSegmentMs? }       → { ok, state, existing, instanceId? }
 *   POST /v1/meeting/events  { sessionId, after }  → { state, ended, endReason, selectorVersion, events, nextSeq, gap }
 *   POST /v1/meeting/chat    { sessionId, text }   → { ok }   (409 when not in the meeting)
 *   POST /v1/meeting/leave   { sessionId, reason?, message? } → { ok }
 *
 * Nothing here logs a URL, a caption or a chat line.
 *
 * `instanceId` (production adaptation): this service process's random id,
 * returned by start so the backend can pin the meeting to the box it runs in
 * (the same id is on /health).
 */

import type * as http from 'http';
import { readBody, send, type BrowserContextManager } from '../core';
import type { MeetingManager } from './manager';
import type { MeetingEndReason } from './session';

type Handler = (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => Promise<boolean>;

const LEAVE_REASONS: ReadonlySet<string> = new Set(['requested', 'leave_command', 'max_duration']);

export function meetingRoutes(mgr: BrowserContextManager, meetings: MeetingManager, opts: { instanceId?: string } = {}): Handler {
  return async (req, res, url) => {
    if (!url.pathname.startsWith('/v1/meeting/') || req.method !== 'POST') return false;
    const raw = await readBody(req, 64 * 1024);
    let body: Record<string, any>;
    try { body = JSON.parse(raw || '{}'); } catch { send(res, 400, { error: 'invalid json' }); return true; }
    const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : '';
    if (!sessionId) { send(res, 400, { error: 'sessionId required' }); return true; }
    const presented = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!mgr.verifyToken(sessionId, presented)) { send(res, 401, { error: 'invalid session token' }); return true; }

    switch (url.pathname) {
      case '/v1/meeting/start': {
        const r = meetings.start(body as any);
        if (!r.ok) send(res, r.status, { ok: false, error: r.error });
        else send(res, 200, { ...r, ...(opts.instanceId ? { instanceId: opts.instanceId } : {}) });
        return true;
      }
      case '/v1/meeting/events': {
        const s = meetings.get(sessionId);
        if (!s) { send(res, 404, { error: 'no such meeting session' }); return true; }
        send(res, 200, s.snapshot(Number(body.after) || 0, Number(body.max) || 500));
        return true;
      }
      case '/v1/meeting/chat': {
        const s = meetings.get(sessionId);
        if (!s) { send(res, 404, { error: 'no such meeting session' }); return true; }
        const r = await s.postChat(String(body.text ?? ''));
        send(res, r.ok ? 200 : r.error?.startsWith('not in the meeting') ? 409 : 422, r);
        return true;
      }
      case '/v1/meeting/leave': {
        const reason = (LEAVE_REASONS.has(String(body.reason)) ? body.reason : 'requested') as MeetingEndReason;
        const message = typeof body.message === 'string' && body.message.trim() ? body.message : null;
        const found = meetings.leave(sessionId, reason, message);
        send(res, found ? 200 : 404, found ? { ok: true } : { error: 'no such meeting session' });
        return true;
      }
      default:
        send(res, 404, { error: 'not found' });
        return true;
    }
  };
}
