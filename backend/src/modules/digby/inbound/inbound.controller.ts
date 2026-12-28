/**
 * AGT-2 — inbound channel HTTP handlers.
 *
 * TWO postures, one module (the webhook.controller pattern):
 *   - PROVIDER WEBHOOKS (public by session, authenticated by SIGNATURE):
 *       POST /inbound/slack/events          Slack signing secret, 5-min window
 *       POST /inbound/discord/interactions  Ed25519 (DISCORD_PUBLIC_KEY)
 *       GET  /inbound/whatsapp/webhook      Meta hub.verify_token handshake
 *       POST /inbound/whatsapp/webhook      X-Hub-Signature-256 (app secret)
 *       POST /inbound/email                 Digby HMAC (INBOUND_EMAIL_SECRET), 5-min window
 *     A channel whose secrets are unset answers 503 (off by default). A bad
 *     signature answers ONE uniform 401 that never says which part failed.
 *     Bodies are raw and bounded (raw-body.ts).
 *   - iMESSAGE AGENT (agent-token auth, mounted on the imessage router):
 *       GET  /imessage/agent/inbound-config  the owner's allowlist for the Mac
 *       POST /imessage/agent/inbound         new incoming iMessages
 *   - USER (JWT + rejectChild):
 *       GET    /inbound/channels                 the cards' status
 *       POST   /inbound/:channel/pairing-code    mint a one-time code
 *       PATCH  /inbound/:channel                 enable/disable (+ iMessage allowlist)
 *       DELETE /inbound/:channel/link            unpair
 */

import type { Request, Response, NextFunction } from 'express';
import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { DISCORD_USAGE, EPHEMERAL, ResponseType, discordInboundConfig, discordReply, enrichDiscordInboundMedia, parseDiscordInteraction } from './channels/discord';
import { emailInboundConfig, emailReply, parseInboundEmail } from './channels/email';
import { homeassistantInboundConfig, homeassistantReply, parseHomeAssistantWebhook, verifyHomeAssistantWebhookAuth } from './channels/homeassistant';
import { IMESSAGE_INBOUND_POLL_SECONDS, parseAgentInbound } from './channels/imessage';
import { matrixInboundConfig, matrixSendMessage, parseMatrixRoomEvent, verifyMatrixWebhookAuth } from './channels/matrix';
import { parseSignalEnvelope, signalInboundConfig, signalSendMessage, verifySignalWebhookAuth } from './channels/signal';
import { enrichSlackInboundMedia, parseSlackEvent, slackInboundConfig, slackPostMessage } from './channels/slack';
import { enrichWhatsAppInboundMedia, parseWhatsAppWebhook, whatsappInboundConfig, whatsappSend } from './channels/whatsapp';
import { processInbound, type PipelineResult } from './inbound-pipeline';
import { channelConfigured } from './channel-config';
import { CHANNEL_LABEL, INBOUND_CHANNELS, isInboundChannel, type InboundChannel, type InboundOutcome } from './inbound.types';
import { notices } from './notices';
import { findLinkedUser, mintPairCode } from './pairing';
import { resolveInboundPersistedId } from '../untrusted-text-guard';
import { rawBodyOf } from './raw-body';
import { getChannelSettings, updateChannelSettings, type AllowlistEntry } from './settings';
import { verifyDiscordSignature, verifyEmailSignature, verifyMetaChallenge, verifyMetaSignature, verifySlackSignature } from './signatures';

/** ONE answer for every signature failure — no hint which part failed. */
const INVALID_SIGNATURE = { error: 'invalid request signature' };
const NOT_CONFIGURED = { error: 'not configured' };

function parseJson(raw: Buffer): any | undefined {
  try { return JSON.parse(raw.toString('utf8')); } catch { return undefined; }
}

function logFailure(channel: InboundChannel, err: any): void {
  logger.warn(`inbound ${channel}: processing failed: ${err?.message ?? err}`);
}

// ── Slack ────────────────────────────────────────────────────────────────────

