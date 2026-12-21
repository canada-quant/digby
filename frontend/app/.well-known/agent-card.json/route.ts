import type { NextRequest } from 'next/server';
import { proxyToBackendPath } from '@/lib/backend-proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function GET(request: NextRequest) {
  return proxyToBackendPath(request, '/.well-known/agent-card.json');
}
