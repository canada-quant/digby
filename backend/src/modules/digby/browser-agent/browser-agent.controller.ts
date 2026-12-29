/**
 * AGT-4 — browser-agent HTTP handlers: saved logins, the private credential
 * form, the saved-login confirm card, and in-app takeover.
 *
 *   GET    /browser-agent/saved-logins                         the caller's saved logins (never a secret)
 *   DELETE /browser-agent/saved-logins/:id                     delete one
 *   POST   /browser-agent/saved-logins/:id/ask-every-time      revoke "Always for this site"
 *   POST   /browser-agent/saved-logins/:id/unattended          { allow } — the explicit allow for unattended (machine-triggered) runs
 *   POST   /browser-agent/saved-login-confirmations/:id        answer the confirm card (once | always | deny)
 *   POST   /browser-agent/runs/:runId/credentials              submit the private form (one-time token)
 *   POST   /browser-agent/runs/:runId/credentials/cancel       decline the form
 *   GET    /browser-agent/runs/:runId/takeover                 takeover state
 *   POST   /browser-agent/runs/:runId/takeover                 request a takeover
 *   POST   /browser-agent/runs/:runId/takeover/input           one mouse / keyboard / scroll event (active takeover only)
 *   GET    /browser-agent/runs/:runId/takeover/frame           a fresh frame (active takeover only)
 *   POST   /browser-agent/runs/:runId/takeover/hand-back       give control back to the agent
 *
 * OWNERSHIP: every run route loads the run record and answers 404 unless it is
 * the caller's (no existence leak); saved logins and confirmations are scoped
 * by user id inside the query.
 *
 * PRIVACY: the credential and takeover-input handlers validate by hand and
 * never echo, log or persist a value. Submitted credentials are encrypted with
 * the stored-API-key helper before they touch the shared store, and only the
 * run that asked can read them.
 */

import { randomUUID } from 'crypto';
import { NextFunction, Response } from 'express';
import type { AuthRequest } from '../../../middleware/auth';
import logger from '../../../utils/logger';
import {
  clearDesktopSidebarPresence,
  getActiveClientContext,
  getBrowserRoutingPreference,
  getDesktopSidebarPresence,
  listDesktopSidebarClients,
  popDesktopSidebarCommand,
  refreshDesktopSidebarPresence,
  registerBrowserLiveActivityToken,
  registerDesktopSidebarPresence,
  sanitizeDeviceName,
  setBrowserRoutingPreference,
  submitDesktopSidebarResult,
} from './desktop-sidebar-relay';
import {
  CREDENTIAL_FIELD_KINDS,
  CredentialFieldKind,
  PROCESS_INSTANCE_ID,
  TAKEOVER_IDLE_MS,
  clearTakeover,
  getBrowserRun,
  getTakeover,
  getTakeoverFrame,
  postRunControl,
  putTakeover,
  redeemCredentialRequest,
  type BrowserRunRecord,
  type RedeemFailure,
} from './run-control';
import {
  chatAllowsSave,
  deleteSavedLogin,
  listSavedLogins,
  originHost,
  setAllowUnattended,
} from './saved-logins.service';
import {
  resolveSavedLoginConfirmation,
  revokeStandingApprovals,
  standingApprovalIds,
  type SavedLoginDecision,
} from './saved-login-consent';
import {
  dispatchTakeoverInput,
  dispatchTakeoverNav,
  freshTakeoverFrame,
  type TakeoverInput,
  type TakeoverNavAction,
} from './takeover';
import {
  BROWSER_SERVICE_ENABLED,
  sessionBrowserAction,
  sessionBrowserAvailable,
  sessionBrowserStreamConfig,
} from './session-browser-client';
import {
  dispatchSessionOp,
  getRelayedSessionFrame,
  getSessionOwner,
  isLiveRemoteOwner,
  markSessionViewer,
  publishSessionFrame,
  saveSharedProfileState,
  type LocalSessionExecutor,
  type SessionRelayResponse,
} from './session-relay';

const MAX_VALUE = 512;

function runNotFound(res: Response) {
  return res.status(404).json({ error: 'Browser run not found' });
}

/** The caller's live run, or null (404 already sent). */
async function ownedRun(req: AuthRequest, res: Response): Promise<BrowserRunRecord | null> {
  const run = await getBrowserRun(String(req.params.runId || ''));
  if (!run || run.userId !== req.user!.id) {
    runNotFound(res);
    return null;
  }
  return run;
}

// ── Saved logins ─────────────────────────────────────────────────────────────

export async function listSavedLoginsHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const rows = await listSavedLogins(userId);
    const always = await standingApprovalIds(userId, rows.map((r) => r.id));
    res.json({
      success: true,
      data: {
        logins: rows.map((r) => ({ ...r, host: originHost(r.origin), alwaysAllowed: always.has(r.id) })),
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function deleteSavedLoginHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    await deleteSavedLogin(req.user!.id, String(req.params.id));
    res.json({ success: true, data: { deleted: true } });
  } catch (error) {
    next(error);
  }
}

export async function askEveryTimeHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const id = String(req.params.id);
    const rows = await listSavedLogins(userId);
    if (!rows.some((r) => r.id === id)) return res.status(404).json({ error: 'Saved login not found' });
    const revoked = await revokeStandingApprovals(userId, id);
    res.json({ success: true, data: { revoked } });
  } catch (error) {
    next(error);
  }
}

export async function setUnattendedHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const allow = req.body?.allow;
    if (typeof allow !== 'boolean') return res.status(400).json({ error: 'allow must be true or false' });
    await setAllowUnattended(req.user!.id, String(req.params.id), allow);
    logger.info(`browser agent: saved login ${String(req.params.id)} — unattended runs ${allow ? 'allowed' : 'not allowed'}`);
    res.json({ success: true, data: { allowUnattended: allow } });
  } catch (error) {
    next(error);
  }
}

export async function answerSavedLoginConfirmationHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const decision = req.body?.decision as SavedLoginDecision;
    if (decision !== 'once' && decision !== 'always' && decision !== 'deny') {
      return res.status(400).json({ error: 'decision must be once, always or deny' });
    }
    const r = await resolveSavedLoginConfirmation({ id: String(req.params.id), userId: req.user!.id, decision });
    if (!r.ok && r.error === 'not_found') return res.status(404).json({ error: 'Confirmation not found' });
    if (!r.ok) return res.status(409).json({ error: 'Already answered' });
    res.json({ success: true, data: { decision } });
  } catch (error) {
    next(error);
  }
}

// ── Private credential form ──────────────────────────────────────────────────

const REDEEM_STATUS: Record<RedeemFailure, { status: number; error: string }> = {
  not_found: { status: 410, error: 'This sign-in form has expired or was already used.' },
  expired: { status: 410, error: 'This sign-in form has expired or was already used.' },
  replayed: { status: 410, error: 'This sign-in form has expired or was already used.' },
  // A token for someone else's run, or another run's token: indistinguishable
  // from a missing form (no existence leak), and the request is NOT burned.
  wrong_user: { status: 404, error: 'Sign-in form not found' },
  wrong_run: { status: 404, error: 'Sign-in form not found' },
  bad_token: { status: 403, error: 'This sign-in form link is not valid.' },
};

/** Pick only known, well-formed values. Never echoes them. */
function parseValues(raw: unknown): { values: Partial<Record<CredentialFieldKind, string>> } | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'values must be an object' };
  const values: Partial<Record<CredentialFieldKind, string>> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!CREDENTIAL_FIELD_KINDS.includes(k as CredentialFieldKind)) return { error: 'unexpected field' };
    if (typeof v !== 'string' || !v || v.length > MAX_VALUE || v.includes('\u0000')) return { error: `invalid ${k}` };
    values[k as CredentialFieldKind] = v;
  }
  return { values };
}

export async function submitCredentialsHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const runId = String(req.params.runId || '');
    const requestId = typeof req.body?.requestId === 'string' ? req.body.requestId.slice(0, 120) : '';
    const token = typeof req.body?.token === 'string' ? req.body.token.slice(0, 200) : '';
    if (!requestId || !token) return res.status(400).json({ error: 'requestId and token are required' });
    const parsed = parseValues(req.body?.values);
    if ('error' in parsed) return res.status(400).json({ error: `Invalid sign-in details (${parsed.error}).` });

    // Prove the token WITHOUT consuming it, check the answer is complete, then consume.
    const peek = await redeemCredentialRequest({ requestId, token, userId, runId, peek: true });
    if (!peek.ok) {
      const m = REDEEM_STATUS[peek.reason];
      return res.status(m.status).json({ error: m.error });
    }
    const missing = peek.request.fields.filter((f) => !parsed.values[f]);
    if (missing.length) return res.status(400).json({ error: `Fill in: ${missing.join(', ')}.` });
    const extra = Object.keys(parsed.values).filter((k) => !peek.request.fields.includes(k as CredentialFieldKind));
    if (extra.length) return res.status(400).json({ error: 'Invalid sign-in details (unexpected field).' });

    // Ghost / chat-less runs never save — the server decides, not the client.
    const save = req.body?.save === true && peek.request.allowSave && (await chatAllowsSave(userId, peek.request.chatId));

    const won = await redeemCredentialRequest({ requestId, token, userId, runId });
    if (!won.ok) {
      const m = REDEEM_STATUS[won.reason];
      return res.status(m.status).json({ error: m.error });
    }
    const { encryptValue } = await import('../coding/credentials.service');
    const payloadEnc = encryptValue(JSON.stringify({ values: parsed.values }));
    await postRunControl(runId, { kind: 'credentials', requestId, payloadEnc, save });
    logger.info(`browser agent: sign-in form ${requestId} answered for run ${runId} (${peek.request.fields.length} field(s), save ${save ? 'yes' : 'no'})`);
    res.json({ success: true, data: { accepted: true, saved: save } });
  } catch (error) {
    next(error);
  }
}

export async function cancelCredentialsHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const runId = String(req.params.runId || '');
    const requestId = typeof req.body?.requestId === 'string' ? req.body.requestId.slice(0, 120) : '';
    const token = typeof req.body?.token === 'string' ? req.body.token.slice(0, 200) : '';
    if (!requestId || !token) return res.status(400).json({ error: 'requestId and token are required' });
    const r = await redeemCredentialRequest({ requestId, token, userId, runId });
    if (!r.ok) {
      const m = REDEEM_STATUS[r.reason];
      return res.status(m.status).json({ error: m.error });
    }
    await postRunControl(runId, { kind: 'credentials_cancel', requestId });
    res.json({ success: true, data: { cancelled: true } });
  } catch (error) {
    next(error);
  }
}

// ── Takeover ─────────────────────────────────────────────────────────────────

export async function getTakeoverHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const run = await ownedRun(req, res);
    if (!run) return;
    const t = await getTakeover(run.runId);
    res.json({ success: true, data: { capable: run.takeoverCapable, state: t && t.userId === run.userId ? t.state : 'none', idleMs: TAKEOVER_IDLE_MS } });
  } catch (error) {
    next(error);
  }
}

export async function requestTakeoverHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const run = await ownedRun(req, res);
    if (!run) return;
    if (!run.takeoverCapable) return res.status(409).json({ error: 'This browser session cannot be taken over from the chat.' });
    const cur = await getTakeover(run.runId);
    if (cur && cur.state !== 'handed_back') return res.json({ success: true, data: { state: cur.state } });
    const now = Date.now();
    await putTakeover({ runId: run.runId, userId: run.userId, state: 'requested', requestedAt: now, lastActivityAt: now });
    res.json({ success: true, data: { state: 'requested' } });
  } catch (error) {
    next(error);
  }
}

const BUTTONS = new Set(['left', 'right', 'middle']);
const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v);

