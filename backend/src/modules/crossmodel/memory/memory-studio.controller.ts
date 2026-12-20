/**
 * Memory, Knowledge Graph & Style Studio HTTP handlers (Phase 3B / G14).
 *
 *   GET    /api/crossmodel/memory-studio/knowledge-graph              — list user's bi-temporal KG entities & edges
 *   DELETE /api/crossmodel/memory-studio/knowledge-graph/edges/:edgeId — expire/invalidate one owned KG edge
 *   GET    /api/crossmodel/memory-studio/learnings                    — list user's procedural learnings
 *   PATCH  /api/crossmodel/memory-studio/learnings/:id                — approve, archive, or edit a procedural learning
 *   GET    /api/crossmodel/memory-studio/style                        — get user's writing style profile
 *   PUT    /api/crossmodel/memory-studio/style                        — save user's writing style profile / signals
 *
 * Ownership is strictly scoped to `req.user!.id`.
 */

import { NextFunction, Response } from 'express';
import { AuthRequest } from '../../../middleware/auth';
import {
  expireStudioKnowledgeGraphEdge,
  getStudioFactHistory,
  getStudioKnowledgeGraph,
  getStudioWritingStyle,
  listStudioLearnings,
  patchStudioLearning,
  putStudioWritingStyle,
  type StudioLearningStatus,
} from './memory-studio.service';
import type { SaveWritingStyleInput } from './writing-style-calibration';

/** GET /memory-studio/knowledge-graph */
export async function getKnowledgeGraphHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const q = typeof req.query.q === 'string' ? req.query.q : undefined;
    const rawIncludeExpired: unknown = req.query.includeExpired;
    const includeExpired = rawIncludeExpired === true || rawIncludeExpired === 'true' || rawIncludeExpired === '1';
    const rawLimit = Number(req.query.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : undefined;
    const data = await getStudioKnowledgeGraph({ userId, q, includeExpired, limit });
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

/** DELETE /memory-studio/knowledge-graph/edges/:edgeId */
export async function expireKnowledgeGraphEdgeHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const edgeId = String(req.params.edgeId || '');
    const data = await expireStudioKnowledgeGraphEdge(userId, edgeId);
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

/** GET /memory-studio/learnings */
export async function listLearningsHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const status = typeof req.query.status === 'string'
      ? (req.query.status as StudioLearningStatus | 'all')
      : undefined;
    const data = await listStudioLearnings(userId, status);
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

/** PATCH /memory-studio/learnings/:id */
export async function patchLearningHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const id = String(req.params.id || '');
    const body = req.body as {
      status?: 'active' | 'archived' | 'approved' | 'rejected';
      rule?: string;
      trigger?: string;
      scopeType?: 'user' | 'project';
      scopeId?: string;
    };
    const data = await patchStudioLearning(userId, id, body);
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

/** GET /memory-studio/style */
export async function getWritingStyleHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const data = await getStudioWritingStyle(userId);
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

/** PUT /memory-studio/style */
export async function putWritingStyleHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const body = req.body as SaveWritingStyleInput;
    const data = await putStudioWritingStyle(userId, body);
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

/** GET /memory-studio/facts/history */
export async function getFactHistoryHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const key = typeof req.query.key === 'string' ? req.query.key : undefined;
    const rawLimit = Number(req.query.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : undefined;
    const data = await getStudioFactHistory(userId, { key, limit });
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}
