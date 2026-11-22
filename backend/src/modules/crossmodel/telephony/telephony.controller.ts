/**
 * SUP-7 telephony — the signed-in HTTP surface: Account → Phone (verify your
 * number, your own Digby line), an agent's Phone settings, one call's
 * transcript, and Admin → Phone (provider status, numbers, caps, the log).
 *
 * Bodies are validated by the route schemas; errors ride next(error) to the
 * global errorHandler. Kids are refused (rejectChild per route, and again
 * here). In air-gap mode every route but GET /telephony/me answers 404; that
 * one says `state: 'airgap'` so the UI hides Phone entirely.
 */

import { NextFunction, Response } from 'express';
import prisma from '../../../config/database';
import { AuthRequest } from '../../../middleware/auth';
import { AppError } from '../../../middleware/app-error';
import logger from '../../../utils/logger';
import { isAdminViewer } from '../view/view-mode';
import { BLOCKED_REASON_TEXT, blockedReason, countryAllowed, formatPhone, maskPhone, normalizeE164 } from './phone-numbers';
import { telephonyProvider, telephonyUrls } from './providers';
import { PROVIDER_LABEL, telephonyConfig } from './telephony-config';
import { TELEPHONY_LIMITS } from './telephony-limits';
import {
  adminLog,
  agentLineKey,
  assertAdmin,
  assertAdultViewer,
  assertNotAirgapped,
  beginVerification,
  checkCaps,
  confirmVerification,
  getCall,
  isOptedOut,
  lineActivity,
  lineForAgent,
  lineForUser,
  listNumbers,
  loadLineSettings,
  loadSettings,
  orgOf,
  registerNumber,
  removeNumber,
  removeVerifiedPhone,
  saveLineSettings,
  smsCostMicros,
  smsSegments,
  updateNumber,
  updateSettings,
  userLineKey,
  userUsage,
  verifiedPhoneOf,
  type Viewer,
} from './telephony.service';

const db = prisma as any;

const viewerOf = (req: AuthRequest): Viewer => ({
  id: req.user!.id,
  role: (req.user as any)?.role ?? null,
  email: (req.user as any)?.email ?? null,
  isChild: (req.user as any)?.isChild === true,
});

type Handler = (req: AuthRequest, res: Response) => Promise<unknown>;
const handle = (fn: Handler) => async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    await fn(req, res);
  } catch (error) {
    next(error);
  }
};

function statusView() {
  const cfg = telephonyConfig();
  return {
    state: cfg.state,
    available: cfg.enabled,
    provider: cfg.provider,
    providerLabel: cfg.provider ? PROVIDER_LABEL[cfg.provider] : null,
    voiceReady: cfg.voiceReady,
  };
}

// ── Account → Phone ──────────────────────────────────────────────────────────

/** GET /telephony/me */
export const me = handle(async (req, res) => {
  const viewer = viewerOf(req);
  const status = statusView();
  if (status.state === 'airgap') {
    res.json({ success: true, data: { ...status, verifiedPhone: null, pending: null, line: null, usage: null, isAdmin: false } });
    return;
  }
  await assertAdultViewer(viewer);
  const [verified, pending, line, usage, settings] = await Promise.all([
    verifiedPhoneOf(viewer.id),
    db.telephonyPhoneVerification.findUnique({ where: { userId: viewer.id } }),
    lineForUser(viewer.id),
    userUsage(viewer.id),
    loadSettings(),
  ]);
  res.json({
    success: true,
    data: {
      ...status,
      isAdmin: isAdminViewer(viewer as any),
      verifiedPhone: verified ? formatPhone(verified) : null,
      pending: pending && new Date(pending.expiresAt).getTime() > Date.now() ? { phone: formatPhone(pending.e164), expiresAt: new Date(pending.expiresAt).toISOString() } : null,
      line: line ? { number: formatPhone(line.number.e164), label: line.number.label, settings: line.settings } : null,
      usage: { minutes: usage.minutes, sms: usage.sms, minutesCap: settings.userMonthlyMinutes, smsCap: settings.userMonthlySms },
    },
  });
});

/** Which of the instance's numbers sends a verification code: the person's own line, an agent of theirs, else any registered number. */
async function verificationSender(userId: string): Promise<string | null> {
  const own = await lineForUser(userId);
  if (own) return own.number.e164;
  const agentNum = await db.telephonyNumber.findFirst({ where: { assignedKind: 'agent', assignedUserId: userId } });
  if (agentNum) return agentNum.e164;
  const any = await db.telephonyNumber.findFirst({ orderBy: { createdAt: 'asc' } });
  return any?.e164 ?? null;
}

