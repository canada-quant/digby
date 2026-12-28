/**
 * HTTP route + service + broker relay tests for G19 Cowork Mode Allowed Local Folders.
 *
 * Drives the real Express router, Zod schemas, auth middleware, controller,
 * service (against an in-memory context-store), and broker dispatch over real
 * HTTP (`app.listen(0)` + `fetch`).
 */

import express, { Express, NextFunction, Request, Response } from 'express';
import cookieParser from 'cookie-parser';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { ZodError } from 'zod';

const memoryStore = new Map<string, Record<string, unknown>>();
const storeKey = (ns: string[], key: string) => `${ns.join(':')}::${key}`;

const mockBrokerDispatch = jest.fn();
const mockSelectComputerDriver = jest.fn();
const mockListAgents = jest.fn();
const mockGetAgentTokenHash = jest.fn();

jest.mock('../../../utils/jwt', () => ({ verifyAccessToken: jest.fn() }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
jest.mock('../memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async (ns: string[], key: string) => memoryStore.get(storeKey(ns, key)) ?? null),
  storePut: jest.fn(async (ns: string[], key: string, value: Record<string, unknown>) => {
    memoryStore.set(storeKey(ns, key), JSON.parse(JSON.stringify(value)));
  }),
}));
jest.mock('../imessage/agent-link', () => ({
  __esModule: true,
  agentBroker: { dispatch: (...args: any[]) => mockBrokerDispatch(...args) },
}));
jest.mock('../imessage/imessage.service', () => ({
  __esModule: true,
  listAgents: (...args: any[]) => mockListAgents(...args),
  getAgentTokenHash: (...args: any[]) => mockGetAgentTokenHash(...args),
}));
jest.mock('./driver', () => ({
  __esModule: true,
  selectComputerDriver: (...args: any[]) => mockSelectComputerDriver(...args),
}));

import { mountApi } from '../../../api-prefixes';
import { authenticate } from '../../../middleware/auth';
import { AppError } from '../../../middleware/app-error';
import { verifyAccessToken } from '../../../utils/jwt';
import { MAX_ALLOWED_FOLDERS, verifyLocalFoldersAllowlist } from './local-files-guard';
import { dispatchLocalFileOperation, localFoldersNamespace } from './local-folders.service';
import localFoldersRoutes from './local-folders.routes';

const mockedVerify = verifyAccessToken as jest.Mock;

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  mountApi(app, '', authenticate);
  mountApi(app, '', localFoldersRoutes);
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ZodError) {
      res.status(400).json({ error: err.issues[0]?.message ?? 'Validation error' });
      return;
    }
    if (err instanceof AppError) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: err?.message ?? 'Internal error' });
  });
  return app;
}

let server: Server;
let base: string;

