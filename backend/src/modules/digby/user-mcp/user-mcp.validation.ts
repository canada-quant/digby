/**
 * User-added MCP servers (ticket e294f9a4) — zod shapes for the
 * /api/digby/mcp-servers REST surface. Shape-only; the business rules
 * (URL policy, header names, the per-user cap) live in user-mcp.service.ts so
 * they answer precise 400 messages. Convention: { body } objects consumed by
 * middleware/validate.
 */

import { z } from 'zod';
import { uuidString } from '../../../utils/zod-uuid';

const transport = z.enum(['auto', 'streamable_http', 'sse', 'stdio']);

const extraHeadersSchema = z.record(z.string().min(1).max(100), z.string().max(8192)).refine((m) => Object.keys(m).length <= 10, 'At most 10 extra headers').optional();

const serverFields = {
  name: z.string().max(200),
  url: z.string().max(2048),
  transport: transport.optional(),
  authHeader: z.string().max(100).optional(),
  authValue: z.string().max(8192).optional(),
  extraHeaders: extraHeadersSchema,
  enabled: z.boolean().optional(),
  machineWrites: z.boolean().optional(),
  templateId: z.string().max(64).nullable().optional(),
  // STDIO (owner gap audit #12): a LOCAL server — the command to spawn and its
  // args. The command runs with an args ARRAY (never a shell string), so no
  // injection surface; the args are bounded (16 × 512 chars) against a
  // pathological paste.
  command: z.string().max(512).optional(),
  args: z.array(z.string().max(512)).max(16).optional(),
  // AGT-7: a local server's NON-secret environment (its secret travels in
  // authValue, stored encrypted), a local template's placeholder values, and
  // the automation bridge (provider + base URL + n8n MCP path / Node-RED prefix).
  env: z.record(z.string().max(64), z.string().max(2048)).optional(),
  placeholders: z.record(z.string().max(40), z.string().max(512)).optional(),
  bridge: z.object({
    provider: z.enum(['n8n', 'node_red', 'activepieces']),
    baseUrl: z.string().max(2048),
    path: z.string().max(512).nullable().optional(),
    prefix: z.string().max(120).nullable().optional(),
  }).strict().optional(),
};

export const createUserMcpServerSchema = z.object({
  body: z.object(serverFields).strict(),
});

export const updateUserMcpServerSchema = z.object({
  body: z.object({
    name: serverFields.name.optional(),
    url: serverFields.url.optional(),
    transport: serverFields.transport,
    authHeader: serverFields.authHeader,
    authValue: serverFields.authValue,
    extraHeaders: serverFields.extraHeaders,
    enabled: serverFields.enabled,
    machineWrites: serverFields.machineWrites,
    command: serverFields.command,
    args: serverFields.args,
    env: serverFields.env,
    placeholders: serverFields.placeholders,
    bridge: z.object({
      baseUrl: z.string().max(2048).optional(),
      path: z.string().max(512).nullable().optional(),
      prefix: z.string().max(120).nullable().optional(),
    }).strict().optional(),
    disabledTools: z.array(z.string().max(200)).max(500).optional(),
  }).strict(),
  params: z.object({ id: uuidString() }),
});

export const testDraftUserMcpServerSchema = z.object({
  body: z.object({
    url: serverFields.url.optional(),
    transport: serverFields.transport,
    authHeader: serverFields.authHeader,
    authValue: serverFields.authValue,
    extraHeaders: serverFields.extraHeaders,
    command: serverFields.command,
    args: serverFields.args,
    templateId: serverFields.templateId,
    env: serverFields.env,
    placeholders: serverFields.placeholders,
    bridge: serverFields.bridge,
  }).strict(),
});

export const userMcpServerIdSchema = z.object({
  params: z.object({ id: uuidString() }),
});

export const testSavedUserMcpServerSchema = z.object({
  params: z.object({ id: uuidString() }),
  body: z.object({
    transport: serverFields.transport,
    authHeader: serverFields.authHeader,
    authValue: serverFields.authValue,
    extraHeaders: serverFields.extraHeaders,
    saveIfOk: z.boolean().optional(),
  }).strict().optional(),
});

export const startMcpOAuthSchema = z.object({
  params: z.object({ id: uuidString() }),
  body: z.object({
    clientId: z.string().min(1).max(512).optional(),
    scopes: z.array(z.string().min(1).max(200)).max(50).optional(),
  }).strict().optional(),
});

export const readMcpResourceSchema = z.object({
  params: z.object({ id: uuidString() }),
  body: z.object({
    uri: z.string().min(1).max(2048),
  }).strict(),
});

export const getMcpPromptSchema = z.object({
  params: z.object({ id: uuidString() }),
  body: z.object({
    name: z.string().min(1).max(256),
    arguments: z.record(z.string(), z.string().max(4000)).optional(),
  }).strict(),
});
