/**
 * User-defined custom tools — Zod validation schemas for `/api/digby/custom-tools`.
 */

import { z } from 'zod';
import { uuidString } from '../../../utils/zod-uuid';

const kindSchema = z.enum(['http', 'python', 'javascript']);
const methodSchema = z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const stringMap = z.record(z.string().max(100), z.string().max(8192));
const credRefSchema = z.object({
  envKey: z.string().min(1).max(64),
  label: z.string().max(32).optional(),
}).strict().nullable();

const httpSchema = z.object({
  method: methodSchema.optional(),
  baseUrl: z.string().max(2048).optional(),
  pathTemplate: z.string().max(512).optional(),
  query: stringMap.optional(),
  headers: stringMap.optional(),
  authHeader: z.string().max(100).optional(),
  authValue: z.string().max(8192).optional(),
  authCredentialRef: credRefSchema.optional(),
  secretHeaders: stringMap.optional(),
  bodyTemplate: z.string().max(16_000).nullable().optional(),
  responsePath: z.string().max(200).nullable().optional(),
  timeoutMs: z.number().int().min(1000).max(60_000).optional(),
}).strict();

const pythonSchema = z.object({
  code: z.string().max(50_000).optional(),
  timeoutSec: z.number().int().min(1).max(120).optional(),
}).strict();

const jsSchema = z.object({
  code: z.string().max(50_000).optional(),
  timeoutMs: z.number().int().min(100).max(5_000).optional(),
}).strict();

export const createCustomToolSchema = z.object({
  body: z.object({
    name: z.string().min(1).max(100),
    description: z.string().min(1).max(1000),
    kind: kindSchema,
    inputSchema: z.record(z.string(), z.unknown()).optional(),
    readOnly: z.boolean().optional(),
    machineWrites: z.boolean().optional(),
    enabled: z.boolean().optional(),
    http: httpSchema.optional(),
    python: pythonSchema.optional(),
    javascript: jsSchema.optional(),
    testArgs: z.record(z.string(), z.unknown()).optional(),
    requireTestPass: z.boolean().optional(),
  }).strict(),
});

export const updateCustomToolSchema = z.object({
  params: z.object({ id: uuidString() }),
  body: z.object({
    name: z.string().min(1).max(100).optional(),
    description: z.string().min(1).max(1000).optional(),
    kind: kindSchema.optional(),
    inputSchema: z.record(z.string(), z.unknown()).optional(),
    readOnly: z.boolean().optional(),
    machineWrites: z.boolean().optional(),
    enabled: z.boolean().optional(),
    http: httpSchema.optional(),
    python: pythonSchema.optional(),
    javascript: jsSchema.optional(),
    testArgs: z.record(z.string(), z.unknown()).optional(),
    requireTestPass: z.boolean().optional(),
  }).strict(),
});

export const testDraftCustomToolSchema = z.object({
  body: z.object({
    name: z.string().max(100).optional(),
    description: z.string().max(1000).optional(),
    kind: kindSchema,
    inputSchema: z.record(z.string(), z.unknown()).optional(),
    http: httpSchema.optional(),
    python: pythonSchema.optional(),
    javascript: jsSchema.optional(),
    testArgs: z.record(z.string(), z.unknown()).optional(),
  }).strict(),
});

export const testSavedCustomToolSchema = z.object({
  params: z.object({ id: uuidString() }),
  body: z.object({
    testArgs: z.record(z.string(), z.unknown()).optional(),
  }).strict().optional(),
});

export const customToolIdSchema = z.object({
  params: z.object({ id: uuidString() }),
});
