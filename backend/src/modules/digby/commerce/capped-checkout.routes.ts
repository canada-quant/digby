/**
 * Phase 5C — Capped Agentic Checkout Policy & Tokenization router.
 *
 * AUTH IS APP-LEVEL: mounted behind the single app.ts `authenticate` guard via
 * `mountApi(app, '', cappedCheckoutRoutes)`. Every route enforces `rejectChild`
 * and strict `req.user!.id` tenancy inside the service.
 */

import { Router } from 'express';
import { z } from 'zod';
import { rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import { uuidString } from '../../../utils/zod-uuid';
import { CAPPED_COMMERCE_LIMITS, COMMERCE_CURRENCIES } from './capped-checkout.service';
import {
  approveCommerceRequestHandler,
  createCommerceRequestHandler,
  denyCommerceRequestHandler,
  getCommercePolicyHandler,
  listCommerceRequestsHandler,
  putCommercePolicyHandler,
} from './capped-checkout.controller';

const NO_NUL = (s: string) => !s.includes('\u0000');

export const updateCommercePolicySchema = z.object({
  body: z
    .object({
      enabled: z.boolean(),
      perTxLimitCents: z
        .number()
        .int('Per-transaction cap must be a whole number of cents')
        .min(0, 'Per-transaction cap cannot be negative')
        .max(CAPPED_COMMERCE_LIMITS.maxPerTxCents, 'Per-transaction cap exceeds the $500 maximum'),
      dailyLimitCents: z
        .number()
        .int('Daily cap must be a whole number of cents')
        .min(0, 'Daily cap cannot be negative')
        .max(CAPPED_COMMERCE_LIMITS.maxDailyCents, 'Daily cap exceeds the $1,000 maximum'),
      currency: z.enum(COMMERCE_CURRENCIES, 'Currency must be CAD or USD'),
      allowedMerchants: z
        .array(
          z
            .string()
            .trim()
            .max(CAPPED_COMMERCE_LIMITS.maxMerchantLength, 'Merchant name is too long')
            .refine(NO_NUL, 'Invalid character in merchant'),
        )
        .max(CAPPED_COMMERCE_LIMITS.maxAllowedMerchants, 'Too many allowed merchants'),
    })
    .strict(),
});

export const createCommerceRequestSchema = z.object({
  body: z
    .object({
      merchant: z
        .string()
        .trim()
        .min(1, 'Merchant is required')
        .max(CAPPED_COMMERCE_LIMITS.maxMerchantLength, 'Merchant is too long')
        .refine(NO_NUL, 'Invalid character in merchant'),
      amountCents: z
        .number()
        .int('Amount must be a whole number of cents')
        .min(1, 'Amount must be greater than zero')
        .max(CAPPED_COMMERCE_LIMITS.maxPerTxCents, 'Amount exceeds the maximum transaction limit'),
      currency: z.enum(COMMERCE_CURRENCIES, 'Currency must be CAD or USD').optional(),
      reason: z
        .string()
        .trim()
        .min(1, 'Reason is required')
        .max(CAPPED_COMMERCE_LIMITS.maxReasonLength, 'Reason is too long')
        .refine(NO_NUL, 'Invalid character in reason'),
      checkoutUrl: z
        .string()
        .trim()
        .max(CAPPED_COMMERCE_LIMITS.maxCheckoutUrlLength, 'Checkout URL is too long')
        .refine(NO_NUL, 'Invalid character in checkout URL')
        .nullable()
        .optional(),
    })
    .strict(),
});

export const commerceRequestIdParamsSchema = z.object({
  params: z.object({
    id: uuidString('Invalid checkout request ID'),
  }),
});

export const denyCommerceRequestSchema = z.object({
  params: z.object({
    id: uuidString('Invalid checkout request ID'),
  }),
  body: z
    .object({
      reason: z
        .string()
        .trim()
        .max(CAPPED_COMMERCE_LIMITS.maxDenyReasonLength, 'Reason is too long')
        .refine(NO_NUL, 'Invalid character in reason')
        .optional(),
    })
    .strict()
    .optional(),
});

const router = Router();

// GET /commerce/policy — Read the caller's capped checkout policy, daily spend summary, and card rail availability
router.get('/commerce/policy', rejectChild, getCommercePolicyHandler);

// PUT /commerce/policy — Update the caller's capped checkout policy (default OFF, max $500/tx, max $1000/day, merchant allowlist)
router.put('/commerce/policy', rejectChild, validate(updateCommercePolicySchema), putCommercePolicyHandler);

// GET /commerce/requests — List the caller's capped checkout authorization requests (never returns PAN or CVV)
router.get('/commerce/requests', rejectChild, listCommerceRequestsHandler);

// POST /commerce/requests — Stage a pending capped checkout authorization request validated against the caller's policy
router.post('/commerce/requests', rejectChild, validate(createCommerceRequestSchema), createCommerceRequestHandler);

// POST /commerce/requests/:id/approve — Approve a pending checkout request and issue a single-use scoped token (fails closed if card rail unconfigured)
router.post('/commerce/requests/:id/approve', rejectChild, validate(commerceRequestIdParamsSchema), approveCommerceRequestHandler);

// POST /commerce/requests/:id/deny — Deny a pending checkout authorization request
router.post('/commerce/requests/:id/deny', rejectChild, validate(denyCommerceRequestSchema), denyCommerceRequestHandler);

export default router;