/** Validate one takeover input event. Never echoes typed text. */
export function parseTakeoverInput(raw: any): TakeoverInput | null {
  if (!raw || typeof raw !== 'object') return null;
  const button = raw.button === undefined ? undefined : BUTTONS.has(raw.button) ? raw.button : null;
  if (button === null) return null;
  switch (raw.type) {
    case 'click':
      if (!num(raw.x) || !num(raw.y)) return null;
      return { type: 'click', x: raw.x, y: raw.y, ...(button ? { button } : {}), ...(raw.clickCount === 2 || raw.clickCount === 3 ? { clickCount: raw.clickCount } : {}) };
    case 'move':
    case 'down':
    case 'up':
      if (!num(raw.x) || !num(raw.y)) return null;
      return { type: raw.type, x: raw.x, y: raw.y, ...(button ? { button } : {}) };
    case 'wheel':
      if (!num(raw.dx) || !num(raw.dy)) return null;
      return { type: 'wheel', dx: raw.dx, dy: raw.dy, ...(num(raw.x) && num(raw.y) ? { x: raw.x, y: raw.y } : {}) };
    case 'key':
      if (typeof raw.key !== 'string' || !raw.key || raw.key.length > 40) return null;
      return { type: 'key', key: raw.key };
    case 'text':
      if (typeof raw.text !== 'string' || !raw.text || raw.text.length > 2000) return null;
      return { type: 'text', text: raw.text };
    default:
      return null;
  }
}

/** The caller's ACTIVE takeover of this run, or null (409 already sent). */
async function activeTakeover(run: BrowserRunRecord, userId: string, res: Response) {
  const t = await getTakeover(run.runId);
  if (!t || t.userId !== userId || t.state !== 'active') {
    res.status(409).json({ error: 'You are not in control of this browser right now.' });
    return null;
  }
  return t;
}

export async function takeoverInputHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const run = await ownedRun(req, res);
    if (!run) return;
    const t = await activeTakeover(run, req.user!.id, res);
    if (!t) return;
    const input = parseTakeoverInput(req.body);
    if (!input) return res.status(400).json({ error: 'Invalid input event.' });
    await putTakeover({ ...t, lastActivityAt: Date.now() });
    const r = await dispatchTakeoverInput(run, input);
    if (!r.ok) return res.status(422).json({ error: r.error || 'The browser did not accept that input.' });
    // A pointer move needs no frame; everything else returns the page after it.
    const frame = input.type === 'move' || input.type === 'down'
      ? null
      : (r.frame ?? (await freshTakeoverFrame(run).catch(() => null)));
    res.json({ success: true, data: { ok: true, ...(r.url ? { url: r.url } : {}), ...(r.tabs ? { tabs: r.tabs } : {}), ...(frame ? { frame } : {}) } });
  } catch (error) {
    next(error);
  }
}

function normalizeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().slice(0, 2048);
  if (!trimmed) return null;
  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : /^[a-z0-9.-]+\.[a-z]{2,}(?:[/:?#]|$)/i.test(trimmed)
      ? `https://${trimmed}`
      : null;
  if (!withScheme) return null;
  try {
    const u = new URL(withScheme);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.toString();
  } catch {
    return null;
  }
}

function parseNavAction(raw: any): TakeoverNavAction | null {
  if (!raw || typeof raw !== 'object') return null;
  const act = raw.action || (raw.url ? 'goto' : null);
  switch (act) {
    case 'goto': {
      const url = normalizeHttpUrl(raw.url);
      return url ? { action: 'goto', url } : null;
    }
    case 'back':
    case 'forward':
    case 'reload':
      return { action: act };
    case 'switch_tab':
    case 'close_tab': {
      const idx = Number(raw.tabIndex);
      return Number.isInteger(idx) && idx >= 0 && idx < 50 ? { action: act, tabIndex: idx } : null;
    }
    case 'viewport': {
      const w = Number(raw.width);
      const h = Number(raw.height);
      if (!Number.isFinite(w) || !Number.isFinite(h)) return null;
      return {
        action: 'viewport',
        width: Math.max(320, Math.min(1920, Math.round(w))),
        height: Math.max(480, Math.min(1200, Math.round(h))),
      };
    }
    default:
      return null;
  }
}

export async function takeoverNavigateHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const run = await ownedRun(req, res);
    if (!run) return;
    const t = await activeTakeover(run, req.user!.id, res);
    if (!t) return;
    const nav = parseNavAction(req.body);
    if (!nav) return res.status(400).json({ error: 'Invalid browser navigation request.' });
    await putTakeover({ ...t, lastActivityAt: Date.now() });
    const r = await dispatchTakeoverNav(run, nav);
    if (!r.ok) return res.status(422).json({ error: r.error || 'Navigation failed.' });
    const frame = r.frame ?? (await freshTakeoverFrame(run).catch(() => null));
    res.json({
      success: true,
      data: { ok: true, url: r.url ?? frame?.url, tabs: r.tabs ?? frame?.tabs, ...(frame ? { frame } : {}) },
    });
  } catch (error) {
    next(error);
  }
}

