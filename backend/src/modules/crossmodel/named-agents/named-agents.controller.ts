/**
 * SUP-2 named agents — HTTP handlers. Bodies are validated and normalized by
 * the route schemas; errors ride next(error) to the global errorHandler
 * (AppError 400 / 403 / 404 / 409, ZodError 400).
 */

import { NextFunction, Response } from 'express';
import { AuthRequest } from '../../../middleware/auth';
import {
  addNamedAgentMemory,
  addNamedAgentSchedule,
  archiveNamedAgent,
  createNamedAgent,
  deleteNamedAgentMemory,
  feedScope,
  getNamedAgent,
  handOffToNamedAgent,
  listNamedAgentMemories,
  listNamedAgents,
  namedAgentMeta,
  pauseNamedAgent,
  removeNamedAgentSchedule,
  resumeNamedAgent,
  setNamedAgentScheduleEnabled,
  shareNamedAgentMemory,
  stopNamedAgent,
  updateNamedAgent,
  type NamedAgentViewer,
} from './named-agents.service';
import { buildActivityPage } from './named-agent-activity';
import { busyChatIds } from './named-agent-ops';
import {
  addChannelBinding,
  listChannelBindings,
  removeChannelBinding,
  setMemoryChannelShareable,
  updateChannelBinding,
} from '../channel-agents/channel-bindings.service';
import { actOnFinding, getProactive, listFindings, runProactiveNow, updateProactive as saveProactive } from './proactive/proactive.service';
import { buildWidgetSummary } from './named-agent-widget';

