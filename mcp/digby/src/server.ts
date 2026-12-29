/**
 * digby-mcp — the Digby platform, exposed as MCP tools (Phase P6).
 *
 * Transports:
 *   • HTTP (default, house pattern): StreamableHTTP on POST /mcp, one stateless
 *     server per request. The MCP client supplies the END USER'S credential in
 *     the standard `Authorization: Bearer <token>` header. **Use a SCOPED AGENT
 *     TOKEN (`dgt_…`, minted in Account → Developer)** — see the credential note
 *     below; a session JWT also works and is discouraged.
 *   • stdio (--stdio or DIGBY_MCP_TRANSPORT=stdio): for local MCP clients
 *     (Claude Desktop-style). The token comes from DIGBY_USER_TOKEN.
 *
 * CREDENTIAL GUIDANCE — use `dgt_`, not a JWT (audit L4, todo 3c01f38c):
 *   Both kinds are accepted and both are forwarded verbatim, but they are NOT
 *   equivalent. A `dgt_` agent token carries an explicit scope set and is
 *   revocable on its own row; a session JWT passes EVERY scope check
 *   (`agent-auth.ts` — a JWT resolves with `agentScopes = null`, i.e. full
 *   access to the account) and is the credential the browser is signed in with.
 *   Handing that to a desktop MCP client means any MCP client compromise is a
 *   full-account compromise, and revoking it signs the user out everywhere.
 *   So: mint a `dgt_` token with only the scopes the client needs. A JWT is
 *   accepted for local development / one-off debugging only.
 *
 * AUTH MODEL: per-user pass-through, NEVER shared-key. The token is forwarded
 * verbatim to ${DIGBY_API_URL:-http://localhost:4000}/api/crossmodel/platform/*.
 * This server holds no credential of its own and contains no permission logic:
 * agent-token scope enforcement + owner/member scoping stay server-side in the
 * backend (middleware/agent-auth.ts). The mcp-gateway shared-MCP_API_KEY
 * pattern is deliberately NOT copied — a shared key would make every caller
 * act with one over-privileged identity (confused deputy).
 *
 * RATE LIMIT: `POST /mcp` carries a per-caller fixed-window limiter
 * (`./rate-limit.ts`) that answers 429 with `Retry-After`. It runs BEFORE the
 * Authorization check, so an unauthenticated flood is bounded too, and it never
 * substitutes for auth — a 429 body is identical for every caller and echoes no
 * credential, so it cannot be used as a token oracle.
 *
 * PUBLIC REVERSE-PROXY POSTURE: when fronted by nginx/Caddy on `/mcp`, Express
 * trusts loopback + private-network proxy hops by default (`MCP_TRUST_PROXY`,
 * default `'loopback, linklocal, uniquelocal'`) so each external caller gets
 * its own peer rate-limit bucket without allowing public `X-Forwarded-For`
 * spoofing. `OPTIONS /mcp` handles CORS preflight for browser/cloud MCP clients,
 * `GET`/`DELETE /mcp` answer 405 per stateless StreamableHTTP, and 401 responses
 * advertise `WWW-Authenticate: Bearer realm="digby-mcp"`.
 */

import express from 'express';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { registerDigbyTools } from './tools/digby.js';
import {
  TieredRateLimiter,
  rateLimitConfigFromEnv,
  rateLimitMiddleware,
  type RateLimitConfig,
} from './rate-limit.js';

const PORT = parseInt(process.env.MCP_SERVER_PORT || '8000', 10);

function buildServer(authorization: string): McpServer {
  const server = new McpServer({ name: 'digby', version: '1.0.0' });
  registerDigbyTools(server, authorization);
  return server;
}

export const MISSING_TOKEN_MESSAGE =
  'A per-user Digby credential is required: pass Authorization: Bearer <token> ' +
  '— an agent token dgt_… minted in Account → Developer, scoped to only what ' +
  'this client needs (preferred). A session JWT is also accepted but grants ' +
  'your account\'s FULL access and is not recommended for a desktop MCP client. ' +
  'For stdio mode set DIGBY_USER_TOKEN.';

export const METHOD_NOT_ALLOWED_BODY = Object.freeze({
  jsonrpc: '2.0',
  error: {
    code: -32000,
    message:
      'Method not allowed: digby-mcp is a stateless StreamableHTTP endpoint — send POST /mcp with Authorization: Bearer dgt_…',
  },
  id: null,
});

const DEFAULT_TRUST_PROXY = 'loopback, linklocal, uniquelocal';

/**
 * Resolve Express `trust proxy` setting from `MCP_TRUST_PROXY`.
 * Defaults to trusting only loopback/private reverse-proxy hops (nginx/Caddy)
 * so external callers behind TLS termination get isolated peer rate-limit
 * buckets while public `X-Forwarded-For` spoofing is ignored.
 */
