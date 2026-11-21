/**
 * mcp-connectors: every Digby MCP connector in ONE process (docs/MCP_GATEWAY.md).
 *
 * Self-host used to run six near-identical containers (github, google, slack,
 * asana, discord, x), each a small Express + MCP SDK server. None of them holds
 * a provider credential of its own; the user's token arrives per request in a
 * header (X-GitHub-Token, X-Google-Token, …). Discord's bot token is the one
 * server-side secret. Six containers bought six images, six ports and six idle
 * Node runtimes, and no real isolation, so they are one service now.
 *
 *   /<name>/mcp, /<name>/health   the connector's own routes, prefix stripped
 *   /health                       the host: {"ok":true,"connectors":[…]}
 *   legacy hostnames              a request whose Host is `<name>-mcp` or
 *                                 `<name>-mcp-prod` (the old service names, kept
 *                                 as network aliases) reaches that connector at
 *                                 its old paths (/mcp, /health), so an existing
 *                                 *_MCP_URL keeps working unchanged.
 *
 * Which connectors run: MCP_CONNECTORS (comma list, or "all"). When it is unset,
 * a connector runs when its *_MCP_API_KEY is set, because a connector without
 * its key refuses every request anyway. A disabled connector's code is never
 * loaded, and its routes answer 404 `connector_disabled`.
 *
 * Auth is unchanged: each connector checks its own *_MCP_API_KEY. Google never
 * did (its standalone image puts auth-proxy.ts in front), so the host applies
 * the same check to Google: X-API-Key or `Authorization: Bearer`, fail closed.
 */

import express, { type Request, type RequestHandler } from 'express';

export const CONNECTORS = ['github', 'google', 'slack', 'asana', 'discord', 'x'] as const;
export type ConnectorName = (typeof CONNECTORS)[number];

/** The shared key each connector requires from the backend. */
export const KEY_ENV: Record<ConnectorName, string> = {
  github: 'GITHUB_MCP_API_KEY',
  google: 'GOOGLE_MCP_API_KEY',
  slack: 'SLACK_MCP_API_KEY',
  asana: 'ASANA_MCP_API_KEY',
  discord: 'DISCORD_MCP_API_KEY',
  x: 'X_MCP_API_KEY',
};

const isConnector = (s: string): s is ConnectorName => (CONNECTORS as readonly string[]).includes(s);

type Env = Record<string, string | undefined>;

/** The connectors to run, in a stable order. Throws on an unknown name so a typo fails at startup. */
export function enabledConnectors(env: Env): ConnectorName[] {
  const raw = (env.MCP_CONNECTORS ?? '').trim().toLowerCase();
  if (!raw) return CONNECTORS.filter((n) => !!(env[KEY_ENV[n]] ?? '').trim());
  if (raw === 'all') return [...CONNECTORS];
  const asked = raw.split(',').map((s) => s.trim()).filter(Boolean);
  const unknown = asked.filter((s) => !isConnector(s));
  if (unknown.length) {
    throw new Error(`MCP_CONNECTORS: unknown connector(s) ${unknown.join(', ')}; known: ${CONNECTORS.join(', ')}, or "all"`);
  }
  return CONNECTORS.filter((n) => asked.includes(n));
}

/** The connector a legacy hostname names (`github-mcp`, `github-mcp-prod:8000`), else null. */
export function connectorForHost(host: string | undefined): ConnectorName | null {
  const name = String(host ?? '').trim().toLowerCase().replace(/:\d+$/, '');
  const m = /^([a-z]+)-mcp(?:-prod)?$/.exec(name);
  return m && isConnector(m[1]) ? m[1] : null;
}

/** auth-proxy.ts's check, as middleware: X-API-Key or Bearer must equal the key; health is open. */
export function apiKeyGuard(key: string | undefined): RequestHandler {
  return (req, res, next) => {
    if (req.path === '/health') return next();
    const provided =
      (req.headers['x-api-key'] as string | undefined) ||
      String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    if (!key || !provided || provided !== key) {
      res.status(401).json({
        error: 'Unauthorized',
        message: 'Valid API key required. Use X-API-Key header or Authorization: Bearer <key>',
      });
      return;
    }
    next();
  };
}

export interface HostOptions {
  /** The loaded router of each ENABLED connector. */
  routers: Partial<Record<ConnectorName, RequestHandler>>;
  env: Env;
}

const disabled = (name: ConnectorName): RequestHandler => (_req, res) => {
  res.status(404).json({
    error: 'connector_disabled',
    connector: name,
    message: `The ${name} connector is not enabled here. Set ${KEY_ENV[name]}, or add "${name}" to MCP_CONNECTORS.`,
  });
};

export function createHost({ routers, env }: HostOptions): express.Express {
  const app = express();
  app.disable('x-powered-by');
  const enabled = CONNECTORS.filter((n) => routers[n]);

  // Each connector's handler chain. Google gets the key check its proxy used to do.
  const chain: Partial<Record<ConnectorName, RequestHandler[]>> = {};
  for (const n of enabled) {
    const r = routers[n] as RequestHandler;
    chain[n] = n === 'google' ? [apiKeyGuard(env[KEY_ENV.google]), r] : [r];
  }
  const run = (handlers: RequestHandler[]): RequestHandler => (req, res, next) => {
    let i = 0;
    const step = (err?: unknown): void => {
      if (err) return next(err);
      const h = handlers[i++];
      if (!h) return next();
      h(req, res, step);
    };
    step();
  };

  // Legacy hostnames first: `http://github-mcp:8000/mcp` keeps meaning the GitHub connector.
  app.use((req: Request, res, next) => {
    const legacy = connectorForHost(req.headers.host);
    if (!legacy) return next();
    // A legacy host may still use the new prefixed paths; let those fall through.
    if (req.path.startsWith(`/${legacy}/`)) return next();
    const handlers = chain[legacy];
    if (!handlers) return disabled(legacy)(req, res, next);
    return run(handlers)(req, res, next);
  });

  app.get('/health', (_req, res) => {
    res.json({ ok: true, connectors: enabled });
  });

  for (const n of CONNECTORS) {
    const handlers = chain[n];
    if (handlers) app.use(`/${n}`, ...handlers);
    else app.use(`/${n}`, disabled(n));
  }

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found', message: `Use /<connector>/mcp, where <connector> is one of: ${CONNECTORS.join(', ')}` });
  });
  return app;
}
