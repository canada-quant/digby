/**
 * SUP-7 telephony — the OPEN router: the provider webhooks.
 *
 * Mounted in app.ts's open section (before the single authenticate guard):
 * providers carry no JWT. Every handler verifies the provider SIGNATURE over
 * the raw body (read before express.json by telephonyRawBody), refuses
 * replays, and 404s a number that is not this instance's
 * (telephony-webhooks.ts). It must never add router.use(authenticate) or any
 * middleware that ends a request: non-matching requests fall through to the
 * guard.
 */
import { Router } from 'express';
import { telephonyWebhook } from './telephony-webhooks';

const router = Router();

// POST /telephony/webhooks/twilio/sms — Twilio: an inbound text to one of this Digby's numbers (X-Twilio-Signature)
router.post('/telephony/webhooks/twilio/sms', telephonyWebhook('twilio-sms'));

// POST /telephony/webhooks/twilio/voice — Twilio: an incoming call; answers TwiML (live agent, voicemail or decline) (X-Twilio-Signature)
router.post('/telephony/webhooks/twilio/voice', telephonyWebhook('twilio-voice'));

// POST /telephony/webhooks/twilio/status — Twilio: call status callbacks, and the end of a voicemail recording (X-Twilio-Signature)
router.post('/telephony/webhooks/twilio/status', telephonyWebhook('twilio-status'));

// POST /telephony/webhooks/twilio/recording — Twilio: a voicemail recording is ready to transcribe (X-Twilio-Signature)
router.post('/telephony/webhooks/twilio/recording', telephonyWebhook('twilio-recording'));

// POST /telephony/webhooks/twilio/sms-status — Twilio: delivery status of a text Digby sent (X-Twilio-Signature)
router.post('/telephony/webhooks/twilio/sms-status', telephonyWebhook('twilio-sms-status'));

// POST /telephony/webhooks/telnyx — Telnyx: every messaging and Call Control event (Ed25519 signature + timestamp)
router.post('/telephony/webhooks/telnyx', telephonyWebhook('telnyx'));

export default router;
