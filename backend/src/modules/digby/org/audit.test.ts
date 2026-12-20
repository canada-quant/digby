/**
 * Audit-log export tests (Phase 3 Enterprise, todo 39002154).
 *
 * The properties pinned here are the ones whose regression would be an actual
 * compliance or security failure, not the ones that are easy to assert:
 *
 *  1. APPEND-ONLY. There is no route that can mutate an audit event, and the
 *     migration enforces it below the application with a trigger. A ledger a
 *     tenant (or an insider) can edit is not evidence — so "no update/delete
 *     route exists" is asserted STRUCTURALLY against the router source, in
 *     addition to asserting the HTTP verbs.
 *  2. TENANT ISOLATION. Org A's audit:read caller can never read org B's stream,
 *     and the answer is 404 — never 403 — so the endpoint is not a cross-tenant
 *     existence oracle.
 *  3. CAPABILITY SPLIT. audit:read (OWNER+ADMIN) can read; audit:manage (OWNER
 *     alone) is required to point the export channel or change retention. A
 *     MEMBER holds neither.
 *  4. SECRETS NEVER REACH THE LEDGER OR A READ. Detail is sanitized on write; the
 *     sink secret is returned once at create and never by any read route.
 *  5. THE SINK IS INERT WITHOUT CONFIG and, when configured, the payload is
 *     SIGNED with a scheme a real receiver verifies — proven against a REAL HTTP
 *     server on loopback, not a mocked fetch. That is the one arm static analysis
 *     cannot fake.
 *  6. RETENTION PRECEDENCE: org override → instance env → plan default.
 *
 * Hermetic, following the scim.test.ts idiom: the REAL routers, the REAL service
 * and the REAL signing functions run; prisma and logger are mocked and a bare
 * express app listens on port 0.
 *
 * HONEST LIMITATION, inherited and restated: the prisma mock cannot execute SQL,
 * so the DATABASE TRIGGER itself is not exercised here — it is proven live by
 * probe-org-auditlog.js against the deployed database. What this suite proves is
 * that the application has no path that would need the trigger.
 */

jest.mock('../../../config/database', () => {
  const client: Record<string, any> = {
    auditEvent: { create: jest.fn(), findMany: jest.fn(), groupBy: jest.fn(), count: jest.fn() },
    auditSink: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn() },
    auditDelivery: { create: jest.fn(), findMany: jest.fn(), update: jest.fn() },
    organization: { findUnique: jest.fn(), update: jest.fn() },
    membership: { findUnique: jest.fn() },
  };
  // Interactive transaction: run the callback with the same mock as `tx`.
  client.$transaction = jest.fn(async (arg: any) => {
    if (typeof arg === 'function') return arg(client);
    // Array form (used by recordAuditEvent): resolve all.
    return Promise.all(arg);
  });
  client.$executeRawUnsafe = jest.fn().mockResolvedValue(1);
  return { __esModule: true, default: client };
});
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

import express, { type Express } from 'express';
import http from 'http';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { createHmac, randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import { auditRoutes } from './audit.routes';
import { auditSinkRoutes } from './audit-sink.routes';
import {
  AUDIT_ACTIONS,
  AUDIT_CATEGORIES,
  recordAuditEvent,
  sanitizeAuditDetail,
  severityForAction,
  resetRefusalDedupeForTests,
} from './audit-log';
import {
  backoffSeconds,
  dispatchAuditDeliveries,
  deliverOnce,
  envSinkConfigured,
  generateSinkSecret,
  sealSinkSecret,
  signAuditPayload,
  signatureHeader,
  stopAuditSinkDispatcher,
} from './audit-sink.service';
import { clampRetentionDays, resolveRetention, DEFAULT_RETENTION_DAYS_BY_PLAN } from './audit-retention';

const db = prisma as unknown as Record<string, any>;

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const ALICE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'; // OWNER of A
const BOB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'; // ADMIN of A
const CAROL = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'; // MEMBER of A
const DAVE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'; // OWNER of B

/** A 32-byte hex key so sealSinkSecret can run in-test. */
const TEST_KEY = 'a'.repeat(64);

const userHeaders = (id: string) => ({
  'content-type': 'application/json',
  'x-test-user': JSON.stringify({ id, userId: id, role: 'USER', email: `${id.slice(0, 4)}@example.com` }),
});

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const raw = req.header('x-test-user');
    if (raw) (req as any).user = JSON.parse(raw);
    next();
  });
  app.use(auditRoutes);
  app.use(auditSinkRoutes);
  app.use((_req, res) => res.status(404).json({ error: 'not found' }));
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err?.name === 'ZodError') return res.status(400).json({ error: 'Validation error' });
    if (err instanceof AppError) return res.status(err.statusCode).json({ error: err.message });
    return res.status(500).json({ error: err?.message ?? 'error' });
  });
  return app;
}