/** Proxy browser-service's real-time CDP screencast SSE stream directly to res. */
async function pipeBrowserServiceStream(
  req: AuthRequest,
  res: Response,
  sessionKey: string,
  opts: {
    quality?: number;
    shouldContinue?: () => Promise<boolean>;
    /** The run's tab when the stream opens. */
    tabId?: string | null;
    /** The run's tab as it is NOW: polled, and a change re-opens the upstream there. */
    getTabId?: () => Promise<string | null>;
  } = {},
): Promise<void> {
  // c8c54edb: the run's live stream follows ITS tab by stable id. When the run's
  // tab changes (the user switched tabs during a takeover — review P-3), the
  // upstream is re-opened on the new tab while the client's stream stays up.
  // One latched "closed" flag and one try/finally own the whole lifetime: every
  // exit removes the listeners, aborts the upstream and ends an open response.
  let closed = false;
  let ac: AbortController | null = null;
  const cleanup = () => {
    closed = true;
    ac?.abort();
  };
  req.on('close', cleanup);
  res.on('close', cleanup);
  try {
    let curTabId = opts.tabId ?? null;
    for (let rebinds = 0; ; rebinds += 1) {
      const cfg = sessionBrowserStreamConfig(sessionKey, opts.quality ?? 72, curTabId);
      if (!cfg) {
        if (!res.headersSent) res.status(503).json({ error: 'Hosted browser service is not configured.' });
        return;
      }
      ac = new AbortController();
      let upstream: globalThis.Response;
      try {
        upstream = await fetch(cfg.url, {
          method: 'GET',
          headers: { Authorization: `Bearer ${cfg.token}`, Accept: 'text/event-stream' },
          signal: ac.signal,
        });
      } catch {
        if (!res.headersSent) res.status(503).json({ error: 'Hosted browser stream unavailable.' });
        return;
      }
      if (!upstream.ok || !upstream.body) {
        if (!res.headersSent) res.status(upstream.status === 401 ? 503 : upstream.status).json({ error: 'Hosted browser stream rejected.' });
        return;
      }
      if (!res.headersSent) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders?.();
      }

      let rebound = false;
      const tick = async (): Promise<void> => {
        const [goOn, tabNow] = await Promise.all([
          opts.shouldContinue ? opts.shouldContinue() : Promise.resolve(true),
          opts.getTabId ? opts.getTabId() : Promise.resolve(curTabId),
        ]);
        if (closed) return;
        if (!goOn) {
          ac?.abort();
        } else if (tabNow !== curTabId) {
          // The run moved to another tab: end this upstream and re-open it there.
          rebound = true;
          ac?.abort();
        }
      };
      const guardTimer: NodeJS.Timeout | null = opts.shouldContinue || opts.getTabId
        ? setInterval(() => { void tick().catch(() => {}); }, 1500)
        : null;

      try {
        const reader = upstream.body.getReader();
        const decoder = new TextDecoder();
        for (;;) {
          const { done, value } = await reader.read();
          if (done || closed || res.writableEnded) break;
          res.write(decoder.decode(value, { stream: true }));
        }
      } catch {
        /* client disconnect, guard abort or rebind */
      }
      if (guardTimer) clearInterval(guardTimer);
      if (closed || res.writableEnded || !rebound || rebinds >= 20) return;
      // Finish any half-written event before the new tab's stream starts.
      res.write('\n\n');
      curTabId = (await opts.getTabId?.().catch(() => null)) ?? null;
      if (closed || res.writableEnded) return;
    }
  } finally {
    req.off('close', cleanup);
    res.off('close', cleanup);
    ac?.abort();
    if (!res.writableEnded) res.end();
  }
}

export async function takeoverStreamHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const run = await ownedRun(req, res);
    if (!run) return;
    const userId = req.user!.id;
    const t = await activeTakeover(run, userId, res);
    if (!t) return;
    if (run.driver !== 'hosted' || !run.sessionKey) {
      return res.status(409).json({ error: 'This browser session does not support live streaming.' });
    }
    const isRemote = Boolean(run.ownerInstanceId && run.ownerInstanceId !== PROCESS_INSTANCE_ID);
    if (!isRemote) {
      await pipeBrowserServiceStream(req, res, run.sessionKey, {
        quality: Number(req.query?.quality) || 72,
        tabId: run.tabId ?? null,
        // The record names the run's tab as it is now (the user may switch during a takeover).
        getTabId: async () => {
          const cur = await getBrowserRun(run.runId).catch(() => null);
          return cur ? (cur.tabId ?? null) : (run.tabId ?? null);
        },
        shouldContinue: async () => {
          const cur = await getTakeover(run.runId).catch(() => null);
          return !!cur && cur.userId === userId && cur.state === 'active';
        },
      });
      return;
    }

    // Cross-box run (e.g. Box C worker ↔ Box A/B web): stream relayed JPEG frames from Redis.
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    let closed = false;
    let lastTs = 0;
    let timer: NodeJS.Timeout | null = null;
    const stop = () => {
      if (closed) return;
      closed = true;
      if (timer) { clearInterval(timer); timer = null; }
      if (!res.writableEnded) res.end();
    };
    req.on('close', stop);
    res.on('close', stop);
    const push = async () => {
      if (closed) return;
      const cur = await getTakeover(run.runId).catch(() => null);
      if (closed) return;
      if (!cur || cur.userId !== userId || cur.state !== 'active') { stop(); return; }
      const frame = await getTakeoverFrame(run.runId).catch(() => null);
      if (frame && frame.ts !== lastTs && !closed && !res.writableEnded) {
        lastTs = frame.ts;
        res.write(`event: frame\ndata: ${JSON.stringify({ screenshotBase64: frame.screenshotBase64, mime: frame.mime, url: frame.url, tabs: frame.tabs, ...(typeof frame.proxyUsed === 'boolean' ? { proxyUsed: frame.proxyUsed } : {}) })}\n\n`);
      }
    };
    await push();
    if (closed || res.writableEnded) return;
    timer = setInterval(() => void push(), 300);
  } catch (error) {
    next(error);
  }
}

export async function takeoverFrameHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const run = await ownedRun(req, res);
    if (!run) return;
    const t = await activeTakeover(run, req.user!.id, res);
    if (!t) return;
    const frame = await freshTakeoverFrame(run).catch(() => null);
    res.json({ success: true, data: { frame } });
  } catch (error) {
    next(error);
  }
}

export async function handBackHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const run = await ownedRun(req, res);
    if (!run) return;
    const t = await getTakeover(run.runId);
    if (!t || t.userId !== run.userId) return res.json({ success: true, data: { state: 'none' } });
    if (t.state === 'requested') {
      // Never activated — withdrawing the request is the whole hand-back.
      await clearTakeover(run.runId);
      return res.json({ success: true, data: { state: 'none' } });
    }
    await putTakeover({ ...t, state: 'handed_back' });
    res.json({ success: true, data: { state: 'handed_back' } });
  } catch (error) {
    next(error);
  }
}

// ── Standalone Interactive Cloud Browser (per-user persistent sidebar session) ─

const userSessionKey = (userId: string) => `user:${userId}`;

function sendRelayResponse(res: Response, out: SessionRelayResponse): void {
  if (out.status >= 400) {
    res.status(out.status).json({ error: out.error || 'Cloud browser request failed.' });
    return;
  }
  res.status(out.status).json({ success: true, data: out.data ?? {} });
}

