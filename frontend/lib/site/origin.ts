/**
 * Self-host origin helpers for robots.txt, sitemap.xml, and metadata canonicals.
 *
 * Published container images are built with `DIGBY_INSTANCE=selfhost` and no
 * single operator URL baked in. On those builds, static routes omit absolute
 * canonicals and request-time routes (`robots.ts`, `sitemap.ts`) derive their
 * base origin from the incoming request headers instead of falling back to a
 * hardcoded host.
 */
import { DEFAULT_SITE_URL, resolveSiteUrl } from '@/lib/branding';
import { isSelfHostedBuild } from './instance';

export const COMPOSE_PLACEHOLDER_ORIGIN = 'http://localhost:8080';

function countsAsUnconfigured(origin: string): boolean {
  if (origin === DEFAULT_SITE_URL) return true;
  try {
    return new URL(origin).origin.toLowerCase() === COMPOSE_PLACEHOLDER_ORIGIN;
  } catch {
    return true;
  }
}

export function isOriginlessSelfHost(env: Record<string, string | undefined> = process.env): boolean {
  if (!isSelfHostedBuild(env)) return false;
  return countsAsUnconfigured(resolveSiteUrl(env));
}

export function selfHostRequestOrigin(
  h: { get(name: string): string | null },
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (!isSelfHostedBuild(env)) return null;
  const candidate = (raw: string | null): string | null => {
    const host = (raw ?? '').split(',')[0].trim();
    return /^[a-z0-9.-]+(?::\d+)?$/i.test(host) ? host : null;
  };
  const rawHost = candidate(h.get('x-forwarded-host')) ?? candidate(h.get('host'));
  if (!rawHost) return null;
  const rawProto = (h.get('x-forwarded-proto') ?? 'http').split(',')[0].trim().toLowerCase();
  const proto = rawProto === 'https' ? 'https' : 'http';
  return `${proto}://${rawHost}`;
}

export function selfHostBaseOrigin(
  h: { get(name: string): string | null },
  env: Record<string, string | undefined> = process.env,
): string {
  const configured = resolveSiteUrl(env);
  if (!countsAsUnconfigured(configured)) return configured;
  return selfHostRequestOrigin(h, env) ?? configured;
}
