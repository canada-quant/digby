/**
 * AI SERVING PLANS (ticket 255b8910) — zod schemas for the
 * /api/crossmodel/admin/serving-plans REST surface. Shape-only here; the
 * service (serving-plans.service.ts) normalizes thresholds and owns the
 * write-only key contract (a non-empty string replaces, clear*Key removes,
 * omitted keeps the stored ciphertext — the model-endpoints apiKey rules).
 */

import { z } from 'zod';
// From the ZERO-DEP HOOK LEAF, not the service: importing the service here
// would drag credentials.service → config/database → config/env into the
// light-mocked validation suites, and config/env process.exit(1)s a Jest
// worker. The leaf is the single source of truth for the env-key set.
import { PLAN_PROVIDER_ENV_KEYS } from '../../digby/coding/serving-plans-hook';

const envKeyEnum = z.enum(PLAN_PROVIDER_ENV_KEYS as [string, ...string[]]);

const thresholdsSchema = z.object({
  rpm: z.number().int().min(1).max(1_000_000).optional(),
  rpd: z.number().int().min(1).max(10_000_000).optional(),
  tpd: z.number().int().min(1).max(10_000_000_000).optional(),
});

// { body }-wrapped per this module's middleware/validate convention.
export const updateServingPlansSchema = z.object({
  body: z.object({
    enabled: z.boolean().optional(),
    providers: z.array(z.object({
      envKey: envKeyEnum,
      enabled: z.boolean().optional(),
      planKey: z.string().max(4_096).optional(),
      directKey: z.string().max(4_096).optional(),
      clearPlanKey: z.boolean().optional(),
      clearDirectKey: z.boolean().optional(),
      thresholds: thresholdsSchema.nullable().optional(),
      // Plan-leg endpoint: https only; null / '' restores the vendor default.
      planBaseUrl: z.union([z.literal(''), z.string().max(500).regex(/^https:\/\/\S+$/i, 'must be an https:// URL')]).nullable().optional(),
      planModels: z.record(z.string().min(1).max(200), z.string().min(1).max(200)).nullable().optional(),
    })).max(20).optional(),
  }),
});

export const testServingPlanSchema = z.object({
  body: z.object({
    leg: z.enum(['plan', 'direct']),
  }),
});

/** POST /admin/serving-plans/:envKey/register (ticket 626cb6fc) — optional
 * client-passed model ids (the listing the admin just watched a green plan
 * test return; the panel holds it client-side, so the route works from any
 * box, not just the one that ran the test). */
export const registerServingPlanSchema = z.object({
  body: z.object({
    models: z.array(z.string().min(1).max(200)).max(50).optional(),
  }).optional(),
});