/** Local executor run on whichever box OWNS this user's live Chromium context. */
const executeLocalSessionOp: LocalSessionExecutor = async (userId, op, body) => {
  const key = userSessionKey(userId);
  switch (op) {
    case 'status': {
      const tabRes = await sessionBrowserAction(key, { name: 'tabs' }, 10_000).catch(() => null);
      const tabs = tabRes?.ok && Array.isArray(tabRes.tabs) ? tabRes.tabs : [];
      const active = tabs.find((t) => t.active);
      return {
        status: 200,
        data: {
          enabled: true,
          available: true,
          profileScope: 'user',
          url: active?.url || tabRes?.url || null,
          tabs,
          proxyUsed: Boolean(tabRes?.proxyUsed),
        },
      };
    }
    case 'open': {
      const requestedUrl = body?.url ? normalizeHttpUrl(body.url) : null;
      if (body?.url && !requestedUrl) return { status: 400, error: 'Please enter a valid http(s) URL.' };
      const useProxy = typeof body?.useProxy === 'boolean' ? body.useProxy : undefined;
      if (body?.viewport && typeof body.viewport === 'object') {
        const vpObj = body.viewport as { width?: unknown; height?: unknown };
        const vw = Number(vpObj.width);
        const vh = Number(vpObj.height);
        if (Number.isFinite(vw) && Number.isFinite(vh)) {
          await sessionBrowserAction(
            key,
            {
              name: 'viewport',
              width: Math.max(320, Math.min(1920, Math.round(vw))),
              height: Math.max(480, Math.min(1200, Math.round(vh))),
            },
            10_000,
          ).catch(() => {});
        }
      }
      const tabsRes = await sessionBrowserAction(key, { name: 'tabs' }, 10_000);
      const hasOpenPage = tabsRes.ok && Array.isArray(tabsRes.tabs) && tabsRes.tabs.some((t) => t.url && t.url !== 'about:blank');
      let navRes: Awaited<ReturnType<typeof sessionBrowserAction>> | null = null;
      if (requestedUrl) {
        navRes = await sessionBrowserAction(
          key,
          { name: 'navigate', url: requestedUrl, ...(useProxy !== undefined ? { useProxy } : {}) },
          60_000,
        );
        if (!navRes.ok) return { status: navRes.status && navRes.status >= 400 ? navRes.status : 422, error: navRes.error || 'Could not open that URL.' };
        if (navRes.proxyEscalated) {
          logger.info(`browser agent: auto-escalated cloud browser session for user ${userId} to BrightData proxy (${navRes.proxyReason || 'bot-block'})`);
        }
      } else if (!hasOpenPage) {
        await sessionBrowserAction(key, { name: 'navigate', url: 'https://www.google.com' }, 30_000);
      }
      const shot = await sessionBrowserAction(key, { name: 'screenshot', imageFormat: 'jpeg', quality: 72 }, 20_000);
      const proxyUsed = Boolean(navRes?.proxyUsed ?? shot.proxyUsed ?? tabsRes.proxyUsed);
      const frame = shot.ok && shot.screenshotBase64
        ? { screenshotBase64: shot.screenshotBase64, mime: shot.mime || 'image/jpeg', url: shot.url, tabs: shot.tabs, proxyUsed }
        : null;
      if (frame) void publishSessionFrame(userId, frame);
      void saveSharedProfileState(userId);
      return {
        status: 200,
        data: {
          ok: true,
          url: shot.url || tabsRes.url || null,
          tabs: shot.tabs ?? tabsRes.tabs ?? [],
          frame,
          proxyUsed,
          ...(navRes?.proxyEscalated ? { proxyEscalated: true, ...(navRes.proxyReason ? { proxyReason: navRes.proxyReason } : {}) } : {}),
        },
      };
    }
    case 'navigate': {
      const nav = parseNavAction(body);
      if (!nav) return { status: 400, error: 'Invalid browser navigation request.' };
      const useProxy = typeof body?.useProxy === 'boolean' ? body.useProxy : undefined;
      const payload = nav.action === 'goto'
        ? { name: 'navigate', url: nav.url, ...(useProxy !== undefined ? { useProxy } : {}) }
        : nav.action === 'switch_tab' || nav.action === 'close_tab'
          ? { name: nav.action, tabIndex: nav.tabIndex }
          : nav.action === 'viewport'
            ? { name: 'viewport', width: nav.width, height: nav.height }
            : { name: nav.action };
      const r = await sessionBrowserAction(key, payload, 60_000);
      if (!r.ok) return { status: r.status && r.status >= 400 ? r.status : 422, error: r.error || 'Navigation failed.' };
      if (r.proxyEscalated) {
        logger.info(`browser agent: auto-escalated cloud browser navigate for user ${userId} to BrightData proxy (${r.proxyReason || 'bot-block'})`);
      }
      const shot = await sessionBrowserAction(key, { name: 'screenshot', imageFormat: 'jpeg', quality: 72 }, 15_000).catch(() => null);
      const proxyUsed = Boolean(r.proxyUsed ?? shot?.proxyUsed);
      const frame = shot?.ok && shot.screenshotBase64
        ? { screenshotBase64: shot.screenshotBase64, mime: shot.mime || 'image/jpeg', url: shot.url, tabs: shot.tabs, proxyUsed }
        : null;
      if (frame) void publishSessionFrame(userId, frame);
      void saveSharedProfileState(userId);
      return {
        status: 200,
        data: {
          ok: true,
          url: r.url ?? shot?.url ?? null,
          tabs: r.tabs ?? shot?.tabs ?? [],
          frame,
          proxyUsed,
          ...(r.proxyEscalated ? { proxyEscalated: true, ...(r.proxyReason ? { proxyReason: r.proxyReason } : {}) } : {}),
        },
      };
    }
    case 'input': {
      const input = parseTakeoverInput(body);
      if (!input) return { status: 400, error: 'Invalid input event.' };
      const r = await sessionBrowserAction(key, { name: 'input', input: input as unknown as Record<string, unknown> }, 15_000);
      if (!r.ok) return { status: 422, error: r.error || 'The browser did not accept that input.' };
      const skipFrame = input.type === 'move' || input.type === 'down' || body?.noFrame === true;
      const shot = skipFrame
        ? null
        : await sessionBrowserAction(key, { name: 'screenshot', imageFormat: 'jpeg', quality: 72 }, 15_000).catch(() => null);
      const proxyUsed = Boolean(r.proxyUsed ?? shot?.proxyUsed);
      const frame = shot?.ok && shot.screenshotBase64
        ? { screenshotBase64: shot.screenshotBase64, mime: shot.mime || 'image/jpeg', url: shot.url, tabs: shot.tabs, proxyUsed }
        : null;
      if (frame) void publishSessionFrame(userId, frame);
      if (input.type === 'click' || input.type === 'key' || input.type === 'text') void saveSharedProfileState(userId);
      return {
        status: 200,
        data: { ok: true, url: r.url ?? shot?.url, tabs: r.tabs ?? shot?.tabs, proxyUsed, ...(frame ? { frame } : {}) },
      };
    }
    case 'frame': {
      const shot = await sessionBrowserAction(key, { name: 'screenshot', imageFormat: 'jpeg', quality: 72 }, 15_000);
      const proxyUsed = Boolean(shot.proxyUsed);
      const frame = shot.ok && shot.screenshotBase64
        ? { screenshotBase64: shot.screenshotBase64, mime: shot.mime || 'image/jpeg', url: shot.url, tabs: shot.tabs, proxyUsed }
        : null;
      if (frame) void publishSessionFrame(userId, frame);
      return {
        status: 200,
        data: { frame, url: shot.url ?? null, tabs: shot.tabs ?? [], proxyUsed },
      };
    }
    case 'reset': {
      const r = await sessionBrowserAction(key, { name: 'reset_profile' }, 15_000);
      if (!r.ok) return { status: 500, error: r.error || 'Could not reset cloud browser profile.' };
      logger.info(`browser agent: cloud browser profile reset for user ${userId}`);
      return { status: 200, data: { reset: true } };
    }
  }
};

