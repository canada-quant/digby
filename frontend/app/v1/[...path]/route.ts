import type { NextRequest } from 'next/server';
import { hasInvalidProxySegment, proxyToBackendPath } from '@/lib/backend-proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ path: string[] }> };

async function handle(request: NextRequest, { params }: Params) {
  const { path } = await params;
  if (hasInvalidProxySegment(path)) {
    return new Response(
      JSON.stringify({
        error: {
          message: 'Invalid API path segment',
          type: 'invalid_request_error',
        },
      }),
      { status: 400, headers: { 'content-type': 'application/json' } },
    );
  }
  return proxyToBackendPath(request, `/v1/${path.join('/')}`);
}

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
export const OPTIONS = handle;
