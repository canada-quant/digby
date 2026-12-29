/**
 * Agent tools for building, testing, persisting, wiring, and managing user-defined
 * non-MCP custom tools (`ctool_<slug>` — HTTP REST/GraphQL APIs, isolated Python,
 * and isolated Worker+VM JavaScript):
 *
 *   - `list_custom_tools`   (READ, never gated)
 *   - `manage_custom_tool`  (MUTATING, live-user-turn only; conditional confirmation
 *                            card for authFromCredential, machineWrites:true, baseUrl
 *                            changes on credentialed HTTP tools, and delete)
 *
 * Import-light leaf: statically imports only types and pure leaves.
 */

import type { ToolContext } from '../coding/tools';
import { isUserCustomToolsDisabled, USER_CUSTOM_TOOLS_DISABLED_MESSAGE } from '../custom-tools/custom-tool-names';

const isOwnerLiveTurn = (ctx: ToolContext): boolean =>
  !!ctx.userTurnAt && ctx.machineTriggered !== true && ctx.ownerDispatch !== true;

export const CUSTOM_TOOL_MGMT_NAMES = ['list_custom_tools', 'manage_custom_tool'] as const;

const CONFIRMATION_ID_PARAM = {
  type: 'string',
  description: 'Omit on the first call. If the call returned needsConfirmation, re-call with just this confirmationId after the user confirms in a new message.',
};