async function ensureHostedBrowserReady(userId: string, res: Response): Promise<string | null> {
  if (!BROWSER_SERVICE_ENABLED()) {
    res.status(503).json({ error: 'The hosted cloud browser is not enabled on this server.' });
    return null;
  }
  const key = userSessionKey(userId);
  const ok = await sessionBrowserAvailable(key).catch(() => false);
  if (!ok) {
    res.status(503).json({ error: 'The hosted cloud browser service is temporarily unavailable.' });
    return null;
  }
  return key;
}

export async function sessionStatusHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const enabled = BROWSER_SERVICE_ENABLED();
    const userId = req.user!.id;
    const key = userSessionKey(userId);
    if (!enabled) {
      return res.json({ success: true, data: { enabled: false, available: false, profileScope: 'user', tabs: [], url: null } });
    }
    const available = await sessionBrowserAvailable(key).catch(() => false);
    if (!available) {
      return res.json({ success: true, data: { enabled: true, available: false, profileScope: 'user', tabs: [], url: null } });
    }
    const out = await dispatchSessionOp(userId, 'status', undefined, executeLocalSessionOp, { claimIfUnowned: false, timeoutMs: 8_000 });
    sendRelayResponse(res, out);
  } catch (error) {
    next(error);
  }
}

export async function sessionOpenHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    if (!(await ensureHostedBrowserReady(userId, res))) return;
    if (req.body?.url && !normalizeHttpUrl(req.body.url)) {
      return res.status(400).json({ error: 'Please enter a valid http(s) URL.' });
    }
    const out = await dispatchSessionOp(userId, 'open', req.body, executeLocalSessionOp);
    sendRelayResponse(res, out);
  } catch (error) {
    next(error);
  }
}

export async function sessionNavigateHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    if (!(await ensureHostedBrowserReady(userId, res))) return;
    if (!parseNavAction(req.body)) return res.status(400).json({ error: 'Invalid browser navigation request.' });
    const out = await dispatchSessionOp(userId, 'navigate', req.body, executeLocalSessionOp);
    sendRelayResponse(res, out);
  } catch (error) {
    next(error);
  }
}

export async function sessionInputHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    if (!(await ensureHostedBrowserReady(userId, res))) return;
    if (!parseTakeoverInput(req.body)) return res.status(400).json({ error: 'Invalid input event.' });
    const out = await dispatchSessionOp(userId, 'input', req.body, executeLocalSessionOp);
    sendRelayResponse(res, out);
  } catch (error) {
    next(error);
  }
}

export async function sessionFrameHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    if (!(await ensureHostedBrowserReady(userId, res))) return;
    const out = await dispatchSessionOp(userId, 'frame', undefined, executeLocalSessionOp);
    sendRelayResponse(res, out);
  } catch (error) {
    next(error);
  }
}

export async function sessionStreamHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const key = await ensureHostedBrowserReady(userId, res);
    if (!key) return;
    const owner = await getSessionOwner(userId).catch(() => null);
    if (!isLiveRemoteOwner(owner)) {
      await pipeBrowserServiceStream(req, res, key, { quality: Number(req.query?.quality) || 72 });
      return;
    }

    // Remote box owns this user's live Chromium context: stream relayed JPEG frames via Redis.
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let closed = false;
    let lastTs = 0;
    let frameTimer: NodeJS.Timeout | null = null;
    let viewerTimer: NodeJS.Timeout | null = null;
    const stop = () => {
      if (closed) return;
      closed = true;
      if (frameTimer) { clearInterval(frameTimer); frameTimer = null; }
      if (viewerTimer) { clearInterval(viewerTimer); viewerTimer = null; }
      if (!res.writableEnded) res.end();
    };
    req.on('close', stop);
    res.on('close', stop);

    await markSessionViewer(userId);
    if (closed || res.writableEnded) return;
    const push = async () => {
      if (closed) return;
      const frame = await getRelayedSessionFrame(userId).catch(() => null);
      if (frame && frame.ts !== lastTs && !closed && !res.writableEnded) {
        lastTs = frame.ts;
        res.write(`event: frame\ndata: ${JSON.stringify({ screenshotBase64: frame.screenshotBase64, mime: frame.mime, url: frame.url, tabs: frame.tabs, ...(typeof frame.proxyUsed === 'boolean' ? { proxyUsed: frame.proxyUsed } : {}) })}\n\n`);
      }
    };
    await push();
    if (closed || res.writableEnded) return;
    frameTimer = setInterval(() => void push(), 300);
    viewerTimer = setInterval(() => void markSessionViewer(userId), 5_000);
  } catch (error) {
    next(error);
  }
}