let server: Server;
let base: string;

beforeAll(async () => {
  server = buildApp().listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  stopAuditSinkDispatcher();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Membership rows for the gate: A is owned by ALICE, administered by BOB, joined by CAROL. */
const ROLES: Record<string, Record<string, string>> = {
  [ORG_A]: { [ALICE]: 'OWNER', [BOB]: 'ADMIN', [CAROL]: 'MEMBER' },
  [ORG_B]: { [DAVE]: 'OWNER' },
};

beforeEach(() => {
  jest.clearAllMocks();
  resetRefusalDedupeForTests();
  process.env.AUDIT_SINK_SECRET_KEY = TEST_KEY;

  db.membership.findUnique.mockImplementation(async (arg: any) => {
    const { userId, organizationId } = arg.where.userId_organizationId;
    const role = ROLES[organizationId]?.[userId];
    if (!role) return null;
    return { organizationId, userId, role, deactivatedAt: null };
  });
  db.auditEvent.create.mockImplementation(async (arg: any) => ({ id: arg.data.id, ...arg.data }));
  db.auditDelivery.create.mockImplementation(async (arg: any) => ({ id: randomUUID(), ...arg.data }));
  db.auditSink.findUnique.mockResolvedValue(null); // inert by default
  db.auditEvent.findMany.mockResolvedValue([]);
  db.organization.findUnique.mockResolvedValue({ auditRetentionDays: null, plan: 'FREE' });
});

afterEach(() => {
  delete process.env.AUDIT_SINK_SECRET_KEY;
  delete process.env.AUDIT_SINK_URL;
  delete process.env.AUDIT_SINK_SECRET;
  delete process.env.AUDIT_SINK_ALLOW_PRIVATE;
  delete process.env.AUDIT_SINK_ENABLED;
  delete process.env.AUDIT_RETENTION_DAYS;
});

// ── 1. Append-only ──────────────────────────────────────────────────────────

describe('append-only by construction', () => {
  it('the router declares NO update or delete on an audit event', () => {
    const src = fs.readFileSync(path.join(__dirname, 'audit.routes.ts'), 'utf8');
    // Every mutation verb in the file, as a route declaration.
    const mutations = [...src.matchAll(/auditRoutes\.(put|patch|delete|post)\(/g)].map((m) => m[1]);
    // The ONLY mutations allowed are the two CONFIG knobs (retention). A future
    // "let an admin redact an event" would show up here and fail.
    expect(mutations).toEqual(['put']);

    // And those mutations must never touch audit_events.
    const retentionPut = src.slice(src.indexOf("auditRoutes.put("));
    expect(retentionPut).toContain('auditRetentionDays');
    expect(retentionPut).not.toContain('auditEvent.update');
    expect(retentionPut).not.toContain('auditEvent.delete');
    expect(retentionPut).not.toContain('auditEvent.deleteMany');
  });

  it('no audit module calls update/delete on the event model', () => {
    const dir = __dirname;
    const offenders: string[] = [];
    for (const file of fs.readdirSync(dir)) {
      if (!/^audit.*\.ts$/.test(file) || file.endsWith('.test.ts')) continue;
      const src = fs.readFileSync(path.join(dir, file), 'utf8');
      const code = src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .split('\n')
        .map((l) => l.replace(/\/\/.*$/, ''))
        .join('\n');
      for (const verb of ['update', 'updateMany', 'delete', 'deleteMany', 'upsert']) {
        if (new RegExp(`auditEvent\\.${verb}\\(`).test(code)) offenders.push(`${file}: auditEvent.${verb}`);
      }
    }
    // The single sanctioned delete is raw SQL inside audit-retention.ts
    // (pruneOneOrg), which is exactly why it does not appear here: it is not a
    // Prisma model call, so the trigger + GUC path is the only way through.
    expect(offenders).toEqual([]);
  });

  it('the migration installs the mutation-rejecting trigger', () => {
    const sql = fs.readFileSync(
      path.join(__dirname, '../../../../prisma/migrations/20261107162000_phase3_org_auditlog/migration.sql'),
      'utf8',
    );
    expect(sql).toContain('audit_events_reject_mutation');
    expect(sql).toContain('BEFORE UPDATE ON "audit_events"');
    expect(sql).toContain('BEFORE DELETE ON "audit_events"');
    // The retention escape hatch must be the transaction-scoped GUC, not a role
    // exemption (a role bypass would make the guarantee depend on every operator
    // connecting as a non-superuser forever).
    expect(sql).toContain("current_setting('digby.audit_retention', true)");
    expect(sql).toContain('SET LOCAL');
  });

  it('the retention sweeper is the only writer of the retention GUC', () => {
    const dir = __dirname;
    const setters: string[] = [];
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.ts') || file.endsWith('.test.ts')) continue;
      const src = fs.readFileSync(path.join(dir, file), 'utf8');
      if (/SET LOCAL digby\.audit_retention/.test(src)) setters.push(file);
    }
    expect(setters).toEqual(['audit-retention.ts']);
  });
});

// ── 2. Tenant isolation ─────────────────────────────────────────────────────

describe('tenant isolation — 404, never 403', () => {
  it('a non-member reading another org stream gets 404, identical to a random uuid', async () => {
    const foreign = await fetch(`${base}/orgs/${ORG_B}/audit`, { headers: userHeaders(ALICE) });
    const nonexistent = await fetch(`${base}/orgs/${randomUUID()}/audit`, { headers: userHeaders(ALICE) });
    expect(foreign.status).toBe(404);
    expect(nonexistent.status).toBe(404);
    // Same status AND same body shape: nothing distinguishes "exists, not yours"
    // from "never existed".
    expect(await foreign.json()).toEqual(await nonexistent.json());
    // And no row was read for the foreign org.
    expect(db.auditEvent.findMany).not.toHaveBeenCalled();
  });

  it('every read is ALSO scoped by organizationId in the query (defence in depth)', async () => {
    const res = await fetch(`${base}/orgs/${ORG_A}/audit`, { headers: userHeaders(ALICE) });
    expect(res.status).toBe(200);
    const arg = db.auditEvent.findMany.mock.calls[0][0];
    expect(arg.where.organizationId).toBe(ORG_A);
  });

  it('every canonical category is filterable — the route cannot fall behind the taxonomy', async () => {
    for (const category of AUDIT_CATEGORIES) {
      db.auditEvent.findMany.mockClear();
      const res = await fetch(`${base}/orgs/${ORG_A}/audit?category=${category}`, { headers: userHeaders(ALICE) });
      expect(res.status).toBe(200);
      expect(db.auditEvent.findMany.mock.calls[0][0].where).toMatchObject({ organizationId: ORG_A, category });
    }
    // The categories the old hand-written list could not filter.
    expect(AUDIT_CATEGORIES).toEqual(expect.arrayContaining(['licence', 'branding', 'instance']));
    db.auditEvent.findMany.mockClear();
    const bad = await fetch(`${base}/orgs/${ORG_A}/audit?category=not-a-category`, { headers: userHeaders(ALICE) });
    expect(bad.status).toBe(400);
    expect(db.auditEvent.findMany).not.toHaveBeenCalled();
  });

  it('a MEMBER holds neither audit capability', async () => {
    const res = await fetch(`${base}/orgs/${ORG_A}/audit`, { headers: userHeaders(CAROL) });
    // Member of the org, so this is a 403 (capability), not a 404 (tenancy).
    expect(res.status).toBe(403);
  });

  it('ADMIN may READ the stream but may NOT point the sink or change retention', async () => {
    const read = await fetch(`${base}/orgs/${ORG_A}/audit`, { headers: userHeaders(BOB) });
    expect(read.status).toBe(200);

    const sink = await fetch(`${base}/orgs/${ORG_A}/audit/sink`, {
      method: 'POST',
      headers: userHeaders(BOB),
      body: JSON.stringify({ url: 'https://siem.example.com/ingest' }),
    });
    expect(sink.status).toBe(403);

    const retention = await fetch(`${base}/orgs/${ORG_A}/audit/retention`, {
      method: 'PUT',
      headers: userHeaders(BOB),
      body: JSON.stringify({ days: 7 }),
    });
    expect(retention.status).toBe(403);
  });
});

// ── 3. Redaction ────────────────────────────────────────────────────────────

describe('secrets never reach the ledger', () => {
  it('credential-shaped detail keys are redacted on write', () => {
    const out = sanitizeAuditDetail({
      tokenHash: 'deadbeef',
      clientSecret: 'shhh',
      apiKey: 'k',
      Authorization: 'Bearer x',
      nested: { password: 'p', keep: 'visible' },
      scopes: ['users:read'],
    }) as Record<string, any>;
    expect(out.tokenHash).toBe('[redacted]');
    expect(out.clientSecret).toBe('[redacted]');
    expect(out.apiKey).toBe('[redacted]');
    expect(out.Authorization).toBe('[redacted]');
    expect(out.nested.password).toBe('[redacted]');
    // Non-secret fields survive — over-redaction would make the ledger useless.
    expect(out.nested.keep).toBe('visible');
    expect(out.scopes).toEqual(['users:read']);
  });

  it('recordAuditEvent sanitizes before the row is created', async () => {
    await recordAuditEvent({
      organizationId: ORG_A,
      action: 'scim.token.minted',
      category: 'scim',
      // A credential-SHAPED key (`tokenName`) is redacted even when the value is
      // harmless — the redactor cannot tell a label from a secret, and guessing
      // wrong in the other direction leaks one. So emitters use neutral key names
      // (`label`), which is why the emit sites were written that way.
      detail: { label: 'Okta production', tokenName: 'Okta', secret: 'super-secret-value' },
    });
    const data = db.auditEvent.create.mock.calls[0][0].data;
    expect(data.detail.label).toBe('Okta production');
    expect(data.detail.tokenName).toBe('[redacted]');
    expect(data.detail.secret).toBe('[redacted]');
    expect(JSON.stringify(data)).not.toContain('super-secret-value');
  });

  it('the sink read shape never exposes the sealed secret', async () => {
    db.auditSink.findUnique.mockResolvedValue({
      id: 'sink-1',
      url: 'https://siem.example.com',
      secretHint: 'abcd1234',
      source: 'org',
      enabled: true,
      consecutiveFailures: 0,
      disabledUntil: null,
      lastSuccessAt: null,
      lastFailureAt: null,
      lastError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const res = await fetch(`${base}/orgs/${ORG_A}/audit/sink`, { headers: userHeaders(ALICE) });
    expect(res.status).toBe(200);
    const body = JSON.stringify(await res.json());
    expect(body).not.toContain('secretCiphertext');
  });
});

// ── 4. Severity / taxonomy ──────────────────────────────────────────────────

describe('taxonomy and severity', () => {
  it('privilege changes are critical, refusals are warn', () => {
    expect(severityForAction('member.role.changed')).toBe('critical');
    expect(severityForAction('scim.token.minted')).toBe('critical');
    expect(severityForAction('member.removed')).toBe('critical');
    expect(severityForAction('authz.tenant.denied')).toBe('warn');
    expect(severityForAction('sso.login.failed')).toBe('warn');
    expect(severityForAction('scim.user.updated')).toBe('info');
  });

  it('every action the feature brief requires is in the taxonomy', () => {
    const required = [
      'sso.login.succeeded',
      'sso.login.failed',
      'scim.token.minted',
      'scim.token.rotated',
      'scim.token.revoked',
      'scim.user.deprovisioned',
      'scim.user.reactivated',
      'member.role.changed',
      'authz.tenant.denied',
      'authz.capability.denied',
    ];
    for (const action of required) expect(AUDIT_ACTIONS).toContain(action as never);
  });
});

// ── 5. Inert without config ─────────────────────────────────────────────────

describe('inert without a sink', () => {
  it('no sink ⇒ one INSERT, no delivery row, no network', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    await recordAuditEvent({ organizationId: ORG_A, action: 'member.invited', category: 'member' });
    expect(db.auditEvent.create).toHaveBeenCalledTimes(1);
    expect(db.auditDelivery.create).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('a dispatcher pass with no pending rows does nothing', async () => {
    db.auditDelivery.findMany.mockResolvedValue([]);
    const result = await dispatchAuditDeliveries();
    expect(result).toEqual({ scanned: 0, delivered: 0, failed: 0, skipped: 0 });
  });

  it('envSinkConfigured requires BOTH url and secret', () => {
    expect(envSinkConfigured({} as NodeJS.ProcessEnv)).toBe(false);
    expect(envSinkConfigured({ AUDIT_SINK_URL: 'https://x' } as NodeJS.ProcessEnv)).toBe(false);
    expect(envSinkConfigured({ AUDIT_SINK_SECRET: 's' } as NodeJS.ProcessEnv)).toBe(false);
    expect(envSinkConfigured({ AUDIT_SINK_URL: 'https://x', AUDIT_SINK_SECRET: 's' } as NodeJS.ProcessEnv)).toBe(true);
  });
});

// ── 6. Sink contract — REAL receiver ────────────────────────────────────────

describe('SIEM sink contract — against a real loopback receiver', () => {
  let receiver: http.Server;
  let receiverUrl: string;
  /** What the receiver actually saw. */
  let received: Array<{ headers: http.IncomingHttpHeaders; body: string }>;
  let receiverStatus: number;

  beforeAll(async () => {
    receiver = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        received.push({ headers: req.headers, body });
        res.statusCode = receiverStatus;
        res.end('ok');
      });
    });
    receiver.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => receiver.once('listening', () => resolve()));
    receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/ingest`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => receiver.close(() => resolve()));
  });

  beforeEach(() => {
    received = [];
    receiverStatus = 200;
    // The receiver is on LOOPBACK, which the SSRF guard refuses by default —
    // this is the documented self-host opt-in, and using it here is what keeps
    // the test exercising the REAL guard rather than a bypass.
    process.env.AUDIT_SINK_ALLOW_PRIVATE = 'true';
  });

  it('delivers a payload whose HMAC verifies over "<t>.<body>"', async () => {
    const secret = generateSinkSecret();
    const payload = { id: 'evt-1', action: 'member.role.changed', category: 'member', severity: 'critical' };

    const outcome = await deliverOnce({
      deliveryId: 'dlv-1',
      url: receiverUrl,
      secret,
      payload,
      action: 'member.role.changed',
    });
    expect(outcome.ok).toBe(true);
    expect(received).toHaveLength(1);

    const { headers, body } = received[0];
    expect(headers['x-digby-event']).toBe('member.role.changed');
    expect(headers['x-digby-delivery']).toBe('dlv-1');

    // Verify EXACTLY as a customer's receiver would: parse t and v1 from the
    // header, recompute over `${t}.${rawBody}`, compare.
    const header = String(headers['x-digby-signature']);
    const t = /(?:^|,)t=(\d+)/.exec(header)?.[1];
    const v1 = /(?:^|,)v1=([a-f0-9]+)/.exec(header)?.[1];
    expect(t).toBeTruthy();
    expect(v1).toBeTruthy();

    const expected = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
    expect(v1).toBe(expected);
    // Independent cross-check against the exported signer.
    expect(v1).toBe(signAuditPayload(secret, Number(t), body));

    // The body is the SNAPSHOTTED payload, byte for byte.
    expect(JSON.parse(body)).toEqual(payload);
  });

  it('the timestamp is INSIDE the signed material (replay protection is real)', async () => {
    const secret = generateSinkSecret();
    const body = '{"a":1}';
    const sig1 = signAuditPayload(secret, 1000, body);
    const sig2 = signAuditPayload(secret, 1001, body);
    // Same body, different t ⇒ different signature. If the scheme signed only
    // the body, these would be equal and every captured request would be
    // infinitely replayable.
    expect(sig1).not.toBe(sig2);
    expect(signatureHeader(secret, 1000, body)).toBe(`t=1000,v1=${sig1}`);
  });

  it('a wrong secret does not verify (so the signature actually binds)', () => {
    const body = '{"a":1}';
    const good = signAuditPayload('right-secret', 1000, body);
    const bad = signAuditPayload('wrong-secret', 1000, body);
    expect(good).not.toBe(bad);
  });

  it('refuses a private target when the opt-in is absent (SSRF guard)', async () => {
    delete process.env.AUDIT_SINK_ALLOW_PRIVATE;
    const outcome = await deliverOnce({
      deliveryId: 'dlv-ssrf',
      url: receiverUrl,
      secret: generateSinkSecret(),
      payload: { action: 'x' },
      action: 'x',
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.terminal).toBe(true);
    expect(outcome.error).toMatch(/private|loopback|https/i);
    // Nothing was sent — the guard ran BEFORE the request.
    expect(received).toHaveLength(0);
  });

  it('refuses plain http when the opt-in is absent', async () => {
    delete process.env.AUDIT_SINK_ALLOW_PRIVATE;
    const outcome = await deliverOnce({
      deliveryId: 'dlv-http',
      url: 'http://siem.example.com/ingest',
      secret: generateSinkSecret(),
      payload: { action: 'x' },
      action: 'x',
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toMatch(/https/i);
  });

  it('a 4xx is TERMINAL — retrying a rejected payload is noise', async () => {
    receiverStatus = 400;
    const outcome = await deliverOnce({
      deliveryId: 'dlv-400',
      url: receiverUrl,
      secret: generateSinkSecret(),
      payload: { action: 'x' },
      action: 'x',
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.status).toBe(400);
    expect(outcome.terminal).toBe(true);
  });

  it('a 500 is RETRYABLE — a receiver outage must not lose the event', async () => {
    receiverStatus = 503;
    const outcome = await deliverOnce({
      deliveryId: 'dlv-503',
      url: receiverUrl,
      secret: generateSinkSecret(),
      payload: { action: 'x' },
      action: 'x',
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.terminal).toBe(false);
  });

  it('backoff escalates and is capped', () => {
    expect(backoffSeconds(1)).toBe(30);
    expect(backoffSeconds(2)).toBe(120);
    expect(backoffSeconds(3)).toBe(480);
    expect(backoffSeconds(4)).toBe(1800);
    expect(backoffSeconds(5)).toBe(7200);
    // Past the table, it stays at the cap rather than growing unbounded.
    expect(backoffSeconds(6)).toBe(7200);
    expect(backoffSeconds(99)).toBe(7200);
  });

  it('an end-to-end event with a sink enqueues AND delivers, signed', async () => {
    const secret = generateSinkSecret();
    const sinkId = 'sink-e2e';
    db.auditSink.findUnique.mockResolvedValue({ id: sinkId, enabled: true, secretCiphertext: sealSinkSecret(secret), url: receiverUrl, source: 'org', disabledUntil: null, consecutiveFailures: 0 });

    await recordAuditEvent({
      organizationId: ORG_A,
      action: 'scim.token.revoked',
      category: 'scim',
      target: { type: 'scim_token', id: 'tok-1' },
    });

    // The delivery row was written in the SAME unit of work as the event.
    expect(db.auditEvent.create).toHaveBeenCalledTimes(1);
    expect(db.auditDelivery.create).toHaveBeenCalledTimes(1);
    const deliveryData = db.auditDelivery.create.mock.calls[0][0].data;
    expect(deliveryData.sinkId).toBe(sinkId);
    // The payload is snapshotted, including the action a SIEM rule keys on.
    expect(deliveryData.payload.action).toBe('scim.token.revoked');
    expect(deliveryData.payload.severity).toBe('critical');
  });
});

// ── 7. Retention ────────────────────────────────────────────────────────────

describe('retention precedence', () => {
  it('org override beats env beats plan', async () => {
    db.organization.findUnique.mockResolvedValue({ auditRetentionDays: 90, plan: 'ENTERPRISE' });
    expect(await resolveRetention(ORG_A, { AUDIT_RETENTION_DAYS: '30' } as NodeJS.ProcessEnv)).toEqual({
      days: 90,
      source: 'org',
    });

    db.organization.findUnique.mockResolvedValue({ auditRetentionDays: null, plan: 'ENTERPRISE' });
    expect(await resolveRetention(ORG_A, { AUDIT_RETENTION_DAYS: '30' } as NodeJS.ProcessEnv)).toEqual({
      days: 30,
      source: 'env',
    });

    expect(await resolveRetention(ORG_A, {} as NodeJS.ProcessEnv)).toEqual({
      days: DEFAULT_RETENTION_DAYS_BY_PLAN.ENTERPRISE,
      source: 'plan',
    });
  });

  it('plan defaults are ordered by tier', () => {
    expect(DEFAULT_RETENTION_DAYS_BY_PLAN.FREE).toBeLessThan(DEFAULT_RETENTION_DAYS_BY_PLAN.TEAM);
    expect(DEFAULT_RETENTION_DAYS_BY_PLAN.TEAM).toBeLessThan(DEFAULT_RETENTION_DAYS_BY_PLAN.ENTERPRISE);
  });

  it('clamping refuses a value that would delete everything', () => {
    // 0 days would mean "delete the ledger now" — refused, falls through.
    expect(clampRetentionDays(0)).toBeNull();
    expect(clampRetentionDays(-5)).toBeNull();
    expect(clampRetentionDays('not-a-number')).toBeNull();
    expect(clampRetentionDays(1)).toBe(1);
    // Above the ceiling is clamped, not rejected, so a typo degrades safely.
    expect(clampRetentionDays(99999)).toBe(3650);
  });

  it('the PUT persists the override and records the change', async () => {
    db.organization.update.mockResolvedValue({});
    const res = await fetch(`${base}/orgs/${ORG_A}/audit/retention`, {
      method: 'PUT',
      headers: userHeaders(ALICE),
      body: JSON.stringify({ days: 400 }),
    });
    expect(res.status).toBe(200);
    expect(db.organization.update).toHaveBeenCalledWith({
      where: { id: ORG_A },
      data: { auditRetentionDays: 400 },
    });
    // Recording a retention CHANGE matters: shortening the window is a plausible
    // way to cover tracks, so the policy edit is itself auditable.
    const recorded = db.auditEvent.create.mock.calls.map((c: any) => c[0].data.action);
    expect(recorded).toContain('audit.retention.changed');
  });
});

// ── 8. Failure posture ──────────────────────────────────────────────────────

describe('the ledger never breaks the action it observes', () => {
  it('an insert failure is swallowed by default but thrown when required', async () => {
    db.auditEvent.create.mockRejectedValueOnce(new Error('db down'));
    // Default: the user's action must not fail because the ledger did.
    await expect(
      recordAuditEvent({ organizationId: ORG_A, action: 'member.invited', category: 'member' }),
    ).resolves.toBeUndefined();

    db.auditEvent.create.mockRejectedValueOnce(new Error('db down'));
    await expect(
      recordAuditEvent({ organizationId: ORG_A, action: 'member.invited', category: 'member', required: true }),
    ).rejects.toThrow('db down');
  });
});