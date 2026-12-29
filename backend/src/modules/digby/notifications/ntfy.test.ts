import * as http from 'http';
import express from 'express';

const mockStore = new Map<string, Record<string, unknown>>();

jest.mock('../memory/context-store', () => ({
  storeGet: jest.fn(async (ns: string[], key: string) => mockStore.get(`${ns.join('/')}::${key}`) ?? null),
  storePut: jest.fn(async (ns: string[], key: string, val: Record<string, unknown>) => {
    mockStore.set(`${ns.join('/')}::${key}`, val);
  }),
}));

jest.mock('../../../middleware/auth', () => ({
  rejectChild: (req: any, res: any, next: any) => {
    if (req.user?.isChild) {
      res.status(403).json({ success: false, error: 'Child accounts cannot access this feature' });
      return;
    }
    next();
  },
}));

const PREV_JWT_SECRET = process.env.JWT_SECRET;
process.env.JWT_SECRET = 'test-ntfy-encryption-secret-32-chars-minimum';

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

jest.mock('../../../config/env', () => ({
  env: {
    NODE_ENV: 'test',
    JWT_SECRET: 'test-ntfy-encryption-secret-32-chars-minimum',
  },
}));

afterAll(() => {
  if (PREV_JWT_SECRET === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = PREV_JWT_SECRET;
});

import {
  getNtfyAdminSettings,
  getNtfyConfigPublic,
  saveNtfyConfig,
  sendNtfyNotification,
  setNtfyAdminSettings,
  validateNtfyServerUrl,
  validateNtfyTopic,
  type NtfyDnsLookup,
} from './ntfy.service';
import ntfyRoutes from './ntfy.routes';
import { errorHandler } from '../../../middleware/error-handler';

const publicDns: NtfyDnsLookup = async () => [{ address: '203.0.113.10', family: 4 }];

describe('ntfy push notification service', () => {
  beforeEach(() => {
    mockStore.clear();
  });

  it('validates ntfy server URLs fail-closed against SSRF, IMDS, IPv6/mapped-IPv6, single-label hosts, and embedded creds', () => {
    expect(validateNtfyServerUrl('https://ntfy.example.test').ok).toBe(true);
    expect(validateNtfyServerUrl('ftp://ntfy.example.test').ok).toBe(false);
    expect(validateNtfyServerUrl('https://user:pass@ntfy.example.test').ok).toBe(false);
    // IMDS blocked even with allowPrivateUrls: true
    expect(validateNtfyServerUrl('http://169.254.169.254').ok).toBe(false);
    expect(validateNtfyServerUrl('http://169.254.169.254', { allowPrivateUrls: true }).ok).toBe(false);
    expect(validateNtfyServerUrl('http://[::ffff:169.254.169.254]', { allowPrivateUrls: true }).ok).toBe(false);
    expect(validateNtfyServerUrl('http://[::ffff:a9fe:a9fe]', { allowPrivateUrls: true }).ok).toBe(false);
    expect(validateNtfyServerUrl('http://[fd00:ec2::254]', { allowPrivateUrls: true }).ok).toBe(false);
    // Loopback, private IPv4/IPv6, mapped IPv6, and single-label Docker hosts blocked by default
    expect(validateNtfyServerUrl('http://127.0.0.1:8080', { allowPrivateUrls: false }).ok).toBe(false);
    expect(validateNtfyServerUrl('http://[::1]:8080', { allowPrivateUrls: false }).ok).toBe(false);
    expect(validateNtfyServerUrl('http://[fd12::1]:8080', { allowPrivateUrls: false }).ok).toBe(false);
    expect(validateNtfyServerUrl('http://[fe80::1]:8080', { allowPrivateUrls: false }).ok).toBe(false);
    expect(validateNtfyServerUrl('http://[::ffff:127.0.0.1]:8080', { allowPrivateUrls: false }).ok).toBe(false);
    expect(validateNtfyServerUrl('http://ntfy:8080', { allowPrivateUrls: false }).ok).toBe(false);
    // Private homelab LAN / Docker host allowed ONLY when admin opts in
    expect(validateNtfyServerUrl('http://192.168.1.50:8080', { allowPrivateUrls: true }).ok).toBe(true);
    expect(validateNtfyServerUrl('http://ntfy:8080', { allowPrivateUrls: true }).ok).toBe(true);

    expect(validateNtfyTopic('digby-alerts_01').ok).toBe(true);
    expect(validateNtfyTopic('../admin').ok).toBe(false);
    expect(validateNtfyTopic('bad topic').ok).toBe(false);
  });

  it('encrypts token at rest (tokenEnc), preserves token on omit, sends with redirect:manual, and blocks DNS-rebinding & redirects', async () => {
    const saved = await saveNtfyConfig('u-1', {
      enabled: true,
      serverUrl: 'https://ntfy.example.test/',
      topic: 'digby-alerts',
      token: 'placeholder-ntfy-token',
      defaultPriority: 4,
      defaultTags: ['bell', 'warning'],
    });
    expect(saved.hasToken).toBe(true);
    expect(JSON.stringify(saved)).not.toContain('placeholder-ntfy-token');

    // Verify token is encrypted at rest in context-store (never stored in plaintext)
    const rawStored = mockStore.get('ntfy-channel/user/u-1::config');
    expect(rawStored).toBeDefined();
    expect(typeof rawStored?.tokenEnc).toBe('string');
    expect(rawStored?.token).toBeUndefined();
    expect(JSON.stringify(rawStored)).not.toContain('placeholder-ntfy-token');

    // Omitting token preserves existing credential
    const updated = await saveNtfyConfig('u-1', {
      enabled: true,
      serverUrl: 'https://ntfy.example.test',
      topic: 'digby-alerts',
    });
    expect(updated.hasToken).toBe(true);

    let seenUrl = '';
    let seenHeaders: Record<string, string> = {};
    let seenBody = '';
    let seenRedirect = '';
    const fakeFetch = (async (url: any, init: any) => {
      seenUrl = String(url);
      seenHeaders = init.headers;
      seenBody = String(init.body);
      seenRedirect = String(init.redirect);
      return { ok: true, status: 200 } as Response;
    }) as typeof fetch;

    const sent = await sendNtfyNotification(
      'u-1',
      { title: 'Build finished', message: 'All checks passed.', clickUrl: 'https://digby.example.test/chat/1' },
      { fetchImpl: fakeFetch, dnsLookup: publicDns },
    );
    expect(sent).toEqual({ delivered: true, status: 200 });
    expect(seenUrl).toBe('https://ntfy.example.test/digby-alerts');
    expect(seenHeaders.Authorization).toBe('Bearer placeholder-ntfy-token');
    expect(seenHeaders.Title).toBe('Build finished');
    expect(seenHeaders.Priority).toBe('3');
    expect(seenHeaders.Tags).toBe('bell,warning');
    expect(seenHeaders.Click).toBe('https://digby.example.test/chat/1');
    expect(seenRedirect).toBe('manual');
    expect(seenBody).toBe('All checks passed.');

    // DNS rebinding to loopback or IMDS fails closed before fetch runs
    const fetchNever = jest.fn();
    const rebindLoopback = await sendNtfyNotification(
      'u-1',
      { title: 'Test', message: 'Should block' },
      { fetchImpl: fetchNever as any, dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }] },
    );
    expect(rebindLoopback.delivered).toBe(false);
    expect(rebindLoopback.error).toMatch(/SSRF/);
    expect(fetchNever).not.toHaveBeenCalled();

    const rebindImds = await sendNtfyNotification(
      'u-1',
      { title: 'Test', message: 'Should block IMDS' },
      { fetchImpl: fetchNever as any, dnsLookup: async () => [{ address: '::ffff:169.254.169.254', family: 6 }] },
    );
    expect(rebindImds.delivered).toBe(false);
    expect(rebindImds.error).toMatch(/metadata/);

    // 3xx redirect blocked for SSRF safety
    const redirectRes = await sendNtfyNotification(
      'u-1',
      { title: 'Test', message: 'Should block redirect' },
      {
        fetchImpl: (async () => ({ ok: false, status: 302 } as Response)) as typeof fetch,
        dnsLookup: publicDns,
      },
    );
    expect(redirectRes.delivered).toBe(false);
    expect(redirectRes.error).toMatch(/redirect/i);

    // Explicit null clears token
    const cleared = await saveNtfyConfig('u-1', {
      enabled: true,
      serverUrl: 'https://ntfy.example.test',
      topic: 'digby-alerts',
      token: null,
    });
    expect(cleared.hasToken).toBe(false);
    expect((await getNtfyConfigPublic('u-1'))?.hasToken).toBe(false);
  });

  it('honors DB-backed admin allowPrivateUrls setting for homelab LAN URLs while still blocking IMDS', async () => {
    expect((await getNtfyAdminSettings()).allowPrivateUrls).toBe(false);
    await expect(
      saveNtfyConfig('u-1', { enabled: true, serverUrl: 'http://192.168.1.50:8080', topic: 'home' }),
    ).rejects.toThrow(/admin/);

    await setNtfyAdminSettings({ allowPrivateUrls: true });
    const saved = await saveNtfyConfig('u-1', {
      enabled: true,
      serverUrl: 'http://192.168.1.50:8080',
      topic: 'home',
    });
    expect(saved.serverUrl).toBe('http://192.168.1.50:8080');

    await expect(
      saveNtfyConfig('u-1', { enabled: true, serverUrl: 'http://169.254.169.254', topic: 'imds' }),
    ).rejects.toThrow(/metadata/);
  });
});