/** POST /telephony/me/phone/verify — { phone } → a 6-digit code by text. */
export const startVerify = handle(async (req, res) => {
  assertNotAirgapped();
  const viewer = viewerOf(req);
  await assertAdultViewer(viewer);
  const provider = telephonyProvider();
  if (!provider) throw new AppError(503, 'Phone calls and texts are not set up on this Digby.');
  const raw = String(req.body?.phone ?? '');
  const blocked = blockedReason(raw);
  if (blocked) throw new AppError(400, BLOCKED_REASON_TEXT[blocked]);
  const e164 = normalizeE164(raw);
  if (!e164) throw new AppError(400, BLOCKED_REASON_TEXT.invalid);
  const settings = await loadSettings();
  if (!countryAllowed(e164, settings.countryAllowlist)) throw new AppError(400, 'Digby texts Canada and the US (+1) only. An admin can allow other country codes.');
  if (await isOptedOut(e164)) throw new AppError(409, 'That number texted STOP to Digby. Text START to a Digby number first.');
  if (await db.telephonyNumber.findUnique({ where: { e164 } })) throw new AppError(400, 'That is one of this Digby\'s own numbers.');
  const from = await verificationSender(viewer.id);
  if (!from) throw new AppError(409, 'No Digby number is set up yet, so a code cannot be sent. Ask your admin.');
  const caps = await checkCaps(viewer.id, { sms: 1 });
  if (!caps.ok) throw new AppError(429, 'This month\'s texts are used up. Ask your admin to raise the cap.');
  const begun = await beginVerification(viewer.id, e164);
  if ('refused' in begun) {
    throw begun.refused === 'taken'
      ? new AppError(409, 'That number is already verified on another account.')
      : new AppError(429, `Too many codes sent. Try again in an hour (at most ${TELEPHONY_LIMITS.verifyMaxSendsPerHour} an hour).`);
  }
  const text = `Your Digby verification code is ${begun.code}. It expires in ${Math.round(TELEPHONY_LIMITS.verifyCodeTtlSec / 60)} minutes. If you did not ask for it, ignore this text.`;
  try {
    const sent = await provider.sendSms({ from, to: e164, text });
    const segments = smsSegments(text);
    // The code itself is never stored in the message log: the body is replaced.
    await db.telephonyMessage.create({
      data: {
        provider: provider.id, providerMessageId: sent.providerMessageId, direction: 'outbound', ownerId: viewer.id, orgId: await orgOf(viewer.id),
        remoteE164: e164, senderKind: 'system', status: 'sent', body: '(verification code)', segments, costEstimateMicros: smsCostMicros(segments, settings),
      },
    });
  } catch (err: any) {
    logger.warn(`telephony: verification text to ${maskPhone(e164)} failed (${err?.status ?? err?.name ?? 'error'})`);
    throw new AppError(502, 'The code could not be sent. Check the number and try again.');
  }
  res.json({ success: true, data: { phone: formatPhone(e164), expiresInSeconds: TELEPHONY_LIMITS.verifyCodeTtlSec } });
});

const CONFIRM_ERRORS: Record<string, [number, string]> = {
  none: [404, 'Ask for a code first.'],
  expired: [410, 'That code expired. Ask for a new one.'],
  wrong: [400, 'That code is not right. Check the text and try again.'],
  locked: [429, 'Too many wrong codes. Ask for a new one.'],
  taken: [409, 'That number is already verified on another account.'],
};

/** POST /telephony/me/phone/confirm — { code }. */
export const confirmVerify = handle(async (req, res) => {
  assertNotAirgapped();
  const viewer = viewerOf(req);
  await assertAdultViewer(viewer);
  const r = await confirmVerification(viewer.id, String(req.body?.code ?? ''));
  if (!r.ok) {
    const [status, message] = CONFIRM_ERRORS[r.reason];
    throw new AppError(status, message);
  }
  res.json({ success: true, data: { verifiedPhone: formatPhone(r.e164) } });
});

/** DELETE /telephony/me/phone */
export const removePhone = handle(async (req, res) => {
  assertNotAirgapped();
  const viewer = viewerOf(req);
  await assertAdultViewer(viewer);
  await removeVerifiedPhone(viewer.id);
  res.json({ success: true, data: { verifiedPhone: null } });
});

/** PUT /telephony/me/line — the person's own line settings. */
export const updateMyLine = handle(async (req, res) => {
  assertNotAirgapped();
  const viewer = viewerOf(req);
  await assertAdultViewer(viewer);
  const settings = await saveLineSettings(userLineKey(viewer.id), viewer.id, null, req.body ?? {});
  res.json({ success: true, data: { settings } });
});

/** GET /telephony/me/activity — calls and texts on the person's own line. */
export const myActivity = handle(async (req, res) => {
  assertNotAirgapped();
  const viewer = viewerOf(req);
  await assertAdultViewer(viewer);
  res.json({ success: true, data: { items: await lineActivity({ ownerId: viewer.id, agentId: null }) } });
});