export function parseTrustProxy(raw: string | undefined): string | boolean | number {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return DEFAULT_TRUST_PROXY;
  const lower = trimmed.toLowerCase();
  if (lower === 'false' || lower === '0' || lower === 'off' || lower === 'none') return false;
  if (lower === 'true') return true;
  if (/^[1-9]\d*$/.test(trimmed)) return Number(trimmed);
  return trimmed;
}

function setMcpCorsHeaders(res: express.Response): void {
  // Per-user auth uses `Authorization: Bearer dgt_…` (never cookies), so a
  // wildcard origin without `Access-Control-Allow-Credentials` safely supports
  // cloud/web MCP clients (Grok Bot, Claude, Cursor, inspectors).
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version',
  );
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, Retry-After');
  res.setHeader('Access-Control-Max-Age', '86400');
}

export interface CreateHttpAppOptions {
  rateLimitConfig?: RateLimitConfig;
  trustProxy?: string | boolean | number;
  now?: () => number;
  serverFactory?: (authorization: string) => McpServer;
}

export function createHttpApp(opts: CreateHttpAppOptions = {}): {
  app: express.Express;
  limiter: TieredRateLimiter;
} {
  const app = express();
  app.disable('x-powered-by');
  app.set(
    'trust proxy',
    opts.trustProxy !== undefined ? opts.trustProxy : parseTrustProxy(process.env.MCP_TRUST_PROXY),
  );

  const jsonParser = express.json({ limit: '10mb' });
  const makeServer = opts.serverFactory ?? buildServer;

  // Per-caller AND per-peer ceiling on the one unbounded listener (audit L4).
  //
  // ORDERING IS LOAD-BEARING — the limiter runs BEFORE `express.json`, so a
  // request is counted before its body is buffered. Mounting the parser first
  // (as the first version of this change did) meant a flood of large bodies
  // paid the full parse cost before the counter incremented, which defeats the
  // "request cost" half of the rationale. It also runs before the Authorization
  // check, so the 401 path is bounded too.
  const limiter = new TieredRateLimiter(opts.rateLimitConfig ?? rateLimitConfigFromEnv());
  const limitRequests = rateLimitMiddleware(limiter, opts.now);

  app.get('/health', (_, res) => res.send('ok'));

  app.options('/mcp', (_, res) => {
    setMcpCorsHeaders(res);
    res.status(204).end();
  });

  const rejectUnsupportedMethod = (_req: express.Request, res: express.Response) => {
    setMcpCorsHeaders(res);
    res.setHeader('Allow', 'POST, OPTIONS');
    res.status(405).json(METHOD_NOT_ALLOWED_BODY);
  };
  app.get('/mcp', limitRequests, rejectUnsupportedMethod);
  app.delete('/mcp', limitRequests, rejectUnsupportedMethod);

  app.post('/mcp', limitRequests, jsonParser, async (req, res) => {
    setMcpCorsHeaders(res);
    const authorization = req.headers.authorization as string | undefined;
    if (!authorization || !authorization.startsWith('Bearer ')) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="digby-mcp"');
      res.status(401).json({ error: 'Unauthorized', message: MISSING_TOKEN_MESSAGE });
      return;
    }

    try {
      const server = makeServer(authorization);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err: any) {
      console.error('[digby-mcp] Request error:', err.message);
      if (!res.headersSent) res.status(500).json({ error: err.message });
    }
  });

  return { app, limiter };
}

async function runStdio(): Promise<void> {
  const raw = (process.env.DIGBY_USER_TOKEN || '').trim();
  if (!raw) {
    console.error(`[digby-mcp] ERROR: DIGBY_USER_TOKEN is not set. ${MISSING_TOKEN_MESSAGE}`);
    process.exit(1);
  }
  const authorization = raw.startsWith('Bearer ') ? raw : `Bearer ${raw}`;
  const server = buildServer(authorization);
  await server.connect(new StdioServerTransport());
  // stdio: stdout is the protocol channel — logs go to stderr only.
  console.error(`[digby-mcp] stdio ready → ${process.env.DIGBY_API_URL || 'http://localhost:4000'} (per-user token pass-through)`);
}

function runHttp(): void {
  const { app, limiter } = createHttpApp();
  const { windowMs, max, peerMax } = limiter.limits;
  const windowSec = Math.round(windowMs / 1000);
  app.listen(PORT, () => {
    console.log(
      `[digby-mcp] listening on :${PORT} → ${process.env.DIGBY_API_URL || 'http://localhost:4000'} ` +
        `(per-user token pass-through; POST /mcp capped at ${max}/${windowSec}s per caller ` +
        `and ${peerMax}/${windowSec}s per peer)`,
    );
  });
}

const isMain = (() => {
  try {
    const argvPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
    const selfPath = path.resolve(fileURLToPath(import.meta.url));
    return argvPath === selfPath;
  } catch {
    return false;
  }
})();

if (isMain) {
  if (process.argv.includes('--stdio') || process.env.DIGBY_MCP_TRANSPORT === 'stdio') {
    runStdio().catch((err) => {
      console.error('[digby-mcp] fatal:', err.message);
      process.exit(1);
    });
  } else {
    runHttp();
  }
}
