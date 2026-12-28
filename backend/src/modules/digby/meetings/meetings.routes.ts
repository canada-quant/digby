/**
 * SUP-4 meetings — router.
 *
 * AUTH IS APP-LEVEL (the SUP-2 router's posture): no internal `authenticate`;
 * app.ts's single guard covers it and it is mounted at the bare API prefix,
 * after the named-agents router. Every handler is OWNER-ONLY (the service
 * scopes each query by ownerId — someone else's meeting or agent is a 404).
 * CHILD ACCOUNTS (Digby Kids) are refused on EVERY route (rejectChild, per
 * route); the service refuses them again.
 */
import { Router } from 'express';
import { z } from 'zod';
import { rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import { uuidString } from '../../../utils/zod-uuid';
import { MEETING_LIMITS } from './meeting-limits';
import { parseMeetingUrl } from './meeting-shared';
import { admin, get, getSettings, leave, list, localFinish, localLines, localStart, meta, putSettings, start, upcoming } from './meetings.controller';

const NO_NUL = (s: string) => !s.includes('\u0000');

const agentParams = z.object({ id: uuidString('Invalid agent ID') });
const meetingParams = z.object({ meetingId: uuidString('Invalid meeting ID') });
const localMeetingParams = z.object({ id: uuidString('Invalid meeting ID') });

export const startMeetingSchema = z.object({
  params: agentParams,
  body: z.object({
    url: z
      .string()
      .trim()
      .min(1, 'Paste the meeting link')
      .max(MEETING_LIMITS.urlMax, 'That link is too long')
      .refine((s) => !!parseMeetingUrl(s), 'Paste a Google Meet, Zoom or Microsoft Teams join link'),
    title: z
      .string()
      .trim()
      .max(MEETING_LIMITS.titleMax, `A title must be at most ${MEETING_LIMITS.titleMax} characters`)
      .refine((s) => !/[\r\n]/.test(s), 'The title must be a single line')
      .refine(NO_NUL, 'The title contains an invalid character')
      .optional(),
  }),
});

export const listMeetingsSchema = z.object({
  params: agentParams,
  query: z.object({
    before: z.string().trim().max(40).optional(),
    limit: z.coerce.number().int().min(1).max(MEETING_LIMITS.listPage).optional(),
  }),
});

export const agentIdSchema = z.object({ params: agentParams });

export const meetingSettingsSchema = z.object({
  params: agentParams,
  body: z
    .object({
      autoJoin: z.boolean().optional(),
      leadMinutes: z.number().int().min(MEETING_LIMITS.leadMinutesMin, `The lead time is at least ${MEETING_LIMITS.leadMinutesMin} minutes`).max(MEETING_LIMITS.leadMinutesMax, `The lead time is at most ${MEETING_LIMITS.leadMinutesMax} minutes`).optional(),
      onlyIfOrganizer: z.boolean().optional(),
      onlyWithExternal: z.boolean().optional(),
      keyword: z.string().trim().max(MEETING_LIMITS.keywordMax, `A keyword must be at most ${MEETING_LIMITS.keywordMax} characters`).refine((s) => !/[\r\n]/.test(s), 'The keyword must be a single line').refine(NO_NUL, 'The keyword contains an invalid character').optional(),
      answerQuestions: z.boolean().optional(),
      postSummaryInMeeting: z.boolean().optional(),
      emailSummary: z.boolean().optional(),
      allowConnectors: z.boolean().optional(),
      allowOwnerMemory: z.boolean().optional(),
      audioFallback: z.boolean().optional(),
    })
    .strict()
    .refine((b) => Object.values(b).some((v) => v !== undefined), 'Nothing to update'),
});

export const getMeetingSchema = z.object({
  params: meetingParams,
  query: z.object({ after: z.coerce.number().int().min(0).optional() }),
});

export const leaveMeetingSchema = z.object({
  params: meetingParams,
  body: z.object({ postSummary: z.boolean().optional() }).strict(),
});

export const meetingsAdminSchema = z.object({
  body: z.object({ announceOnJoin: z.boolean() }).strict(),
});

const localParticipantSchema = z.union([
  z.string().trim().min(1).max(160).refine(NO_NUL, 'Participant contains an invalid character'),
  z.object({
    name: z.string().trim().min(1).max(120).refine(NO_NUL, 'Participant name contains an invalid character'),
    email: z.string().trim().email('Invalid participant email').max(254).optional(),
  }).strict(),
]);

export const startLocalMeetingSchema = z.object({
  body: z.object({
    title: z
      .string()
      .trim()
      .max(MEETING_LIMITS.titleMax, `A title must be at most ${MEETING_LIMITS.titleMax} characters`)
      .refine((s) => !/[\r\n]/.test(s), 'The title must be a single line')
      .refine(NO_NUL, 'The title contains an invalid character')
      .optional(),
    chatId: uuidString('Invalid chat ID').optional(),
    agentId: uuidString('Invalid agent ID').optional(),
    participants: z.array(localParticipantSchema).max(MEETING_LIMITS.localParticipantsMax).optional(),
  }).strict(),
});

const localTranscriptLineSchema = z.object({
  speaker: z.string().max(120).optional().default(''),
  text: z
    .string()
    .min(1, 'Line text cannot be empty')
    .max(MEETING_LIMITS.localLineMaxChars, `A transcript line must be at most ${MEETING_LIMITS.localLineMaxChars} characters`),
  spokenAt: z.union([z.string().max(64), z.number().finite()]).optional(),
}).strict();

export const appendLocalMeetingLinesSchema = z.object({
  params: localMeetingParams,
  body: z.object({
    lines: z
      .array(localTranscriptLineSchema)
      .min(1, 'At least one transcript line is required')
      .max(MEETING_LIMITS.localLinesPerBatch, `At most ${MEETING_LIMITS.localLinesPerBatch} lines per request`),
  }).strict(),
});

export const finishLocalMeetingSchema = z.object({
  params: localMeetingParams,
});

const router = Router();

// GET /meetings/meta — Meetings availability and form metadata (platforms, limits, announce setting; admin flag)
router.get('/meetings/meta', rejectChild, meta);

// PUT /meetings/admin — Admin: announce on join in every meeting (default on)
router.put('/meetings/admin', rejectChild, validate(meetingsAdminSchema), admin);

// POST /meetings/local/start — Start a bot-free local audio meeting capture session (returns session + active Commitment Whispers).
// Returns 201 Created; errors: 400 validation, 403 child/agents disabled, 404 agent/chat not found, 409 concurrency cap or ghost chat, 503 meetings disabled.
router.post('/meetings/local/start', rejectChild, validate(startLocalMeetingSchema), localStart);

// POST /meetings/local/:id/lines — Ingest a bounded batch of locally transcribed lines into an active local meeting.
// Returns 200 OK; errors: 400 validation, 403 child, 404 not found, 409 non-local/ended/max lines.
router.post('/meetings/local/:id/lines', rejectChild, validate(appendLocalMeetingLinesSchema), localLines);

// POST /meetings/local/:id/finish — Finish a local audio meeting session and trigger summary + follow-through finalization.
// Returns 200 OK; errors: 403 child, 404 not found, 409 non-local.
router.post('/meetings/local/:id/finish', rejectChild, validate(finishLocalMeetingSchema), localFinish);

// GET /named-agents/:id/meetings — The meetings one of my agents was sent to (newest first; cursor ?before=)
router.get('/named-agents/:id/meetings', rejectChild, validate(listMeetingsSchema), list);

// POST /named-agents/:id/meetings — Send one of my agents to a Google Meet, Zoom or Teams meeting now ({ url, title? })
router.post('/named-agents/:id/meetings', rejectChild, validate(startMeetingSchema), start);

// GET /named-agents/:id/meetings/upcoming — Events on my calendars with a meeting link and whether the agent will auto-join each
router.get('/named-agents/:id/meetings/upcoming', rejectChild, validate(agentIdSchema), upcoming);

// GET /named-agents/:id/meeting-settings — One of my agents' meeting settings (calendar opt-in, filters, the meeting-safe tool set)
router.get('/named-agents/:id/meeting-settings', rejectChild, validate(agentIdSchema), getSettings);

// PUT /named-agents/:id/meeting-settings — Change one of my agents' meeting settings
router.put('/named-agents/:id/meeting-settings', rejectChild, validate(meetingSettingsSchema), putSettings);

// GET /meetings/:meetingId — One of my meetings with its transcript (paginated by ?after=<line>), action items and summary
router.get('/meetings/:meetingId', rejectChild, validate(getMeetingSchema), get);

// POST /meetings/:meetingId/leave — Make the agent leave the meeting now (optionally posting the summary in the meeting first)
router.post('/meetings/:meetingId/leave', rejectChild, validate(leaveMeetingSchema), leave);

export default router;