export async function slackEvents(req: Request, res: Response) {
  const cfg = slackInboundConfig();
  if (cfg.missing.length) return res.status(503).json(NOT_CONFIGURED);
  const raw = rawBodyOf(req);
  if (!verifySlackSignature({ signingSecret: cfg.signingSecret, timestamp: req.headers['x-slack-request-timestamp'], signature: req.headers['x-slack-signature'], rawBody: raw })) {
    return res.status(401).json(INVALID_SIGNATURE);
  }
  const body = parseJson(raw);
  if (body === undefined) return res.status(400).json({ error: 'invalid JSON' });
  const parsed = parseSlackEvent(body);
  if (parsed.kind === 'challenge') return res.status(200).json({ challenge: parsed.challenge });
  // ACK inside Slack's 3-second window, then work.
  res.status(200).json({ ok: true });
  void (async () => {
    // SUP-3: a channel an agent is bound to belongs to the teammate pipeline
    // (mentions, thread follow-ups, watch); every other event — DMs, and
    // channels no agent is in — stays on the AGT-2 path below.
    const teammate = await import('../channel-agents/teammate.controller')
      .then((m) => m.routeSlackEventBody(body))
      .catch(() => 'fallback' as const);
    if (teammate === 'handled' || parsed.kind !== 'message') return;
    // SECURITY (ff196ae2): only a PAIRED sender may spend the bot Bearer token
    // on a Slack attachment download. Resolve the sender exactly as the
    // pipeline does (raw provider id through resolveInboundPersistedId) before
    // enriching; an unpaired sender's message still goes to processInbound so
    // the unknown-sender notice flow is unchanged.
    let msg = parsed.message;
    if (parsed.message.attachments?.length && typeof enrichSlackInboundMedia === 'function') {
      const linked = await findLinkedUser('slack', resolveInboundPersistedId(parsed.message.externalUserId)).catch(() => null);
      if (linked) {
        msg = await enrichSlackInboundMedia(parsed.message).catch(() => parsed.message);
      }
    }
    const r = await processInbound(msg);
    if (r.notice && msg.replyTarget.channel === 'slack') {
      await slackPostMessage({ channelId: msg.replyTarget.channelId, threadTs: msg.replyTarget.threadTs || undefined }, r.notice);
    }
  })().catch((err) => logFailure('slack', err));
}

// ── SUP-3 teammate endpoints (agents in Slack / Teams channels) ────────────

/** POST /inbound/slack/interactivity — offer buttons (signature-verified like events). */
export async function slackInteractivity(req: Request, res: Response) {
  const m = await import('../channel-agents/teammate.controller');
  return m.slackInteractivity(req, res);
}

/** POST /inbound/teams/messages — Bot Framework activities (JWT-verified). */
export async function teamsMessages(req: Request, res: Response) {
  const m = await import('../channel-agents/teammate.controller');
  return m.teamsMessages(req, res);
}

// ── Discord ─────────────────────────────────────────────────────────────────

/** The line a deferred Discord response is edited to when the pipeline did not queue a run. */
export function discordFallbackLine(outcome: InboundOutcome): string {
  switch (outcome.status) {
    case 'disabled': return notices.disabled('discord');
    case 'rate_limited': return notices.rateLimited();
    case 'duplicate': return 'Already received.';
    case 'empty': return DISCORD_USAGE;
    case 'unknown_sender': return notices.pairingInstruction('discord');
    case 'muted': return 'This thread is currently muted. Send /mute off to resume.';
    case 'command': return 'Done.';
    default: return notices.failed();
  }
}

