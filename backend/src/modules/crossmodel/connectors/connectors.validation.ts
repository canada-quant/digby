/**
 * AGT-7 — zod shapes for /api/crossmodel/connectors (middleware/validate's
 * { body } / { query } convention). The demand body carries ONLY the kind and
 * the app name typed — nothing else is accepted.
 */

import { z } from 'zod';

export const recordDemandSchema = z.object({
  body: z.object({
    kind: z.enum(['search_miss', 'request']),
    app: z.string().min(1).max(80),
  }).strict(),
});

export const listDemandSchema = z.object({
  query: z.object({
    limit: z.coerce.number().int().min(1).max(200).optional(),
  }).passthrough(),
});

export const updateConnectorPrefsSchema = z.object({
  body: z.object({
    fallback: z.enum(['off', 'ask', 'allow']),
  }).strict(),
});
