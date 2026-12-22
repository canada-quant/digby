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

/** Upper bound on non-multipart request bodies buffered through the Next.js Route Handler proxy (10 MiB). */
export const MAX_JSON_PROXY_BODY_BYTES = 10 * 1024 * 1024;

class PayloadTooLargeError extends Error {
  constructor(limitBytes: number) {
    super(`Request body exceeds ${limitBytes} bytes`);
    this.name = 'PayloadTooLargeError';
  }
}

async function readBoundedRequestBody(
  request: NextRequest,
  maxBytes: number = MAX_JSON_PROXY_BODY_BYTES,
): Promise<Uint8Array> {
  const declaredLen = Number(request.headers.get('content-length'));
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    throw new PayloadTooLargeError(maxBytes);
  }
  if (request.body && typeof request.body.getReader === 'function') {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new PayloadTooLargeError(maxBytes);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    return merged;
  }
  const buf = await request.arrayBuffer();
  if (buf.byteLength > maxBytes) {
    throw new PayloadTooLargeError(maxBytes);
  }
  return new Uint8Array(buf);
}

/**
 * Resolve the internal backend origin for server-side Route Handler proxying.
 * Set `BACKEND_URL` to override the upstream backend origin (defaults to
 * `http://backend:4000` in Compose).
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
        options.body = await readBoundedRequestBody(request, MAX_JSON_PROXY_BODY_BYTES) as unknown as BodyInit;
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

    if (upstream.status === 204 || upstream.status === 205 || upstream.status === 304) {
      return new Response(null, {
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
    if (error instanceof PayloadTooLargeError) {
      return new Response(
        JSON.stringify({
          error: {
            message: error.message,
            type: 'invalid_request_error',
            code: 'payload_too_large',
          },
        }),
        { status: 413, headers: { 'content-type': 'application/json' } },
      );
    }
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
