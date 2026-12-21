import type { NextRequest } from 'next/server';
import { proxyToBackendPath } from '@/lib/backend-proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function GET(request: NextRequest) {
  return proxyToBackendPath(request, '/a2a');
}

export function POST(request: NextRequest) {
  return proxyToBackendPath(request, '/a2a');
}

export function OPTIONS(request: NextRequest) {
  return proxyToBackendPath(request, '/a2a');
}
