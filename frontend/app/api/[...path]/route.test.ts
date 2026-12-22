import { describe, it, expect, vi, afterEach } from 'vitest';
import type { NextRequest } from 'next/server';
import { GET, POST } from './route';

describe('/api/[...path] proxy route', () => {
  const originalBackendUrl = process.env.BACKEND_URL;
  const originalFetch = global.fetch;

  afterEach(() => {
    if (originalBackendUrl === undefined) delete process.env.BACKEND_URL;
    else process.env.BACKEND_URL = originalBackendUrl;
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('returns null-body 204/205/304 responses cleanly instead of throwing 500', async () => {
    process.env.BACKEND_URL = 'http://127.0.0.1:4000';

    for (const status of [204, 205, 304] as const) {
      global.fetch = vi.fn().mockResolvedValue(
        new Response(null, { status, headers: { 'x-test': 'ok' } }),
      ) as unknown as typeof fetch;

      const req = {
        method: 'POST',
        headers: new Headers({ 'content-type': 'application/json' }),
        nextUrl: new URL('http://127.0.0.1:3000/api/digby/ux/beacon'),
        arrayBuffer: async () => new TextEncoder().encode('{}').buffer,
      } as unknown as NextRequest;

      const res = await POST(req, { params: Promise.resolve({ path: ['digby', 'ux', 'beacon'] }) });
      expect(res.status).toBe(status);
      expect(res.body).toBeNull();
    }
  });

  it('forwards binary/JSON responses with status and content-type preserved', async () => {
    process.env.BACKEND_URL = 'http://127.0.0.1:4000';
    global.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ) as unknown as typeof fetch;

    const req = {
      method: 'GET',
      headers: new Headers(),
      nextUrl: new URL('http://127.0.0.1:3000/api/health'),
    } as unknown as NextRequest;

    const res = await GET(req, { params: Promise.resolve({ path: ['health'] }) });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(await res.json()).toEqual({ ok: true });
  });
});
