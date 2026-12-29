/**
 * Agent tools for operating the user's own MCP servers (`Account → Integrations → MCP servers`):
 *
 *   - `list_mcp_servers`  (READ, never gated)
 *   - `manage_mcp_server` (MUTATING, live-user-turn only; conditional confirmation card for
 *                          vaulted CodingCredential attachment, machineWrites:true, origin
 *                          changes on credentialed servers, and delete)
 *
 * Import-light leaf: statically imports only types and pure leaves so keyless Jest suites
 * reaching `platform-tools.ts` never drag in Prisma/Redis/env.
 */

import type { ToolContext } from '../coding/tools';

const isOwnerLiveTurn = (ctx: ToolContext): boolean =>
  !!ctx.userTurnAt && ctx.machineTriggered !== true && ctx.ownerDispatch !== true;

export const MCP_CONFIG_TOOL_NAMES = ['list_mcp_servers', 'manage_mcp_server'] as const;

const CONFIRMATION_ID_PARAM = {
  type: 'string',
  description: 'Omit on the first call. If the call returned needsConfirmation, re-call with just this confirmationId after the user confirms in a new message.',
};

export const MCP_CONFIG_TOOL_SCHEMA = [
  {
    type: 'function' as const,
    function: {
      name: 'list_mcp_servers',
      description: 'List the user\'s configured MCP servers (id, name, slug, redacted URL, transport, authHeader, hasAuth, authPreview, authCredentialRef, extraHeaders previews, OAuth status, enabled, machineWrites, health, and tools; never raw secrets). Pass includeTemplates:true to also list quick-start MCP server templates and automation bridges. Read-only, never gated.',
      parameters: {
        type: 'object',
        properties: {
          includeTemplates: { type: 'boolean', description: 'true = also include quick-start templates and automation bridge providers.' },
        },
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'manage_mcp_server',
      description: 'Create, update, live-test, start OAuth, or remove one of the user\'s MCP servers. Live user turn only. Use action "test" to probe a saved server with alternate headers (e.g. authHeader:"X-API-KEY", optional saveIfOk:true) or a draft URL; "update" to fix authHeader, tokens, extraHeaders, enabled, or disabledTools; "create" to wire up a new server or bridge; "start_oauth" to return a 1-click OAuth authorize link; "delete" to remove. Newly healthy tools hot-reload immediately in this run. Attaching a vaulted coding credential (authFromCredential), enabling machineWrites, changing a credentialed server\'s URL, or deleting stages a confirmation card.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['create', 'update', 'test', 'start_oauth', 'delete'], description: 'Operation to perform.' },
          server: { type: 'string', description: 'For update/test/start_oauth/delete: server id, slug, or name from list_mcp_servers.' },
          name: { type: 'string', description: 'Display name (required for create; optional rename for update).' },
          url: { type: 'string', description: 'Remote HTTPS MCP server URL (required for create unless bridge is set).' },
          transport: { type: 'string', enum: ['auto', 'streamable_http', 'sse', 'stdio'], description: 'MCP transport preference (default auto; stdio is admin-only local server).' },
          command: { type: 'string', description: 'Admin-only local stdio MCP server executable command.' },
          args: { type: 'array', items: { type: 'string' }, description: 'Admin-only local stdio MCP server arguments.' },
          env: { type: 'object', additionalProperties: { type: 'string' }, description: 'Admin-only non-secret env vars for local stdio MCP servers.' },
          placeholders: { type: 'object', additionalProperties: { type: 'string' }, description: 'Template placeholder values for local MCP templates.' },
          authHeader: { type: 'string', description: 'Primary auth header name (e.g. "Authorization", "X-API-KEY"). Renaming preserves and re-normalizes the stored token.' },
          authValue: { type: 'string', description: 'Auth header value provided by the user on this turn ("" clears auth; encrypted at rest, never echoed).' },
          authFromCurrentTurn: { type: 'boolean', description: 'true = lift the API key/token server-side from the user\'s message in this turn without retyping it.' },
          authFromMessageId: { type: 'string', description: 'Lift the API key/token server-side from an earlier owner-typed message id.' },
          authFromWhich: { type: 'number', description: 'Optional 1-based candidate index if the message carries multiple secrets.' },
          authFromCredential: { type: 'string', description: 'Env var name of an existing encrypted Coding Credential (e.g. "SUNDAY_MARKET_API_KEY") to reference live (stages confirmation card).' },
          authCredentialLabel: { type: 'string', description: 'Optional short credential label when referencing a labeled Coding Credential.' },
          extraHeaders: {
            type: 'object',
            description: 'Additional custom request headers as {HeaderName: value}. Pass "" as a value on update to remove that header.',
            additionalProperties: { type: 'string' },
          },
          enabled: { type: 'boolean', description: 'Enable or pause offering this server\'s tools.' },
          machineWrites: { type: 'boolean', description: 'Allow write tools on unattended scheduled runs (true stages a confirmation card).' },
          disabledTools: { type: 'array', items: { type: 'string' }, description: 'Full list of original tool names to disable on this server.' },
          enableTools: { type: 'array', items: { type: 'string' }, description: 'Original tool names to re-enable (merged with current disabledTools).' },
          disableTools: { type: 'array', items: { type: 'string' }, description: 'Original tool names to disable (merged with current disabledTools).' },
          templateId: { type: 'string', description: 'Optional quick-start template id from list_mcp_servers(includeTemplates:true).' },
          bridge: {
            type: 'object',
            description: 'Automation bridge config (n8n or Node-RED).',
            properties: {
              provider: { type: 'string', enum: ['n8n', 'node_red'] },
              baseUrl: { type: 'string' },
              path: { type: 'string' },
              prefix: { type: 'string' },
            },
          },
          saveIfOk: { type: 'boolean', description: 'For action "test" on a saved server with overrides: persist the working config immediately when the probe succeeds.' },
          oauthScopes: { type: 'array', items: { type: 'string' }, description: 'Optional OAuth scopes for action "start_oauth".' },
          confirmationId: CONFIRMATION_ID_PARAM,
        },
        required: ['action'],
      },
    },
  },
];