export async function discordInteractions(req: Request, res: Response) {
  const cfg = discordInboundConfig();
  if (cfg.missing.length) return res.status(503).json(NOT_CONFIGURED);
  const raw = rawBodyOf(req);
  if (!verifyDiscordSignature({ publicKeyHex: cfg.publicKey, timestamp: req.headers['x-signature-timestamp'], signature: req.headers['x-signature-ed25519'], rawBody: raw })) {
    return res.status(401).json(INVALID_SIGNATURE);
  }
  const body = parseJson(raw);
  if (body === undefined) return res.status(400).json({ error: 'invalid JSON' });
  const parsed = parseDiscordInteraction(body);
  if (parsed.kind === 'pong') return res.status(200).json({ type: ResponseType.PONG });
  if (parsed.kind === 'usage') return res.status(200).json({ type: ResponseType.CHANNEL_MESSAGE, data: { content: DISCORD_USAGE, flags: EPHEMERAL, allowed_mentions: { parse: [] } } });
  if (parsed.kind === 'ignore') return res.status(200).json({ type: ResponseType.CHANNEL_MESSAGE, data: { content: 'Digby does not handle that interaction.', flags: EPHEMERAL } });
  const msg = parsed.message;
  if (msg.replyTarget.channel !== 'discord') return res.status(400).json({ error: 'bad target' });
  const target = msg.replyTarget;
  // An unpaired sender is told privately, at once — nothing is queued.
  let linked: { userId: string } | null = null;
  if (!parsed.pairing) {
    let timer: NodeJS.Timeout | undefined;
    linked = await Promise.race([
      findLinkedUser('discord', msg.externalUserId).catch(() => null),
      new Promise<null>((r) => { timer = setTimeout(() => r(null), 1500); }),
    ]).finally(() => clearTimeout(timer));
    if (!linked) {
      return res.status(200).json({ type: ResponseType.CHANNEL_MESSAGE, data: { content: notices.pairingInstruction('discord'), flags: EPHEMERAL, allowed_mentions: { parse: [] } } });
    }
  }
  // Inside Discord's 3-second window: DEFER, then answer by editing the deferred message.
  res.status(200).json({ type: ResponseType.DEFERRED_CHANNEL_MESSAGE, data: { flags: parsed.pairing ? EPHEMERAL : 0 } });
  void (async () => {
    const enriched = msg.attachments?.length && typeof enrichDiscordInboundMedia === 'function'
      ? await enrichDiscordInboundMedia(msg).catch(() => msg)
      : msg;
    const r: PipelineResult = await processInbound(enriched);
    if (r.outcome.status === 'queued' && !r.notice) return; // the run's answer edits the deferred message (inbound-reply)
    if (r.outcome.status === 'muted' && !r.notice) {
      await discordReply(target, discordFallbackLine(r.outcome));
      return;
    }
    await discordReply(target, r.notice ?? discordFallbackLine(r.outcome));
  })()
    .catch(async (err) => {
      logFailure('discord', err);
      await discordReply(target, notices.failed()).catch(() => false);
    });
}

// ── WhatsApp ────────────────────────────────────────────────────────────────

export async function whatsappVerify(req: Request, res: Response) {
  const cfg = whatsappInboundConfig();
  if (cfg.missing.length) return res.status(503).json(NOT_CONFIGURED);
  const q = req.query as Record<string, unknown>;
  if (!verifyMetaChallenge({ verifyToken: cfg.verifyToken, mode: q['hub.mode'], token: q['hub.verify_token'] })) {
    return res.status(403).json({ error: 'forbidden' });
  }
  const challenge = typeof q['hub.challenge'] === 'string' ? q['hub.challenge'] : '';
  return res.status(200).type('text/plain').send(challenge.replace(/[^\w.-]/g, '').slice(0, 200));
}

export async function whatsappWebhook(req: Request, res: Response) {
  const cfg = whatsappInboundConfig();
  if (cfg.missing.length) return res.status(503).json(NOT_CONFIGURED);
  const raw = rawBodyOf(req);
  if (!verifyMetaSignature({ appSecret: cfg.appSecret, signature: req.headers['x-hub-signature-256'], rawBody: raw })) {
    return res.status(401).json(INVALID_SIGNATURE);
  }
  const body = parseJson(raw);
  if (body === undefined) return res.status(400).json({ error: 'invalid JSON' });
  res.status(200).json({ ok: true });
  const messages = parseWhatsAppWebhook(body, cfg.phoneNumberId);
  void (async () => {
    for (const rawMsg of messages) {
      try {
        const msg = rawMsg.attachments?.length && typeof enrichWhatsAppInboundMedia === 'function'
          ? await enrichWhatsAppInboundMedia(rawMsg).catch(() => rawMsg)
          : rawMsg;
        const r = await processInbound(msg);
        if (r.notice && msg.replyTarget.channel === 'whatsapp') await whatsappSend(msg.replyTarget, r.notice);
      } catch (err) {
        logFailure('whatsapp', err);
      }
    }
  })();
}

// ── Email ───────────────────────────────────────────────────────────────────

