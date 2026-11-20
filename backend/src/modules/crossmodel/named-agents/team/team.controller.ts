/**
 * SUP-6 team agents — HTTP handlers (Team, Learnings, Analytics, the caller's
 * own thread). Bodies are validated by the route schemas
 * (named-agents.routes.ts); errors ride next(error) to the global handler
 * (AppError 400 / 403 / 404 / 409, ZodError 400).
 */

import { NextFunction, Response } from 'express';
import { AuthRequest } from '../../../../middleware/auth';
import { openNamedAgentThread, type NamedAgentViewer } from '../named-agents.service';
import {
  addLearning, addTeamMember, getAnalytics, getLearnings, getTeam, publishAgent, removeTeamLearning, removeTeamMember,
  reviewTeamLearning, unpublishTeamAgent, updateTeamMember, updateTeamSettings,
} from './team.service';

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

/** POST /named-agents/:id/thread — the caller's conversation with the agent (created on first use). */
export const openThread = handle(async (req, res) => {
  res.json({ success: true, data: await openNamedAgentThread(viewerOf(req), id(req)) });
});

/** GET /named-agents/:id/team */
export const team = handle(async (req, res) => {
  res.json({ success: true, data: await getTeam(viewerOf(req), id(req)) });
});

/** POST /named-agents/:id/publish — { organizationId } */
export const publish = handle(async (req, res) => {
  res.json({ success: true, data: await publishAgent(viewerOf(req), id(req), req.body) });
});

/** POST /named-agents/:id/unpublish */
export const unpublish = handle(async (req, res) => {
  res.json({ success: true, data: await unpublishTeamAgent(viewerOf(req), id(req)) });
});

/** PATCH /named-agents/:id/team — { defaultRole?, identities?, acknowledgeOwnerAccounts? } */
export const updateTeam = handle(async (req, res) => {
  res.json({ success: true, data: await updateTeamSettings(viewerOf(req), id(req), req.body) });
});

/** POST /named-agents/:id/team/members — { identifier, role, acknowledgeManager? } (201) */
export const addMember = handle(async (req, res) => {
  res.status(201).json({ success: true, data: await addTeamMember(viewerOf(req), id(req), req.body) });
});

/** PATCH /named-agents/:id/team/members/:userId — { role, acknowledgeManager? } */
export const updateMember = handle(async (req, res) => {
  res.json({ success: true, data: await updateTeamMember(viewerOf(req), id(req), String(req.params.userId), req.body) });
});

/** DELETE /named-agents/:id/team/members/:userId */
export const removeMember = handle(async (req, res) => {
  res.json({ success: true, data: await removeTeamMember(viewerOf(req), id(req), String(req.params.userId)) });
});

/** GET /named-agents/:id/learnings — status, limit */
export const learnings = handle(async (req, res) => {
  const { status, limit } = req.query as { status?: any; limit?: number };
  res.json({ success: true, data: await getLearnings(viewerOf(req), id(req), { status, limit }) });
});

/** POST /named-agents/:id/learnings — { key, value } (201; approved at once, by the caller) */
export const createLearning = handle(async (req, res) => {
  res.status(201).json({ success: true, data: await addLearning(viewerOf(req), id(req), req.body) });
});

/** PATCH /named-agents/:id/learnings/:learningId — { action, key?, value? } */
export const reviewLearning = handle(async (req, res) => {
  res.json({ success: true, data: await reviewTeamLearning(viewerOf(req), id(req), String(req.params.learningId), req.body) });
});

/** DELETE /named-agents/:id/learnings/:learningId */
export const removeLearning = handle(async (req, res) => {
  res.json({ success: true, data: await removeTeamLearning(viewerOf(req), id(req), String(req.params.learningId)) });
});

/** GET /named-agents/:id/analytics — days (7 | 30) */
export const analytics = handle(async (req, res) => {
  res.json({ success: true, data: await getAnalytics(viewerOf(req), id(req), (req.query as any).days) });
});
