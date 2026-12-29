/**
 * User-defined custom tools — persistence in `context-store` (table "store"),
 * zero Prisma migration required.
 *
 *   ['user-custom-tools'] key `<userId>:<toolId>` -> StoredCustomTool
 *
 * Sensitive fields (HTTP `baseUrl` which may hold a path token, primary auth
 * header value, and secret headers) are AES-256-GCM encrypted at rest with a
 * domain-separated key derived from `JWT_SECRET` ("digby-user-custom-tools:").
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';
import prisma from '../../../config/database';
import { storeGet, storePut, storeDelete } from '../memory/context-store';

export const CUSTOM_TOOLS_NS = ['user-custom-tools'];
const CUSTOM_TOOLS_NS_PATH = 'user-custom-tools';

export const customToolRowKey = (userId: string, toolId: string): string => `${userId}:${toolId}`;

export type CustomToolKind = 'http' | 'python' | 'javascript';
export type CustomHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface StoredCustomToolHttpConfig {
  method: CustomHttpMethod;
  /** Encrypted canonical base URL (origin + optional fixed base path; no placeholders allowed). */
  baseUrlEnc: string;
  /** Redacted display form of `baseUrl` (safe for views and logs). */
  baseUrlDisplay: string;
  /** Path template appended to baseUrl (empty or starts with `/`; `{{arg}}` values are URL-encoded). */
  pathTemplate: string;
  /** Optional query parameters (values may contain `{{arg}}` placeholders). */
  query?: Record<string, string>;
  /** Optional non-secret headers (values may contain `{{arg}}` placeholders). */
  headers?: Record<string, string>;
  /** Primary auth header name ('' = none). */
  authHeader?: string;
  /** Encrypted primary auth header value (null = none). */
  authEnc?: string | null;
  /** Masked preview ("••••abcd") of primary auth value. */
  authPreview?: string | null;
  /** Live reference to a CodingCredential (resolved at call time so rotation/deletion stay atomic). */
  authCredentialRef?: { envKey: string; label?: string } | null;
  /** Optional additional encrypted secret headers (never echoed). */
  secretHeadersEnc?: Record<string, string> | null;
  /** Masked previews for `secretHeadersEnc`. */
  secretHeadersPreview?: Record<string, string | null> | null;
  /** Optional request body template (JSON or text with `{{arg}}` interpolation). */
  bodyTemplate?: string | null;
  /** Optional dotted path into JSON response body (e.g. "data.items"). */
  responsePath?: string | null;
  /** Request timeout in ms (1,000..60,000; default 30,000). */
  timeoutMs?: number;
}

export interface StoredCustomToolPythonConfig {
  /** Python 3 source executed in Digby's isolated no-network chat-python-sandbox. */
  code: string;
  /** Wall-clock timeout in seconds (1..120; default 30). */
  timeoutSec?: number;
}

export interface StoredCustomToolJavaScriptConfig {
  /** Pure JS transform source executed in an isolated worker_threads + node:vm sandbox (no env/network/fs). */
  code: string;
  /** Wall-clock timeout in ms (100..5,000; default 3,000). */
  timeoutMs?: number;
}

export interface StoredCustomTool {
  id: string;
  userId: string;
  name: string;
  slug: string;
  description: string;
  kind: CustomToolKind;
  inputSchema: Record<string, unknown>;
  /** True when the tool does not mutate external systems (permission mode & machine gating apply when false). */
  readOnly: boolean;
  /** Allow calling this mutating tool on unattended (machine) runs. Default false. */
  machineWrites: boolean;
  enabled: boolean;
  revision: number;
  http?: StoredCustomToolHttpConfig | null;
  python?: StoredCustomToolPythonConfig | null;
  javascript?: StoredCustomToolJavaScriptConfig | null;
  lastTestOk: boolean | null;
  lastTestAt: string | null;
  lastTestError: string | null;
  callsOk: number;
  callsFailed: number;
  lastCallAt: string | null;
  createdAt: string;
  updatedAt: string;
}

// ── Encryption ───────────────────────────────────────────────────────────────

const ALGO = 'aes-256-gcm';

function secretKey(): Buffer {
  const secret = process.env.JWT_SECRET || '';
  if (!secret) throw new Error('JWT_SECRET is not set');
  return createHash('sha256').update(`digby-user-custom-tools:${secret}`).digest();
}

export function encryptCustomToolSecret(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGO, secretKey(), iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), enc]).toString('base64');
}

export function decryptCustomToolSecret(ciphertext: string): string {
  const buf = Buffer.from(ciphertext, 'base64');
  const decipher = createDecipheriv(ALGO, secretKey(), buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  return decipher.update(buf.subarray(28)).toString('utf8') + decipher.final('utf8');
}

export function tryDecryptCustomToolSecret(ciphertext: string | null | undefined): string | null {
  if (!ciphertext) return null;
  try { return decryptCustomToolSecret(ciphertext); } catch { return null; }
}

// ── Store operations ─────────────────────────────────────────────────────────

function asTool(v: unknown): StoredCustomTool | null {
  if (!v || typeof v !== 'object') return null;
  const t = v as StoredCustomTool;
  return typeof t.id === 'string' && typeof t.userId === 'string' && typeof t.slug === 'string' && typeof t.kind === 'string' ? t : null;
}

export async function listUserCustomTools(userId: string): Promise<StoredCustomTool[]> {
  const rows = await prisma.contextStoreEntry.findMany({
    where: { namespacePath: CUSTOM_TOOLS_NS_PATH, key: { startsWith: `${userId}:` } },
    select: { value: true },
  });
  return rows
    .map((r) => asTool(r.value))
    .filter((t): t is StoredCustomTool => !!t && t.userId === userId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function getUserCustomTool(userId: string, toolId: string): Promise<StoredCustomTool | null> {
  const t = asTool(await storeGet<StoredCustomTool>(CUSTOM_TOOLS_NS, customToolRowKey(userId, toolId)));
  return t && t.userId === userId ? t : null;
}

export async function putUserCustomTool(tool: StoredCustomTool): Promise<void> {
  await storePut(CUSTOM_TOOLS_NS, customToolRowKey(tool.userId, tool.id), tool as unknown as Record<string, unknown>);
}

export async function deleteUserCustomTool(userId: string, toolId: string): Promise<void> {
  await storeDelete(CUSTOM_TOOLS_NS, customToolRowKey(userId, toolId));
}

/** Atomically merge stats/test-outcome fields without clobbering concurrent config edits. */
export async function mergeCustomToolStats(userId: string, toolId: string, patch: Partial<Pick<StoredCustomTool, 'lastTestOk' | 'lastTestAt' | 'lastTestError' | 'callsOk' | 'callsFailed' | 'lastCallAt'>>): Promise<void> {
  const key = customToolRowKey(userId, toolId);
  const json = JSON.stringify(patch);
  await prisma.$executeRaw`UPDATE "store" SET "value" = "value" || ${json}::jsonb, "updated_at" = now() WHERE "namespace_path" = ${CUSTOM_TOOLS_NS_PATH} AND "key" = ${key}`;
}
