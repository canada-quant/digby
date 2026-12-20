/**
 * AGT-4 — browser-agent HTTP handlers: saved logins, the private credential
 * form, the saved-login confirm card, and in-app takeover.
 *
 *   GET    /browser-agent/saved-logins                         the caller's saved logins (never a secret)
 *   DELETE /browser-agent/saved-logins/:id                     delete one
 *   POST   /browser-agent/saved-logins/:id/ask-every-time      revoke "Always for this site"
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

import { NextFunction, Response } from 'express';
import type { AuthRequest } from '../../../middleware/auth';
import logger from '../../../utils/logger';
import {
  CREDENTIAL_FIELD_KINDS,
  CredentialFieldKind,
  TAKEOVER_IDLE_MS,
  clearTakeover,
  getBrowserRun,
  getTakeover,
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
} from './saved-logins.service';
import {
  resolveSavedLoginConfirmation,
  revokeStandingApprovals,
  standingApprovalIds,
  type SavedLoginDecision,
} from './saved-login-consent';
import { dispatchTakeoverInput, takeoverFrame, type TakeoverInput } from './takeover';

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
    const { encryptValue } = await import('../../digby/coding/credentials.service');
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
    const frame = input.type === 'move' || input.type === 'down' ? null : await takeoverFrame(run).catch(() => null);
    res.json({ success: true, data: { ok: true, ...(frame ? { frame } : {}) } });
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
    const frame = await takeoverFrame(run).catch(() => null);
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
