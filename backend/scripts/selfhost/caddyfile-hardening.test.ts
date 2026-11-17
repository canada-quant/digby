/**
 * Public-release hardening pins for the self-host entrypoint (2026-11-17).
 *
 * WHY THIS TEST EXISTS
 *   deploy/selfhost/Caddyfile is the single public entrypoint of every
 *   self-hosted install, but nothing in CI ever looked at it: a regression
 *   here is invisible until a stranger's browser exposes the gap. These are
 *   the cheap, universally-safe headers — HSTS in particular is only
 *   honoured over TLS, so pinning it cannot break the plain-HTTP LAN default.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const CADDYFILE = path.join(REPO_ROOT, 'deploy', 'selfhost', 'Caddyfile');

function siteBlock(): string {
  const text = readFileSync(CADDYFILE, 'utf8');
  const start = text.indexOf(':8080 {');
  expect(start).toBeGreaterThanOrEqual(0);
  return text.slice(start);
}

describe('self-host Caddyfile hardening', () => {
  it('sends HSTS so TLS deployments pin HTTPS for a year', () => {
    expect(siteBlock()).toMatch(
      /^\s*header Strict-Transport-Security "max-age=31536000"\s*$/m
    );
  });

  it('does not pin subdomains — a self-hoster may serve HTTP-only siblings', () => {
    const line = siteBlock()
      .split('\n')
      .find(l => /^\s*header Strict-Transport-Security/.test(l));
    expect(line).toBeDefined();
    expect(line).not.toContain('includeSubDomains');
  });

  it('keeps the relay families routed before the /api catch-all', () => {
    const block = siteBlock();
    const tunnel = block.indexOf('@relayTunnel');
    const catchAll = block.indexOf('reverse_proxy /api/* backend:4000');
    expect(tunnel).toBeGreaterThanOrEqual(0);
    expect(catchAll).toBeGreaterThan(tunnel);
  });
});
