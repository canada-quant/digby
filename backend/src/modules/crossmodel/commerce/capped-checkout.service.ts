/**
 * Phase 5C — Capped Agentic Checkout Policy & Tokenization Seam.
 *
 * FAIL-CLOSED BY DEFAULT:
 *  - Every user starts with capped checkout OFF (`enabled: false`,
 *    `perTxLimitCents: 0`, `dailyLimitCents: 0`, `allowedMerchants: []`).
 *  - Users must explicitly opt in, set hard caps (<= $500/tx, <= $1000/day),
 *    and configure an explicit merchant allowlist.
 *  - Checkout authorization requests ALWAYS start in `pending_approval` and
 *    NEVER auto-approve or execute unattended.
 *  - Approving a request requires an authenticated adult owner (never child,
 *    never machine wake). On approve, if `STRIPE_ISSUING_SECRET_KEY` is not
 *    configured, the seam FAILS CLOSED with `PAYMENT_RAIL_NOT_CONFIGURED`
 *    instead of fabricating a card.
 *  - When configured, issuance routes through an injectable `CardIssuerAdapter`
 *    scoped to the exact single-use `amountCents` + merchant, and returns ONLY
 *    an opaque `checkoutTokenId` + `last4` + `expiresAt`. Raw PAN / CVV are
 *    NEVER stored, logged, returned over HTTP, or exposed to LLM context.
 *
 * STORAGE:
 *  - Persisted cleanly in `context-store.ts` under namespace
 *    `['capped-commerce', 'user', userId]` (no Prisma schema changes).
 */

import { randomUUID } from 'crypto';
import logger from '../../../utils/logger';
import { AppError } from '../../../middleware/app-error';
import { storeGet, storeListNamespace, storePut } from '../memory/context-store';

export const CAPPED_COMMERCE_LIMITS = Object.freeze({
  maxPerTxCents: 50_000, // $500.00 hard per-transaction ceiling
  maxDailyCents: 100_000, // $1,000.00 hard daily ceiling
  maxAllowedMerchants: 50,
  maxMerchantLength: 100,
  maxReasonLength: 280,
  maxCheckoutUrlLength: 1_000,
  maxDenyReasonLength: 200,
  maxStoredRequests: 200,
  defaultTokenTtlMs: 15 * 60_000, // 15 minutes
});

export const COMMERCE_CURRENCIES = ['CAD', 'USD'] as const;
export type CommerceCurrency = (typeof COMMERCE_CURRENCIES)[number];

export type CheckoutRequestStatus = 'pending_approval' | 'approved' | 'denied';

export type CommerceErrorCode =
  | 'CHILD_ACCOUNT_FORBIDDEN'
  | 'HUMAN_APPROVAL_REQUIRED'
  | 'INVALID_POLICY'
  | 'INVALID_REQUEST'
  | 'INVALID_CHECKOUT_URL'
  | 'SECRET_DATA_FORBIDDEN'
  | 'COMMERCE_POLICY_OFF'
  | 'PER_TX_LIMIT_EXCEEDED'
  | 'DAILY_LIMIT_EXCEEDED'
  | 'CURRENCY_MISMATCH'
  | 'MERCHANT_NOT_ALLOWED'
  | 'REQUEST_NOT_FOUND'
  | 'REQUEST_ALREADY_DECIDED'
  | 'PAYMENT_RAIL_NOT_CONFIGURED'
  | 'CARD_ISSUER_ERROR';

export class CommercePolicyError extends AppError {
  constructor(
    statusCode: number,
    public readonly code: CommerceErrorCode,
    message: string,
  ) {
    super(statusCode, message);
    Object.setPrototypeOf(this, CommercePolicyError.prototype);
  }
}

export interface CommerceViewer {
  id: string;
  isChild?: boolean;
}

export interface CappedCheckoutPolicy {
  enabled: boolean;
  perTxLimitCents: number;
  dailyLimitCents: number;
  currency: CommerceCurrency;
  allowedMerchants: string[];
  updatedAt: string | null;
}

export const DEFAULT_CAPPED_CHECKOUT_POLICY: Readonly<CappedCheckoutPolicy> = Object.freeze({
  enabled: false,
  perTxLimitCents: 0,
  dailyLimitCents: 0,
  currency: 'CAD',
  allowedMerchants: [],
  updatedAt: null,
});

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