// ── Pure helpers ─────────────────────────────────────────────────────────────

const j = (obj: unknown): string => JSON.stringify(obj, null, 1);
const refuse = (tool: string, reason: string, message: string, extra: Record<string, unknown> = {}): string =>
  j({ ok: false, tool, reason, message, ...extra });

function isAnonymous(ctx: ToolContext): boolean {
  return !ctx.userId || ctx.userId === 'anonymous' || ctx.userId.startsWith('anon-');
}

function credRefFromArgs(args: any): { envKey: string; label?: string } | null {
  const raw = typeof args?.authFromCredential === 'string' ? args.authFromCredential.trim() : '';
  if (!raw) return null;
  const label = typeof args?.authCredentialLabel === 'string' ? args.authCredentialLabel.trim() : '';
  return { envKey: raw.toUpperCase(), ...(label ? { label } : {}) };
}

/**
 * Pure synchronous check used by `platform-tools.ts` gate: does this `manage_mcp_server`
 * call ALWAYS require an explicit owner confirmation card (`NEVER_AUTONOMOUS_TOOLS`)?
 *
 * Cards when:
 *   - deleting a saved server (`action === 'delete'`)
 *   - attaching a vaulted CodingCredential (`authFromCredential`)
 *   - granting `machineWrites: true` (unattended writes)
 *   - updating `url` / `bridge.baseUrl` on an existing server (may carry stored secrets to a new origin)
 */
export function mcpConfigNeedsCard(args: any): boolean {
  const action = String(args?.action ?? '').trim().toLowerCase();
  if (action === 'delete') return true;
  if (credRefFromArgs(args)) return true;
  if (args?.machineWrites === true) return true;
  if (action === 'update' && (typeof args?.url === 'string' && args.url.trim() !== '' || typeof args?.bridge?.baseUrl === 'string' && args.bridge.baseUrl.trim() !== '')) {
    return true;
  }
  return false;
}