beforeAll(async () => {
  server = buildApp().listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.on('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  jest.clearAllMocks();
  memoryStore.clear();
  mockedVerify.mockImplementation((token: string) => {
    if (token === 'alice-token') return { userId: 'u-alice', email: 'alice@example.com', role: 'USER' };
    if (token === 'bob-token') return { userId: 'u-bob', email: 'bob@example.com', role: 'USER' };
    if (token === 'child-token') return { userId: 'u-kid', email: 'kid@example.com', role: 'USER', isChild: true };
    throw new Error('bad token');
  });
});

const apiFetch = (method: string, route: string, body?: unknown, token?: string) =>
  fetch(`${base}${route}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

describe('REST API /api/digby/computer-agent/local-folders', () => {
  it('enforces authentication and rejectChild', async () => {
    expect((await apiFetch('GET', '/api/digby/computer-agent/local-folders')).status).toBe(401);
    expect((await apiFetch('GET', '/api/digby/computer-agent/local-folders', undefined, 'child-token')).status).toBe(403);
    expect(
      (await apiFetch('POST', '/api/digby/computer-agent/local-folders', { path: '/Users/alice/Documents/Work', mode: 'read_only' }, 'child-token')).status,
    ).toBe(403);
  });

  it('starts empty, stores under cowork-local-folders namespace, validates paths, isolates users, and enforces MAX_ALLOWED_FOLDERS', async () => {
    expect(localFoldersNamespace('u-alice')).toEqual(['cowork-local-folders', 'user', 'u-alice']);

    const initRes = await apiFetch('GET', '/api/digby/computer-agent/local-folders', undefined, 'alice-token');
    expect(initRes.status).toBe(200);
    const initBody: any = await initRes.json();
    expect(initBody.data.folders).toEqual([]);
    expect(initBody.data.limits.maxAllowedFolders).toBe(MAX_ALLOWED_FOLDERS);

    // Rejects forbidden system & sensitive folders
    for (const badPath of ['/', '/etc', '/Users/alice', '/Users/alice/.ssh', 'C:\\Windows', '/Users/alice/Documents/.env']) {
      const r = await apiFetch(
        'POST',
        '/api/digby/computer-agent/local-folders',
        { path: badPath, mode: 'read_only' },
        'alice-token',
      );
      expect(r.status).toBe(400);
    }

    // Adds valid macOS + Windows folders
    const addMac = await apiFetch(
      'POST',
      '/api/digby/computer-agent/local-folders',
      { path: '/Users/alice/Documents/Reports/', label: 'Reports', mode: 'read_only' },
      'alice-token',
    );
    expect(addMac.status).toBe(201);
    const macFolder: any = ((await addMac.json()) as any).data.folder;
    expect(macFolder.path).toBe('/Users/alice/Documents/Reports');
    expect(macFolder.mode).toBe('read_only');
    expect(macFolder.label).toBe('Reports');

    // Duplicate rejected with 409
    const dup = await apiFetch(
      'POST',
      '/api/digby/computer-agent/local-folders',
      { path: '/Users/alice/Documents/Reports', mode: 'read_write' },
      'alice-token',
    );
    expect(dup.status).toBe(409);

    // Cross-user isolation: Bob cannot see or delete Alice's folder
    const bobList: any = await (await apiFetch('GET', '/api/digby/computer-agent/local-folders', undefined, 'bob-token')).json();
    expect(bobList.data.folders).toEqual([]);
    const bobDel = await apiFetch('DELETE', `/api/digby/computer-agent/local-folders/${macFolder.id}`, undefined, 'bob-token');
    expect(bobDel.status).toBe(404);

    // Alice deletes her folder in 1 click
    const aliceDel = await apiFetch('DELETE', `/api/digby/computer-agent/local-folders/${macFolder.id}`, undefined, 'alice-token');
    expect(aliceDel.status).toBe(200);
    const afterDel: any = await (await apiFetch('GET', '/api/digby/computer-agent/local-folders', undefined, 'alice-token')).json();
    expect(afterDel.data.folders).toEqual([]);

    // Enforces MAX_ALLOWED_FOLDERS = 10
    for (let i = 0; i < MAX_ALLOWED_FOLDERS; i++) {
      const r = await apiFetch(
        'POST',
        '/api/digby/computer-agent/local-folders',
        { path: `/Users/alice/Documents/Folder${i}`, mode: 'read_only' },
        'alice-token',
      );
      expect(r.status).toBe(201);
    }
    const overCap = await apiFetch(
      'POST',
      '/api/digby/computer-agent/local-folders',
      { path: '/Users/alice/Documents/FolderOverflow', mode: 'read_only' },
      'alice-token',
    );
    expect(overCap.status).toBe(400);
  });
});

describe('dispatchLocalFileOperation — backend relay & HMAC signing', () => {
  it('refuses cleanly when allowlist is empty or no paired device is online', async () => {
    const empty = await dispatchLocalFileOperation('u-alice', 'list', {});
    expect(empty).toMatchObject({ ok: false, code: 'empty_allowlist' });
    expect(mockBrokerDispatch).not.toHaveBeenCalled();

    // Add a folder, simulate offline device
    await apiFetch(
      'POST',
      '/api/digby/computer-agent/local-folders',
      { path: '/Users/alice/Documents/Work', mode: 'read_write' },
      'alice-token',
    );
    mockSelectComputerDriver.mockResolvedValue({
      driver: null,
      agentId: null,
      status: 'offline — your paired Mac is last seen 5 min ago',
      device: null,
      platform: null,
      agentVersion: null,
    });

    const offline = await dispatchLocalFileOperation('u-alice', 'list', {});
    expect(offline).toMatchObject({ ok: false, code: 'device_unavailable' });
    expect(mockBrokerDispatch).not.toHaveBeenCalled();
  });

  it('ticket c416dbb5: a Windows allowlist passes platformHint=windows to selectComputerDriver', async () => {
    await apiFetch(
      'POST',
      '/api/digby/computer-agent/local-folders',
      { path: 'C:\\Workspace', mode: 'read_write' },
      'alice-token',
    );
    mockSelectComputerDriver.mockResolvedValue({
      driver: null,
      agentId: null,
      status: 'not connected — no Digby Windows agent is paired (open the Digby app on this PC → Account → Integrations → Connect your PC)',
      device: null,
      platform: null,
      agentVersion: null,
    });

    const res = await dispatchLocalFileOperation('u-alice', 'list', {});
    expect(mockSelectComputerDriver).toHaveBeenCalledWith('u-alice', undefined, undefined, { platformHint: 'windows' });
    expect(res).toMatchObject({ ok: false, code: 'device_unavailable' });
    expect(String(res.error)).toContain('no Digby Windows agent is paired');
    expect(String(res.error)).not.toContain('Mac agent');
  });

  it('signs allowlist with agent tokenHash, blocks out-of-scope paths before Redis, and relays valid calls', async () => {
    await apiFetch(
      'POST',
      '/api/digby/computer-agent/local-folders',
      { path: '/Users/alice/Documents/Work', mode: 'read_only' },
      'alice-token',
    );
    const tokenHash = 'b'.repeat(64);
    mockSelectComputerDriver.mockResolvedValue({
      driver: {},
      agentId: 'agent-1',
      status: 'connected',
      device: 'Alice-MBP',
      platform: 'macos',
      agentVersion: '0.9.38',
    });
    mockListAgents.mockResolvedValue([{ id: 'agent-1', deviceId: 'dev-1', label: 'Alice-MBP', deviceName: 'Alice-MBP' }]);
    mockGetAgentTokenHash.mockResolvedValue(tokenHash);
    mockBrokerDispatch.mockResolvedValue({ ok: true, entries: [{ name: 'plan.md', kind: 'file' }], count: 1, truncated: false });

    // Out-of-scope path blocked BEFORE hitting agentBroker
    const blocked = await dispatchLocalFileOperation('u-alice', 'read', { path: '/Users/alice/Desktop/secret.txt' });
    expect(blocked).toMatchObject({ ok: false, code: 'outside_allowlist' });
    expect(mockBrokerDispatch).not.toHaveBeenCalled();

    // Write into read_only folder blocked BEFORE hitting agentBroker
    const roWrite = await dispatchLocalFileOperation('u-alice', 'write', {
      path: '/Users/alice/Documents/Work/out.txt',
      content: 'hi',
    });
    expect(roWrite).toMatchObject({ ok: false, code: 'read_only_folder' });
    expect(mockBrokerDispatch).not.toHaveBeenCalled();

    // Valid list dispatches with signed allowlist
    const ok = await dispatchLocalFileOperation('u-alice', 'list', { path: '/Users/alice/Documents/Work' });
    expect(ok).toMatchObject({ ok: true, tool: 'local_list_files', device: 'Alice-MBP', platform: 'macos', count: 1 });
    expect(mockBrokerDispatch).toHaveBeenCalledTimes(1);
    const [agentId, method, params, , opts] = mockBrokerDispatch.mock.calls[0];
    expect(agentId).toBe('agent-1');
    expect(method).toBe('local_list_files');
    expect(opts).toEqual({ capability: 'computer' });
    expect(verifyLocalFoldersAllowlist(params.allowedFolders, tokenHash, params.allowlistIssuedAt, params.allowlistSig).ok).toBe(true);
  });
});
