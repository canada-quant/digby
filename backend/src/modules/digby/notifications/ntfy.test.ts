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

jest.mock('../../../config/env', () => ({
  env: { NODE_ENV: 'test' },
}));

import {
  getNtfyConfigPublic,
  saveNtfyConfig,
  sendNtfyNotification,
  validateNtfyServerUrl,
  validateNtfyTopic,
} from './ntfy.service';
import ntfyRoutes from './ntfy.routes';
import { errorHandler } from '../../../middleware/error-handler';

describe('ntfy push notification service', () => {
  beforeEach(() => {
    mockStore.clear();
  });

  it('validates ntfy server URLs fail-closed against SSRF, IMDS, and embedded creds', () => {
    expect(validateNtfyServerUrl('https://ntfy.example.test').ok).toBe(true);
    expect(validateNtfyServerUrl('ftp://ntfy.example.test').ok).toBe(false);
    expect(validateNtfyServerUrl('https://user:pass@ntfy.example.test').ok).toBe(false);
    expect(validateNtfyServerUrl('http://169.254.169.254').ok).toBe(false);
    expect(validateNtfyServerUrl('http://169.254.169.254', { allowPrivateUrls: true }).ok).toBe(false);
    expect(validateNtfyServerUrl('http://127.0.0.1:8080', { allowPrivateUrls: false }).ok).toBe(false);
    expect(validateNtfyServerUrl('http://192.168.1.50:8080', { allowPrivateUrls: true }).ok).toBe(true);

    expect(validateNtfyTopic('digby-alerts_01').ok).toBe(true);
    expect(validateNtfyTopic('../admin').ok).toBe(false);
    expect(validateNtfyTopic('bad topic').ok).toBe(false);
  });

  it('saves config with masked token, preserves token on omit, and sends authenticated notifications', async () => {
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
    const fakeFetch = (async (url: any, init: any) => {
      seenUrl = String(url);
      seenHeaders = init.headers;
      seenBody = String(init.body);
      return { ok: true, status: 200 } as Response;
    }) as typeof fetch;

    const sent = await sendNtfyNotification(
      'u-1',
      { title: 'Build finished', message: 'All checks passed.', clickUrl: 'https://digby.example.test/chat/1' },
      { fetchImpl: fakeFetch },
    );
    expect(sent).toEqual({ delivered: true, status: 200 });
    expect(seenUrl).toBe('https://ntfy.example.test/digby-alerts');
    expect(seenHeaders.Authorization).toBe('Bearer placeholder-ntfy-token');
    expect(seenHeaders.Title).toBe('Build finished');
    expect(seenHeaders.Priority).toBe('3');
    expect(seenHeaders.Tags).toBe('bell,warning');
    expect(seenHeaders.Click).toBe('https://digby.example.test/chat/1');
    expect(seenBody).toBe('All checks passed.');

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
});

describe('ntfy HTTP routes', () => {
  beforeEach(() => {
    mockStore.clear();
  });

  function buildApp(isChild = false) {
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.user = { id: 'u-http-1', email: 'owner@example.test', role: 'USER', isChild };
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

  it('rejects child accounts on all ntfy routes', async () => {
    await withServer(buildApp(true), async (base) => {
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
    });
  });

  it('reads and updates ntfy config via HTTP routes', async () => {
    await withServer(buildApp(false), async (base) => {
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