/** GET /telephony/calls/:callId — one of my calls with its transcript. */
export const call = handle(async (req, res) => {
  assertNotAirgapped();
  const viewer = viewerOf(req);
  await assertAdultViewer(viewer);
  res.json({ success: true, data: await getCall(viewer, String(req.params.callId)) });
});

// ── Agent → Phone ────────────────────────────────────────────────────────────

async function ownedAgent(viewer: Viewer, agentId: string) {
  const a = await db.namedAgent.findFirst({ where: { id: agentId, ownerId: viewer.id, archivedAt: null }, select: { id: true, name: true } });
  if (!a) throw new AppError(404, 'Agent not found');
  return a;
}

/** GET /named-agents/:id/phone */
export const agentPhone = handle(async (req, res) => {
  assertNotAirgapped();
  const viewer = viewerOf(req);
  await assertAdultViewer(viewer);
  const agent = await ownedAgent(viewer, String(req.params.id));
  const line = await lineForAgent(agent.id, viewer.id);
  const settings = line?.settings ?? await loadLineSettings(agentLineKey(agent.id));
  res.json({
    success: true,
    data: {
      ...statusView(),
      number: line ? { number: formatPhone(line.number.e164), label: line.number.label } : null,
      settings,
      verifiedPhone: (await verifiedPhoneOf(viewer.id)) ? true : false,
      activity: line ? await lineActivity({ ownerId: viewer.id, agentId: agent.id }) : [],
    },
  });
});

/** PUT /named-agents/:id/phone */
export const updateAgentPhone = handle(async (req, res) => {
  assertNotAirgapped();
  const viewer = viewerOf(req);
  await assertAdultViewer(viewer);
  const agent = await ownedAgent(viewer, String(req.params.id));
  const settings = await saveLineSettings(agentLineKey(agent.id), viewer.id, agent.id, req.body ?? {});
  await db.activity.create({ data: { userId: viewer.id, action: 'agent.phone_settings', resource: 'named_agents', metadata: { agentId: agent.id } } }).catch(() => undefined);
  res.json({ success: true, data: { settings } });
});

// ── Admin → Phone ────────────────────────────────────────────────────────────

/** GET /telephony/admin — provider status (never a secret), webhook URLs, numbers, caps. */
export const adminOverview = handle(async (req, res) => {
  assertNotAirgapped();
  const viewer = viewerOf(req);
  assertAdmin(viewer);
  const cfg = telephonyConfig();
  const urls = telephonyUrls(cfg.publicBaseUrl);
  res.json({
    success: true,
    data: {
      ...statusView(),
      missing: cfg.missing,
      publicUrl: cfg.publicBaseUrl,
      webhooks: urls
        ? cfg.provider === 'telnyx'
          ? { messaging: urls.telnyx, voice: urls.telnyx }
          : { messaging: urls.twilioSms, voice: urls.twilioVoice, status: urls.twilioStatus }
        : null,
      numbers: await listNumbers(),
      settings: await loadSettings(),
    },
  });
});

/** PUT /telephony/admin/settings */
export const adminSettings = handle(async (req, res) => {
  res.json({ success: true, data: await updateSettings(viewerOf(req), req.body ?? {}) });
});

/** POST /telephony/admin/numbers — { e164, label? } (must already exist in the provider account). */
export const adminAddNumber = handle(async (req, res) => {
  const provider = telephonyProvider();
  const lookup = async (e164: string) => {
    if (!provider) throw new Error('no provider');
    return provider.lookupNumber(e164);
  };
  res.status(201).json({ success: true, data: await registerNumber(viewerOf(req), req.body ?? {}, lookup) });
});

/** PATCH /telephony/admin/numbers/:numberId — { label?, assign? } */
export const adminUpdateNumber = handle(async (req, res) => {
  res.json({ success: true, data: await updateNumber(viewerOf(req), String(req.params.numberId), req.body ?? {}) });
});

/** DELETE /telephony/admin/numbers/:numberId */
export const adminRemoveNumber = handle(async (req, res) => {
  res.json({ success: true, data: await removeNumber(viewerOf(req), String(req.params.numberId)) });
});

/** GET /telephony/admin/log?kind=calls|texts&before=&limit= — metadata only. */
export const adminLogs = handle(async (req, res) => {
  assertNotAirgapped();
  assertAdmin(viewerOf(req));
  const q = req.query as { kind?: string; before?: string; limit?: number };
  res.json({ success: true, data: { kind: q.kind === 'texts' ? 'texts' : 'calls', items: await adminLog(q.kind === 'texts' ? 'texts' : 'calls', { before: q.before ?? null, limit: q.limit }) } });
});