describe('ntfy HTTP routes', () => {
  beforeEach(() => {
    mockStore.clear();
  });

  function buildApp(opts: { role?: string; isChild?: boolean } = {}) {
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.user = {
        id: 'u-http-1',
        email: 'owner@example.test',
        role: opts.role ?? 'USER',
        isChild: opts.isChild ?? false,
      };
      next();
    });
    app.use('/api/digby', ntfyRoutes);
    app.use(errorHandler);
    return app;
  }

  async function withServer<T>(app: express.Express, fn: (base: string) => Promise<T>): Promise<T> {
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      return await fn(`http://127.0.0.1:${port}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it('rejects child accounts on all ntfy routes and enforces admin-only on admin/settings', async () => {
    await withServer(buildApp({ isChild: true }), async (base) => {
      expect((await fetch(`${base}/api/digby/notifications/ntfy`)).status).toBe(403);
      expect(
        (
          await fetch(`${base}/api/digby/notifications/ntfy`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: true, serverUrl: 'https://ntfy.example.test', topic: 'alerts' }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`${base}/api/digby/notifications/ntfy/test`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          })
        ).status,
      ).toBe(403);
      expect((await fetch(`${base}/api/digby/notifications/ntfy/admin/settings`)).status).toBe(403);
    });

    // Non-admin adult gets 403 on admin/settings
    await withServer(buildApp({ role: 'USER', isChild: false }), async (base) => {
      expect((await fetch(`${base}/api/digby/notifications/ntfy/admin/settings`)).status).toBe(403);
      expect(
        (
          await fetch(`${base}/api/digby/notifications/ntfy/admin/settings`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ allowPrivateUrls: true }),
          })
        ).status,
      ).toBe(403);
    });

    // Admin can toggle private-URL policy
    await withServer(buildApp({ role: 'ADMIN', isChild: false }), async (base) => {
      const putRes = await fetch(`${base}/api/digby/notifications/ntfy/admin/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ allowPrivateUrls: true }),
      });
      expect(putRes.status).toBe(200);
      const getRes = await fetch(`${base}/api/digby/notifications/ntfy/admin/settings`);
      expect(getRes.status).toBe(200);
      const body = (await getRes.json()) as any;
      expect(body.data.settings.allowPrivateUrls).toBe(true);
    });
  });

  it('reads and updates ntfy config via HTTP routes', async () => {
    await withServer(buildApp({ role: 'USER' }), async (base) => {
      const r1 = await fetch(`${base}/api/digby/notifications/ntfy`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          serverUrl: 'https://ntfy.example.test',
          topic: 'digby-home',
          defaultPriority: 4,
          defaultTags: ['robot'],
        }),
      });
      expect(r1.status).toBe(200);
      const j1 = (await r1.json()) as any;
      expect(j1.data.config.topic).toBe('digby-home');

      const r2 = await fetch(`${base}/api/digby/notifications/ntfy`);
      expect(r2.status).toBe(200);
      const j2 = (await r2.json()) as any;
      expect(j2.data.config.defaultPriority).toBe(4);
    });
  });
});