const viewerOf = (req: AuthRequest): NamedAgentViewer => ({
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

const id = (req: AuthRequest) => String(req.params.id);

/** GET /named-agents — my agents (+ the cap). */
export const list = handle(async (req, res) => {
  res.json({ success: true, data: await listNamedAgents(viewerOf(req)) });
});

/** GET /named-agents/meta — the form's bounds, tool groups, colours, rule vocabulary (+ models for an admin). */
export const meta = handle(async (req, res) => {
  res.json({ success: true, data: await namedAgentMeta(viewerOf(req)) });
});

/** GET /named-agents/activity — the feed across every agent (agentId, before, limit). */
export const activity = handle(async (req, res) => {
  const { agentId, before, limit } = req.query as { agentId?: string; before?: string; limit?: number };
  const scope = await feedScope(viewerOf(req), agentId ?? null);
  const busy = await busyChatIds([...scope.chatToAgent.keys()]);
  res.json({ success: true, data: await buildActivityPage(scope, { limit, before: before ?? null, busyChatIds: busy }) });
});

/** GET /named-agents/widget-summary — SUP-8: counts only, for the mobile widgets; private; revalidated by ETag (an unchanged summary is a 304). */
export const widgetSummary = handle(async (req, res) => {
  res.set('Cache-Control', 'private, no-cache');
  res.json({ success: true, data: await buildWidgetSummary(viewerOf(req)) });
});

/** POST /named-agents — 201 with the new agent. */
export const create = handle(async (req, res) => {
  res.status(201).json({ success: true, data: await createNamedAgent(viewerOf(req), req.body) });
});

/** GET /named-agents/:id */
export const get = handle(async (req, res) => {
  res.json({ success: true, data: await getNamedAgent(viewerOf(req), id(req)) });
});

/** PATCH /named-agents/:id */
export const update = handle(async (req, res) => {
  res.json({ success: true, data: await updateNamedAgent(viewerOf(req), id(req), req.body) });
});

/** DELETE /named-agents/:id — archive (history kept). */
export const remove = handle(async (req, res) => {
  res.json({ success: true, data: await archiveNamedAgent(viewerOf(req), id(req)) });
});

/** POST /named-agents/:id/handoff — { task } → { chatId, delivery, position? } (202: accepted, runs in the background). */
export const handoff = handle(async (req, res) => {
  res.status(202).json({ success: true, data: await handOffToNamedAgent(viewerOf(req), id(req), req.body) });
});

/** POST /named-agents/:id/pause */
export const pause = handle(async (req, res) => {
  res.json({ success: true, data: await pauseNamedAgent(viewerOf(req), id(req)) });
});

/** POST /named-agents/:id/resume */
export const resume = handle(async (req, res) => {
  res.json({ success: true, data: await resumeNamedAgent(viewerOf(req), id(req)) });
});

/** POST /named-agents/:id/stop */
export const stop = handle(async (req, res) => {
  res.json({ success: true, data: await stopNamedAgent(viewerOf(req), id(req)) });
});

/** POST /named-agents/:id/schedules — 201 with the new schedule. */
export const addSchedule = handle(async (req, res) => {
  res.status(201).json({ success: true, data: await addNamedAgentSchedule(viewerOf(req), id(req), req.body) });
});

/** PATCH /named-agents/:id/schedules/:scheduleId — { enabled }. */
export const updateSchedule = handle(async (req, res) => {
  res.json({ success: true, data: await setNamedAgentScheduleEnabled(viewerOf(req), id(req), String(req.params.scheduleId), req.body.enabled === true) });
});

/** DELETE /named-agents/:id/schedules/:scheduleId */
export const removeSchedule = handle(async (req, res) => {
  res.json({ success: true, data: await removeNamedAgentSchedule(viewerOf(req), id(req), String(req.params.scheduleId)) });
});

/** GET /named-agents/:id/memories */
export const memories = handle(async (req, res) => {
  res.json({ success: true, data: await listNamedAgentMemories(viewerOf(req), id(req)) });
});

/** POST /named-agents/:id/memories — { key, value } (201 with the list). */
export const addMemory = handle(async (req, res) => {
  res.status(201).json({ success: true, data: await addNamedAgentMemory(viewerOf(req), id(req), req.body) });
});

/** DELETE /named-agents/:id/memories/:memoryId */
export const removeMemory = handle(async (req, res) => {
  res.json({ success: true, data: await deleteNamedAgentMemory(viewerOf(req), id(req), String(req.params.memoryId)) });
});

/** POST /named-agents/:id/memories/:memoryId/share — copy into my general memory. */
export const shareMemory = handle(async (req, res) => {
  res.json({ success: true, data: await shareNamedAgentMemory(viewerOf(req), id(req), String(req.params.memoryId)) });
});

/** PATCH /named-agents/:id/memories/:memoryId — { channelShareable } (SUP-3). */
export const updateMemory = handle(async (req, res) => {
  res.json({ success: true, data: await setMemoryChannelShareable(viewerOf(req), id(req), String(req.params.memoryId), req.body.channelShareable === true) });
});

// ── SUP-3 channel bindings ──

const bindingId = (req: AuthRequest) => String(req.params.bindingId);

/** GET /named-agents/:id/channels */
export const channels = handle(async (req, res) => {
  res.json({ success: true, data: await listChannelBindings(viewerOf(req), id(req)) });
});

/** POST /named-agents/:id/channels — 201 with the updated list. */
export const addChannel = handle(async (req, res) => {
  res.status(201).json({ success: true, data: await addChannelBinding(viewerOf(req), id(req), req.body) });
});

/** PATCH /named-agents/:id/channels/:bindingId */
export const updateChannel = handle(async (req, res) => {
  res.json({ success: true, data: await updateChannelBinding(viewerOf(req), id(req), bindingId(req), req.body) });
});

/** DELETE /named-agents/:id/channels/:bindingId */
export const removeChannel = handle(async (req, res) => {
  res.json({ success: true, data: await removeChannelBinding(viewerOf(req), id(req), bindingId(req)) });
});

// ── SUP-5 proactive work ──

/** GET /named-agents/:id/proactive */
export const proactive = handle(async (req, res) => {
  res.json({ success: true, data: await getProactive(viewerOf(req), id(req)) });
});

/** PUT /named-agents/:id/proactive — { enabled?, sources?, cadenceHours?, morningPass?, weekdaysOnly?, work / quiet hours }. */
export const updateProactive = handle(async (req, res) => {
  res.json({ success: true, data: await saveProactive(viewerOf(req), id(req), req.body) });
});

/** POST /named-agents/:id/proactive/run — 202: the pass runs in the background. */
export const runProactive = handle(async (req, res) => {
  res.status(202).json({ success: true, data: await runProactiveNow(viewerOf(req), id(req)) });
});

/** GET /named-agents/:id/findings — status, before, limit. */
export const findings = handle(async (req, res) => {
  const { status, before, limit } = req.query as { status?: any; before?: string; limit?: number };
  res.json({ success: true, data: await listFindings(viewerOf(req), id(req), { status, before: before ?? null, limit }) });
});

/** PATCH /named-agents/:id/findings/:findingId — { status, snoozeHours? }. */
export const updateFinding = handle(async (req, res) => {
  res.json({ success: true, data: await actOnFinding(viewerOf(req), id(req), String(req.params.findingId), req.body) });
});
