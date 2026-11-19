/**
 * Access-token TTL in the shipped compose files (hardening, 2026-11-17).
 *
 * WHY THIS TEST EXISTS
 *   Access tokens are stateless JWTs: logout only deletes the refresh-token
 *   row (auth.service.logout), so a leaked `cm_access` cookie stays valid until
 *   its own `exp`. The code default is 15m (config/env.ts), both .env.example
 *   files say 15m, and the account-deletion doc in auth.service.ts relies on a
 *   "15-min TTL". But every shipped compose pinned JWT_EXPIRES_IN=7d — the
 *   refresh window copied onto the access token — so a self-hosted instance
 *   issued week-long access tokens that logout could not revoke.
 *
 *   The frontend already refreshes on 401 (lib/api-client.ts interceptor), and
 *   the auth middleware re-issues the cookie sliding-style, so a short access
 *   TTL costs a refresh call, not a session.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

function ttlLines(file: string, name: string): string[] {
  const text = readFileSync(path.join(REPO_ROOT, file), 'utf8');
  return text
    .split('\n')
    .map(l => l.trim())
    .filter(l => l.startsWith(`- ${name}=`))
    .map(l => l.slice(name.length + 3));
}

const FILES = [
  'docker-compose.selfhost.yml',
  'docker-compose.airgap.yml',
  'docker-compose.selfhost.published.yml',
];

/** "15m" | "1h" | "3600s" -> seconds. */
function seconds(ttl: string): number {
  const m = /^(\d+)([smhd])$/.exec(ttl);
  if (!m) throw new Error(`unparseable TTL: ${ttl}`);
  return parseInt(m[1], 10) * { s: 1, m: 60, h: 3600, d: 86400 }[m[2] as 's' | 'm' | 'h' | 'd'];
}

describe.each(FILES)('%s', file => {
  it('issues short-lived access tokens (<= 1h) so logout is meaningful', () => {
    const ttls = ttlLines(file, 'JWT_EXPIRES_IN');
    expect(ttls.length).toBeGreaterThan(0);
    for (const ttl of ttls) {
      expect(seconds(ttl)).toBeLessThanOrEqual(3600);
    }
  });

  it('keeps the refresh window at the documented 7 days', () => {
    const ttls = ttlLines(file, 'JWT_REFRESH_EXPIRES_IN');
    expect(ttls.length).toBeGreaterThan(0);
    for (const ttl of ttls) {
      expect(seconds(ttl)).toBe(7 * 86400);
    }
  });
});