export async function inboundEmail(req: Request, res: Response) {
  const cfg = emailInboundConfig();
  if (cfg.missing.length) return res.status(503).json(NOT_CONFIGURED);
  const raw = rawBodyOf(req);
  if (!verifyEmailSignature({ secret: cfg.secret, timestamp: req.headers['x-digby-timestamp'], signature: req.headers['x-digby-signature'], rawBody: raw })) {
    return res.status(401).json(INVALID_SIGNATURE);
  }
  if (!raw.length) return res.status(400).json({ error: 'empty message' });
  const own = [process.env.DIGBY_SMTP_FROM, process.env.DIGBY_SMTP_USER].map((s) => String(s ?? '').trim()).filter(Boolean);
  const parsed = parseInboundEmail(raw, { allowedSenders: cfg.allowedSenders, ownAddresses: own });
  if (parsed.kind === 'ignore') return res.status(202).json({ ok: true, status: 'ignored' });
  try {
    const r = await processInbound(parsed.message);
    // Email answers only a successful pairing — every other fixed line would be backscatter to a possibly forged From.
    if (r.outcome.status === 'paired' && r.notice && parsed.message.replyTarget.channel === 'email' && cfg.replyConfigured) {
      await emailReply(parsed.message.replyTarget, r.notice);
    }
    return res.status(200).json({ ok: true, status: r.outcome.status });
  } catch (err: any) {
    logFailure('email', err);
    return res.status(500).json({ error: 'processing failed' }); // the relay retries; the ledger dedupes
  }
}

// ── Signal (self-hosted signal-cli-rest-api webhook) ────────────────────────

export async function signalWebhook(req: Request, res: Response) {
  const cfg = signalInboundConfig();
  if (cfg.missing.length || !cfg.webhookSecret) return res.status(503).json(NOT_CONFIGURED);
  const raw = rawBodyOf(req);
  if (!verifySignalWebhookAuth({
    secret: cfg.webhookSecret,
    authorization: req.headers.authorization,
    signature: req.headers['x-signal-signature'],
    rawBody: raw,
  })) {
    return res.status(401).json(INVALID_SIGNATURE);
  }
  const body = parseJson(raw);
  if (body === undefined) return res.status(400).json({ error: 'invalid JSON' });
  const envelopes = Array.isArray(body) ? body.slice(0, 50) : [body];
  res.status(200).json({ ok: true });
  void (async () => {
    for (const item of envelopes) {
      const parsed = parseSignalEnvelope(item, cfg.number, new Date(), { groupAllowlist: cfg.groupAllowlist });
      if (parsed.kind !== 'message') continue;
      const r = await processInbound(parsed.message);
      if (r.notice && parsed.message.replyTarget.channel === 'signal') {
        await signalSendMessage(parsed.message.replyTarget, r.notice);
      }
    }
  })().catch((err) => logFailure('signal', err));
}

// ── Matrix (Client-Server v3 Appservice / bridge webhook) ───────────────────

export async function matrixEvents(req: Request, res: Response) {
  const cfg = matrixInboundConfig();
  if (cfg.missing.length || !cfg.webhookSecret) return res.status(503).json(NOT_CONFIGURED);
  const raw = rawBodyOf(req);
  if (!verifyMatrixWebhookAuth({
    secret: cfg.webhookSecret,
    authorization: req.headers.authorization,
    queryToken: req.query?.access_token as string | string[] | undefined,
  })) {
    return res.status(401).json(INVALID_SIGNATURE);
  }
  const body = parseJson(raw);
  if (body === undefined) return res.status(400).json({ error: 'invalid JSON' });
  const events: Array<{ roomId: string; event: any; isDirectRoom?: boolean }> = [];
  if (Array.isArray(body?.events)) {
    for (const ev of body.events.slice(0, 50)) {
      const rid = String(ev?.room_id ?? body?.room_id ?? '').trim();
      if (rid) events.push({ roomId: rid, event: ev, isDirectRoom: body?.is_direct === true || ev?.is_direct === true });
    }
  } else if (body?.event && typeof body.event === 'object') {
    const rid = String(body.room_id ?? body.event.room_id ?? '').trim();
    if (rid) events.push({ roomId: rid, event: body.event, isDirectRoom: body?.is_direct === true });
  } else if (body?.room_id && body?.type) {
    events.push({ roomId: String(body.room_id).trim(), event: body, isDirectRoom: body?.is_direct === true });
  }
  res.status(200).json({ ok: true });
  void (async () => {
    for (const item of events) {
      const parsed = parseMatrixRoomEvent(item.roomId, item.event, {
        botUserId: cfg.userId,
        roomAllowlist: cfg.roomAllowlist,
        isDirectRoom: item.isDirectRoom,
      });
      if (parsed.kind !== 'message') continue;
      const r = await processInbound(parsed.message);
      if (r.notice && parsed.message.replyTarget.channel === 'matrix') {
        await matrixSendMessage(parsed.message.replyTarget, r.notice);
      }
    }
  })().catch((err) => logFailure('matrix', err));
}

