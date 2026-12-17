/**
 * G20 + G18 — Live Home Panels & Sidebar Browser Demo Compiler router.
 *
 * AUTH IS APP-LEVEL: mounted behind the single app.ts `authenticate` guard via
 * `mountApi(app, '', homePanelsRoutes)`. Every route enforces `rejectChild` and
 * strict `req.user!.id` tenancy inside the service.
 */

import { Router } from 'express';
import { z } from 'zod';
import { rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import { uuidString } from '../../../utils/zod-uuid';
import { DEMO_COMPILER_LIMITS } from '../browser-agent/demo-compiler';
import {
  compileDemoHandler,
  listHomePanelsHandler,
  pinHomePanelHandler,
  refreshHomePanelHandler,
  unpinHomePanelHandler,
} from './home-panels.controller';

export const panelIdParamsSchema = z.object({
  params: z.object({
    id: uuidString('Invalid home panel ID'),
  }),
});

export const pinHomePanelSchema = z.object({
  body: z
    .object({
      kind: z.enum(['commitments', 'routines', 'calendar', 'plaid', 'mcp', 'custom_prompt'], 'Invalid panel kind'),
      title: z.string().trim().min(1, 'Panel title cannot be empty').max(80, 'Panel title is too long').optional(),
      prompt: z.string().trim().min(1, 'Prompt cannot be empty').max(600, 'Prompt is too long').optional(),
      mcpServerId: z.string().trim().min(1, 'MCP server ID cannot be empty').max(80, 'MCP server ID is too long').optional(),
      refreshIntervalMin: z
        .number()
        .int('Refresh interval must be a whole number of minutes')
        .min(5, 'Refresh interval must be at least 5 minutes')
        .max(1440, 'Refresh interval must be at most 1440 minutes')
        .optional(),
    })
    .strict()
    .superRefine((val, ctx) => {
      if (val.kind === 'custom_prompt' && !val.prompt) {
        ctx.addIssue({
          code: 'custom',
          path: ['prompt'],
          message: 'A custom prompt panel requires a prompt',
        });
      }
    }),
});

const demoStepSchema = z
  .object({
    type: z.enum(['navigate', 'click', 'fill', 'select', 'wait'], 'Unsupported demo step type'),
    url: z.string().max(DEMO_COMPILER_LIMITS.maxUrlLen, 'Step URL is too long').optional(),
    selector: z.string().max(500, 'Selector is too long').optional(),
    label: z.string().max(240, 'Label is too long').optional(),
    value: z.string().max(4000, 'Value is too long').optional(),
    fieldType: z.string().max(64, 'Field type is too long').optional(),
    isSecret: z.boolean().optional(),
  })
  .strict();

export const compileDemoSchema = z.object({
  body: z
    .object({
      name: z
        .string()
        .trim()
        .min(1, 'Demo name is required')
        .max(DEMO_COMPILER_LIMITS.maxNameLen, 'Demo name is too long'),
      startUrl: z
        .string()
        .trim()
        .min(1, 'Start URL is required')
        .max(DEMO_COMPILER_LIMITS.maxUrlLen, 'Start URL is too long'),
      description: z
        .string()
        .trim()
        .max(DEMO_COMPILER_LIMITS.maxDescriptionLen, 'Description is too long')
        .optional(),
      steps: z
        .array(demoStepSchema)
        .min(1, 'At least one recorded step is required')
        .max(DEMO_COMPILER_LIMITS.maxSteps, 'Too many recorded steps'),
    })
    .strict(),
});

const router = Router();

// GET /home-panels — List the caller's pinned live home panels
router.get('/home-panels', rejectChild, listHomePanelsHandler);

// POST /home-panels — Pin a new live home panel (preset or custom prompt, max 6 per user)
router.post('/home-panels', rejectChild, validate(pinHomePanelSchema), pinHomePanelHandler);

// POST /home-panels/compile-demo — Compile a recorded sidebar browser demo into a scrubbed, stop-at-confirm SKILL.md
router.post('/home-panels/compile-demo', rejectChild, validate(compileDemoSchema), compileDemoHandler);

// DELETE /home-panels/:id — Unpin and remove one of the caller's live home panels
router.delete('/home-panels/:id', rejectChild, validate(panelIdParamsSchema), unpinHomePanelHandler);

// POST /home-panels/:id/refresh — Refresh a pinned live home panel's snapshot
router.post('/home-panels/:id/refresh', rejectChild, validate(panelIdParamsSchema), refreshHomePanelHandler);

export default router;
