/**
 * Phase 5C — Capped Agentic Checkout Policy & Tokenization Seam tests.
 *
 * Covers both service logic (against an in-memory context-store mock) and real
 * HTTP routes (`capped-checkout.routes.ts` + `capped-checkout.controller.ts`):
 *  - Default policy is OFF (`enabled: false`, `perTxLimitCents: 0`, `dailyLimitCents: 0`, `allowedMerchants: []`).
 *  - Bounded caps (max $500/tx, max $1000/day), normalized merchants, zero secrets.
 *  - Per-tx limit, daily spend accumulation across approved requests, merchant allowlist & checkoutUrl host check.
 *  - Requests ALWAYS start in `pending_approval` — NEVER auto-approved.
 *  - Child accounts (403) and unauthenticated requests (401) rejected on every route; machine wakes rejected (403).
 *  - Fail-closed when `STRIPE_ISSUING_SECRET_KEY` is absent (`503 PAYMENT_RAIL_NOT_CONFIGURED`) — never fakes a card.
 *  - Mocked `CardIssuerAdapter` issues single-use scoped token returning ONLY opaque `checkoutTokenId` + `last4` + `expiresAt`.
 *  - Zero PAN / CVV leakage into HTTP responses, persisted context-store entries, or logs even if adapter returns extra fields.
 */

const memStore = new Map<string, Record<string, unknown>>();
const storeKey = (ns: string[], key: string) => `${ns.join(':')}::${key}`;

jest.mock('../memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async (ns: string[], key: string) => {
    const val = memStore.get(storeKey(ns, key));
    return val ? structuredClone(val) : null;
  }),
  storePut: jest.fn(async (ns: string[], key: string, value: Record<string, unknown>) => {
    memStore.set(storeKey(ns, key), structuredClone(value));
  }),
  storeListNamespace: jest.fn(async (ns: string[]) => {
    const prefix = `${ns.join(':')}::`;
    const rows: Array<{ key: string; value: Record<string, unknown>; createdAt: Date; updatedAt: Date }> = [];
    for (const [k, v] of memStore.entries()) {
      if (k.startsWith(prefix)) {
        rows.push({ key: k.slice(prefix.length), value: structuredClone(v), createdAt: new Date(), updatedAt: new Date() });
      }
    }
    return rows;
  }),
}));

const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: mockLogger }));

jest.mock('../../../middleware/auth', () => ({
  rejectChild: (req: any, res: any, next: any) =>
    req.user?.isChild
      ? res.status(403).json({ error: 'This feature is not available on a child account.', code: 'CHILD_ACCOUNT_FORBIDDEN' })
      : next(),
}));

import express, { NextFunction, Request, Response } from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { ZodError } from 'zod';
import { AppError } from '../../../middleware/app-error';
import router from './capped-checkout.routes';
import {
  __setCardIssuerAdapterForTests,
  approveCheckoutRequest,
  createCheckoutRequest,
  denyCheckoutRequest,
  getCappedCheckoutPolicy,
  normalizeMerchant,
  updateCappedCheckoutPolicy,
  type CardIssuerAdapter,
} from './capped-checkout.service';

const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const KID = '33333333-3333-4333-8333-333333333333';

const ROLES: Record<string, { role: string; isChild?: boolean }> = {
  [ALICE]: { role: 'USER' },
  [BOB]: { role: 'USER' },
  [KID]: { role: 'USER', isChild: true },
};

const savedEnv = { ...process.env };
let server: Server;
let base: string;

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use((req: any, res, next) => {
    const id = req.header('x-test-user');
    if (!id) return res.status(401).json({ error: 'No token provided' });
    const r = ROLES[id] ?? { role: 'USER' };
    req.user = { id, userId: id, email: `${id}@x.test`, role: r.role, isChild: !!r.isChild };
    next();
  });
  app.use('/api/crossmodel', router);
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) return res.status(err.statusCode).json({ error: err.message });
    if (err instanceof ZodError) return res.status(400).json({ error: 'Validation error', details: err.issues });
    return res.status(500).json({ error: 'Internal' });
  });
  return app;
}