// ── Home Assistant (Assist / automation webhook) ────────────────────────────

export async function homeassistantWebhook(req: Request, res: Response) {
  const cfg = homeassistantInboundConfig();
  if (cfg.missing.length) return res.status(503).json(NOT_CONFIGURED);
  const raw = rawBodyOf(req);
  if (!verifyHomeAssistantWebhookAuth({
    expectedToken: cfg.webhookToken,
    authorization: req.headers.authorization,
    headerToken: req.headers['x-digby-ha-token'],
  })) {
    return res.status(401).json(INVALID_SIGNATURE);
  }
  const body = parseJson(raw);
  if (body === undefined) return res.status(400).json({ error: 'invalid JSON' });
  const parsed = parseHomeAssistantWebhook(body);
  if (parsed.kind === 'ignore') return res.status(202).json({ ok: true, status: 'ignored' });
  try {
    const r = await processInbound(parsed.message);
    if (r.notice && parsed.message.replyTarget.channel === 'homeassistant') {
      await homeassistantReply(parsed.message.replyTarget, r.notice).catch(() => false);
    }
    return res.status(200).json({ ok: true, status: r.outcome.status, ...(r.notice ? { notice: r.notice } : {}) });
  } catch (err: any) {
    logFailure('homeassistant', err);
    return res.status(500).json({ error: 'processing failed' });
  }
}

// ── iMessage (agent-token auth) ─────────────────────────────────────────────

export async function imessageInboundConfig(req: Request, res: Response) {
  const agent = (req as any).agent as { id: string; userId: string } | undefined;
  if (!agent?.userId) return res.status(401).json({ error: 'Invalid agent token' });
  try {
    const s = await getChannelSettings(agent.userId, 'imessage');
    return res.json({
      enabled: s.enabled && s.allowlist.length > 0,
      allowlist: s.allowlist.map((e) => e.handle),
      allowGroups: s.allowGroups,
      pollSeconds: IMESSAGE_INBOUND_POLL_SECONDS,
    });
  } catch (err: any) {
    logFailure('imessage', err);
    return res.status(503).json({ error: 'unavailable' });
  }
}

export async function imessageInbound(req: Request, res: Response) {
  const agent = (req as any).agent as { id: string; userId: string } | undefined;
  if (!agent?.userId) return res.status(401).json({ error: 'Invalid agent token' });
  const messages = parseAgentInbound(req.body, agent);
  const outcomes: string[] = [];
  for (const msg of messages) {
    try {
      outcomes.push((await processInbound(msg)).outcome.status);
    } catch (err) {
      logFailure('imessage', err);
      outcomes.push('failed');
    }
  }
  return res.json({ ok: true, accepted: messages.length, outcomes });
}

// ── User routes ─────────────────────────────────────────────────────────────

const WEBHOOK_PATH: Partial<Record<InboundChannel, string>> = {
  slack: '/api/digby/inbound/slack/events',
  discord: '/api/digby/inbound/discord/interactions',
  whatsapp: '/api/digby/inbound/whatsapp/webhook',
  email: '/api/digby/inbound/email',
  signal: '/api/digby/inbound/signal/webhook',
  matrix: '/api/digby/inbound/matrix/events',
  homeassistant: '/api/digby/inbound/homeassistant/webhook',
};

