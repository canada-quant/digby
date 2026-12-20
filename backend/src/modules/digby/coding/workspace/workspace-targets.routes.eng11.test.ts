/**
 * ENG-11 — workspace targets over real HTTP (app.listen(0) + fetch): the real
 * router, zod validation, controller and service run against an in-memory
 * prisma. Pins: admin-only CRUD (403 before anything runs, child 403); every
 * credential is encrypted at rest (AES-256-GCM via credentials.service), never
 * returned (secret FLAGS only), kept when omitted, cleared with null; the ssh
 * host-key pin (scan → pending fingerprints → confirm the exact fingerprint;
 * a host change drops it); the session pick is owner-only; the admin defaults.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'eng11-test-jwt-secret-not-a-real-one';

type Row = Record<string, any>;
const db: { targets: Map<string, Row>; sessions: Map<string, Row>; projects: Map<string, Row>; settings: Map<string, Row> } = {
  targets: new Map(), sessions: new Map(), projects: new Map(), settings: new Map(),
};
let seq = 0;
const pick = (row: Row | undefined, select?: Record<string, any>) => {
  if (!row) return null;
  if (!select) return { ...row };
  const out: Row = {};
  for (const [k, v] of Object.entries(select)) {
    if (v === true) out[k] = row[k];
    else if (k === 'project' && v?.select) out.project = pick(db.projects.get(row.projectId), v.select);
  }
  return out;
};
jest.mock('../../../../config/database', () => ({
  __esModule: true,
  default: {
    workspaceTarget: {
      findMany: jest.fn(async (q: any = {}) => [...db.targets.values()].filter((r) => (q.where?.enabled === undefined ? true : r.enabled === q.where.enabled)).sort((a, b) => a.name.localeCompare(b.name))),
      findUnique: jest.fn(async (q: any) => pick(db.targets.get(q.where.id), q.select)),
      create: jest.fn(async (q: any) => {
        if ([...db.targets.values()].some((r) => r.name === q.data.name)) throw Object.assign(new Error('unique'), { code: 'P2002' });
        const row = { id: `t-${++seq}`, enabled: true, createdAt: new Date(), updatedAt: new Date(), knownHosts: null, pendingHostKey: null, hostKeyFingerprint: null, ...q.data };
        db.targets.set(row.id, row);
        return { ...row };
      }),
      update: jest.fn(async (q: any) => { const row = { ...db.targets.get(q.where.id)!, ...q.data, updatedAt: new Date() }; db.targets.set(row.id, row); return { ...row }; }),
      delete: jest.fn(async (q: any) => { db.targets.delete(q.where.id); }),
    },
    chatCodingState: {
      findUnique: jest.fn(async (q: any) => pick(db.sessions.get(q.where.id), q.select)),
      update: jest.fn(async (q: any) => { Object.assign(db.sessions.get(q.where.id)!, q.data); }),
      groupBy: jest.fn(async () => []),
    },
    crossModelProject: {
      findUnique: jest.fn(async (q: any) => pick(db.projects.get(q.where.id), q.select)),
      update: jest.fn(async (q: any) => { Object.assign(db.projects.get(q.where.id)!, q.data); }),
      groupBy: jest.fn(async () => []),
    },
    projectMember: { findUnique: jest.fn(async () => null) },
    agentRun: { count: jest.fn(async () => 1) },
    systemSetting: {
      findUnique: jest.fn(async (q: any) => db.settings.get(q.where.key) ?? null),
      upsert: jest.fn(async (q: any) => { const row = { key: q.where.key, value: q.update.value ?? q.create.value }; db.settings.set(row.key, row); return row; }),
    },
  },
}));
jest.mock('../../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../../middleware/auth', () => ({
  rejectChild: (req: any, res: any, next: any) =>
    req.user?.isChild ? res.status(403).json({ error: 'This feature is not available on a child account.', code: 'CHILD_ACCOUNT_FORBIDDEN' }) : next(),
}));
jest.mock('./ssh', () => ({ ...jest.requireActual('./ssh'), scanHostKeys: jest.fn() }));

import express, { NextFunction, Request, Response } from 'express';
import { generateKeyPairSync } from 'crypto';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { ZodError } from 'zod';
import router from './workspace-targets.routes';
import { decryptValue } from '../credentials.service';
import { scanHostKeys, sshFingerprint } from './ssh';
import { __resetWorkspaceSettingsCacheForTest } from './policy';

const ADMIN = 'aaaaaaaa-0000-4000-8000-000000000001';
const OWNER = 'bbbbbbbb-0000-4000-8000-000000000002';
const OTHER = 'cccccccc-0000-4000-8000-000000000003';
// A throwaway key generated per run (never a committed key). KEY_MARK = a slice of its body that must never leave the server.
const KEY = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const KEY_MARK = KEY.split('\n')[1].slice(4, 40);
/** A fresh ssh-ed25519 public key blob (base64), generated per run — the shape ssh-keyscan reports. */
function sshEd25519PublicBlob(): string {
  const raw = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  const str = (b: Buffer) => { const n = Buffer.alloc(4); n.writeUInt32BE(b.length); return Buffer.concat([n, b]); };
  return Buffer.concat([str(Buffer.from('ssh-ed25519')), str(raw)]).toString('base64');
}
const HOSTKEY = sshEd25519PublicBlob();


