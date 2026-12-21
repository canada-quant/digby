import type { NextRequest } from 'next/server';

const FORWARDED_REQUEST_HEADERS = [
  'authorization',
  'content-type',
  'content-length',
  'cookie',
  'accept',
  'x-request-id',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'openai-organization',
  'openai-project',
  'openai-beta',
] as const;

const FORWARDED_RESPONSE_HEADERS = [
  'content-type',
  'content-disposition',
  'cache-control',
  'x-request-id',
  'retry-after',
  'x-ratelimit-limit',
  'x-ratelimit-remaining',
  'x-ratelimit-reset',
] as const;

/**
 * Guard catch-all proxy segments against traversal (`.`, `..`), path separators,
 * empty segments, or NUL bytes before forwarding to the backend.
 */
export function hasInvalidProxySegment(segments: string[]): boolean {
  if (!Array.isArray(segments) || segments.length === 0) return true;
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\') || seg.includes('\0')) {
      return true;
    }
  }
  return false;
}

/**
 * Resolve the internal backend origin for server-side Route Handler proxying.
 * In blue-green prod `BACKEND_URL` points to `http://admin-backend-${BG_COLOR}:4000`;
 * in self-hosted Compose it points to `http://backend:4000`.
 */
export function resolveBackendOrigin(): string {
  const configured = (process.env.BACKEND_URL || '').trim();
  if (configured && /^https?:\/\//i.test(configured)) {
    return configured.replace(/\/+$/, '');
  }
  return 'http://backend:4000';
}

/**
 * Stream-safe backend proxy for root protocol paths (`/v1/*`, `/a2a`,
 * `/.well-known/agent-card.json`, `/.well-known/agent.json`) when the edge
 * reverse proxy routes non-`/api/*` traffic to the Next.js server.
 */
export async function proxyToBackendPath(
  request: NextRequest,
  backendPath: string,
): Promise<Response> {
  const normalizedPath = backendPath.startsWith('/') ? backendPath : `/${backendPath}`;
  const targetUrl = `${resolveBackendOrigin()}${normalizedPath}${request.nextUrl.search}`;

  try {
    const headers: Record<string, string> = {};
    for (const key of FORWARDED_REQUEST_HEADERS) {
      const value = request.headers.get(key);
      if (value) headers[key] = value;
    }

    // Preserve external host/proto so backend discovery cards (e.g. A2A
    // /.well-known/agent-card.json) emit the public origin rather than the
    // internal container hostname.
    if (!headers['x-forwarded-host']) {
      const host = request.headers.get('host');
      if (host) headers['x-forwarded-host'] = host;
    }
    if (!headers['x-forwarded-proto']) {
      const proto = request.nextUrl.protocol.replace(/:$/, '');
      if (proto) headers['x-forwarded-proto'] = proto;
    }

    const options: RequestInit = {
      method: request.method,
      headers,
    };

    if (['POST', 'PUT', 'PATCH'].includes(request.method)) {
      const contentType = headers['content-type'] || '';
      if (contentType.includes('multipart/form-data')) {
        // @ts-expect-error duplex is required for streaming request bodies in Node fetch
        options.duplex = 'half';
        options.body = request.body;
      } else {
        options.body = await request.arrayBuffer();
      }
    }

    const upstream = await fetch(targetUrl, options);
    const responseHeaders = new Headers();

    for (const key of FORWARDED_RESPONSE_HEADERS) {
      const value = upstream.headers.get(key);
      if (value) responseHeaders.set(key, value);
    }

    const setCookies = upstream.headers.getSetCookie?.() ?? [];
    for (const cookie of setCookies) {
      responseHeaders.append('set-cookie', cookie);
    }

    const upstreamType = upstream.headers.get('content-type') || '';
    if (upstreamType.includes('text/event-stream') && upstream.body) {
      responseHeaders.set('cache-control', 'no-cache, no-store, must-revalidate');
      responseHeaders.set('x-accel-buffering', 'no');
      return new Response(upstream.body, {
        status: upstream.status,
        headers: responseHeaders,
      });
    }

    const body = await upstream.arrayBuffer();
    return new Response(body, {
      status: upstream.status,
      headers: responseHeaders,
    });
  } catch (error) {
    console.error('[backend-proxy] upstream error:', error);
    return new Response(
      JSON.stringify({
        error: {
          message: 'Upstream Digby backend unavailable',
          type: 'server_error',
        },
      }),
      { status: 502, headers: { 'content-type': 'application/json' } },
    );
  }
}