export const CUSTOM_TOOL_MGMT_SCHEMA = [
  {
    type: 'function' as const,
    function: {
      name: 'list_custom_tools',
      description: 'List the user\'s custom non-MCP tools (id, name, slug, exposedName ctool_<slug>, kind http|python|javascript, description, inputSchema, readOnly, enabled, HTTP baseUrl/auth previews, last test status, call counts). Never returns raw secrets. Read-only, never gated.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'manage_custom_tool',
      description: 'Build, live-test, wire up, update, or remove a persistent non-MCP custom tool (callable as ctool_<slug> across chats and coding runs). Supports kind:"http" (fixed HTTPS baseUrl + pathTemplate/query/headers/bodyTemplate/responsePath + encrypted auth), kind:"python" (isolated Python 3 sandbox), and kind:"javascript" (isolated worker VM). Live user turn only. Pass testArgs to verify immediately (requireTestPass:true blocks saving if the test fails). Newly saved tools hot-reload immediately in this run. Attaching a vaulted credential (authFromCredential), setting machineWrites:true, changing a credentialed HTTP baseUrl, or deleting stages a confirmation card.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['create', 'update', 'test', 'delete'], description: 'Operation to perform.' },
          tool: { type: 'string', description: 'For update/test/delete: tool id, slug, ctool_<slug>, or name from list_custom_tools.' },
          name: { type: 'string', description: 'Display name (required for create).' },
          description: { type: 'string', description: 'What the tool does and when to call it (required for create).' },
          kind: { type: 'string', enum: ['http', 'python', 'javascript'], description: 'Execution backend.' },
          inputSchema: { type: 'object', description: 'JSON Schema object describing the tool\'s parameters.' },
          readOnly: { type: 'boolean', description: 'true = does not modify external data (defaults true for GET/python/javascript, false for mutating HTTP).' },
          machineWrites: { type: 'boolean', description: 'Allow calling this mutating tool on unattended runs (true stages a confirmation card).' },
          enabled: { type: 'boolean', description: 'Enable or pause offering this tool.' },
          http: {
            type: 'object',
            description: 'HTTP config for kind:"http". baseUrl must be a fixed HTTPS URL with no {{placeholders}}.',
            properties: {
              method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
              baseUrl: { type: 'string' },
              pathTemplate: { type: 'string', description: 'Path starting with "/"; {{arg}} placeholders are URL-encoded.' },
              query: { type: 'object', additionalProperties: { type: 'string' } },
              headers: { type: 'object', additionalProperties: { type: 'string' } },
              authHeader: { type: 'string', description: 'Primary auth header name (e.g. "X-API-KEY", "Authorization").' },
              authValue: { type: 'string', description: 'Primary auth value ("" clears; encrypted at rest, never echoed).' },
              authFromCurrentTurn: { type: 'boolean', description: 'Lift the auth value server-side from the user\'s message in this turn.' },
              authFromMessageId: { type: 'string', description: 'Lift the auth value server-side from an earlier owner-typed message id.' },
              authFromCredential: { type: 'string', description: 'Env var name of an encrypted Coding Credential to reference live (stages confirmation card).' },
              authCredentialLabel: { type: 'string', description: 'Optional credential label.' },
              secretHeaders: { type: 'object', additionalProperties: { type: 'string' }, description: 'Additional encrypted headers ("" clears on update).' },
              bodyTemplate: { type: 'string', description: 'JSON or text body template with {{arg}} placeholders.' },
              responsePath: { type: 'string', description: 'Optional dotted JSON path to extract (e.g. "data.items").' },
              timeoutMs: { type: 'number', description: 'Timeout in ms (1000-60000).' },
            },
          },
          python: {
            type: 'object',
            description: 'Python config for kind:"python". Read TOOL_ARGS / args or define def run(args):.',
            properties: {
              code: { type: 'string' },
              timeoutSec: { type: 'number', description: 'Timeout in seconds (1-120).' },
            },
          },
          javascript: {
            type: 'object',
            description: 'JavaScript config for kind:"javascript". Read args or define function run(args) { return ... }.',
            properties: {
              code: { type: 'string' },
              timeoutMs: { type: 'number', description: 'Timeout in ms (100-5000).' },
            },
          },
          testArgs: { type: 'object', description: 'Arguments to run a live self-test with during create/update/test.' },
          requireTestPass: { type: 'boolean', description: 'true = refuse saving if the live self-test fails.' },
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

function credRefFromHttp(http: any): { envKey: string; label?: string } | null {
  const raw = typeof http?.authFromCredential === 'string' ? http.authFromCredential.trim() : '';
  if (!raw) return null;
  const label = typeof http?.authCredentialLabel === 'string' ? http.authCredentialLabel.trim() : '';
  return { envKey: raw.toUpperCase(), ...(label ? { label } : {}) };
}

/** Pure synchronous gate check: does this `manage_custom_tool` call need an explicit owner card? */
export function customToolNeedsCard(args: any): boolean {
  const action = String(args?.action ?? '').trim().toLowerCase();
  if (action === 'delete') return true;
  if (args?.machineWrites === true) return true;
  if (credRefFromHttp(args?.http)) return true;
  if (action === 'update' && typeof args?.http?.baseUrl === 'string' && args.http.baseUrl.trim() !== '') return true;
  return false;
}

export function customToolArgsForLog(args: any): string {
  return JSON.stringify({
    action: args?.action,
    tool: args?.tool,
    name: args?.name,
    kind: args?.kind,
    machineWrites: args?.machineWrites,
    authFromCredential: args?.http?.authFromCredential ? String(args.http.authFromCredential).toUpperCase() : undefined,
    hasAuthValue: typeof args?.http?.authValue === 'string' && args.http.authValue.length > 0,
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
  } catch { /* non-fatal */ }
}

async function liftHttpSecret(
  ctx: ToolContext,
  http: any,
): Promise<{ ok: true; value: string } | { ok: false; reason: string; message: string; candidates?: unknown }> {
  const { extractSecretForHandoff } = await import('./secret-handoff-tools');
  const fromId = typeof http?.authFromMessageId === 'string' ? http.authFromMessageId.trim() : '';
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
  const rawHeader = String(http?.authHeader || '').trim();
  const headerHint = (rawHeader || 'API_KEY').replace(/[^A-Za-z0-9_]+/g, '_').toUpperCase();
  const res = extractSecretForHandoff(sourceText, headerHint, null);
  if (res.ok) return { ok: true, value: res.value };
  if (res.reason === 'ambiguous') {
    return { ok: false, reason: 'ambiguous_secret', message: 'Multiple secret-shaped values found in that message.', candidates: res.candidates };
  }
  if (rawHeader && /^[A-Za-z0-9-]+$/.test(rawHeader)) {
    const escaped = rawHeader.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = sourceText.match(new RegExp(`(?:^|[\\s(\`"'])${escaped}\\s*[:=]\\s*["'\`]?((?:(?:Bearer|Basic|Token)\\s+)?[^\\s"'\\\`\\n\\r]{8,256})["'\`]?`, 'i'));
    const candidate = m?.[1]?.trim();
    if (candidate && !/^(?:process\.env\.|\$|<|\[REDACTED|\{\{|\*|•)/i.test(candidate)) {
      return { ok: true, value: candidate };
    }
  }
  return { ok: false, reason: 'no_secret_found', message: 'No API key or token was detected in that message.' };
}

// ── Staging hook ─────────────────────────────────────────────────────────────

export async function stageCustomToolCard(
  ctx: ToolContext,
  args: any,
): Promise<{ ok: true; args: any; summary: string } | { ok: false; error: string }> {
  const toolName = 'manage_custom_tool';
  if (isUserCustomToolsDisabled()) return { ok: false, error: refuse(toolName, 'disabled', USER_CUSTOM_TOOLS_DISABLED_MESSAGE) };
  if (isAnonymous(ctx)) return { ok: false, error: refuse(toolName, 'anonymous', 'Managing custom tools needs a signed-in user.') };
  if (!isOwnerLiveTurn(ctx)) return { ok: false, error: refuse(toolName, 'no_user_turn', 'Custom tool changes require a live user turn. Nothing was staged.') };
  if (await isChildAccount(ctx.userId)) return { ok: false, error: refuse(toolName, 'child_account', 'Custom tools are not available on this account.') };

  const action = String(args?.action ?? '').trim().toLowerCase();
  const svc = await import('../custom-tools/custom-tools.service');
  const credRef = credRefFromHttp(args?.http);

  if (credRef) {
    const creds = await import('../coding/credentials.service');
    const envMap = await creds.getCredentialEnv(ctx.userId).catch(() => ({} as Record<string, string>));
    const injected = credRef.label
      ? creds.injectedKeyFor(credRef.envKey, creds.normalizeLabel(credRef.label))
      : credRef.envKey;
    if (!envMap[injected]) {
      return { ok: false, error: refuse(toolName, 'credential_not_found', `Coding credential "${injected}" was not found in Account → Coding → Credentials. Nothing was staged.`) };
    }
  }

  let resolvedId: string | undefined;
  let label = String(args?.name || args?.tool || 'custom tool');
  let targetUrl = typeof args?.http?.baseUrl === 'string' ? args.http.baseUrl.trim() : '';

  if (action === 'update' || action === 'delete' || (action === 'test' && args?.tool)) {
    const ref = String(args?.tool ?? '').trim();
    if (!ref) return { ok: false, error: refuse(toolName, 'invalid', `action "${action}" requires "tool" (id, slug, or name). Nothing was staged.`) };
    const existing = await svc.findCustomToolByRef(ctx.userId, ref).catch(() => null);
    if (!existing) return { ok: false, error: refuse(toolName, 'not_found', `No custom tool matching "${ref}" was found. Nothing was staged.`) };
    resolvedId = existing.id;
    label = `"${existing.name}" (ctool_${existing.slug})`;
    if (!targetUrl && existing.http?.baseUrlDisplay) targetUrl = existing.http.baseUrlDisplay;
  }

  const reasons: string[] = [];
  if (action === 'delete') {
    reasons.push(`permanently delete custom tool ${label}`);
  } else {
    if (credRef) {
      const header = String(args?.http?.authHeader || 'Authorization');
      reasons.push(`send encrypted coding credential ${credRef.envKey}${credRef.label ? ` (${credRef.label})` : ''} via header "${header}" to ${targetUrl || label}`);
    }
    if (args?.machineWrites === true) {
      reasons.push(`allow unattended scheduled runs to execute write calls on ${label}`);
    }
    if (action === 'update' && args?.http?.baseUrl) {
      reasons.push(`change ${label}'s HTTP baseUrl to ${args.http.baseUrl}`);
    }
  }

  const summary = reasons.length
    ? `Custom tool (${action}): ${reasons.join('; ')}.`
    : `Apply custom tool ${action} on ${label}.`;

  return { ok: true, args: { ...args, ...(resolvedId ? { tool: resolvedId } : {}) }, summary };
}

// ── Executor ─────────────────────────────────────────────────────────────────

async function normalizeHttpInput(ctx: ToolContext, rawHttp: any): Promise<{ ok: true; http: any } | { ok: false; refusal: string }> {
  if (!rawHttp || typeof rawHttp !== 'object') return { ok: true, http: undefined };
  const credRef = credRefFromHttp(rawHttp);
  let authValue: string | undefined = typeof rawHttp.authValue === 'string' ? rawHttp.authValue : undefined;
  if (authValue === undefined && (rawHttp.authFromCurrentTurn === true || (typeof rawHttp.authFromMessageId === 'string' && rawHttp.authFromMessageId.trim()))) {
    const lifted = await liftHttpSecret(ctx, rawHttp);
    if (!lifted.ok) {
      return { ok: false, refusal: refuse('manage_custom_tool', lifted.reason, lifted.message, lifted.candidates ? { candidates: lifted.candidates } : {}) };
    }
    authValue = lifted.value;
  }
  const { authFromCurrentTurn: _a, authFromMessageId: _b, authFromCredential: _c, authCredentialLabel: _d, ...rest } = rawHttp;
  return {
    ok: true,
    http: {
      ...rest,
      ...(authValue !== undefined ? { authValue } : {}),
      ...(credRef ? { authCredentialRef: credRef } : {}),
    },
  };
}

export async function executeCustomToolMgmt(ctx: ToolContext, name: string, args: any): Promise<string> {
  if (isUserCustomToolsDisabled()) return refuse(name, 'disabled', USER_CUSTOM_TOOLS_DISABLED_MESSAGE);
  if (isAnonymous(ctx)) return refuse(name, 'anonymous', `${name} needs a signed-in user.`);
  if (await isChildAccount(ctx.userId)) return refuse(name, 'child_account', 'Custom tools are not available on this account.');

  const svc = await import('../custom-tools/custom-tools.service');

  if (name === 'list_custom_tools') {
    const tools = await svc.listCustomTools(ctx.userId);
    return j({ ok: true, tool: name, count: tools.length, tools });
  }

  if (!isOwnerLiveTurn(ctx)) {
    return refuse(name, 'no_user_turn', 'Custom tool mutations only run from a live user turn — never on an unattended/scheduled run.');
  }

  const action = String(args?.action ?? '').trim().toLowerCase();
  const httpPrep = await normalizeHttpInput(ctx, args?.http);
  if (!httpPrep.ok) return httpPrep.refusal;

  const testArgs = args?.testArgs && typeof args.testArgs === 'object' && !Array.isArray(args.testArgs)
    ? args.testArgs as Record<string, unknown>
    : undefined;

  try {
    switch (action) {
      case 'create': {
        const res = await svc.createCustomTool(
          ctx.userId,
          {
            name: args?.name,
            description: args?.description,
            kind: args?.kind,
            inputSchema: args?.inputSchema,
            readOnly: args?.readOnly,
            machineWrites: args?.machineWrites,
            enabled: args?.enabled,
            ...(httpPrep.http ? { http: httpPrep.http } : {}),
            ...(args?.python ? { python: args.python } : {}),
            ...(args?.javascript ? { javascript: args.javascript } : {}),
          },
          { ...(testArgs !== undefined ? { testArgs } : {}), requireTestPass: args?.requireTestPass === true, chatId: ctx.sessionId },
        );
        if (res.saved) {
          await audit(ctx.userId, 'custom_tool.create', { toolId: res.tool.id, slug: res.tool.slug, kind: res.tool.kind, via: 'tool', chatId: ctx.sessionId });
        }
        return j({
          ok: res.saved && (res.testResult === null || res.testResult.ok),
          tool: name,
          action,
          saved: res.saved,
          mutated: res.saved,
          ...(res.saved ? { hotReloadHint: 'custom_tools' } : {}),
          customTool: res.tool,
          testResult: res.testResult,
          message: res.saved
            ? `Created custom tool "${res.tool.name}" as ${res.tool.exposedName} (${res.tool.kind})${res.testResult ? (res.testResult.ok ? ` — self-test passed (${res.testResult.latencyMs} ms)` : ` — saved, but self-test failed: ${res.testResult.error}`) : ''}. It is hot-reloading and callable as ${res.tool.exposedName} on your next step.`
            : `Draft custom tool failed self-test (${res.testResult?.error ?? 'error'}) and was NOT saved (requireTestPass:true). Fix the definition and retry.`,
        });
      }

      case 'update': {
        const ref = String(args?.tool ?? '').trim();
        if (!ref) return refuse(name, 'invalid', 'update requires "tool" (id, slug, ctool_<slug>, or name).');
        const existing = await svc.findCustomToolByRef(ctx.userId, ref);
        if (!existing) return refuse(name, 'not_found', `No custom tool matching "${ref}" was found.`);
        const res = await svc.updateCustomTool(
          ctx.userId,
          existing.id,
          {
            ...(args?.name !== undefined ? { name: args.name } : {}),
            ...(args?.description !== undefined ? { description: args.description } : {}),
            ...(args?.kind !== undefined ? { kind: args.kind } : {}),
            ...(args?.inputSchema !== undefined ? { inputSchema: args.inputSchema } : {}),
            ...(args?.readOnly !== undefined ? { readOnly: args.readOnly } : {}),
            ...(args?.machineWrites !== undefined ? { machineWrites: args.machineWrites } : {}),
            ...(args?.enabled !== undefined ? { enabled: args.enabled } : {}),
            ...(httpPrep.http ? { http: httpPrep.http } : {}),
            ...(args?.python ? { python: args.python } : {}),
            ...(args?.javascript ? { javascript: args.javascript } : {}),
          },
          { ...(testArgs !== undefined ? { testArgs } : {}), requireTestPass: args?.requireTestPass === true, chatId: ctx.sessionId },
        );
        if (!res) return refuse(name, 'not_found', `Custom tool "${ref}" no longer exists.`);
        if (res.saved) {
          await audit(ctx.userId, 'custom_tool.update', { toolId: existing.id, slug: existing.slug, revision: res.tool.revision, via: 'tool', chatId: ctx.sessionId });
        }
        return j({
          ok: res.saved && (res.testResult === null || res.testResult.ok),
          tool: name,
          action,
          saved: res.saved,
          mutated: res.saved,
          ...(res.saved ? { hotReloadHint: 'custom_tools' } : {}),
          customTool: res.tool,
          testResult: res.testResult,
          message: res.saved
            ? `Updated custom tool "${res.tool.name}" (${res.tool.exposedName}, rev ${res.tool.revision}). Reloaded for your next step.`
            : `Updated draft failed self-test (${res.testResult?.error ?? 'error'}) and was NOT saved.`,
        });
      }

      case 'test': {
        const ref = String(args?.tool ?? '').trim();
        if (ref) {
          const existing = await svc.findCustomToolByRef(ctx.userId, ref);
          if (!existing) return refuse(name, 'not_found', `No custom tool matching "${ref}" was found.`);
          const res = await svc.testSavedCustomTool(ctx.userId, existing.id, testArgs ?? {}, { chatId: ctx.sessionId });
          if (!res) return refuse(name, 'not_found', `Custom tool "${ref}" no longer exists.`);
          return j({
            ok: res.testResult.ok,
            tool: name,
            action,
            mutated: false,
            customTool: res.tool,
            testResult: res.testResult,
            message: res.testResult.ok
              ? `Test of ${res.tool.exposedName} passed (${res.testResult.latencyMs} ms).`
              : `Test of ${res.tool.exposedName} failed: ${res.testResult.error ?? 'unknown error'}.`,
          });
        }
        const testResult = await svc.testDraftCustomTool(
          ctx.userId,
          {
            name: args?.name,
            description: args?.description,
            kind: args?.kind,
            inputSchema: args?.inputSchema,
            ...(httpPrep.http ? { http: httpPrep.http } : {}),
            ...(args?.python ? { python: args.python } : {}),
            ...(args?.javascript ? { javascript: args.javascript } : {}),
          },
          testArgs ?? {},
          { chatId: ctx.sessionId },
        );
        return j({
          ok: testResult.ok,
          tool: name,
          action,
          mutated: false,
          testResult,
          message: testResult.ok
            ? `Draft custom tool test passed (${testResult.latencyMs} ms). Call manage_custom_tool({action:"create", ...}) to save and wire it up.`
            : `Draft custom tool test failed: ${testResult.error ?? 'unknown error'}.`,
        });
      }

      case 'delete': {
        const ref = String(args?.tool ?? '').trim();
        if (!ref) return refuse(name, 'invalid', 'delete requires "tool" (id, slug, or name).');
        const existing = await svc.findCustomToolByRef(ctx.userId, ref);
        if (!existing) return refuse(name, 'not_found', `No custom tool matching "${ref}" was found.`);
        await svc.deleteCustomTool(ctx.userId, existing.id);
        await audit(ctx.userId, 'custom_tool.delete', { toolId: existing.id, slug: existing.slug, via: 'tool', chatId: ctx.sessionId });
        return j({
          ok: true,
          tool: name,
          action,
          mutated: true,
          hotReloadHint: 'custom_tools',
          deletedId: existing.id,
          slug: existing.slug,
          message: `Deleted custom tool "${existing.name}" (ctool_${existing.slug}).`,
        });
      }

      default:
        return refuse(name, 'invalid_action', `Unknown action "${action}" — use create, update, test, or delete.`);
    }
  } catch (err: any) {
    return refuse(name, 'error', String(err?.message ?? err).slice(0, 400));
  }
}
