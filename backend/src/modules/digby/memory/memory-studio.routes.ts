/**
 * Memory, Knowledge Graph & Style Studio router (Phase 3B / G14).
 *
 * AUTH IS APP-LEVEL: mounted behind the single app.ts `authenticate` guard
 * via `mountApi(app, '', memoryStudioRoutes)`. Every route enforces `rejectChild`
 * and strict `req.user!.id` tenancy inside the service.
 */

import { Router } from 'express';
import { z } from 'zod';
import { rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import {
  expireKnowledgeGraphEdgeHandler,
  getFactHistoryHandler,
  getKnowledgeGraphHandler,
  getWritingStyleHandler,
  listLearningsHandler,
  patchLearningHandler,
  putWritingStyleHandler,
} from './memory-studio.controller';

const NO_NUL = (s: string) => !s.includes('\u0000');
const STUDIO_ID_RE = /^[a-zA-Z0-9_-]{3,80}$/;

const flag = z.preprocess(
  (v) => (v === 'true' || v === '1' ? true : v === 'false' || v === '0' ? false : v),
  z.boolean(),
);

export const listKnowledgeGraphSchema = z.object({
  query: z.object({
    q: z.string().trim().max(120).refine(NO_NUL, 'Invalid search query').optional(),
    includeExpired: flag.optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  }),
});

export const expireEdgeSchema = z.object({
  params: z.object({
    edgeId: z.string().regex(STUDIO_ID_RE, 'Invalid edge ID'),
  }),
});

export const listLearningsSchema = z.object({
  query: z.object({
    status: z.enum(['proposed', 'active', 'archived', 'all']).optional(),
  }),
});

export const patchLearningSchema = z.object({
  params: z.object({
    id: z.string().regex(STUDIO_ID_RE, 'Invalid learning ID'),
  }),
  body: z
    .object({
      status: z.enum(['active', 'archived', 'approved', 'rejected']).optional(),
      rule: z
        .string()
        .trim()
        .min(8, 'Rule must be at least 8 characters')
        .max(360, 'Rule must be at most 360 characters')
        .refine(NO_NUL, 'Rule contains an invalid character')
        .optional(),
      trigger: z
        .string()
        .trim()
        .max(160, 'Trigger must be at most 160 characters')
        .refine(NO_NUL, 'Trigger contains an invalid character')
        .optional(),
      scopeType: z.enum(['user', 'project']).optional(),
      scopeId: z.string().trim().min(1).max(80).optional(),
    })
    .strict()
    .refine(
      (b) => b.status !== undefined || b.rule !== undefined || b.trigger !== undefined,
      'Provide status, rule, or trigger to update',
    ),
});

export const putWritingStyleSchema = z.object({
  body: z
    .object({
      tone: z.enum(['direct', 'warm', 'formal']).nullable().optional(),
      signOff: z
        .string()
        .max(120, 'Sign-off must be at most 120 characters')
        .refine(NO_NUL, 'Sign-off contains an invalid character')
        .optional(),
      conciseness: z.enum(['concise', 'balanced', 'detailed']).nullable().optional(),
      customNotes: z
        .string()
        .max(600, 'Custom notes must be at most 600 characters')
        .refine(NO_NUL, 'Custom notes contain an invalid character')
        .optional(),
      dismissSignalIds: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
      promoteSignalId: z.string().trim().min(1).max(64).optional(),
    })
    .strict(),
});

export const factHistorySchema = z.object({
  query: z.object({
    key: z.string().trim().max(512).refine(NO_NUL, 'Invalid fact key').optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  }),
});

const router = Router();

// GET /memory-studio/knowledge-graph — List the caller's bi-temporal knowledge-graph entities & edges (optional ?q= search)
router.get('/memory-studio/knowledge-graph', rejectChild, validate(listKnowledgeGraphSchema), getKnowledgeGraphHandler);

// DELETE /memory-studio/knowledge-graph/edges/:edgeId — Bi-temporally expire/invalidate one owned knowledge-graph edge
router.delete('/memory-studio/knowledge-graph/edges/:edgeId', rejectChild, validate(expireEdgeSchema), expireKnowledgeGraphEdgeHandler);

// GET /memory-studio/learnings — List the caller's procedural learnings (proposed, active, archived)
router.get('/memory-studio/learnings', rejectChild, validate(listLearningsSchema), listLearningsHandler);

// PATCH /memory-studio/learnings/:id — Approve, archive, or edit a procedural learning
router.patch('/memory-studio/learnings/:id', rejectChild, validate(patchLearningSchema), patchLearningHandler);

// GET /memory-studio/style — Read the caller's Writing Style profile and learned draft-edit signals
router.get('/memory-studio/style', rejectChild, getWritingStyleHandler);

// PUT /memory-studio/style — Save the caller's Writing Style profile and promote or dismiss learned signals
router.put('/memory-studio/style', rejectChild, validate(putWritingStyleSchema), putWritingStyleHandler);

// GET /memory-studio/facts/history — Read bi-temporal version history for the caller's memory facts (optional ?key= filter)
router.get('/memory-studio/facts/history', rejectChild, validate(factHistorySchema), getFactHistoryHandler);

export default router;
