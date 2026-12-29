/**
 * User-added MCP servers (ticket e294f9a4) — thin HTTP transport over
 * user-mcp.service.ts (model-endpoints.controller.ts style: try/catch →
 * next(error), AppError carries the status). Every route is the CALLER'S OWN
 * servers (user id from the JWT) — there is no admin surface: a server, its
 * token and its tools belong to one user. The service is imported lazily so
 * mounting the router stays import-light (route-posture.test mounts the real
 * route files).
 */

import { Response, NextFunction } from 'express';
import { AuthRequest } from '../../../middleware/auth';

const svc = () => import('./user-mcp.service');

/** AGT-7: only an instance admin may add or change a LOCAL (stdio) server. */
async function viewerOf(req: AuthRequest): Promise<{ admin: boolean }> {
  const { isAdminViewer } = await import('../view/view-mode'); // lazy: the router mounts import-light
  return { admin: isAdminViewer(req.user ?? null) };
}

function userIdOf(req: AuthRequest, res: Response): string | null {
  const id = req.user?.id || req.user?.userId;
  if (!id) { res.status(401).json({ error: 'Unauthorized' }); return null; }
  return id;
}

class UserMcpController {
  /** GET /mcp-servers — the caller's servers (health + cached tools; never a token or a secret URL). */
  async list(req: AuthRequest, res: Response, next: NextFunction) {
    const userId = userIdOf(req, res); if (!userId) return;
    try {
      const { listServers } = await svc();
      res.json({ success: true, data: { servers: await listServers(userId) } });
    } catch (error) { next(error); }
  }