export interface UpdatePolicyInput {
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

export interface IssueSingleUseCardInput {
  requestId: string;
  userId: string;
  merchant: string;
  amountCents: number;
  currency: CommerceCurrency;
  expiresAt: Date;
}

export interface IssuedVirtualCardResult {
  checkoutTokenId: string;
  last4: string;
  expiresAt: string;
}

export interface CardIssuerAdapter {
  readonly id: string;
  issueSingleUseCard(input: IssueSingleUseCardInput): Promise<IssuedVirtualCardResult>;
}

// ── Namespace & Secret Guards ────────────────────────────────────────────────

export function commerceNamespace(userId: string): string[] {
  return ['capped-commerce', 'user', userId];
}

const POLICY_KEY = 'policy';
const requestKey = (id: string) => `req:${id}`;

const SECRET_LIKE_PATTERNS: readonly RegExp[] = [
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{12,}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /\b(?:\d[ -]?){13,19}\b/, // card PAN pattern
  /\b(?:cvv|cvc)\s*[:=#]?\s*\d{3,4}\b/i,
];

function containsSecretMaterial(text: string): boolean {
  return SECRET_LIKE_PATTERNS.some((re) => re.test(text));
}

function assertAdultViewer(viewer: CommerceViewer): void {
  if (!viewer?.id || !String(viewer.id).trim()) {
    throw new CommercePolicyError(401, 'INVALID_REQUEST', 'Authentication required.');
  }
  if (viewer.isChild) {
    throw new CommercePolicyError(403, 'CHILD_ACCOUNT_FORBIDDEN', 'Capped checkout is not available on a child account.');
  }
}

/** Whether the server has a Stripe Issuing credential configured. Pure given env; never leaks the key. */
export function isPaymentRailConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.STRIPE_ISSUING_SECRET_KEY ?? '').trim().length > 0;
}

// ── Merchant & URL Normalization ─────────────────────────────────────────────

/**
 * Normalize a merchant hostname or name (e.g., "https://www.Amazon.ca/checkout" → "amazon.ca",
 * "Whole Foods Market" → "whole foods market"). Returns null when invalid or containing secrets.
 */
export function normalizeMerchant(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let value = raw.replace(/\s+/g, ' ').trim();
  if (!value || value.includes('\u0000') || value.length > CAPPED_COMMERCE_LIMITS.maxMerchantLength) return null;
  if (containsSecretMaterial(value)) return null;

  if (/^https?:\/\//i.test(value)) {
    try {
      const parsed = new URL(value);
      if (parsed.username || parsed.password) return null;
      value = parsed.hostname;
    } catch {
      return null;
    }
  }
  value = value.toLowerCase().replace(/^www\./, '').replace(/\.$/, '').trim();
  if (value.length < 2 || value.length > CAPPED_COMMERCE_LIMITS.maxMerchantLength) return null;
  if (!/^[a-z0-9][a-z0-9._\-\s]{0,98}[a-z0-9]$/.test(value)) return null;
  return value;
}

