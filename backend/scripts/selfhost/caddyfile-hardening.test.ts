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

/**
 * The `:8080` site block ONLY (bounded at its closing brace), so a future
 * second site block (e.g. a domain block appended below) can never pollute
 * these assertions.
 */
function siteBlock(): string {
  const text = readFileSync(CADDYFILE, 'utf8');
  const start = text.indexOf(':8080 {');
  expect(start).toBeGreaterThanOrEqual(0);
  const rest = text.slice(start);
  const end = rest.indexOf('\n}\n'); // the site block's closing brace
  expect(end).toBeGreaterThan(0);
  return rest.slice(0, end);
}

/** Every header directive line inside the site block. */
function headerLines(): string[] {
  return siteBlock()
    .split('\n')
    .filter(l => /^\s*header\b/.test(l));
}

describe('self-host Caddyfile hardening', () => {
  it('sends HSTS so TLS deployments pin HTTPS for a year', () => {
    expect(headerLines()).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^\s*header >Strict-Transport-Security "max-age=31536000"\s*$/),
      ])
    );
  });

  it('replaces (>) rather than appends the HSTS header — the entrypoint must own it', () => {
    // The backend's helmet() also emits Strict-Transport-Security on secure
    // requests (with includeSubDomains by default). Without `>` Caddy
    // APPENDS, so every /api/* response would carry two (behind a front TLS
    // terminator, three) STS headers, and helmet's includeSubDomains value
    // would reach the browser alongside this file's. `>` makes this entrypoint
    // the single owner of the header.
    const sts = headerLines().filter(l =>
      /Strict-Transport-Security/.test(l)
    );
    expect(sts).toHaveLength(1);
    expect(sts[0]).toMatch(/^\s*header >Strict-Transport-Security /);
  });

  it('does not pin subdomains — a self-hoster may serve HTTP-only siblings', () => {
    const sts = headerLines().filter(l =>
      /Strict-Transport-Security/.test(l)
    );
    expect(sts).toHaveLength(1);
    expect(sts[0]).not.toContain('includeSubDomains');
  });

  it('keeps every relay family routed before the /api catch-all', () => {
    // Anchor on the reverse_proxy DIRECTIVES (not the @matcher definitions —
    // those never move): if any relay directive is reordered below the
    // catch-all, its family silently hits the backend stub (404s that look
    // like client bugs) while every matcher stays defined.
    const block = siteBlock();
    const catchAll = block.indexOf('reverse_proxy /api/* backend:4000');
    expect(catchAll).toBeGreaterThanOrEqual(0);
    for (const matcher of ['@relayTunnel', '@relayProxy', '@relayMessages']) {
      const directive = block.indexOf(`reverse_proxy ${matcher}`);
      expect(directive).toBeGreaterThanOrEqual(0);
      expect(directive).toBeLessThan(catchAll);
    }
  });
});