/** Log-safe args summary — NEVER logs authValue or extraHeaders values. */
export function mcpConfigArgsForLog(args: any): string {
  return JSON.stringify({
    action: args?.action,
    server: args?.server,
    name: args?.name,
    transport: args?.transport,
    authHeader: args?.authHeader,
    hasAuthValue: typeof args?.authValue === 'string' && args.authValue.length > 0,
    authFromCredential: args?.authFromCredential ? String(args.authFromCredential).toUpperCase() : undefined,
    extraHeaderNames: args?.extraHeaders && typeof args.extraHeaders === 'object' ? Object.keys(args.extraHeaders) : undefined,
    machineWrites: args?.machineWrites,
    saveIfOk: args?.saveIfOk,
  });
}

async function db(): Promise<any> {
  return (await import('../../../config/database')).default;
}

async function isChildAccount(userId: string): Promise<boolean> {
  try {
    const row = await (await db()).user.findUnique({ where: { id: userId }, select: { isChild: true } });
    return !row || row.isChild === true;
  } catch {
    return true;
  }
}

async function audit(userId: string, action: string, metadata: Record<string, unknown>): Promise<void> {
  try {
    await (await db()).activity.create({ data: { userId, action, resource: 'platform', metadata } });
  } catch { /* never break tool */ }
}