export function normalizeMerchantList(rawList: unknown): string[] {
  if (!Array.isArray(rawList)) {
    throw new CommercePolicyError(400, 'INVALID_POLICY', 'allowedMerchants must be a list of merchant names or domains.');
  }
  if (rawList.length > CAPPED_COMMERCE_LIMITS.maxAllowedMerchants) {
    throw new CommercePolicyError(
      400,
      'INVALID_POLICY',
      `At most ${CAPPED_COMMERCE_LIMITS.maxAllowedMerchants} allowed merchants may be configured.`,
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawList) {
    const rawStr = typeof item === 'string' ? item.trim() : '';
    if (!rawStr) continue;
    if (containsSecretMaterial(rawStr)) {
      throw new CommercePolicyError(400, 'SECRET_DATA_FORBIDDEN', 'Merchant entries cannot contain secrets or card numbers.');
    }
    const normalized = normalizeMerchant(rawStr);
    if (!normalized) {
      throw new CommercePolicyError(400, 'INVALID_POLICY', `Invalid merchant entry: "${rawStr.slice(0, 40)}".`);
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

function isDomainLike(value: string): boolean {
  return value.includes('.') && !value.includes(' ');
}

/** True when a normalized merchant/host matches an allowlist entry (exact or subdomain for domain entries). */
export function merchantMatchesEntry(candidate: string, allowedEntry: string): boolean {
  if (candidate === allowedEntry) return true;
  if (isDomainLike(allowedEntry) && isDomainLike(candidate) && candidate.endsWith(`.${allowedEntry}`)) {
    return true;
  }
  return false;
}

export function validateCheckoutUrl(raw: unknown): { url: string | null; host: string | null } {
  if (raw === undefined || raw === null) return { url: null, host: null };
  if (typeof raw !== 'string') {
    throw new CommercePolicyError(400, 'INVALID_CHECKOUT_URL', 'checkoutUrl must be a valid https URL.');
  }
  const trimmed = raw.trim();
  if (!trimmed) return { url: null, host: null };
  if (trimmed.length > CAPPED_COMMERCE_LIMITS.maxCheckoutUrlLength || trimmed.includes('\u0000')) {
    throw new CommercePolicyError(400, 'INVALID_CHECKOUT_URL', 'checkoutUrl is too long or invalid.');
  }
  if (containsSecretMaterial(trimmed)) {
    throw new CommercePolicyError(400, 'SECRET_DATA_FORBIDDEN', 'checkoutUrl cannot contain card numbers or credentials.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CommercePolicyError(400, 'INVALID_CHECKOUT_URL', 'checkoutUrl must be a valid https URL.');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new CommercePolicyError(400, 'INVALID_CHECKOUT_URL', 'checkoutUrl must use https without embedded credentials.');
  }
  const host = normalizeMerchant(parsed.hostname);
  if (!host) {
    throw new CommercePolicyError(400, 'INVALID_CHECKOUT_URL', 'checkoutUrl host is invalid.');
  }
  return { url: parsed.toString(), host };
}

// ── Injectable Card Issuer Seam (Zero PAN / CVV Leakage) ─────────────────────

let cardIssuerOverride: CardIssuerAdapter | null = null;

/** Tests only: inject a custom single-use virtual card adapter (null restores default Stripe Issuing seam). */
export function __setCardIssuerAdapterForTests(adapter: CardIssuerAdapter | null): void {
  cardIssuerOverride = adapter;
}

/**
 * Default Stripe Issuing virtual-card seam.
 * Uses `STRIPE_ISSUING_SECRET_KEY` (and optional `STRIPE_ISSUING_CARDHOLDER_ID`)
 * and NEVER expands `number` or `cvc` — only reads opaque card `id` + `last4`.
 */
export function createStripeIssuingAdapter(env: NodeJS.ProcessEnv = process.env): CardIssuerAdapter {
  return {
    id: 'stripe_issuing',
    async issueSingleUseCard(input: IssueSingleUseCardInput): Promise<IssuedVirtualCardResult> {
      const secretKey = String(env.STRIPE_ISSUING_SECRET_KEY ?? '').trim();
      if (!secretKey) {
        throw new CommercePolicyError(503, 'PAYMENT_RAIL_NOT_CONFIGURED', 'Payment card rail is not configured on this server.');
      }
      const cardholder = String(env.STRIPE_ISSUING_CARDHOLDER_ID ?? '').trim();
      if (!cardholder) {
        throw new CommercePolicyError(
          503,
          'PAYMENT_RAIL_NOT_CONFIGURED',
          'Stripe Issuing cardholder is not configured on this server.',
        );
      }
      const body = new URLSearchParams();
      body.set('cardholder', cardholder);
      body.set('currency', input.currency.toLowerCase());
      body.set('type', 'virtual');
      body.set('status', 'active');
      body.set('spending_controls[spending_limits][0][amount]', String(input.amountCents));
      body.set('spending_controls[spending_limits][0][interval]', 'per_authorization');
      body.set('metadata[digby_request_id]', input.requestId);
      body.set('metadata[digby_merchant]', input.merchant.slice(0, 100));
      body.set('metadata[digby_single_use]', 'true');

      const res = await fetch('https://api.stripe.com/v1/issuing/cards', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${secretKey}`,
          'content-type': 'application/x-www-form-urlencoded',
          'idempotency-key': `digby-chk-${input.requestId}`,
        },
        body: body.toString(),
      });
      if (!res.ok) {
        logger.warn(`commerce: card issuer rejected single-use card request ${input.requestId.slice(0, 8)} (status ${res.status})`);
        throw new CommercePolicyError(502, 'CARD_ISSUER_ERROR', 'Payment card rail could not authorize this request.');
      }
      const payload = (await res.json()) as Record<string, unknown>;
      const rawId = typeof payload?.id === 'string' ? payload.id.trim() : '';
      const last4 = typeof payload?.last4 === 'string' ? payload.last4.trim() : '';
      return {
        checkoutTokenId: rawId ? `chk_${rawId}` : '',
        last4,
        expiresAt: input.expiresAt.toISOString(),
      };
    },
  };
}

/**
 * Defensively sanitize an adapter response so ONLY opaque `checkoutTokenId`,
 * 4-digit `last4`, and `expiresAt` can ever survive — stripping any accidental
 * `pan`, `cvv`, `cvc`, `number`, `cardNumber`, `securityCode`, or secrets.
 */
export function sanitizeIssuedCardResult(
  raw: unknown,
  meta: { amountCents: number; currency: CommerceCurrency; merchant: string; fallbackExpiresAt: Date },
): CheckoutTokenReceipt {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const tokenId = typeof obj.checkoutTokenId === 'string' ? obj.checkoutTokenId.trim() : '';
  const last4 = typeof obj.last4 === 'string' ? obj.last4.trim() : '';
  const expiresAtRaw = typeof obj.expiresAt === 'string' ? obj.expiresAt.trim() : meta.fallbackExpiresAt.toISOString();

  if (
    !tokenId
    || tokenId.length > 120
    || !/^[A-Za-z0-9._:-]+$/.test(tokenId)
    || containsSecretMaterial(tokenId)
  ) {
    throw new CommercePolicyError(502, 'CARD_ISSUER_ERROR', 'Card issuer returned an invalid checkout token.');
  }
  if (!/^\d{4}$/.test(last4)) {
    throw new CommercePolicyError(502, 'CARD_ISSUER_ERROR', 'Card issuer returned an invalid card suffix.');
  }
  const expiresDate = new Date(expiresAtRaw);
  if (Number.isNaN(expiresDate.getTime())) {
    throw new CommercePolicyError(502, 'CARD_ISSUER_ERROR', 'Card issuer returned an invalid token expiry.');
  }

  return {
    checkoutTokenId: tokenId,
    last4,
    expiresAt: expiresDate.toISOString(),
    amountCents: meta.amountCents,
    currency: meta.currency,
    merchant: meta.merchant,
    singleUse: true,
  };
}

// ── Persistence Helpers ──────────────────────────────────────────────────────

function utcDayKey(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function hydratePolicy(stored: unknown): CappedCheckoutPolicy {
  if (!stored || typeof stored !== 'object') {
    return { ...DEFAULT_CAPPED_CHECKOUT_POLICY, allowedMerchants: [] };
  }
  const s = stored as Record<string, unknown>;
  const enabled = s.enabled === true;
  const perTxLimitCents = Number.isInteger(s.perTxLimitCents) && (s.perTxLimitCents as number) >= 0
    ? Math.min(s.perTxLimitCents as number, CAPPED_COMMERCE_LIMITS.maxPerTxCents)
    : 0;
  const dailyLimitCents = Number.isInteger(s.dailyLimitCents) && (s.dailyLimitCents as number) >= 0
    ? Math.min(s.dailyLimitCents as number, CAPPED_COMMERCE_LIMITS.maxDailyCents)
    : 0;
  const currency: CommerceCurrency = s.currency === 'USD' ? 'USD' : 'CAD';
  const allowedMerchants = Array.isArray(s.allowedMerchants)
    ? s.allowedMerchants.map((m) => normalizeMerchant(m)).filter((m): m is string => !!m)
    : [];
  const updatedAt = typeof s.updatedAt === 'string' ? s.updatedAt : null;
  return { enabled, perTxLimitCents, dailyLimitCents, currency, allowedMerchants, updatedAt };
}

function sanitizeStoredRequest(raw: unknown): CheckoutAuthorizationRequest | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.userId !== 'string' || typeof r.merchant !== 'string') return null;
  const status: CheckoutRequestStatus = r.status === 'approved' || r.status === 'denied' ? r.status : 'pending_approval';
  const currency: CommerceCurrency = r.currency === 'USD' ? 'USD' : 'CAD';
  const amountCents = Number.isInteger(r.amountCents) ? (r.amountCents as number) : 0;

  let token: CheckoutTokenReceipt | null = null;
  if (r.token && typeof r.token === 'object') {
    const t = r.token as Record<string, unknown>;
    if (typeof t.checkoutTokenId === 'string' && typeof t.last4 === 'string' && typeof t.expiresAt === 'string') {
      token = {
        checkoutTokenId: t.checkoutTokenId,
        last4: t.last4,
        expiresAt: t.expiresAt,
        amountCents,
        currency,
        merchant: r.merchant,
        singleUse: true,
      };
    }
  }

  return {
    id: r.id,
    userId: r.userId,
    merchant: r.merchant,
    amountCents,
    currency,
    reason: typeof r.reason === 'string' ? r.reason : '',
    checkoutUrl: typeof r.checkoutUrl === 'string' ? r.checkoutUrl : null,
    status,
    createdAt: typeof r.createdAt === 'string' ? r.createdAt : new Date(0).toISOString(),
    decidedAt: typeof r.decidedAt === 'string' ? r.decidedAt : null,
    decidedByUserId: typeof r.decidedByUserId === 'string' ? r.decidedByUserId : null,
    denyReason: typeof r.denyReason === 'string' ? r.denyReason : null,
    token,
  };
}

async function loadAllRequestsForUser(userId: string): Promise<CheckoutAuthorizationRequest[]> {
  const entries = await storeListNamespace<Record<string, unknown>>(commerceNamespace(userId), {
    limit: CAPPED_COMMERCE_LIMITS.maxStoredRequests + 5,
  });
  const out: CheckoutAuthorizationRequest[] = [];
  for (const entry of entries) {
    if (!entry.key.startsWith('req:')) continue;
    const req = sanitizeStoredRequest(entry.value);
    if (req && req.userId === userId) out.push(req);
  }
  out.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return out;
}

export function computeDailySpentCents(requests: readonly CheckoutAuthorizationRequest[], now = new Date()): number {
  const today = utcDayKey(now);
  let total = 0;
  for (const r of requests) {
    if (r.status !== 'approved') continue;
    const refIso = r.decidedAt ?? r.createdAt;
    if (refIso.slice(0, 10) === today) {
      total += r.amountCents;
    }
  }
  return total;
}

// ── Public Service API ───────────────────────────────────────────────────────

export async function getCappedCheckoutPolicy(
  viewer: CommerceViewer,
  opts: { now?: Date; env?: NodeJS.ProcessEnv } = {},
): Promise<CappedCheckoutPolicyView> {
  assertAdultViewer(viewer);
  const now = opts.now ?? new Date();
  const [storedPolicy, requests] = await Promise.all([
    storeGet<Record<string, unknown>>(commerceNamespace(viewer.id), POLICY_KEY),
    loadAllRequestsForUser(viewer.id),
  ]);
  const policy = hydratePolicy(storedPolicy);
  const dailySpentCents = computeDailySpentCents(requests, now);
  const dailyRemainingCents = policy.enabled ? Math.max(0, policy.dailyLimitCents - dailySpentCents) : 0;
  return {
    policy,
    dailySpentCents,
    dailyRemainingCents,
    railConfigured: isPaymentRailConfigured(opts.env),
    limits: {
      maxPerTxCents: CAPPED_COMMERCE_LIMITS.maxPerTxCents,
      maxDailyCents: CAPPED_COMMERCE_LIMITS.maxDailyCents,
      maxAllowedMerchants: CAPPED_COMMERCE_LIMITS.maxAllowedMerchants,
    },
  };
}

export async function updateCappedCheckoutPolicy(
  viewer: CommerceViewer,
  input: UpdatePolicyInput,
  opts: { now?: Date; env?: NodeJS.ProcessEnv } = {},
): Promise<CappedCheckoutPolicyView> {
  assertAdultViewer(viewer);
  const now = opts.now ?? new Date();

  const enabled = Boolean(input.enabled);
  const perTxLimitCents = Number(input.perTxLimitCents);
  const dailyLimitCents = Number(input.dailyLimitCents);
  const currency: CommerceCurrency = input.currency === 'USD' ? 'USD' : input.currency === 'CAD' ? 'CAD' : (() => {
    throw new CommercePolicyError(400, 'INVALID_POLICY', 'Currency must be CAD or USD.');
  })();

  if (!Number.isInteger(perTxLimitCents) || perTxLimitCents < 0 || perTxLimitCents > CAPPED_COMMERCE_LIMITS.maxPerTxCents) {
    throw new CommercePolicyError(
      400,
      'INVALID_POLICY',
      `Per-transaction limit must be between $0 and $${(CAPPED_COMMERCE_LIMITS.maxPerTxCents / 100).toFixed(0)}.`,
    );
  }
  if (!Number.isInteger(dailyLimitCents) || dailyLimitCents < 0 || dailyLimitCents > CAPPED_COMMERCE_LIMITS.maxDailyCents) {
    throw new CommercePolicyError(
      400,
      'INVALID_POLICY',
      `Daily limit must be between $0 and $${(CAPPED_COMMERCE_LIMITS.maxDailyCents / 100).toFixed(0)}.`,
    );
  }

  const allowedMerchants = normalizeMerchantList(input.allowedMerchants);

  if (enabled) {
    if (perTxLimitCents <= 0) {
      throw new CommercePolicyError(400, 'INVALID_POLICY', 'Set a per-transaction cap above $0 before enabling capped checkout.');
    }
    if (dailyLimitCents <= 0) {
      throw new CommercePolicyError(400, 'INVALID_POLICY', 'Set a daily cap above $0 before enabling capped checkout.');
    }
    if (perTxLimitCents > dailyLimitCents) {
      throw new CommercePolicyError(400, 'INVALID_POLICY', 'Per-transaction cap cannot exceed the daily cap.');
    }
    if (allowedMerchants.length === 0) {
      throw new CommercePolicyError(400, 'INVALID_POLICY', 'Add at least one allowed merchant before enabling capped checkout.');
    }
  } else if (dailyLimitCents > 0 && perTxLimitCents > dailyLimitCents) {
    throw new CommercePolicyError(400, 'INVALID_POLICY', 'Per-transaction cap cannot exceed the daily cap.');
  }

  const nextPolicy: CappedCheckoutPolicy = {
    enabled,
    perTxLimitCents,
    dailyLimitCents,
    currency,
    allowedMerchants,
    updatedAt: now.toISOString(),
  };

  await storePut(commerceNamespace(viewer.id), POLICY_KEY, nextPolicy as unknown as Record<string, unknown>);
  logger.info(`commerce: user ${viewer.id.slice(0, 8)} updated capped checkout policy (enabled=${enabled}, perTx=${perTxLimitCents}, daily=${dailyLimitCents}, merchants=${allowedMerchants.length})`);
  return getCappedCheckoutPolicy(viewer, opts);
}

export async function listCheckoutRequests(
  viewer: CommerceViewer,
  opts: { now?: Date; env?: NodeJS.ProcessEnv } = {},
): Promise<{
  requests: CheckoutAuthorizationRequest[];
  dailySpentCents: number;
  dailyRemainingCents: number;
  railConfigured: boolean;
}> {
  assertAdultViewer(viewer);
  const now = opts.now ?? new Date();
  const [storedPolicy, requests] = await Promise.all([
    storeGet<Record<string, unknown>>(commerceNamespace(viewer.id), POLICY_KEY),
    loadAllRequestsForUser(viewer.id),
  ]);
  const policy = hydratePolicy(storedPolicy);
  const dailySpentCents = computeDailySpentCents(requests, now);
  const dailyRemainingCents = policy.enabled ? Math.max(0, policy.dailyLimitCents - dailySpentCents) : 0;
  return {
    requests,
    dailySpentCents,
    dailyRemainingCents,
    railConfigured: isPaymentRailConfigured(opts.env),
  };
}

function validateAgainstPolicy(
  policy: CappedCheckoutPolicy,
  dailySpentCents: number,
  params: { merchant: string; amountCents: number; currency: CommerceCurrency; checkoutHost: string | null },
): void {
  if (!policy.enabled) {
    throw new CommercePolicyError(
      403,
      'COMMERCE_POLICY_OFF',
      'Capped checkout is off. Enable it and configure spending caps in Account → Approvals first.',
    );
  }
  if (!Number.isInteger(params.amountCents) || params.amountCents <= 0) {
    throw new CommercePolicyError(400, 'INVALID_REQUEST', 'Amount must be a positive integer in cents.');
  }
  if (params.currency !== policy.currency) {
    throw new CommercePolicyError(
      400,
      'CURRENCY_MISMATCH',
      `Checkout currency (${params.currency}) does not match your configured policy currency (${policy.currency}).`,
    );
  }
  if (params.amountCents > policy.perTxLimitCents) {
    throw new CommercePolicyError(
      400,
      'PER_TX_LIMIT_EXCEEDED',
      `Amount exceeds your per-transaction cap of ${(policy.perTxLimitCents / 100).toFixed(2)} ${policy.currency}.`,
    );
  }
  if (dailySpentCents + params.amountCents > policy.dailyLimitCents) {
    const remaining = Math.max(0, policy.dailyLimitCents - dailySpentCents);
    throw new CommercePolicyError(
      400,
      'DAILY_LIMIT_EXCEEDED',
      `Amount exceeds your remaining daily cap of ${(remaining / 100).toFixed(2)} ${policy.currency}.`,
    );
  }
  const merchantAllowed = policy.allowedMerchants.some((entry) => merchantMatchesEntry(params.merchant, entry));
  if (!merchantAllowed) {
    throw new CommercePolicyError(
      403,
      'MERCHANT_NOT_ALLOWED',
      `Merchant "${params.merchant}" is not in your allowed merchants list.`,
    );
  }
  if (params.checkoutHost) {
    const hostAllowed = policy.allowedMerchants.some((entry) => merchantMatchesEntry(params.checkoutHost!, entry));
    if (!hostAllowed) {
      throw new CommercePolicyError(
        403,
        'MERCHANT_NOT_ALLOWED',
        `Checkout host "${params.checkoutHost}" is not in your allowed merchants list.`,
      );
    }
  }
}

export async function createCheckoutRequest(
  viewer: CommerceViewer,
  input: CreateCheckoutRequestInput,
  opts: { now?: Date } = {},
): Promise<CheckoutAuthorizationRequest> {
  assertAdultViewer(viewer);
  const now = opts.now ?? new Date();

  const rawMerchant = typeof input.merchant === 'string' ? input.merchant.trim() : '';
  if (containsSecretMaterial(rawMerchant)) {
    throw new CommercePolicyError(400, 'SECRET_DATA_FORBIDDEN', 'Merchant cannot contain secrets or payment card numbers.');
  }
  const merchant = normalizeMerchant(rawMerchant);
  if (!merchant) {
    throw new CommercePolicyError(400, 'INVALID_REQUEST', 'Provide a valid merchant name or domain.');
  }

  const reason = String(input.reason ?? '').replace(/\s+/g, ' ').trim();
  if (!reason || reason.length > CAPPED_COMMERCE_LIMITS.maxReasonLength || reason.includes('\u0000')) {
    throw new CommercePolicyError(400, 'INVALID_REQUEST', `Provide a concise checkout reason (1–${CAPPED_COMMERCE_LIMITS.maxReasonLength} characters).`);
  }
  if (containsSecretMaterial(reason)) {
    throw new CommercePolicyError(400, 'SECRET_DATA_FORBIDDEN', 'Checkout reason cannot contain secrets or payment card numbers.');
  }

  const { url: checkoutUrl, host: checkoutHost } = validateCheckoutUrl(input.checkoutUrl);

  const [storedPolicy, requests] = await Promise.all([
    storeGet<Record<string, unknown>>(commerceNamespace(viewer.id), POLICY_KEY),
    loadAllRequestsForUser(viewer.id),
  ]);
  const policy = hydratePolicy(storedPolicy);
  const dailySpentCents = computeDailySpentCents(requests, now);
  const currency: CommerceCurrency = input.currency === undefined
    ? policy.currency
    : input.currency === 'CAD' || input.currency === 'USD'
      ? input.currency
      : (() => { throw new CommercePolicyError(400, 'INVALID_REQUEST', 'Currency must be CAD or USD.'); })();

  validateAgainstPolicy(policy, dailySpentCents, {
    merchant,
    amountCents: Number(input.amountCents),
    currency,
    checkoutHost,
  });

  const id = randomUUID();
  const record: CheckoutAuthorizationRequest = {
    id,
    userId: viewer.id,
    merchant,
    amountCents: Number(input.amountCents),
    currency,
    reason,
    checkoutUrl,
    status: 'pending_approval',
    createdAt: now.toISOString(),
    decidedAt: null,
    decidedByUserId: null,
    denyReason: null,
    token: null,
  };

  await storePut(commerceNamespace(viewer.id), requestKey(id), record as unknown as Record<string, unknown>);
  logger.info(`commerce: staged pending checkout ${id.slice(0, 8)} for user ${viewer.id.slice(0, 8)} (${record.amountCents} ${record.currency} @ ${record.merchant})`);
  return record;
}

export async function approveCheckoutRequest(
  viewer: CommerceViewer,
  requestId: string,
  opts: { now?: Date; env?: NodeJS.ProcessEnv; adapter?: CardIssuerAdapter; machineTriggered?: boolean } = {},
): Promise<CheckoutAuthorizationRequest> {
  assertAdultViewer(viewer);
  if (opts.machineTriggered === true) {
    throw new CommercePolicyError(403, 'HUMAN_APPROVAL_REQUIRED', 'Checkout requests require explicit human approval and cannot be approved autonomously.');
  }
  const now = opts.now ?? new Date();
  const env = opts.env ?? process.env;

  const rawRow = await storeGet<Record<string, unknown>>(commerceNamespace(viewer.id), requestKey(requestId));
  const row = sanitizeStoredRequest(rawRow);
  if (!row || row.userId !== viewer.id) {
    throw new CommercePolicyError(404, 'REQUEST_NOT_FOUND', 'Checkout request not found.');
  }
  if (row.status !== 'pending_approval') {
    throw new CommercePolicyError(409, 'REQUEST_ALREADY_DECIDED', `Checkout request is already ${row.status}.`);
  }

  // Re-check policy and live daily spend right before issuing.
  const [storedPolicy, requests] = await Promise.all([
    storeGet<Record<string, unknown>>(commerceNamespace(viewer.id), POLICY_KEY),
    loadAllRequestsForUser(viewer.id),
  ]);
  const policy = hydratePolicy(storedPolicy);
  const dailySpentCents = computeDailySpentCents(requests, now);
  const checkoutHost = row.checkoutUrl ? validateCheckoutUrl(row.checkoutUrl).host : null;
  validateAgainstPolicy(policy, dailySpentCents, {
    merchant: row.merchant,
    amountCents: row.amountCents,
    currency: row.currency,
    checkoutHost,
  });

  // Fail closed when STRIPE_ISSUING_SECRET_KEY is not configured — never fake a card.
  if (!isPaymentRailConfigured(env)) {
    throw new CommercePolicyError(
      503,
      'PAYMENT_RAIL_NOT_CONFIGURED',
      'Payment card rail is not configured on this server.',
    );
  }

  const adapter = opts.adapter ?? cardIssuerOverride ?? createStripeIssuingAdapter(env);
  const expiresAt = new Date(now.getTime() + CAPPED_COMMERCE_LIMITS.defaultTokenTtlMs);
  const issuedRaw = await adapter.issueSingleUseCard({
    requestId: row.id,
    userId: viewer.id,
    merchant: row.merchant,
    amountCents: row.amountCents,
    currency: row.currency,
    expiresAt,
  });

  // Defensive strip: ONLY opaque checkoutTokenId + last4 + expiresAt survive (zero PAN/CVV).
  const token = sanitizeIssuedCardResult(issuedRaw, {
    amountCents: row.amountCents,
    currency: row.currency,
    merchant: row.merchant,
    fallbackExpiresAt: expiresAt,
  });

  const updated: CheckoutAuthorizationRequest = {
    ...row,
    status: 'approved',
    decidedAt: now.toISOString(),
    decidedByUserId: viewer.id,
    denyReason: null,
    token,
  };

  await storePut(commerceNamespace(viewer.id), requestKey(row.id), updated as unknown as Record<string, unknown>);
  logger.info(`commerce: approved checkout ${row.id.slice(0, 8)} (${row.amountCents} ${row.currency} @ ${row.merchant}, token=${token.checkoutTokenId.slice(0, 12)}, last4=${token.last4})`);
  return updated;
}

export async function denyCheckoutRequest(
  viewer: CommerceViewer,
  requestId: string,
  opts: { now?: Date; denyReason?: string | null; machineTriggered?: boolean } = {},
): Promise<CheckoutAuthorizationRequest> {
  assertAdultViewer(viewer);
  if (opts.machineTriggered === true) {
    throw new CommercePolicyError(403, 'HUMAN_APPROVAL_REQUIRED', 'Checkout decisions require explicit human confirmation.');
  }
  const now = opts.now ?? new Date();
  const rawRow = await storeGet<Record<string, unknown>>(commerceNamespace(viewer.id), requestKey(requestId));
  const row = sanitizeStoredRequest(rawRow);
  if (!row || row.userId !== viewer.id) {
    throw new CommercePolicyError(404, 'REQUEST_NOT_FOUND', 'Checkout request not found.');
  }
  if (row.status !== 'pending_approval') {
    throw new CommercePolicyError(409, 'REQUEST_ALREADY_DECIDED', `Checkout request is already ${row.status}.`);
  }

  const rawReason = typeof opts.denyReason === 'string' ? opts.denyReason.replace(/\s+/g, ' ').trim().slice(0, CAPPED_COMMERCE_LIMITS.maxDenyReasonLength) : '';
  if (rawReason && containsSecretMaterial(rawReason)) {
    throw new CommercePolicyError(400, 'SECRET_DATA_FORBIDDEN', 'Deny reason cannot contain sensitive payment or credential data.');
  }

  const updated: CheckoutAuthorizationRequest = {
    ...row,
    status: 'denied',
    decidedAt: now.toISOString(),
    decidedByUserId: viewer.id,
    denyReason: rawReason || null,
    token: null,
  };

  await storePut(commerceNamespace(viewer.id), requestKey(row.id), updated as unknown as Record<string, unknown>);
  logger.info(`commerce: denied checkout ${row.id.slice(0, 8)} for user ${viewer.id.slice(0, 8)}`);
  return updated;
}