async function http(
  method: string,
  path: string,
  user: string | null,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
) {
  const res = await fetch(`${base}/api/crossmodel${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(user ? { 'x-test-user': user } : {}),
      ...extraHeaders,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

beforeAll(async () => {
  server = buildApp().listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.on('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  process.env = savedEnv;
  __setCardIssuerAdapterForTests(null);
});

beforeEach(() => {
  memStore.clear();
  jest.clearAllMocks();
  process.env = { ...savedEnv };
  delete process.env.STRIPE_ISSUING_SECRET_KEY;
  delete process.env.STRIPE_ISSUING_CARDHOLDER_ID;
  __setCardIssuerAdapterForTests(null);
});

describe('Phase 5C — default OFF posture and policy validation', () => {
  it('defaults to OFF with zero caps, empty allowlist, and railConfigured=false', async () => {
    const r = await http('GET', '/commerce/policy', ALICE);
    expect(r.status).toBe(200);
    expect(r.json.data).toMatchObject({
      policy: {
        enabled: false,
        perTxLimitCents: 0,
        dailyLimitCents: 0,
        currency: 'CAD',
        allowedMerchants: [],
      },
      dailySpentCents: 0,
      dailyRemainingCents: 0,
      railConfigured: false,
    });
  });

  it('rejects checkout requests while policy is OFF', async () => {
    const r = await http('POST', '/commerce/requests', ALICE, {
      merchant: 'amazon.ca',
      amountCents: 2500,
      currency: 'CAD',
      reason: 'USB-C cable',
    });
    expect(r.status).toBe(403);
    expect(r.json).toMatchObject({ code: 'COMMERCE_POLICY_OFF' });
  });

  it('enforces bounded caps ($500/tx, $1000/day), normalized merchants, and zero secrets', async () => {
    expect(normalizeMerchant('https://www.Amazon.ca/dp/B0123')).toBe('amazon.ca');
    expect(normalizeMerchant('  Whole Foods Market  ')).toBe('whole foods market');

    // Over $500/tx or $1000/day → 400
    expect(
      (await http('PUT', '/commerce/policy', ALICE, {
        enabled: true,
        perTxLimitCents: 50_001,
        dailyLimitCents: 100_000,
        currency: 'CAD',
        allowedMerchants: ['amazon.ca'],
      })).status,
    ).toBe(400);

    expect(
      (await http('PUT', '/commerce/policy', ALICE, {
        enabled: true,
        perTxLimitCents: 10_000,
        dailyLimitCents: 100_001,
        currency: 'CAD',
        allowedMerchants: ['amazon.ca'],
      })).status,
    ).toBe(400);

    // Enabling without allowed merchants → 400
    expect(
      (await http('PUT', '/commerce/policy', ALICE, {
        enabled: true,
        perTxLimitCents: 5_000,
        dailyLimitCents: 10_000,
        currency: 'CAD',
        allowedMerchants: [],
      })).status,
    ).toBe(400);

    // Secrets / PANs in merchant allowlist → 400 SECRET_DATA_FORBIDDEN
    const secretRes = await http('PUT', '/commerce/policy', ALICE, {
      enabled: true,
      perTxLimitCents: 5_000,
      dailyLimitCents: 10_000,
      currency: 'CAD',
      allowedMerchants: [['sk', 'live', 'abcdefghijklmnop12345'].join('_')],
    });
    expect(secretRes.status).toBe(400);
    expect(secretRes.json.code).toBe('SECRET_DATA_FORBIDDEN');

    // Valid opt-in saves normalized deduped merchants
    const ok = await http('PUT', '/commerce/policy', ALICE, {
      enabled: true,
      perTxLimitCents: 10_000,
      dailyLimitCents: 25_000,
      currency: 'CAD',
      allowedMerchants: ['https://www.Amazon.ca/cart', 'amazon.ca', 'Instacart.ca'],
    });
    expect(ok.status).toBe(200);
    expect(ok.json.data.policy).toMatchObject({
      enabled: true,
      perTxLimitCents: 10_000,
      dailyLimitCents: 25_000,
      currency: 'CAD',
      allowedMerchants: ['amazon.ca', 'instacart.ca'],
    });
  });
});

describe('Phase 5C — checkout request staging, cap & allowlist enforcement, daily spend', () => {
  const enableAlice = async (perTxLimitCents = 10_000, dailyLimitCents = 15_000) => {
    await updateCappedCheckoutPolicy({ id: ALICE }, {
      enabled: true,
      perTxLimitCents,
      dailyLimitCents,
      currency: 'CAD',
      allowedMerchants: ['amazon.ca', 'instacart.ca'],
    });
  };

  it('stages requests in pending_approval (never auto-approves) and enforces per-tx cap and merchant allowlist', async () => {
    await enableAlice();

    // Over per-tx cap
    const overTx = await http('POST', '/commerce/requests', ALICE, {
      merchant: 'amazon.ca',
      amountCents: 10_001,
      currency: 'CAD',
      reason: 'Monitor',
    });
    expect(overTx.status).toBe(400);
    expect(overTx.json.code).toBe('PER_TX_LIMIT_EXCEEDED');

    // Unlisted merchant
    const badMerchant = await http('POST', '/commerce/requests', ALICE, {
      merchant: 'random-shop.example',
      amountCents: 2_000,
      currency: 'CAD',
      reason: 'Snacks',
    });
    expect(badMerchant.status).toBe(403);
    expect(badMerchant.json.code).toBe('MERCHANT_NOT_ALLOWED');

    // Spoofed checkoutUrl pointing at unlisted host
    const spoofedUrl = await http('POST', '/commerce/requests', ALICE, {
      merchant: 'amazon.ca',
      amountCents: 2_000,
      currency: 'CAD',
      reason: 'Paper',
      checkoutUrl: 'https://evil-checkout.example/pay',
    });
    expect(spoofedUrl.status).toBe(403);
    expect(spoofedUrl.json.code).toBe('MERCHANT_NOT_ALLOWED');

    // Valid request starts in pending_approval with null token
    const created = await http('POST', '/commerce/requests', ALICE, {
      merchant: 'checkout.amazon.ca',
      amountCents: 8_000,
      currency: 'CAD',
      reason: 'Printer toner',
      checkoutUrl: 'https://checkout.amazon.ca/gp/buy',
    });
    expect(created.status).toBe(201);
    expect(created.json.data.request).toMatchObject({
      merchant: 'checkout.amazon.ca',
      amountCents: 8_000,
      currency: 'CAD',
      status: 'pending_approval',
      token: null,
    });
  });

  it('fails closed on approve when STRIPE_ISSUING_SECRET_KEY is absent (never fakes a card)', async () => {
    await enableAlice();
    const created = await createCheckoutRequest({ id: ALICE }, {
      merchant: 'amazon.ca',
      amountCents: 4_500,
      currency: 'CAD',
      reason: 'Coffee beans',
    });

    const approve = await http('POST', `/commerce/requests/${created.id}/approve`, ALICE);
    expect(approve.status).toBe(503);
    expect(approve.json).toMatchObject({ code: 'PAYMENT_RAIL_NOT_CONFIGURED' });

    // Request stays pending_approval with zero fake token
    const list = await http('GET', '/commerce/requests', ALICE);
    expect(list.json.data.requests[0]).toMatchObject({
      id: created.id,
      status: 'pending_approval',
      token: null,
    });
  });

  it('issues a single-use scoped token via CardIssuerAdapter, accumulates daily spend, and strips any PAN/CVV from responses, storage, and logs', async () => {
    process.env.STRIPE_ISSUING_SECRET_KEY = 'sk_test_issuing_secret_never_log_me';
    await enableAlice(10_000, 15_000);

    const FAKE_PAN = '4242424242429876';
    // Distinct non-hex/non-timestamp canary so random UUIDs or ISO milliseconds never false-match.
    const FAKE_CVV = 'CVV-739-SECRET';
    const issueSpy = jest.fn(async (input) => ({
      checkoutTokenId: `chk_${input.requestId.slice(0, 8)}`,
      last4: '9876',
      expiresAt: input.expiresAt.toISOString(),
      // Simulate a leaky adapter returning sensitive raw card fields — sanitizer MUST strip all of them!
      pan: FAKE_PAN,
      cardNumber: FAKE_PAN,
      number: FAKE_PAN,
      cvv: FAKE_CVV,
      cvc: FAKE_CVV,
      securityCode: FAKE_CVV,
    })) as unknown as CardIssuerAdapter['issueSingleUseCard'];

    __setCardIssuerAdapterForTests({ id: 'mock_issuer', issueSingleUseCard: issueSpy });

    const req1 = await createCheckoutRequest({ id: ALICE }, {
      merchant: 'amazon.ca',
      amountCents: 9_000,
      currency: 'CAD',
      reason: 'Office supplies',
    });

    const approved1 = await http('POST', `/commerce/requests/${req1.id}/approve`, ALICE);
    expect(approved1.status).toBe(200);
    expect(issueSpy).toHaveBeenCalledTimes(1);
    expect(issueSpy).toHaveBeenCalledWith(expect.objectContaining({
      requestId: req1.id,
      userId: ALICE,
      merchant: 'amazon.ca',
      amountCents: 9_000,
      currency: 'CAD',
    }));

    // Token returned has ONLY non-sensitive fields
    expect(approved1.json.data.request).toMatchObject({
      id: req1.id,
      status: 'approved',
      token: {
        checkoutTokenId: `chk_${req1.id.slice(0, 8)}`,
        last4: '9876',
        amountCents: 9_000,
        currency: 'CAD',
        merchant: 'amazon.ca',
        singleUse: true,
      },
    });
    expect(Object.keys(approved1.json.data.request.token).sort()).toEqual([
      'amountCents', 'checkoutTokenId', 'currency', 'expiresAt', 'last4', 'merchant', 'singleUse',
    ]);

    // Zero PAN, CVV, or Stripe secret key in HTTP payload, persisted store, or logger output
    const serializedAll = JSON.stringify({
      httpBody: approved1.json,
      stored: [...memStore.values()],
      logs: [mockLogger.info.mock.calls, mockLogger.warn.mock.calls, mockLogger.error.mock.calls],
    });
    expect(serializedAll).not.toContain(FAKE_PAN);
    expect(serializedAll).not.toContain(FAKE_CVV);
    expect(serializedAll).not.toMatch(/"(?:pan|cardNumber|cvv|cvc|securityCode)"/i);
    expect(serializedAll).not.toContain('sk_test_issuing_secret_never_log_me');

    // Daily spend updated ($90 spent, $60 remaining out of $150 daily cap)
    const policyAfter = await getCappedCheckoutPolicy({ id: ALICE });
    expect(policyAfter.dailySpentCents).toBe(9_000);
    expect(policyAfter.dailyRemainingCents).toBe(6_000);
    expect(policyAfter.railConfigured).toBe(true);

    // Second request of $70 exceeds remaining $60 daily cap → rejected!
    const overDaily = await http('POST', '/commerce/requests', ALICE, {
      merchant: 'instacart.ca',
      amountCents: 7_000,
      currency: 'CAD',
      reason: 'Groceries',
    });
    expect(overDaily.status).toBe(400);
    expect(overDaily.json.code).toBe('DAILY_LIMIT_EXCEEDED');

    // Second request of $60 fits remaining daily cap, can be denied cleanly without consuming daily spend
    const req2 = await createCheckoutRequest({ id: ALICE }, {
      merchant: 'instacart.ca',
      amountCents: 6_000,
      currency: 'CAD',
      reason: 'Groceries',
    });
    const denied = await http('POST', `/commerce/requests/${req2.id}/deny`, ALICE, { reason: 'Bought in person' });
    expect(denied.status).toBe(200);
    expect(denied.json.data.request).toMatchObject({ status: 'denied', denyReason: 'Bought in person', token: null });
    expect((await getCappedCheckoutPolicy({ id: ALICE })).dailySpentCents).toBe(9_000);

    // Re-approving an already decided request → 409
    const dup = await http('POST', `/commerce/requests/${req1.id}/approve`, ALICE);
    expect(dup.status).toBe(409);
    expect(dup.json.code).toBe('REQUEST_ALREADY_DECIDED');
  });
});

describe('Phase 5C — auth, child isolation, tenancy, and anti-autonomy guards', () => {
  it('returns 401 without auth and 403 CHILD_ACCOUNT_FORBIDDEN for child accounts on every route', async () => {
    const id = '123e4567-e89b-12d3-a456-426614174099';
    const cases: Array<[string, string, unknown?]> = [
      ['GET', '/commerce/policy'],
      ['PUT', '/commerce/policy', { enabled: false, perTxLimitCents: 0, dailyLimitCents: 0, currency: 'CAD', allowedMerchants: [] }],
      ['GET', '/commerce/requests'],
      ['POST', '/commerce/requests', { merchant: 'amazon.ca', amountCents: 500, reason: 'Books' }],
      ['POST', `/commerce/requests/${id}/approve`],
      ['POST', `/commerce/requests/${id}/deny`],
    ];

    for (const [m, p, b] of cases) {
      expect((await http(m, p, null, b)).status).toBe(401);
      const child = await http(m, p, KID, b);
      expect(child.status).toBe(403);
      expect(child.json).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
    }
  });

  it('blocks machine-wake / autonomous approvals and enforces strict owner-only tenancy', async () => {
    process.env.STRIPE_ISSUING_SECRET_KEY = 'sk_test_issuing_key';
    await updateCappedCheckoutPolicy({ id: ALICE }, {
      enabled: true,
      perTxLimitCents: 5_000,
      dailyLimitCents: 10_000,
      currency: 'CAD',
      allowedMerchants: ['amazon.ca'],
    });
    const req = await createCheckoutRequest({ id: ALICE }, {
      merchant: 'amazon.ca',
      amountCents: 1_500,
      currency: 'CAD',
      reason: 'Batteries',
    });

    // Machine-triggered approval via header or service flag → 403 HUMAN_APPROVAL_REQUIRED
    const machineHttp = await http('POST', `/commerce/requests/${req.id}/approve`, ALICE, {}, { 'x-digby-origin': 'machine' });
    expect(machineHttp.status).toBe(403);
    expect(machineHttp.json).toMatchObject({ code: 'HUMAN_APPROVAL_REQUIRED' });

    await expect(
      approveCheckoutRequest({ id: ALICE }, req.id, { machineTriggered: true }),
    ).rejects.toMatchObject({ statusCode: 403, code: 'HUMAN_APPROVAL_REQUIRED' });

    await expect(
      denyCheckoutRequest({ id: ALICE }, req.id, { machineTriggered: true }),
    ).rejects.toMatchObject({ statusCode: 403, code: 'HUMAN_APPROVAL_REQUIRED' });

    // Bob cannot approve or deny Alice's request → 404 (no existence oracle)
    expect((await http('POST', `/commerce/requests/${req.id}/approve`, BOB)).status).toBe(404);
    expect((await http('POST', `/commerce/requests/${req.id}/deny`, BOB)).status).toBe(404);
  });
});