let server: Server;
let base: string;
beforeAll(async () => {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use((req: any, _res, next) => {
    const id = req.header('x-test-user');
    if (id) req.user = { id, userId: id, role: id === ADMIN ? 'ADMIN' : 'USER', isChild: req.header('x-test-child') === '1' };
    next();
  });
  app.use('/api/crossmodel', router);
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ZodError) return res.status(400).json({ error: 'Validation error' });
    return res.status(500).json({ error: 'Internal' });
  });
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/crossmodel`;
});
afterAll(async () => { await new Promise<void>((r) => server.close(() => r())); });
beforeEach(() => {
  db.targets.clear(); db.sessions.clear(); db.projects.clear(); db.settings.clear();
  __resetWorkspaceSettingsCacheForTest();
  db.projects.set('p1', { id: 'p1', userId: OWNER, workspaceTargetId: null, networkMode: null, repoUrl: 'https://github.com/a/b.git', repoProvider: 'github' });
  db.sessions.set('s1', { id: 's1', userId: OWNER, projectId: 'p1', workspaceTargetId: null, networkMode: null });
});

const send = async (method: string, p: string, opts: { user?: string; child?: boolean; body?: unknown } = {}) => {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { ...(opts.user ? { 'x-test-user': opts.user } : {}), ...(opts.child ? { 'x-test-child': '1' } : {}), ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, text, json: text ? JSON.parse(text) : null };
};
const sshTarget = (over: Record<string, unknown> = {}) => ({
  name: 'Spark', type: 'ssh', config: { host: 'spark.lan', port: 22, user: 'digby', remoteRoot: '/srv/digby', useDocker: true },
  secrets: { privateKey: KEY }, networkMode: null, sandboxRuntime: 'runsc', ...over,
});

describe('admin workspace-target routes', () => {
  it('non-admins get 403 before anything runs; a child account 403s', async () => {
    for (const [m, p, body] of [['GET', '/admin/workspace-targets'], ['POST', '/admin/workspace-targets', sshTarget()], ['PUT', '/admin/workspace-settings', { untrustedNetworkOff: true }]] as const) {
      expect((await send(m, p, { user: OWNER, body })).json).toEqual({ error: 'Forbidden: admin access required' });
      expect((await send(m, p, { user: ADMIN, child: true, body })).status).toBe(403);
    }
    expect(db.targets.size).toBe(0);
  });

  it('a credential is encrypted at rest and NEVER returned — only a set/unset flag', async () => {
    const created = await send('POST', '/admin/workspace-targets', { user: ADMIN, body: sshTarget() });
    expect(created.status).toBe(201);
    expect(created.text).not.toContain(KEY_MARK);
    expect(created.json.data.secrets).toEqual({ privateKey: true });
    expect(created.json.data).not.toHaveProperty('secretEnc');
    const row = db.targets.get(created.json.data.id)!;
    expect(row.secretEnc).not.toContain(KEY_MARK);
    expect(row.config).not.toContain(KEY_MARK);
    expect(JSON.parse(decryptValue(row.secretEnc))).toEqual({ privateKey: KEY });
    const list = await send('GET', '/admin/workspace-targets', { user: ADMIN });
    expect(list.text).not.toContain(KEY_MARK);
    expect(list.text).not.toContain('secretEnc');
    // omitted = kept; null = cleared
    await send('PUT', `/admin/workspace-targets/${row.id}`, { user: ADMIN, body: { description: 'GPU box' } });
    expect(JSON.parse(decryptValue(db.targets.get(row.id)!.secretEnc))).toEqual({ privateKey: KEY });
    const cleared = await send('PUT', `/admin/workspace-targets/${row.id}`, { user: ADMIN, body: { secrets: { privateKey: null } } });
    expect(cleared.json.data.secrets).toEqual({ privateKey: false });
    expect(db.targets.get(row.id)!.secretEnc).toBeNull();
  });

  it('refuses credentials in the plain settings, secrets of another type, and invalid configs', async () => {
    expect((await send('POST', '/admin/workspace-targets', { user: ADMIN, body: sshTarget({ config: { host: 'spark.lan', user: 'digby', remoteRoot: '/srv', privateKey: 'x' } }) })).json.error).toMatch(/looks like a credential/);
    expect((await send('POST', '/admin/workspace-targets', { user: ADMIN, body: sshTarget({ secrets: { token: 'x' } }) })).json.error).toMatch(/"token" is not a secret of a ssh target/);
    expect((await send('POST', '/admin/workspace-targets', { user: ADMIN, body: sshTarget({ config: { host: '-oProxyCommand=x', user: 'digby', remoteRoot: '/srv' } }) })).json.error).toMatch(/host must be/);
    expect((await send('POST', '/admin/workspace-targets', { user: ADMIN, body: sshTarget({ secrets: { privateKey: 'not a key' } }) })).json.error).toMatch(/PEM/);
    expect((await send('POST', '/admin/workspace-targets', { user: ADMIN, body: { name: 'K', type: 'kubernetes', config: { auth: 'token', apiServer: 'http://10.1.1.1', namespace: 'digby' } } })).json.error).toMatch(/https/);
  });

  it('host-key pin: scan → pending fingerprints; a wrong fingerprint is refused; the right one pins an alias line; a host change drops it', async () => {
    const id = (await send('POST', '/admin/workspace-targets', { user: ADMIN, body: sshTarget() })).json.data.id;
    (scanHostKeys as jest.Mock).mockResolvedValueOnce([{ type: 'ssh-ed25519', key: HOSTKEY, fingerprint: sshFingerprint(HOSTKEY) }]);
    const scanned = await send('POST', `/admin/workspace-targets/${id}/host-key/scan`, { user: ADMIN, body: {} });
    expect(scanned.json.data.hostKey).toMatchObject({ fingerprint: null, pending: [{ type: 'ssh-ed25519', fingerprint: sshFingerprint(HOSTKEY) }] });
    expect(db.targets.get(id)!.knownHosts).toBeNull();
    expect((await send('POST', `/admin/workspace-targets/${id}/host-key/confirm`, { user: ADMIN, body: { fingerprint: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' } })).status).toBe(409);
    const ok = await send('POST', `/admin/workspace-targets/${id}/host-key/confirm`, { user: ADMIN, body: { fingerprint: sshFingerprint(HOSTKEY) } });
    expect(ok.json.data.hostKey).toMatchObject({ fingerprint: sshFingerprint(HOSTKEY), confirmedBy: ADMIN, pending: [] });
    expect(db.targets.get(id)!.knownHosts).toBe(`digby-target-${id} ssh-ed25519 ${HOSTKEY}`);
    // a pasted known_hosts line works too (out-of-band key)
    const pasted = await send('POST', `/admin/workspace-targets/${id}/host-key/scan`, { user: ADMIN, body: { paste: `spark.lan ssh-ed25519 ${HOSTKEY}` } });
    expect(pasted.json.data.hostKey.pending).toHaveLength(1);
    // moving the target to another host drops the pin
    await send('PUT', `/admin/workspace-targets/${id}`, { user: ADMIN, body: { config: { host: 'b300.lan', user: 'digby', remoteRoot: '/srv/digby', useDocker: true } } });
    expect(db.targets.get(id)!.knownHosts).toBeNull();
    expect(db.targets.get(id)!.hostKeyFingerprint).toBeNull();
  });

  it('admin defaults: network off for imported repos + a docker runtime; validated', async () => {
    const r = await send('PUT', '/admin/workspace-settings', { user: ADMIN, body: { untrustedNetworkOff: true, dockerRuntime: 'runsc' } });
    expect(r.json.data).toEqual({ defaultTargetId: null, untrustedNetworkOff: true, dockerRuntime: 'runsc' });
    expect((await send('PUT', '/admin/workspace-settings', { user: ADMIN, body: { dockerRuntime: 'runsc;reboot' } })).status).toBe(400);
    expect((await send('PUT', '/admin/workspace-settings', { user: ADMIN, body: { defaultTargetId: 'nope' } })).status).toBe(400);
  });
});

describe('session / folder pick', () => {
  it('only the owner reads or sets a session\'s target; the effective posture follows the admin default for an imported repo', async () => {
    await send('PUT', '/admin/workspace-settings', { user: ADMIN, body: { untrustedNetworkOff: true } });
    expect((await send('GET', '/coding/sessions/s1/workspace', { user: OTHER })).status).toBe(404);
    const v = await send('GET', '/coding/sessions/s1/workspace', { user: OWNER });
    expect(v.json.data.effective).toMatchObject({ type: 'docker', network: 'off', networkSource: 'admin_untrusted', networkOffUnenforceable: false });
    expect(v.json.data.options[0]).toMatchObject({ id: null, name: 'Docker (default)' });
    const on = await send('PUT', '/coding/sessions/s1/workspace', { user: OWNER, body: { networkMode: 'on' } });
    expect(on.json.data.effective).toMatchObject({ network: 'on', networkSource: 'session' });
    expect((await send('PUT', '/coding/sessions/s1/workspace', { user: OTHER, body: { networkMode: 'off' } })).status).toBe(404);
    expect((await send('PUT', '/coding/sessions/s1/workspace', { user: OWNER, body: { networkMode: 'maybe' } })).status).toBe(400);
  });

  it('flags a network-off session on a target that cannot enforce it, and a target floor', async () => {
    const plain = (await send('POST', '/admin/workspace-targets', { user: ADMIN, body: sshTarget({ name: 'Plain ssh', config: { host: 'spark.lan', user: 'digby', remoteRoot: '/srv/digby' }, sandboxRuntime: null }) })).json.data;
    expect(plain.networkOff).toBe('unsupported');
    const v = await send('PUT', '/coding/sessions/s1/workspace', { user: OWNER, body: { targetId: plain.id, networkMode: 'off' } });
    expect(v.json.data.effective).toMatchObject({ type: 'ssh', network: 'off', networkOffUnenforceable: true });
    const floor = (await send('POST', '/admin/workspace-targets', { user: ADMIN, body: { name: 'Sandbox', type: 'docker', networkMode: 'off' } })).json.data;
    const f = await send('PUT', '/coding/sessions/s1/workspace', { user: OWNER, body: { targetId: floor.id, networkMode: 'on' } });
    expect(f.json.data.effective).toMatchObject({ network: 'off', networkSource: 'target', networkLocked: true });
  });

  it('the folder pick (owner) and the pickable list never carry credentials', async () => {
    await send('POST', '/admin/workspace-targets', { user: ADMIN, body: sshTarget() });
    const opts = await send('GET', '/coding/workspace-targets', { user: OTHER });
    expect(opts.text).not.toContain(KEY_MARK);
    expect(opts.json.data.map((o: any) => o.name)).toEqual(['Docker (default)', 'Spark']);
    expect(Object.keys(opts.json.data[1]).sort()).toEqual(['description', 'id', 'name', 'networkMode', 'networkOff', 'sandboxRuntime', 'type']);
    const p = await send('PUT', '/coding/projects/p1/workspace', { user: OWNER, body: { networkMode: 'off' } });
    expect(p.json.data).toMatchObject({ networkMode: 'off', imported: true });
    expect((await send('PUT', '/coding/projects/p1/workspace', { user: OTHER, body: { networkMode: 'on' } })).status).toBe(404);
  });
});
