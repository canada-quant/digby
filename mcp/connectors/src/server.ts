/**
 * mcp-connectors entry: load the enabled connectors' routers and serve them on
 * one port. See host.ts for the routing and docs/MCP_GATEWAY.md for the why.
 *
 * Each connector is compiled in its own package (mcp/servers/<name>/dist/app.js)
 * exactly as for its standalone image; this process imports only the enabled ones,
 * so a disabled connector's code and dependencies are never loaded.
 */
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { RequestHandler } from 'express';

import { createHost, enabledConnectors, KEY_ENV, type ConnectorName } from './host.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// dist/ sits in connectors/, beside servers/<name>/ (repo mcp/ and container /app alike).
const ROOT = process.env.MCP_CONNECTORS_ROOT || path.resolve(HERE, '..', '..');
const PORT = parseInt(process.env.MCP_SERVER_PORT || '8000', 10);

async function main(): Promise<void> {
  const names = enabledConnectors(process.env);
  if (names.includes('google') && !(process.env[KEY_ENV.google] ?? '').trim()) {
    // auth-proxy.ts refused to start without it; so does this.
    throw new Error(`${KEY_ENV.google} is not set, so the google connector cannot run (it would refuse every request)`);
  }
  const routers: Partial<Record<ConnectorName, RequestHandler>> = {};
  for (const n of names) {
    const file = path.join(ROOT, 'servers', n, 'dist', 'app.js');
    const mod = (await import(pathToFileURL(file).href)) as { router?: RequestHandler };
    if (typeof mod.router !== 'function') throw new Error(`${file} does not export a router`);
    routers[n] = mod.router;
  }
  const app = createHost({ routers, env: process.env });
  app.listen(PORT, () => {
    console.log(`[mcp-connectors] listening on :${PORT}; connectors: ${names.length ? names.join(', ') : '(none enabled)'}`);
    if (!names.length) {
      console.log('[mcp-connectors] Nothing enabled: set a *_MCP_API_KEY, or MCP_CONNECTORS=<list>.');
    }
  });
}

main().catch((err: unknown) => {
  console.error(`[mcp-connectors] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