export async function sessionResetHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    if (!(await ensureHostedBrowserReady(userId, res))) return;
    const out = await dispatchSessionOp(userId, 'reset', undefined, executeLocalSessionOp, { claimIfUnowned: false });
    sendRelayResponse(res, out);
  } catch (error) {
    next(error);
  }
}

// ── Native macOS Desktop Sidebar Browser Relay (Digby.app ≥ 0.2.1) ──────────

/**
 * GET /browser-agent/desktop-sidebar/status
 * Reports whether the user currently has a live Digby macOS app connected with
 * an agent-drivable native WKWebView sidebar browser.
 */
export async function desktopSidebarStatusHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const [presence, clients, preference, activeClient] = await Promise.all([
      getDesktopSidebarPresence(userId),
      listDesktopSidebarClients(userId),
      getBrowserRoutingPreference(userId),
      getActiveClientContext(userId),
    ]);
    res.json({
      success: true,
      data: {
        connected: Boolean(presence),
        presence: presence
          ? {
              version: presence.version,
              platform: presence.platform,
              ...(presence.deviceName ? { deviceName: presence.deviceName } : {}),
              connectedAt: presence.connectedAt,
            }
          : null,
        clients: clients.map((c) => ({
          clientId: c.clientId,
          version: c.version,
          platform: c.platform,
          ...(c.deviceName ? { deviceName: c.deviceName } : {}),
          connectedAt: c.connectedAt,
        })),
        preference,
        activeClient: activeClient
          ? {
              surface: activeClient.surface,
              ...(activeClient.browserClientId ? { browserClientId: activeClient.browserClientId } : {}),
              ...(activeClient.deviceName ? { deviceName: activeClient.deviceName } : {}),
            }
          : null,
      },
    });
  } catch (error) {
    next(error);
  }
}

/**
 * PUT /browser-agent/routing-preference
 * Sets the user's preferred browser routing mode:
 *   - 'auto'   (default — follow the active device: Mac app → Mac sidebar, phone → mobile WebView, web tab → Cloud Browser)
 *   - 'cloud'  (always prefer persistent In-App Cloud Browser)
 *   - 'client' (pin a specific connected clientId while online, auto-fallback if offline)
 */
export async function setRoutingPreferenceHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const mode = typeof req.body?.mode === 'string' ? req.body.mode.trim().toLowerCase() : '';
    const clientId = typeof req.body?.clientId === 'string' ? req.body.clientId.trim() : undefined;
    if (mode !== 'auto' && mode !== 'cloud' && mode !== 'client') {
      return res.status(400).json({ error: 'mode must be auto, cloud, or client.' });
    }
    if (mode === 'client' && (!clientId || !/^[a-zA-Z0-9_-]{8,80}$/.test(clientId))) {
      return res.status(400).json({ error: 'Valid clientId is required when mode is client.' });
    }
    const saved = await setBrowserRoutingPreference(req.user!.id, {
      mode,
      ...(mode === 'client' && clientId ? { clientId } : {}),
    });
    res.json({ success: true, data: { preference: saved } });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /browser-agent/runs/:runId/live-activity
 * Registers an iOS ActivityKit remote push token for a live browser run so the
 * server can push Dynamic Island / Lock Screen updates when takeover is needed.
 * Validated by hand; tokens are stored briefly in Redis and never logged.
 */
export async function registerLiveActivityHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const run = await ownedRun(req, res);
    if (!run) return;
    const rawToken = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    if (!/^[0-9a-fA-F]{32,256}$/.test(rawToken)) {
      return res.status(400).json({ error: 'Invalid Live Activity push token.' });
    }
    await registerBrowserLiveActivityToken(req.user!.id, run.runId, rawToken);
    res.json({ success: true, data: { registered: true } });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /browser-agent/desktop-sidebar/stream
 * Authenticated SSE channel held open by Digby.app's main web view. Registers
 * presence in Redis and streams agent browser commands in near real time.
 */
export async function desktopSidebarStreamHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const rawClientId = typeof req.query?.clientId === 'string' ? req.query.clientId.trim() : '';
    const clientId = /^[a-zA-Z0-9_-]{8,80}$/.test(rawClientId) ? rawClientId : `ds_${randomUUID()}`;
    const version = typeof req.query?.version === 'string' ? req.query.version.trim().slice(0, 32) : '0.2.1';
    const platform = typeof req.query?.platform === 'string' ? req.query.platform.trim().slice(0, 32) : 'mac';
    const deviceName = sanitizeDeviceName(req.query?.deviceName);

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let closed = false;
    let pumping = false;
    let cmdTimer: NodeJS.Timeout | null = null;
    let hbTimer: NodeJS.Timeout | null = null;
    const stop = () => {
      if (closed) return;
      closed = true;
      if (cmdTimer) { clearInterval(cmdTimer); cmdTimer = null; }
      if (hbTimer) { clearInterval(hbTimer); hbTimer = null; }
      void clearDesktopSidebarPresence(userId, clientId).catch(() => {});
      if (!res.writableEnded) res.end();
    };
    req.on('close', stop);
    res.on('close', stop);

    const presence = await registerDesktopSidebarPresence(userId, { clientId, version, platform, ...(deviceName ? { deviceName } : {}) });
    if (closed || res.writableEnded) {
      void clearDesktopSidebarPresence(userId, clientId).catch(() => {});
      return;
    }
    res.write(`event: connected\ndata: ${JSON.stringify({ clientId: presence.clientId })}\n\n`);

    const pump = async () => {
      if (closed || pumping) return;
      pumping = true;
      try {
        for (let i = 0; i < 8 && !closed && !res.writableEnded; i++) {
          const cmd = await popDesktopSidebarCommand(userId, clientId).catch(() => null);
          if (!cmd || closed || res.writableEnded) break;
          res.write(`event: command\ndata: ${JSON.stringify({ cmdId: cmd.cmdId, action: cmd.action })}\n\n`);
        }
      } finally {
        pumping = false;
      }
    };

    await pump();
    if (closed || res.writableEnded) return;
    cmdTimer = setInterval(() => void pump(), 150);
    hbTimer = setInterval(() => {
      if (closed || res.writableEnded) return;
      void refreshDesktopSidebarPresence(userId, presence).catch(() => {});
      try { res.write(': ping\n\n'); } catch { stop(); }
    }, 15_000);
  } catch (error) {
    next(error);
  }
}

