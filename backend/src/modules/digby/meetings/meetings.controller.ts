/**
 * SUP-4 meetings — HTTP handlers. Bodies are validated and normalized by the
 * route schemas; errors ride next(error) to the global errorHandler
 * (AppError 400 / 403 / 404 / 409 / 502 / 503, ZodError 400).
 */

import { NextFunction, Response } from 'express';
import { AuthRequest } from '../../../middleware/auth';
import {
  getMeeting, getMeetingSettings, leaveMeeting, listMeetings, meetingsMeta, setMeetingsAdmin, startMeeting, updateMeetingSettings,
  upcomingMeetings, type MeetingViewer,
} from './meetings.service';
import {
  appendLocalMeetingLines, finishLocalMeeting, startLocalMeeting,
} from './local-meeting.service';

const viewerOf = (req: AuthRequest): MeetingViewer => ({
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

/** GET /meetings/meta */
export const meta = handle(async (req, res) => {
  res.json({ success: true, data: await meetingsMeta(viewerOf(req)) });
});

/** PUT /meetings/admin — { announceOnJoin } (admin only). */
export const admin = handle(async (req, res) => {
  res.json({ success: true, data: await setMeetingsAdmin(viewerOf(req), req.body) });
});

/** GET /named-agents/:id/meetings */
export const list = handle(async (req, res) => {
  const { before, limit } = req.query as { before?: string; limit?: number };
  res.json({ success: true, data: await listMeetings(viewerOf(req), String(req.params.id), { before: before ?? null, limit }) });
});

/** POST /named-agents/:id/meetings — { url, title? } → 201 with the meeting (joining). */
export const start = handle(async (req, res) => {
  res.status(201).json({ success: true, data: await startMeeting(viewerOf(req), String(req.params.id), req.body) });
});

/** GET /named-agents/:id/meetings/upcoming */
export const upcoming = handle(async (req, res) => {
  res.json({ success: true, data: await upcomingMeetings(viewerOf(req), String(req.params.id)) });
});

/** GET /named-agents/:id/meeting-settings */
export const getSettings = handle(async (req, res) => {
  res.json({ success: true, data: await getMeetingSettings(viewerOf(req), String(req.params.id)) });
});

/** PUT /named-agents/:id/meeting-settings */
export const putSettings = handle(async (req, res) => {
  res.json({ success: true, data: await updateMeetingSettings(viewerOf(req), String(req.params.id), req.body) });
});

/** GET /meetings/:meetingId?after= */
export const get = handle(async (req, res) => {
  const { after } = req.query as { after?: number };
  res.json({ success: true, data: await getMeeting(viewerOf(req), String(req.params.meetingId), { after }) });
});

/** POST /meetings/:meetingId/leave — { postSummary? } */
export const leave = handle(async (req, res) => {
  res.json({ success: true, data: await leaveMeeting(viewerOf(req), String(req.params.meetingId), req.body ?? {}) });
});

/** POST /meetings/local/start — { title?, chatId?, agentId?, participants? } → 201 with session + whispers. */
export const localStart = handle(async (req, res) => {
  res.status(201).json({ success: true, data: await startLocalMeeting(viewerOf(req), req.body ?? {}) });
});

/** POST /meetings/local/:id/lines — { lines: [{ speaker?, text, spokenAt? }] } */
export const localLines = handle(async (req, res) => {
  res.json({ success: true, data: await appendLocalMeetingLines(viewerOf(req), String(req.params.id), req.body) });
});

/** POST /meetings/local/:id/finish */
export const localFinish = handle(async (req, res) => {
  res.json({ success: true, data: await finishLocalMeeting(viewerOf(req), String(req.params.id)) });
});
