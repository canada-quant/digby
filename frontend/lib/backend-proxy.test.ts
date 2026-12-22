import { describe, it, expect, vi, afterEach } from 'vitest';
import type { NextRequest } from 'next/server';
import { hasInvalidProxySegment, MAX_JSON_PROXY_BODY_BYTES, proxyToBackendPath, resolveBackendOrigin } from './backend-proxy';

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

    process.env.BACKEND_URL = 'http://digby-backend:4000/';
    expect(resolveBackendOrigin()).toBe('http://digby-backend:4000');
  });

  it('forwards auth, forwarded host/proto, query params, and streams SSE unbuffered', async () => {
    process.env.BACKEND_URL = 'http://backend-internal:4000';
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
    expect(targetUrl).toBe('http://backend-internal:4000/v1/chat/completions?foo=1');
    expect((init.headers as Record<string, string>)['authorization']).toBe('Bearer dgt_test_token');
    expect((init.headers as Record<string, string>)['x-forwarded-host']).toBe('digby.ai');
    expect((init.headers as Record<string, string>)['x-forwarded-proto']).toBe('https');
  });

  it('rejects oversized non-multipart JSON bodies with 413 without buffering unbounded memory or calling upstream', async () => {
    const fetchSpy = vi.fn();
    global.fetch = fetchSpy as unknown as typeof fetch;

    const reqByHeader = {
      method: 'POST',
      headers: new Headers({
        'content-type': 'application/json',
        'content-length': String(MAX_JSON_PROXY_BODY_BYTES + 1),
      }),
      nextUrl: new URL('https://digby.ai/v1/chat/completions'),
      arrayBuffer: vi.fn(),
    } as unknown as NextRequest;

    const r1 = await proxyToBackendPath(reqByHeader, '/v1/chat/completions');
    expect(r1.status).toBe(413);
    expect(fetchSpy).not.toHaveBeenCalled();

    const oversizedChunk = new Uint8Array(MAX_JSON_PROXY_BODY_BYTES + 1024);
    const reqByStream = {
      method: 'POST',
      headers: new Headers({ 'content-type': 'application/json' }),
      nextUrl: new URL('https://digby.ai/a2a'),
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(oversizedChunk);
          controller.close();
        },
      }),
    } as unknown as NextRequest;

    const r2 = await proxyToBackendPath(reqByStream, '/a2a');
    expect(r2.status).toBe(413);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('forwards 204 and 304 null-body responses without crashing the Response constructor', async () => {
    process.env.BACKEND_URL = 'http://backend-internal:4000';
    for (const status of [204, 205, 304] as const) {
      global.fetch = vi.fn().mockResolvedValue(new Response(null, { status })) as unknown as typeof fetch;
      const req = {
        method: 'GET',
        headers: new Headers({ host: 'digby.local' }),
        nextUrl: new URL('http://digby.local/.well-known/agent-card.json'),
      } as unknown as NextRequest;

      const res = await proxyToBackendPath(req, '/.well-known/agent-card.json');
      expect(res.status).toBe(status);
      expect(res.body).toBeNull();
    }
  });
});
