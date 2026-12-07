/**
 * Phase 5C — Capped Agentic Checkout Policy & Tokenization HTTP handlers.
 *
 *   GET  /api/crossmodel/commerce/policy
 *   PUT  /api/crossmodel/commerce/policy
 *   GET  /api/crossmodel/commerce/requests
 *   POST /api/crossmodel/commerce/requests
 *   POST /api/crossmodel/commerce/requests/:id/approve
 *   POST /api/crossmodel/commerce/requests/:id/deny
 *
 * Every handler is strictly scoped to `req.user!.id` (authenticated adult
 * accounts only via app-level `authenticate` + per-route `rejectChild`).
 * Raw PAN / CVV / `STRIPE_ISSUING_SECRET_KEY` never enter HTTP responses or logs.
 */

import { NextFunction, Response } from 'express';
import { AuthRequest } from '../../../middleware/auth';
import {
  approveCheckoutRequest,
  CommercePolicyError,
  createCheckoutRequest,
  denyCheckoutRequest,
  getCappedCheckoutPolicy,
  listCheckoutRequests,
  updateCappedCheckoutPolicy,
  type CreateCheckoutRequestInput,
  type UpdatePolicyInput,
} from './capped-checkout.service';

function isMachineOrigin(req: AuthRequest): boolean {
  const origin = String(req.header('x-digby-origin') ?? '').trim().toLowerCase();
  const wake = String(req.header('x-machine-wake') ?? '').trim().toLowerCase();
  return origin === 'machine' || wake === '1' || wake === 'true' || req.body?.machineTriggered === true;
}

function handleError(error: unknown, res: Response, next: NextFunction): void {
  if (error instanceof CommercePolicyError) {
    res.status(error.statusCode).json({ error: error.message, code: error.code });
    return;
  }
  next(error);
}

/** GET /commerce/policy */
export async function getCommercePolicyHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const data = await getCappedCheckoutPolicy({ id: req.user!.id, isChild: req.user?.isChild });
    res.json({ success: true, data });
  } catch (error) {
    handleError(error, res, next);
  }
}

/** PUT /commerce/policy */
export async function putCommercePolicyHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const body = req.body as UpdatePolicyInput;
    const data = await updateCappedCheckoutPolicy({ id: req.user!.id, isChild: req.user?.isChild }, body);
    res.json({ success: true, data });
  } catch (error) {
    handleError(error, res, next);
  }
}

/** GET /commerce/requests */
export async function listCommerceRequestsHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const data = await listCheckoutRequests({ id: req.user!.id, isChild: req.user?.isChild });
    res.json({ success: true, data });
  } catch (error) {
    handleError(error, res, next);
  }
}

/** POST /commerce/requests */
export async function createCommerceRequestHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const body = req.body as CreateCheckoutRequestInput;
    const request = await createCheckoutRequest({ id: req.user!.id, isChild: req.user?.isChild }, body);
    res.status(201).json({ success: true, data: { request } });
  } catch (error) {
    handleError(error, res, next);
  }
}

/** POST /commerce/requests/:id/approve */
export async function approveCommerceRequestHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const requestId = String(req.params.id ?? '');
    const request = await approveCheckoutRequest(
      { id: req.user!.id, isChild: req.user?.isChild },
      requestId,
      { machineTriggered: isMachineOrigin(req) },
    );
    res.json({ success: true, data: { request } });
  } catch (error) {
    handleError(error, res, next);
  }
}

/** POST /commerce/requests/:id/deny */
export async function denyCommerceRequestHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const requestId = String(req.params.id ?? '');
    const denyReason = typeof req.body?.reason === 'string' ? req.body.reason : null;
    const request = await denyCheckoutRequest(
      { id: req.user!.id, isChild: req.user?.isChild },
      requestId,
      { denyReason, machineTriggered: isMachineOrigin(req) },
    );
    res.json({ success: true, data: { request } });
  } catch (error) {
    handleError(error, res, next);
  }
}