/** GET /inbound/channels — one entry per channel for the Account → Integrations cards. */
export async function listChannels(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const admin = (req.user as any)?.role === 'ADMIN';
    const [links, settings, agents] = await Promise.all([
      prisma.inboundChannelLink.findMany({ where: { userId }, select: { channel: true, displayName: true, linkedAt: true, lastInboundAt: true } }),
      prisma.inboundChannelSetting.findMany({ where: { userId }, select: { channel: true, enabled: true, allowlist: true, allowGroups: true, lastInboundAt: true } }),
      prisma.iMessageAgent.count({ where: { userId } }).catch(() => 0),
    ]);
    const base = (process.env.FRONTEND_URL ?? '').split(',')[0].trim().replace(/\/$/, '');
    const data = await Promise.all(INBOUND_CHANNELS.map(async (channel) => {
      const cfg = channelConfigured(channel);
      const link = links.find((l) => l.channel === channel) ?? null;
      const s = settings.find((x) => x.channel === channel);
      const full = channel === 'imessage' ? await getChannelSettings(userId, 'imessage') : null;
      return {
        channel,
        label: CHANNEL_LABEL[channel] === 'email' ? 'Email' : CHANNEL_LABEL[channel],
        configured: cfg.configured,
        ...(admin ? { missing: cfg.missing, ...(WEBHOOK_PATH[channel] ? { webhookUrl: `${base}${WEBHOOK_PATH[channel]}` } : {}) } : {}),
        enabled: s ? s.enabled : true,
        linked: link ? { displayName: link.displayName, linkedAt: link.linkedAt, lastInboundAt: link.lastInboundAt } : null,
        lastInboundAt: s?.lastInboundAt ?? link?.lastInboundAt ?? null,
        ...(channel === 'imessage' ? { agentPaired: agents > 0, allowlist: full!.allowlist, allowGroups: full!.allowGroups } : {}),
      };
    }));
    res.json({ success: true, data });
  } catch (err) { next(err); }
}

function channelParam(req: Request, res: Response): InboundChannel | null {
  const c = String(req.params.channel ?? '').toLowerCase();
  if (!isInboundChannel(c)) { res.status(404).json({ error: 'Unknown channel' }); return null; }
  return c;
}

/** POST /inbound/:channel/pairing-code */
export async function createPairingCode(req: Request, res: Response, next: NextFunction) {
  try {
    const channel = channelParam(req, res);
    if (!channel) return;
    if (channel === 'imessage') return res.status(400).json({ error: 'iMessage uses your paired Mac and a contact allowlist — no pairing code' });
    if (!channelConfigured(channel).configured && channel !== 'email') return res.status(400).json({ error: 'not_configured' });
    if (channel === 'email' && emailInboundConfig().missing.length) return res.status(400).json({ error: 'not_configured' });
    const { code, expiresInSec } = await mintPairCode(channel, req.user!.id);
    const how = channel === 'discord' ? `/digby pair:${code}` : channel === 'email' ? `Email Digby with the subject: pair ${code}` : `pair ${code}`;
    res.json({ success: true, data: { code, expiresInSec, send: how } });
  } catch (err) { next(err); }
}

/** PATCH /inbound/:channel  { enabled?, allowlist?, allowGroups? } */
export async function updateChannel(req: Request, res: Response, next: NextFunction) {
  try {
    const channel = channelParam(req, res);
    if (!channel) return;
    const b = req.body ?? {};
    if (b.enabled !== undefined && typeof b.enabled !== 'boolean') return res.status(400).json({ error: 'enabled must be a boolean' });
    if (channel !== 'imessage' && (b.allowlist !== undefined || b.allowGroups !== undefined)) {
      return res.status(400).json({ error: 'allowlist and allowGroups apply to iMessage only' });
    }
    if (b.allowlist !== undefined && !Array.isArray(b.allowlist)) return res.status(400).json({ error: 'allowlist must be an array' });
    if (b.allowGroups !== undefined && typeof b.allowGroups !== 'boolean') return res.status(400).json({ error: 'allowGroups must be a boolean' });
    const s = await updateChannelSettings(req.user!.id, channel, {
      ...(typeof b.enabled === 'boolean' ? { enabled: b.enabled } : {}),
      ...(Array.isArray(b.allowlist) ? { allowlist: b.allowlist as AllowlistEntry[] } : {}),
      ...(typeof b.allowGroups === 'boolean' ? { allowGroups: b.allowGroups } : {}),
    });
    res.json({ success: true, data: { channel, enabled: s.enabled, ...(channel === 'imessage' ? { allowlist: s.allowlist, allowGroups: s.allowGroups } : {}) } });
  } catch (err) { next(err); }
}

/** DELETE /inbound/:channel/link */
export async function unlinkChannel(req: Request, res: Response, next: NextFunction) {
  try {
    const channel = channelParam(req, res);
    if (!channel) return;
    const r = await prisma.inboundChannelLink.deleteMany({ where: { userId: req.user!.id, channel } });
    res.json({ success: true, data: { removed: r.count } });
  } catch (err) { next(err); }
}