  /** GET /mcp-servers/templates — the quick-start catalog (AGT-7: air-gap mode drops every template that needs egress) + the automation-bridge providers. */
  async templates(_req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const { userMcpDisabled } = await import('./user-mcp-tools');
      if (userMcpDisabled()) { res.status(404).json({ error: 'MCP servers are switched off on this instance.' }); return; }
      const { templatesForInstance } = await import('./user-mcp-templates');
      const { AUTOMATION_PROVIDERS } = await import('./automation-bridge');
      const { airgapMode } = await import('../connectors/airgap');
      const airgap = airgapMode();
      res.json({ success: true, data: { templates: templatesForInstance({ airgap }), bridges: AUTOMATION_PROVIDERS, airgap } });
    } catch (error) { next(error); }
  }

  /** POST /mcp-servers — add (then probe at once: tools cached before the next turn). */
  async create(req: AuthRequest, res: Response, next: NextFunction) {
    const userId = userIdOf(req, res); if (!userId) return;
    try {
      const { createServer } = await svc();
      res.status(201).json({ success: true, data: await createServer(userId, req.body, await viewerOf(req)) });
    } catch (error) { next(error); }
  }

  /** POST /mcp-servers/test — probe a DRAFT (nothing stored). */
  async testDraft(req: AuthRequest, res: Response, next: NextFunction) {
    const userId = userIdOf(req, res); if (!userId) return;
    try {
      const { testDraft } = await svc();
      res.json({ success: true, data: { probe: await testDraft(userId, req.body, await viewerOf(req)) } });
    } catch (error) { next(error); }
  }

  /** PATCH /mcp-servers/:id — partial update (authValue '' clears the token; a changed URL / token re-probes). */
  async update(req: AuthRequest, res: Response, next: NextFunction) {
    const userId = userIdOf(req, res); if (!userId) return;
    try {
      const { updateServer } = await svc();
      const out = await updateServer(userId, String(req.params.id), req.body, await viewerOf(req));
      if (!out) { res.status(404).json({ error: 'MCP server not found' }); return; }
      res.json({ success: true, data: out });
    } catch (error) { next(error); }
  }

  /** POST /mcp-servers/:id/test — live probe of a saved server (or non-persistent override test). */
  async test(req: AuthRequest, res: Response, next: NextFunction) {
    const userId = userIdOf(req, res); if (!userId) return;
    try {
      const { testServer } = await svc();
      const body = req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0 ? req.body : undefined;
      const out = await testServer(userId, String(req.params.id), body);
      if (!out) { res.status(404).json({ error: 'MCP server not found' }); return; }
      res.json({ success: true, data: out });
    } catch (error) { next(error); }
  }

  /** DELETE /mcp-servers/:id */
  async remove(req: AuthRequest, res: Response, next: NextFunction) {
    const userId = userIdOf(req, res); if (!userId) return;
    try {
      const { deleteServer } = await svc();
      if (!(await deleteServer(userId, String(req.params.id)))) { res.status(404).json({ error: 'MCP server not found' }); return; }
      res.json({ success: true });
    } catch (error) { next(error); }
  }

  /** POST /user-mcp/:id/oauth/start — start MCP OAuth 2.1 + PKCE + DCR flow for a saved server. */
  async startOAuth(req: AuthRequest, res: Response, next: NextFunction) {
    const userId = userIdOf(req, res); if (!userId) return;
    try {
      const { userMcpDisabled } = await import('./user-mcp-tools');
      if (userMcpDisabled()) { res.status(404).json({ error: 'MCP servers are switched off on this instance.' }); return; }
      const { getServer, tryDecrypt } = await import('./user-mcp.store');
      const server = await getServer(userId, String(req.params.id));
      if (!server) { res.status(404).json({ error: 'MCP server not found' }); return; }
      const serverUrl = tryDecrypt(server.urlEnc);
      if (!serverUrl) {
        res.status(400).json({ error: 'The stored server URL no longer decrypts — re-enter the server URL first.' });
        return;
      }
      const { MCP_OAUTH_BINDING_COOKIE, MCP_OAUTH_STATE_TTL_SEC, startMcpOAuthFlow } = await import('./mcp-oauth.service');
      const { cookieSecure } = await import('../../auth/auth-cookie');
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as { clientId?: string; scopes?: string[] };
      const started = await startMcpOAuthFlow({
        userId,
        serverId: server.id,
        serverUrl,
        clientId: body.clientId,
        scopes: body.scopes,
      });
      res.cookie(MCP_OAUTH_BINDING_COOKIE, started.bindingCookieToken, {
        httpOnly: true,
        sameSite: 'lax',
        secure: cookieSecure(),
        path: '/',
        maxAge: MCP_OAUTH_STATE_TTL_SEC * 1000,
      });
      res.json({
        success: true,
        data: {
          authorizeUrl: started.authorizeUrl,
          authorizationUrl: started.authorizeUrl,
          state: started.state,
          clientId: started.clientId,
        },
      });
    } catch (error) { next(error); }
  }

  /** GET /user-mcp/oauth/callback — public OAuth callback verified strictly via HMAC-signed single-use state. */
  async oauthCallback(req: AuthRequest, res: Response, next: NextFunction) {
    const accepts = String(req.headers.accept || '');
    const wantsHtml = accepts.includes('text/html') && !accepts.includes('application/json');
    const redirectIntegrations = async (params: Record<string, string>) => {
      const { publicBaseUrl } = await import('../platform/instance-identity');
      const qs = new URLSearchParams({ tab: 'integrations', ...params });
      res.redirect(302, `${publicBaseUrl()}/account?${qs.toString()}`);
    };
    try {
      const { userMcpDisabled } = await import('./user-mcp-tools');
      if (userMcpDisabled()) { res.status(404).json({ error: 'MCP servers are switched off on this instance.' }); return; }
      const providerError = typeof req.query.error === 'string' ? req.query.error.trim() : '';
      if (providerError) {
        const safeCode = providerError.replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 64) || 'oauth_denied';
        if (wantsHtml) {
          await redirectIntegrations({ mcpOAuth: 'error', reason: safeCode });
          return;
        }
        res.status(400).json({ error: 'MCP OAuth authorization was denied or failed.', code: safeCode });
        return;
      }
      const code = typeof req.query.code === 'string' ? req.query.code.trim() : '';
      const state = typeof req.query.state === 'string' ? req.query.state.trim() : '';
      if (!code || !state) {
        if (wantsHtml) {
          await redirectIntegrations({ mcpOAuth: 'error', reason: 'missing_params' });
          return;
        }
        res.status(400).json({ error: 'Missing required OAuth code or state parameter.' });
        return;
      }
      const { completeMcpOAuthCallback, MCP_OAUTH_BINDING_COOKIE } = await import('./mcp-oauth.service');
      const { cookieSecure } = await import('../../auth/auth-cookie');
      const bindingCookie = typeof req.cookies?.[MCP_OAUTH_BINDING_COOKIE] === 'string'
        ? req.cookies[MCP_OAUTH_BINDING_COOKIE].trim()
        : '';
      res.clearCookie(MCP_OAUTH_BINDING_COOKIE, {
        httpOnly: true,
        sameSite: 'lax',
        secure: cookieSecure(),
        path: '/',
      });
      const result = await completeMcpOAuthCallback({ code, state, bindingCookie });
      try {
        const { getServer } = await import('./user-mcp.store');
        const server = await getServer(result.userId, result.serverId);
        if (server && server.enabled) {
          const { probeAndRecord } = await svc();
          await probeAndRecord(server);
        }
      } catch {
        // Non-fatal: the periodic health sweep or manual Test will probe later.
      }
      if (wantsHtml) {
        await redirectIntegrations({ mcpOAuth: 'connected', serverId: result.serverId });
        return;
      }
      res.json({ success: true, data: result });
    } catch (error: any) {
      if (wantsHtml) {
        const rawCode = typeof error?.code === 'string' ? error.code : 'oauth_failed';
        const safeCode = rawCode.replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 64) || 'oauth_failed';
        try {
          await redirectIntegrations({ mcpOAuth: 'error', reason: safeCode });
          return;
        } catch {
          // Fall through to Express error handler if redirect construction fails.
        }
      }
      next(error);
    }
  }

  /** GET /mcp-servers/:id/resources — list MCP resources (incl. `ui://` MCP Apps). */
  async listResources(req: AuthRequest, res: Response, next: NextFunction) {
    const userId = userIdOf(req, res); if (!userId) return;
    try {
      const s = await svc();
      const data = await s.listServerResources(userId, String(req.params.id));
      if (!data) { res.status(404).json({ error: 'MCP server not found' }); return; }
      res.json({ success: true, data });
    } catch (err) { next(err); }
  }

  /** POST /mcp-servers/:id/resources/read — read an MCP resource by URI (extracting `ui://` app payloads). */
  async readResource(req: AuthRequest, res: Response, next: NextFunction) {
    const userId = userIdOf(req, res); if (!userId) return;
    try {
      const s = await svc();
      const data = await s.readServerResource(userId, String(req.params.id), String(req.body?.uri ?? ''));
      if (!data) { res.status(404).json({ error: 'MCP server not found' }); return; }
      res.json({ success: true, data });
    } catch (err) { next(err); }
  }

  /** GET /mcp-servers/:id/prompts — list reusable prompts advertised by the MCP server. */
  async listPrompts(req: AuthRequest, res: Response, next: NextFunction) {
    const userId = userIdOf(req, res); if (!userId) return;
    try {
      const s = await svc();
      const data = await s.listServerPrompts(userId, String(req.params.id));
      if (!data) { res.status(404).json({ error: 'MCP server not found' }); return; }
      res.json({ success: true, data });
    } catch (err) { next(err); }
  }

  /** POST /mcp-servers/:id/prompts/get — render a named prompt template with arguments. */
  async getPrompt(req: AuthRequest, res: Response, next: NextFunction) {
    const userId = userIdOf(req, res); if (!userId) return;
    try {
      const s = await svc();
      const data = await s.getServerPrompt(
        userId,
        String(req.params.id),
        String(req.body?.name ?? ''),
        req.body?.arguments,
      );
      if (!data) { res.status(404).json({ error: 'MCP server not found' }); return; }
      res.json({ success: true, data });
    } catch (err) { next(err); }
  }
}

export default new UserMcpController();
