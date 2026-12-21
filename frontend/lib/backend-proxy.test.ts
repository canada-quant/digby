import { describe, it, expect, vi, afterEach } from 'vitest';
import type { NextRequest } from 'next/server';
import { hasInvalidProxySegment, proxyToBackendPath, resolveBackendOrigin } from './backend-proxy';

describe('backend-proxy', () => {
  const originalBackendUrl = process.env.BACKEND_URL;
  const originalFetch = global.fetch;

  afterEach(() => {
    if (originalBackendUrl === undefined) delete process.env.BACKEND_URL;
    else process.env.BACKEND_URL = originalBackendUrl;
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('rejects dot, dot-dot, empty, and separator traversal segments', () => {
    expect(hasInvalidProxySegment([])).toBe(true);
    expect(hasInvalidProxySegment(['..', 'admin'])).toBe(true);
    expect(hasInvalidProxySegment(['chat', '.'])).toBe(true);
    expect(hasInvalidProxySegment(['chat/completions'])).toBe(true);
    expect(hasInvalidProxySegment(['chat\\completions'])).toBe(true);
    expect(hasInvalidProxySegment(['models'])).toBe(false);
    expect(hasInvalidProxySegment(['chat', 'completions'])).toBe(false);
  });

  it('resolves BACKEND_URL with trailing slash stripped and defaults to http://backend:4000', () => {
    delete process.env.BACKEND_URL;
    expect(resolveBackendOrigin()).toBe('http://backend:4000');

    process.env.BACKEND_URL = 'http://admin-backend-blue:4000/';
    expect(resolveBackendOrigin()).toBe('http://admin-backend-blue:4000');
  });

  it('forwards auth, forwarded host/proto, query params, and streams SSE unbuffered', async () => {
    process.env.BACKEND_URL = 'http://admin-backend-green:4000';
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"ok":true}\n\n'));
          controller.close();
        },
      }), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    );
    global.fetch = fetchSpy as unknown as typeof fetch;

    const req = {
      method: 'POST',
      headers: new Headers({
        authorization: 'Bearer dgt_test_token',
        'content-type': 'application/json',
        host: 'digby.ai',
      }),
      nextUrl: new URL('https://digby.ai/v1/chat/completions?foo=1'),
      arrayBuffer: async () => new TextEncoder().encode('{"stream":true}').buffer,
    } as unknown as NextRequest;

    const res = await proxyToBackendPath(req, '/v1/chat/completions');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('x-accel-buffering')).toBe('no');

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [targetUrl, init] = fetchSpy.mock.calls[0];
    expect(targetUrl).toBe('http://admin-backend-green:4000/v1/chat/completions?foo=1');
    expect((init.headers as Record<string, string>)['authorization']).toBe('Bearer dgt_test_token');
    expect((init.headers as Record<string, string>)['x-forwarded-host']).toBe('digby.ai');
    expect((init.headers as Record<string, string>)['x-forwarded-proto']).toBe('https');
  });
});
