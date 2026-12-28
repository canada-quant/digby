/**
 * digby-mcp — shared tool-result helpers and id shapes (used by digby.ts and
 * self-operation.ts). No transport, no credential, no permission logic here.
 */

import { z } from 'zod';

// zod v4 bump (GHSA-mrhx-c7xc-m3w5): `.uuid()` tightened to RFC 9562 and would
// newly reject variant-invalid hex that v3 accepted — keep the exact v3 shape
// check (case-insensitive 8-4-4-4-12 hex) so a dependency bump never tightens
// this tool's id gate. Mirrors backend/src/utils/zod-uuid.ts (main product line).
export const UUID_SHAPE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const uuid = (label: string) =>
  z.string().regex(UUID_SHAPE, `Invalid ${label} ID`);

/** A uuid OR a unique ≥8-character hex prefix (schedules / todos — the SAME rule as platform.validation idOrPrefixParam). */
export const uuidOrPrefix = (label: string) =>
  z.string().refine((v) => UUID_SHAPE.test(v) || /^[0-9a-f]{8,}$/i.test(v), `Invalid ${label} ID (a uuid or a unique ≥8-character hex prefix)`);

export type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

/** Compact text rendering: a one-line summary followed by the REST JSON. */
export function ok(summary: string, data?: unknown): ToolResult {
  const text = data === undefined ? summary : `${summary}\n\n${JSON.stringify(data, null, 1)}`;
  return { content: [{ type: 'text' as const, text }] };
}

/** Failure surface: the clear, actionable message from the API layer, flagged as an MCP error. */
export function fail(err: any): ToolResult {
  return { content: [{ type: 'text' as const, text: err?.message || String(err) }], isError: true };
}

/** Wrap a handler so rejections become isError tool results instead of transport errors. */
export const guard = <A>(fn: (args: A) => Promise<ToolResult>) => {
  return async (args: A): Promise<ToolResult> => {
    try {
      return await fn(args);
    } catch (err: any) {
      return fail(err);
    }
  };
};
