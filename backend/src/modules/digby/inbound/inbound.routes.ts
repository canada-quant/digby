/**
 * AGT-2 — inbound channel routes.
 *
 * Mounted under /api/digby/inbound by digby-open.routes.ts, BEFORE
 * the app-level authenticate guard: the provider webhooks are called by Slack,
 * Discord, Meta and the mail relay with no JWT — each handler verifies the
 * provider's SIGNATURE instead (inbound.controller.ts) and the raw, bounded
 * body comes from raw-body.ts (mounted in app.ts ahead of express.json).
 * The user-facing routes apply `authenticate` + `rejectChild` individually
 * (Digby Kids never pairs an external channel into the adult pipeline).
 *
 * The iMessage agent's two routes live on the imessage router (agent-token
 * auth, beside /agent/poll and /agent/result).
 */

import { Router } from 'express';
import { authenticate, rejectChild } from '../../../middleware/auth';
import * as controller from './inbound.controller';

const router = Router();

// ── Provider webhooks (public by session — signature-verified in the handler) ──
router.post('/slack/events', (req, res) => controller.slackEvents(req, res));
router.post('/discord/interactions', (req, res) => controller.discordInteractions(req, res));
router.get('/whatsapp/webhook', (req, res) => controller.whatsappVerify(req, res));
router.post('/whatsapp/webhook', (req, res) => controller.whatsappWebhook(req, res));
router.post('/email', (req, res) => controller.inboundEmail(req, res));
// SUP-3 agents in channels: Slack offer buttons (signing secret) and Teams activities (Bot Framework JWT).
router.post('/slack/interactivity', (req, res) => controller.slackInteractivity(req, res));
router.post('/teams/messages', (req, res) => controller.teamsMessages(req, res));
// Self-host messaging gateways (Signal, Matrix Appservice/bridge, Home Assistant Assist/automation).
router.post('/signal/webhook', (req, res) => controller.signalWebhook(req, res));
router.post('/matrix/events', (req, res) => controller.matrixEvents(req, res));
router.post('/homeassistant/webhook', (req, res) => controller.homeassistantWebhook(req, res));

// ── User-facing (JWT) ──
router.get('/channels', authenticate, rejectChild, (req, res, next) => controller.listChannels(req, res, next));
router.post('/:channel/pairing-code', authenticate, rejectChild, (req, res, next) => controller.createPairingCode(req, res, next));
router.patch('/:channel', authenticate, rejectChild, (req, res, next) => controller.updateChannel(req, res, next));
router.delete('/:channel/link', authenticate, rejectChild, (req, res, next) => controller.unlinkChannel(req, res, next));

export default router;