/**
 * POST /browser-agent/desktop-sidebar/result
 * Receives the execution result for one command from the user's Digby.app.
 * Validated by hand; page contents and screenshots are never logged.
 */
export async function desktopSidebarResultHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const body = req.body;
    if (!body || typeof body !== 'object') {
      return res.status(400).json({ error: 'Invalid desktop sidebar result payload.' });
    }
    const cmdId = typeof body.cmdId === 'string' ? body.cmdId.trim() : '';
    if (!/^dsb_[0-9a-f-]{8,64}$/i.test(cmdId)) {
      return res.status(400).json({ error: 'Invalid command ID.' });
    }
    const ok = Boolean(body.ok);
    const error = typeof body.error === 'string' ? body.error.slice(0, 1000) : undefined;
    let result: {
      url?: string;
      title?: string;
      content?: string;
      links?: Array<{ text: string; href: string }>;
      screenshotBase64?: string;
      screenshotMime?: string;
      truncated?: boolean;
      /** ping (ticket 14e25b25): web-view health read-back — {jsAlive, isLoading, estimatedProgress}. */
      health?: { jsAlive: boolean; isLoading: boolean; estimatedProgress: number };
      /** restart (ticket 14e25b25): true when the sidebar WKWebView was re-created. */
      restarted?: boolean;
      /** Multi-tab snapshot from Digby.app ≥ 0.2.6. */
      tabs?: Array<{
        index: number;
        id?: string;
        url: string;
        title: string;
        active: boolean;
        isLoading?: boolean;
        agentDriving?: boolean;
      }>;
      activeTabIndex?: number;
    } | undefined;
    if (body.result && typeof body.result === 'object') {
      const r = body.result as Record<string, unknown>;
      const links = Array.isArray(r.links)
        ? r.links
            .filter((l): l is { text: string; href: string } =>
              Boolean(l && typeof l === 'object' && typeof (l as any).href === 'string'))
            .slice(0, 60)
            .map((l) => ({
              text: String((l as any).text || '').slice(0, 200),
              href: String((l as any).href || '').slice(0, 1000),
            }))
        : undefined;
      // Ticket 14e25b25: ping's health read-back — validated by hand like the
      // rest (it arrives from Swift via the web shell's result POST).
      const healthRaw = (r.health && typeof r.health === 'object' ? r.health : undefined) as
        | { jsAlive?: unknown; isLoading?: unknown; estimatedProgress?: unknown }
        | undefined;
      const health = healthRaw
        ? {
            jsAlive: Boolean(healthRaw.jsAlive),
            isLoading: Boolean(healthRaw.isLoading),
            estimatedProgress: typeof healthRaw.estimatedProgress === 'number' ? healthRaw.estimatedProgress : 0,
          }
        : undefined;
      const tabs = Array.isArray(r.tabs)
        ? r.tabs
            .filter((tb): tb is Record<string, unknown> => Boolean(tb && typeof tb === 'object'))
            .slice(0, 32)
            .map((tb, fallbackIdx) => ({
              index: typeof tb.index === 'number' && Number.isInteger(tb.index) && tb.index >= 0 ? tb.index : fallbackIdx,
              ...(typeof tb.id === 'string' && tb.id.trim() ? { id: tb.id.trim().slice(0, 64) } : {}),
              url: typeof tb.url === 'string' ? tb.url.slice(0, 2048) : '',
              title: typeof tb.title === 'string' ? tb.title.slice(0, 250) : '',
              active: Boolean(tb.active),
              ...(typeof tb.isLoading === 'boolean' ? { isLoading: tb.isLoading } : {}),
              ...(typeof tb.agentDriving === 'boolean' ? { agentDriving: tb.agentDriving } : {}),
            }))
        : undefined;
      const activeTabIndex =
        typeof r.activeTabIndex === 'number' && Number.isInteger(r.activeTabIndex) && r.activeTabIndex >= 0
          ? r.activeTabIndex
          : undefined;
      result = {
        ...(typeof r.url === 'string' ? { url: r.url.slice(0, 2048) } : {}),
        ...(typeof r.title === 'string' ? { title: r.title.slice(0, 500) } : {}),
        ...(typeof r.content === 'string' ? { content: r.content.slice(0, 20_000) } : {}),
        ...(links ? { links } : {}),
        ...(typeof r.screenshotBase64 === 'string' && r.screenshotBase64.length <= 4_000_000
          ? { screenshotBase64: r.screenshotBase64 }
          : {}),
        ...(typeof r.screenshotMime === 'string' ? { screenshotMime: r.screenshotMime.slice(0, 64) } : {}),
        ...(typeof r.truncated === 'boolean' ? { truncated: r.truncated } : {}),
        // Ticket 14e25b25: the health actions' read-backs must survive this
        // whitelist or the desktop driver would silently drop them.
        ...(health ? { health } : {}),
        ...(typeof r.restarted === 'boolean' ? { restarted: r.restarted } : {}),
        ...(tabs ? { tabs } : {}),
        ...(activeTabIndex !== undefined ? { activeTabIndex } : {}),
      };
    }
    await submitDesktopSidebarResult(req.user!.id, cmdId, { ok, ...(result ? { result } : {}), ...(error ? { error } : {}) });
    res.json({ success: true, data: { accepted: true } });
  } catch (error) {
    next(error);
  }
}
