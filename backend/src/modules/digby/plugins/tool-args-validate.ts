/**
 * ENG-9 — check a hook's rewritten arguments against the tool's OWN argument
 * schema (the JSON schema the model is offered), with zod's JSON-schema
 * converter — no new dependency. Pure; compiled schemas are cached per schema
 * object.
 *
 * Returns null when the arguments are acceptable, else a one-line problem. A
 * tool with no schema, or a schema the converter cannot compile, cannot have
 * its rewrite checked — that is a problem too (the caller denies the call:
 * a rewrite is only ever honoured when it is known to fit).
 */

import { z } from 'zod';

type Compiled = { ok: true; schema: z.ZodType } | { ok: false; error: string };
const compiled = new WeakMap<object, Compiled>();

export function validateToolArgs(schema: unknown, args: Record<string, unknown>): string | null {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return 'the tool has no argument schema to check a rewrite against';
  let c = compiled.get(schema);
  if (!c) {
    try {
      c = { ok: true, schema: z.fromJSONSchema(schema as any) };
    } catch (err: any) {
      c = { ok: false, error: String(err?.message ?? err).slice(0, 120) };
    }
    compiled.set(schema, c);
  }
  if (!c.ok) return `the tool's argument schema could not be compiled (${c.error})`;
  const r = c.schema.safeParse(args);
  if (r.success) return null;
  const issue = r.error.issues[0];
  const where = issue?.path?.length ? `${issue.path.map(String).join('.')}: ` : '';
  return `${where}${issue?.message ?? 'invalid arguments'}`.slice(0, 200);
}
