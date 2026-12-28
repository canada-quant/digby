/**
 * SUP-7 telephony — the signed-in router.
 *
 * AUTH IS APP-LEVEL (the SUP-2 router's posture): no internal `authenticate`;
 * app.ts's single guard covers it, mounted at the bare API prefix after the
 * meetings router. Owner routes are scoped by owner (another account's agent
 * or call is a 404); admin routes check isAdminViewer in the service. CHILD
 * ACCOUNTS (Digby Kids) are refused on EVERY route (rejectChild, per route),
 * and again in the service.
 */
import { Router } from 'express';
import { z } from 'zod';
import { rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import { uuidString } from '../../../utils/zod-uuid';
import { TELEPHONY_LIMITS } from './telephony-limits';
import {
  adminAddNumber, adminLogs, adminOverview, adminRemoveNumber, adminSettings, adminUpdateNumber, agentPhone, call, confirmVerify, me, myActivity,
  removePhone, startVerify, updateAgentPhone, updateMyLine,
} from './telephony.controller';

const NO_NUL = (s: string) => !s.includes('\u0000');
const phoneString = z.string().trim().min(1, 'Enter a phone number').max(40, 'That number is too long').refine(NO_NUL, 'Invalid character');
const numberList = z.array(phoneString).max(TELEPHONY_LIMITS.allowListMax, `At most ${TELEPHONY_LIMITS.allowListMax} numbers`);

export const lineSettingsBody = z
  .object({
    allowedCallers: numberList.optional(),
    allowedTexters: numberList.optional(),
    greeting: z.string().max(TELEPHONY_LIMITS.greetingMax, `The greeting must be at most ${TELEPHONY_LIMITS.greetingMax} characters`).refine(NO_NUL, 'Invalid character').optional(),
    voicemailEnabled: z.boolean().optional(),
    unknownSenderPolicy: z.enum(['ignore', 'inbox']).optional(),
    allowConnectors: z.boolean().optional(),
    allowOwnerMemory: z.boolean().optional(),
  })
  .strict()
  .refine((b) => Object.values(b).some((v) => v !== undefined), 'Nothing to update');

const agentParams = z.object({ id: uuidString('Invalid agent ID') });

export const verifyStartSchema = z.object({ body: z.object({ phone: phoneString }).strict() });
export const verifyConfirmSchema = z.object({ body: z.object({ code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code') }).strict() });
export const myLineSchema = z.object({ body: lineSettingsBody });
export const agentPhoneSchema = z.object({ params: agentParams });
export const agentPhoneUpdateSchema = z.object({ params: agentParams, body: lineSettingsBody });
export const callSchema = z.object({ params: z.object({ callId: uuidString('Invalid call ID') }) });

const capInt = z.number().int().min(0).max(1_000_000);
const priceInt = z.number().int().min(0).max(10_000_000);
export const adminSettingsSchema = z.object({
  body: z
    .object({
      userMonthlyMinutes: capInt.optional(),
      userMonthlySms: capInt.optional(),
      orgMonthlyMinutes: capInt.nullable().optional(),
      orgMonthlySms: capInt.nullable().optional(),
      countryAllowlist: z.array(z.string().trim().regex(/^\+?[1-9]\d{0,2}$/, 'A country calling code, such as 44')).max(30).optional(),
      pricePerMinuteMicros: priceInt.nullable().optional(),
      pricePerSmsMicros: priceInt.nullable().optional(),
      ownerVoiceTools: z.enum(['off', 'calendar_notes']).optional(),
    })
    .strict()
    .refine((b) => Object.values(b).some((v) => v !== undefined), 'Nothing to update'),
});

export const adminAddNumberSchema = z.object({
  body: z.object({ e164: phoneString, label: z.string().trim().max(TELEPHONY_LIMITS.labelMax).refine(NO_NUL, 'Invalid character').optional() }).strict(),
});

const assign = z.union([
  z.null(),
  z.object({ kind: z.literal('agent'), agentId: uuidString('Invalid agent ID') }).strict(),
  z.object({ kind: z.literal('user'), userId: uuidString('Invalid user ID').optional(), email: z.string().trim().email('Enter an email address').max(320).optional() }).strict(),
]);
export const adminUpdateNumberSchema = z.object({
  params: z.object({ numberId: uuidString('Invalid number ID') }),
  body: z
    .object({ label: z.string().trim().max(TELEPHONY_LIMITS.labelMax).refine(NO_NUL, 'Invalid character').optional(), assign: assign.optional() })
    .strict()
    .refine((b) => b.label !== undefined || b.assign !== undefined, 'Nothing to update'),
});
export const adminRemoveNumberSchema = z.object({ params: z.object({ numberId: uuidString('Invalid number ID') }) });
export const adminLogSchema = z.object({
  query: z.object({
    kind: z.enum(['calls', 'texts']).optional(),
    before: z.string().trim().max(40).optional(),
    limit: z.coerce.number().int().min(1).max(TELEPHONY_LIMITS.listPage).optional(),
  }),
});

const router = Router();

// GET /telephony/me — Whether phone calls and texts are available here, my verified phone, my own Digby number and its settings, this month's usage
router.get('/telephony/me', rejectChild, me);

// POST /telephony/me/phone/verify — Text a 6-digit code to my phone ({ phone })
router.post('/telephony/me/phone/verify', rejectChild, validate(verifyStartSchema), startVerify);

// POST /telephony/me/phone/confirm — Confirm my phone with the code ({ code })
router.post('/telephony/me/phone/confirm', rejectChild, validate(verifyConfirmSchema), confirmVerify);

// DELETE /telephony/me/phone — Remove my verified phone
router.delete('/telephony/me/phone', rejectChild, removePhone);

// PUT /telephony/me/line — My own Digby number's settings (allowed callers and texters, greeting, voicemail, unknown senders)
router.put('/telephony/me/line', rejectChild, validate(myLineSchema), updateMyLine);

// GET /telephony/me/activity — Calls and texts on my own Digby number (transcripts until the retention period ends)
router.get('/telephony/me/activity', rejectChild, myActivity);

// GET /telephony/calls/:callId — One of my calls with its transcript
router.get('/telephony/calls/:callId', rejectChild, validate(callSchema), call);

// GET /named-agents/:id/phone — One of my agents' phone number, phone settings and recent calls and texts
router.get('/named-agents/:id/phone', rejectChild, validate(agentPhoneSchema), agentPhone);

// PUT /named-agents/:id/phone — Change one of my agents' phone settings
router.put('/named-agents/:id/phone', rejectChild, validate(agentPhoneUpdateSchema), updateAgentPhone);

// GET /telephony/admin — Admin: provider status (never a secret), webhook URLs, numbers and their assignment, caps and the country allowlist
router.get('/telephony/admin', rejectChild, adminOverview);

// PUT /telephony/admin/settings — Admin: monthly caps per person and per organisation, the country allowlist, price overrides
router.put('/telephony/admin/settings', rejectChild, validate(adminSettingsSchema), adminSettings);

// POST /telephony/admin/numbers — Admin: register a number that already exists in the provider account ({ e164, label? })
router.post('/telephony/admin/numbers', rejectChild, validate(adminAddNumberSchema), adminAddNumber);

// PATCH /telephony/admin/numbers/:numberId — Admin: label a number or assign it to an agent or a person ({ label?, assign? })
router.patch('/telephony/admin/numbers/:numberId', rejectChild, validate(adminUpdateNumberSchema), adminUpdateNumber);

// DELETE /telephony/admin/numbers/:numberId — Admin: unregister a number (it stays in the provider account)
router.delete('/telephony/admin/numbers/:numberId', rejectChild, validate(adminRemoveNumberSchema), adminRemoveNumber);

// GET /telephony/admin/log — Admin: the call and text log, metadata only (masked numbers, no words)
router.get('/telephony/admin/log', rejectChild, validate(adminLogSchema), adminLogs);

export default router;
