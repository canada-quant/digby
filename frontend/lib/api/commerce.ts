/**
 * Phase 5C — Capped Agentic Checkout Policy & Tokenization API client.
 *
 *   GET  /crossmodel/commerce/policy              → policy, daily spend, railConfigured
 *   PUT  /crossmodel/commerce/policy              → save caps & merchant allowlist
 *   GET  /crossmodel/commerce/requests            → list authorization requests
 *   POST /crossmodel/commerce/requests            → stage pending checkout request
 *   POST /crossmodel/commerce/requests/:id/approve → 1-tap owner approval (single-use token)
 *   POST /crossmodel/commerce/requests/:id/deny    → 1-tap owner denial
 *
 * Raw PAN / CVV are never returned by any route.
 */

import apiClient from '../api-client';

export type CommerceCurrency = 'CAD' | 'USD';
export type CheckoutRequestStatus = 'pending_approval' | 'approved' | 'denied';

export interface CappedCheckoutPolicy {
  enabled: boolean;
  perTxLimitCents: number;
  dailyLimitCents: number;
  currency: CommerceCurrency;
  allowedMerchants: string[];
  updatedAt: string | null;
}

export interface CappedCheckoutPolicyView {
  policy: CappedCheckoutPolicy;
  dailySpentCents: number;
  dailyRemainingCents: number;
  railConfigured: boolean;
  limits: {
    maxPerTxCents: number;
    maxDailyCents: number;
    maxAllowedMerchants: number;
  };
}

export interface CheckoutTokenReceipt {
  checkoutTokenId: string;
  last4: string;
  expiresAt: string;
  amountCents: number;
  currency: CommerceCurrency;
  merchant: string;
  singleUse: true;
}

export interface CheckoutAuthorizationRequest {
  id: string;
  userId: string;
  merchant: string;
  amountCents: number;
  currency: CommerceCurrency;
  reason: string;
  checkoutUrl: string | null;
  status: CheckoutRequestStatus;
  createdAt: string;
  decidedAt: string | null;
  decidedByUserId: string | null;
  denyReason: string | null;
  token: CheckoutTokenReceipt | null;
}

export interface CheckoutRequestListResponse {
  requests: CheckoutAuthorizationRequest[];
  dailySpentCents: number;
  dailyRemainingCents: number;
  railConfigured: boolean;
}

export interface UpdateCommercePolicyInput {
  enabled: boolean;
  perTxLimitCents: number;
  dailyLimitCents: number;
  currency: CommerceCurrency;
  allowedMerchants: string[];
}

export interface CreateCheckoutRequestInput {
  merchant: string;
  amountCents: number;
  currency?: CommerceCurrency;
  reason: string;
  checkoutUrl?: string | null;
}

const enc = encodeURIComponent;
const base = '/crossmodel/commerce';

export const commerceApi = {
  getPolicy: async (): Promise<CappedCheckoutPolicyView> => {
    const res = await apiClient.get(`${base}/policy`);
    return res.data.data;
  },

  updatePolicy: async (input: UpdateCommercePolicyInput): Promise<CappedCheckoutPolicyView> => {
    const res = await apiClient.put(`${base}/policy`, input);
    return res.data.data;
  },

  listRequests: async (): Promise<CheckoutRequestListResponse> => {
    const res = await apiClient.get(`${base}/requests`);
    return res.data.data;
  },

  createRequest: async (input: CreateCheckoutRequestInput): Promise<CheckoutAuthorizationRequest> => {
    const res = await apiClient.post(`${base}/requests`, input);
    return res.data.data.request;
  },

  approveRequest: async (id: string): Promise<CheckoutAuthorizationRequest> => {
    const res = await apiClient.post(`${base}/requests/${enc(id)}/approve`);
    return res.data.data.request;
  },

  denyRequest: async (id: string, reason?: string): Promise<CheckoutAuthorizationRequest> => {
    const res = await apiClient.post(`${base}/requests/${enc(id)}/deny`, reason ? { reason } : {});
    return res.data.data.request;
  },
};

export function commerceErrorCode(err: unknown): string | null {
  const code = (err as { response?: { data?: { code?: unknown } } })?.response?.data?.code;
  return typeof code === 'string' && code ? code : null;
}

export function commerceErrorMessage(err: unknown, fallback: string): string {
  const data = (err as { response?: { data?: { error?: unknown; details?: Array<{ message?: unknown }> } } })?.response?.data;
  if (data?.error === 'Validation error') {
    const detail = data.details?.find((d) => typeof d?.message === 'string')?.message;
    if (typeof detail === 'string' && detail) return detail;
  }
  if (typeof data?.error === 'string' && data.error) return data.error;
  return fallback;
}

/** Format integer cents cleanly as e.g. "$50.00 CAD". Pure. */
export function formatCommerceAmount(cents: number, currency: CommerceCurrency = 'CAD'): string {
  const dollars = (Math.max(0, Number(cents) || 0) / 100).toFixed(2);
  return `$${dollars} ${currency}`;
}

/** Parse a multi-line merchant textarea into a trimmed list (server normalizes & validates). Pure. */
export function parseMerchantLines(text: string): string[] {
  return text
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 50);
}
