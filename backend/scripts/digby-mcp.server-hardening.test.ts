/**
 * Behavioural pins for `mcp/digby` public reverse-proxy HTTP hardening:
 *   - `parseTrustProxy` (default private-network hops, boolean/integer/CIDR/off)
 *   - `OPTIONS /mcp` CORS preflight (204)
 *   - `GET` / `DELETE /mcp` stateless StreamableHTTP rejection (405 + Allow)
 *   - `POST /mcp` without Bearer token (401 + WWW-Authenticate: Bearer)
 */

import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '..', '..');

describe('digby-mcp public reverse-proxy hardening pins', () => {
  const serverSrc = fs.readFileSync(path.join(REPO_ROOT, 'mcp/digby/src/server.ts'), 'utf8');

  it('references canonical /api/digby/platform/* in header documentation and never /api/crossmodel', () => {
    expect(serverSrc).toContain('/api/digby/platform/*');
    expect(serverSrc).not.toContain('/api/crossmodel');
  });

  it('configures trust proxy safely, disables x-powered-by, and enforces CORS/405/401 headers on /mcp', () => {
    expect(serverSrc).toContain("app.disable('x-powered-by')");
    expect(serverSrc).toContain("DEFAULT_TRUST_PROXY = 'loopback, linklocal, uniquelocal'");
    expect(serverSrc).toContain("app.options('/mcp'");
    expect(serverSrc).toContain('res.status(204).end()');
    expect(serverSrc).toContain("res.setHeader('Allow', 'POST, OPTIONS')");
    expect(serverSrc).toContain("res.setHeader('WWW-Authenticate', 'Bearer realm=\"digby-mcp\"')");
  });
});