/** Lift an owner-pasted token from this live turn or an earlier owner-typed message. */
async function liftOwnerSecret(
  ctx: ToolContext,
  args: any,
): Promise<{ ok: true; value: string } | { ok: false; reason: string; message: string; candidates?: unknown }> {
  const { extractSecretForHandoff } = await import('./secret-handoff-tools');
  const fromId = typeof args?.authFromMessageId === 'string' ? args.authFromMessageId.trim() : '';
  const which = typeof args?.authFromWhich === 'number' ? args.authFromWhich : null;
  let sourceText = '';
  if (fromId) {
    const prisma = await db();
    const row = await prisma.crossModelMessage.findUnique({
      where: { id: fromId },
      select: { id: true, role: true, content: true, metadata: true, chat: { select: { userId: true } } },
    }).catch(() => null);
    if (!row || row.chat?.userId !== ctx.userId) {
      return { ok: false, reason: 'message_not_found', message: 'No message in a chat you own matches authFromMessageId.' };
    }
    const origin = row.metadata && typeof row.metadata === 'object' ? (row.metadata as any).origin : null;
    if (row.role !== 'user' || (typeof origin === 'string' && ['schedule', 'hook', 'agent', 'machine', 'webhook'].includes(origin))) {
      return { ok: false, reason: 'not_owner_typed', message: 'authFromMessageId must cite an owner-typed user message.' };
    }
    sourceText = String(row.content ?? '');
  } else {
    sourceText = String(ctx.userTurnText ?? '');
  }
  const rawHeader = String(args?.authHeader || '').trim();
  const headerHint = (rawHeader || 'API_KEY').replace(/[^A-Za-z0-9_]+/g, '_').toUpperCase();
  const res = extractSecretForHandoff(sourceText, headerHint, which);
  if (res.ok) return { ok: true, value: res.value };
  if (res.reason === 'ambiguous') {
    return {
      ok: false,
      reason: 'ambiguous_secret',
      message: 'Multiple credential-shaped values were found in that message — re-call with authFromWhich (1-based index).',
      candidates: res.candidates,
    };
  }
  // Explicit header assignment in the owner's message (e.g. `X-API-KEY: <value>` or `Authorization: Bearer <value>`).
  if (rawHeader && /^[A-Za-z0-9-]+$/.test(rawHeader)) {
    const escaped = rawHeader.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = sourceText.match(new RegExp(`(?:^|[\\s(\`"'])${escaped}\\s*[:=]\\s*["'\`]?((?:(?:Bearer|Basic|Token)\\s+)?[^\\s"'\\\`\\n\\r]{8,256})["'\`]?`, 'i'));
    const candidate = m?.[1]?.trim();
    if (candidate && !/^(?:process\.env\.|\$|<|\[REDACTED|\{\{|\*|•)/i.test(candidate)) {
      return { ok: true, value: candidate };
    }
  }
  return { ok: false, reason: 'no_secret_found', message: 'No API key or token was detected in that message. Ask the user to paste it or cite the message id.' };
}

// ── Staging hook (called from stageAccountTool for card-bound operations) ────

export async function stageMcpConfigCard(
  ctx: ToolContext,
  args: any,
): Promise<{ ok: true; args: any; summary: string } | { ok: false; error: string }> {
  const tool = 'manage_mcp_server';
  if (isAnonymous(ctx)) return { ok: false, error: refuse(tool, 'anonymous', 'Managing MCP servers needs a signed-in user.') };
  if (!isOwnerLiveTurn(ctx)) return { ok: false, error: refuse(tool, 'no_user_turn', 'MCP server configuration changes require a live user turn. Nothing was staged.') };
  if (await isChildAccount(ctx.userId)) return { ok: false, error: refuse(tool, 'child_account', 'MCP servers are not available on this account.') };

  const action = String(args?.action ?? '').trim().toLowerCase();
  const svc = await import('../user-mcp/user-mcp.service');
  const credRef = credRefFromArgs(args);

  if (credRef) {
    const creds = await import('../coding/credentials.service');
    const envMap = await creds.getCredentialEnv(ctx.userId).catch(() => ({} as Record<string, string>));
    const injected = credRef.label
      ? creds.injectedKeyFor(credRef.envKey, creds.normalizeLabel(credRef.label))
      : credRef.envKey;
    if (!envMap[injected]) {
      return { ok: false, error: refuse(tool, 'credential_not_found', `Coding credential "${injected}" was not found in Account → Coding → Credentials. Nothing was staged.`) };
    }
  }

  let resolvedServerId: string | undefined;
  let serverLabel = String(args?.name || args?.server || args?.url || 'MCP server');
  let targetUrlDisplay = typeof args?.url === 'string' && args.url.trim() ? args.url.trim() : '';

  if (action === 'update' || action === 'delete' || (action === 'test' && args?.server)) {
    const ref = String(args?.server ?? '').trim();
    if (!ref) return { ok: false, error: refuse(tool, 'invalid', `action "${action}" requires "server" (id, slug, or name). Nothing was staged.`) };
    const existing = await svc.findServerByRef(ctx.userId, ref).catch(() => null);
    if (!existing) return { ok: false, error: refuse(tool, 'not_found', `No MCP server matching "${ref}" was found. Call list_mcp_servers first. Nothing was staged.`) };
    resolvedServerId = existing.id;
    serverLabel = `"${existing.name}" (${existing.slug})`;
    if (!targetUrlDisplay) targetUrlDisplay = existing.urlDisplay;
  }

  const reasons: string[] = [];
  if (action === 'delete') {
    reasons.push(`permanently remove MCP server ${serverLabel} and its stored credentials`);
  } else {
    if (credRef) {
      const header = String(args?.authHeader || 'Authorization');
      reasons.push(`send encrypted coding credential ${credRef.envKey}${credRef.label ? ` (${credRef.label})` : ''} via header "${header}" to ${targetUrlDisplay || serverLabel}`);
    }
    if (args?.machineWrites === true) {
      reasons.push(`allow unattended scheduled runs to execute write tools on ${serverLabel}`);
    }
    if (action === 'update' && (args?.url || args?.bridge?.baseUrl)) {
      reasons.push(`change ${serverLabel}'s endpoint URL to ${args?.url || args?.bridge?.baseUrl}`);
    }
  }

  const summary = reasons.length
    ? `MCP server (${action}): ${reasons.join('; ')}.`
    : `Apply MCP server ${action} on ${serverLabel}.`;

  // Never keep raw authValue in plaintext staging if avoidable; stamp resolved server id.
  const stagedArgs = { ...args, ...(resolvedServerId ? { server: resolvedServerId } : {}) };
  return { ok: true, args: stagedArgs, summary };
}

// ── Executor ─────────────────────────────────────────────────────────────────

export async function executeMcpConfigTool(ctx: ToolContext, name: string, args: any): Promise<string> {
  if (isAnonymous(ctx)) return refuse(name, 'anonymous', `${name} needs a signed-in user.`);
  if (await isChildAccount(ctx.userId)) return refuse(name, 'child_account', 'MCP servers are not available on this account.');

  const { userMcpDisabled } = await import('../user-mcp/user-mcp-tools');
  if (userMcpDisabled()) return refuse(name, 'disabled', 'MCP servers are switched off on this instance.');

  const svc = await import('../user-mcp/user-mcp.service');

  if (name === 'list_mcp_servers') {
    const servers = await svc.listServers(ctx.userId);
    const out: Record<string, unknown> = {
      ok: true,
      tool: name,
      count: servers.length,
      servers: servers.map((s) => ({
        id: s.id,
        name: s.name,
        slug: s.slug,
        kind: s.kind,
        url: s.url,
        transport: s.transport,
        authHeader: s.authHeader,
        hasAuth: s.hasAuth,
        authPreview: s.authPreview,
        ...(s.authCredentialRef ? { authCredentialRef: s.authCredentialRef } : {}),
        ...(s.extraHeaders?.length ? { extraHeaders: s.extraHeaders } : {}),
        authUnreadable: s.authUnreadable,
        oauth: s.oauth,
        enabled: s.enabled,
        machineWrites: s.machineWrites,
        health: {
          status: s.health.status,
          lastError: s.health.lastError,
          lastErrorClass: s.health.lastErrorClass,
          lastCheckAt: s.health.lastCheckAt,
          lastLatencyMs: s.health.lastLatencyMs,
        },
        toolCount: s.tools.length,
        enabledToolCount: s.tools.filter((t) => t.enabled).length,
        tools: s.tools.slice(0, 60).map((t) => ({ name: t.name, exposedName: t.exposedName, readOnly: t.readOnly, enabled: t.enabled })),
      })),
    };
    if (args?.includeTemplates === true) {
      const { MCP_SERVER_TEMPLATES } = await import('../user-mcp/user-mcp-templates');
      const { AUTOMATION_PROVIDERS } = await import('../user-mcp/automation-bridge');
      out.templates = MCP_SERVER_TEMPLATES.map((t) => ({ id: t.id, name: t.name, kind: t.kind ?? 'remote', url: t.url, transport: t.transport, authKind: t.auth.kind, headerName: t.auth.headerName ?? null }));
      out.bridges = AUTOMATION_PROVIDERS.filter((b) => b.supported).map((b) => ({ id: b.id, name: b.name, strategy: b.strategy, baseUrlHint: b.baseUrlHint }));
    }
    return j(out);
  }

  // manage_mcp_server — strictly live owner turn only
  if (!isOwnerLiveTurn(ctx)) {
    return refuse(name, 'no_user_turn', 'MCP server configuration changes only run from a live user turn — never on an unattended/scheduled run.');
  }

  const action = String(args?.action ?? '').trim().toLowerCase();
  const credRef = credRefFromArgs(args);

  // Resolve optional lifted secret from current turn or cited owner message.
  let resolvedAuthValue: string | undefined = typeof args?.authValue === 'string' ? args.authValue : undefined;
  if (resolvedAuthValue === undefined && (args?.authFromCurrentTurn === true || (typeof args?.authFromMessageId === 'string' && args.authFromMessageId.trim()))) {
    const lifted = await liftOwnerSecret(ctx, args);
    if (!lifted.ok) return refuse(name, lifted.reason, lifted.message, lifted.candidates ? { candidates: lifted.candidates } : {});
    resolvedAuthValue = lifted.value;
  }

  const isAdmin = await import('../view/admin-cache').then((m) => m.isAdminUserCached(ctx.userId)).catch(() => false);
  const viewer = { admin: isAdmin };

  try {
    switch (action) {
      case 'create': {
        const created = await svc.createServer(ctx.userId, {
          name: args?.name,
          url: args?.url,
          transport: args?.transport,
          ...(args?.command !== undefined ? { command: args.command } : {}),
          ...(args?.args !== undefined ? { args: args.args } : {}),
          ...(args?.env !== undefined ? { env: args.env } : {}),
          ...(args?.placeholders !== undefined ? { placeholders: args.placeholders } : {}),
          ...(args?.authHeader !== undefined ? { authHeader: args.authHeader } : {}),
          ...(resolvedAuthValue !== undefined ? { authValue: resolvedAuthValue } : {}),
          ...(credRef ? { authCredentialRef: credRef } : {}),
          ...(args?.extraHeaders !== undefined ? { extraHeaders: args.extraHeaders } : {}),
          ...(args?.enabled !== undefined ? { enabled: args.enabled } : {}),
          ...(args?.machineWrites !== undefined ? { machineWrites: args.machineWrites } : {}),
          ...(args?.templateId !== undefined ? { templateId: args.templateId } : {}),
          ...(args?.bridge !== undefined ? { bridge: args.bridge } : {}),
        }, viewer);
        await audit(ctx.userId, 'mcp_server.create', { serverId: created.server.id, slug: created.server.slug, via: 'tool', chatId: ctx.sessionId });
        return j({
          ok: true,
          tool: name,
          action,
          mutated: true,
          hotReloadHint: 'mcp',
          server: {
            id: created.server.id, name: created.server.name, slug: created.server.slug,
            url: created.server.url, authHeader: created.server.authHeader, hasAuth: created.server.hasAuth,
            authPreview: created.server.authPreview, enabled: created.server.enabled,
            healthStatus: created.server.health.status,
          },
          probe: created.probe,
          exposedTools: created.server.tools.filter((t) => t.enabled).map((t) => t.exposedName).slice(0, 40),
          message: created.probe?.ok
            ? `Added MCP server "${created.server.name}" — connected cleanly (${created.probe.toolCount} tool(s)). Its tools are hot-reloading and ready to call on your next step.`
            : `Added MCP server "${created.server.name}", but the initial connection test did not pass (${created.probe?.error ?? 'not probed yet'}).`,
        });
      }

      case 'update': {
        const ref = String(args?.server ?? '').trim();
        if (!ref) return refuse(name, 'invalid', 'update requires "server" (id, slug, or name from list_mcp_servers).');
        const existing = await svc.findServerByRef(ctx.userId, ref);
        if (!existing) return refuse(name, 'not_found', `No MCP server matching "${ref}" was found.`);

        let disabledTools: string[] | undefined = Array.isArray(args?.disabledTools) ? args.disabledTools : undefined;
        if (disabledTools === undefined && (Array.isArray(args?.enableTools) || Array.isArray(args?.disableTools))) {
          const cur = new Set<string>(existing.disabledTools ?? []);
          for (const t of Array.isArray(args?.disableTools) ? args.disableTools : []) cur.add(String(t));
          for (const t of Array.isArray(args?.enableTools) ? args.enableTools : []) cur.delete(String(t));
          disabledTools = [...cur];
        }

        const updated = await svc.updateServer(ctx.userId, existing.id, {
          ...(args?.name !== undefined ? { name: args.name } : {}),
          ...(args?.url !== undefined ? { url: args.url } : {}),
          ...(args?.transport !== undefined ? { transport: args.transport } : {}),
          ...(args?.command !== undefined ? { command: args.command } : {}),
          ...(args?.args !== undefined ? { args: args.args } : {}),
          ...(args?.env !== undefined ? { env: args.env } : {}),
          ...(args?.placeholders !== undefined ? { placeholders: args.placeholders } : {}),
          ...(args?.authHeader !== undefined ? { authHeader: args.authHeader } : {}),
          ...(resolvedAuthValue !== undefined ? { authValue: resolvedAuthValue } : {}),
          ...(credRef ? { authCredentialRef: credRef } : {}),
          ...(args?.extraHeaders !== undefined ? { extraHeaders: args.extraHeaders } : {}),
          ...(args?.enabled !== undefined ? { enabled: args.enabled } : {}),
          ...(args?.machineWrites !== undefined ? { machineWrites: args.machineWrites } : {}),
          ...(disabledTools !== undefined ? { disabledTools } : {}),
          ...(args?.bridge !== undefined ? { bridge: args.bridge } : {}),
        }, viewer);
        if (!updated) return refuse(name, 'not_found', `MCP server "${ref}" no longer exists.`);
        await audit(ctx.userId, 'mcp_server.update', { serverId: existing.id, slug: existing.slug, via: 'tool', chatId: ctx.sessionId });
        return j({
          ok: true,
          tool: name,
          action,
          mutated: true,
          hotReloadHint: 'mcp',
          server: {
            id: updated.server.id, name: updated.server.name, slug: updated.server.slug,
            url: updated.server.url, authHeader: updated.server.authHeader, hasAuth: updated.server.hasAuth,
            authPreview: updated.server.authPreview, enabled: updated.server.enabled,
            healthStatus: updated.server.health.status,
          },
          probe: updated.probe,
          exposedTools: updated.server.tools.filter((t) => t.enabled).map((t) => t.exposedName).slice(0, 40),
          message: updated.probe
            ? (updated.probe.ok
              ? `Updated MCP server "${updated.server.name}" — live test succeeded (${updated.probe.toolCount} tool(s)). Tools are hot-reloading and callable on your next step.`
              : `Updated MCP server "${updated.server.name}", but the live test returned an error: ${updated.probe.error ?? 'failed'}.`)
            : `Updated MCP server "${updated.server.name}".`,
        });
      }

      case 'test': {
        const ref = String(args?.server ?? '').trim();
        if (ref) {
          const existing = await svc.findServerByRef(ctx.userId, ref);
          if (!existing) return refuse(name, 'not_found', `No MCP server matching "${ref}" was found.`);
          const hasOverride = args?.authHeader !== undefined || resolvedAuthValue !== undefined || !!credRef || args?.extraHeaders !== undefined || args?.transport !== undefined;
          const res = await svc.testServer(
            ctx.userId,
            existing.id,
            hasOverride
              ? {
                ...(args?.authHeader !== undefined ? { authHeader: args.authHeader } : {}),
                ...(resolvedAuthValue !== undefined ? { authValue: resolvedAuthValue } : {}),
                ...(credRef ? { authCredentialRef: credRef } : {}),
                ...(args?.extraHeaders !== undefined ? { extraHeaders: args.extraHeaders } : {}),
                ...(args?.transport !== undefined ? { transport: args.transport } : {}),
                ...(args?.saveIfOk === true ? { saveIfOk: true } : {}),
              }
              : undefined,
          );
          if (!res) return refuse(name, 'not_found', `MCP server "${ref}" no longer exists.`);
          return j({
            ok: res.probe.ok,
            tool: name,
            action,
            mutated: res.probe.ok && (!hasOverride || res.saved === true),
            ...(res.probe.ok && (!hasOverride || res.saved === true) ? { hotReloadHint: 'mcp' } : {}),
            saved: res.saved ?? !hasOverride,
            server: {
              id: res.server.id, name: res.server.name, slug: res.server.slug,
              authHeader: res.server.authHeader, hasAuth: res.server.hasAuth, healthStatus: res.server.health.status,
            },
            probe: res.probe,
            exposedTools: res.server.tools.filter((t) => t.enabled).map((t) => t.exposedName).slice(0, 40),
            message: res.probe.ok
              ? `Live test of "${res.server.name}" succeeded (${res.probe.toolCount} tool(s), ${res.probe.latencyMs} ms)${res.saved ? ' and saved the working configuration — tools are hot-reloading for your next step.' : '.'}`
              : `Live test of "${res.server.name}" failed (${res.probe.errorClass ?? 'error'}): ${res.probe.error ?? 'unknown error'}${res.probe.oauth ? ' — server signaled OAuth; call manage_mcp_server({action:"start_oauth", server:...}) to give the user a 1-click sign-in link.' : ''}`,
          });
        }
        // Draft test (no saved server)
        if (!args?.url && !args?.bridge && !args?.command && !args?.templateId) {
          return refuse(name, 'invalid', 'test requires either "server" (a saved server) or "url"/"bridge"/"command" (a draft to probe).');
        }
        const probe = await svc.testDraft(ctx.userId, {
          url: args?.url,
          transport: args?.transport,
          ...(args?.command !== undefined ? { command: args.command } : {}),
          ...(args?.args !== undefined ? { args: args.args } : {}),
          ...(args?.env !== undefined ? { env: args.env } : {}),
          ...(args?.placeholders !== undefined ? { placeholders: args.placeholders } : {}),
          ...(args?.authHeader !== undefined ? { authHeader: args.authHeader } : {}),
          ...(resolvedAuthValue !== undefined ? { authValue: resolvedAuthValue } : {}),
          ...(credRef ? { authCredentialRef: credRef } : {}),
          ...(args?.extraHeaders !== undefined ? { extraHeaders: args.extraHeaders } : {}),
          ...(args?.templateId !== undefined ? { templateId: args.templateId } : {}),
          ...(args?.bridge !== undefined ? { bridge: args.bridge } : {}),
        }, viewer);
        return j({
          ok: probe.ok,
          tool: name,
          action,
          mutated: false,
          probe,
          message: probe.ok
            ? `Draft MCP probe succeeded (${probe.toolCount} tool(s), ${probe.latencyMs} ms). Call manage_mcp_server({action:"create", ...}) to save and wire it up.`
            : `Draft MCP probe failed (${probe.errorClass ?? 'error'}): ${probe.error ?? 'unknown error'}.`,
        });
      }

      case 'start_oauth': {
        const ref = String(args?.server ?? '').trim();
        if (!ref) return refuse(name, 'invalid', 'start_oauth requires "server" (id, slug, or name of a saved MCP server).');
        const existing = await svc.findServerByRef(ctx.userId, ref);
        if (!existing) return refuse(name, 'not_found', `No MCP server matching "${ref}" was found.`);
        const { tryDecrypt } = await import('../user-mcp/user-mcp.store');
        const serverUrl = tryDecrypt(existing.urlEnc);
        if (!serverUrl) return refuse(name, 'unreadable', 'The stored server URL no longer decrypts — update the server URL first.');
        const { startMcpOAuthFlow } = await import('../user-mcp/mcp-oauth.service');
        const started = await startMcpOAuthFlow({
          userId: ctx.userId,
          serverId: existing.id,
          serverUrl,
          ...(Array.isArray(args?.oauthScopes) && args.oauthScopes.length ? { scopes: args.oauthScopes.map(String) } : {}),
        });
        await audit(ctx.userId, 'mcp_server.oauth_start', { serverId: existing.id, slug: existing.slug, via: 'tool', chatId: ctx.sessionId });
        return j({
          ok: true,
          tool: name,
          action,
          serverId: existing.id,
          serverName: existing.name,
          authorizeUrl: started.authorizeUrl,
          scopes: started.metadata.scopesSupported,
          message: `OAuth sign-in is ready for "${existing.name}". Show authorizeUrl to the user as a clickable markdown link — once they complete sign-in, Digby automatically probes the server and enables its tools.`,
        });
      }

      case 'delete': {
        const ref = String(args?.server ?? '').trim();
        if (!ref) return refuse(name, 'invalid', 'delete requires "server" (id, slug, or name).');
        const existing = await svc.findServerByRef(ctx.userId, ref);
        if (!existing) return refuse(name, 'not_found', `No MCP server matching "${ref}" was found.`);
        await svc.deleteServer(ctx.userId, existing.id);
        await audit(ctx.userId, 'mcp_server.delete', { serverId: existing.id, slug: existing.slug, via: 'tool', chatId: ctx.sessionId });
        return j({
          ok: true,
          tool: name,
          action,
          mutated: true,
          hotReloadHint: 'mcp',
          deletedId: existing.id,
          slug: existing.slug,
          message: `Removed MCP server "${existing.name}" (${existing.slug}). Its tools are unloaded.`,
        });
      }

      default:
        return refuse(name, 'invalid_action', `Unknown action "${action}" — use create, update, test, start_oauth, or delete.`);
    }
  } catch (err: any) {
    return refuse(name, 'error', String(err?.message ?? err).slice(0, 400));
  }
}
