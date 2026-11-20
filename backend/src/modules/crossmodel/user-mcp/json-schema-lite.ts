/**
 * AGT-7 — argument validation for BRIDGED automation flows.
 *
 * A bridged flow (an n8n workflow tool, a Node-RED HTTP endpoint) runs real
 * automation on the operator's network, so Digby checks the model's arguments
 * against the flow's declared input schema BEFORE it calls the flow: a missing
 * required field, a wrong type or an unknown key (when the schema closes the
 * object) comes back to the model as a precise refusal it can fix, and nothing
 * reaches the automation tool.
 *
 * A deliberately SMALL JSON Schema subset — the shapes MCP tool schemas and
 * hand-written flow schemas actually use: type (incl. arrays of types),
 * properties / required / additionalProperties, items, enum, const,
 * minLength / maxLength, minimum / maximum, minItems / maxItems. Keywords it
 * does not know are ignored (never a false refusal). Bounded depth.
 *
 * PURE: no imports.
 */

export type ArgCheck = { ok: true } | { ok: false; errors: string[] };

const MAX_DEPTH = 12;
const MAX_ERRORS = 8;

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
}

function matchesType(v: unknown, t: string): boolean {
  const actual = typeOf(v);
  if (t === 'number') return actual === 'number' || actual === 'integer';
  return actual === t;
}

function walk(schema: any, value: unknown, path: string, errors: string[], depth: number): void {
  if (errors.length >= MAX_ERRORS || depth > MAX_DEPTH) return;
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return;
  const at = path || 'arguments';

  if (schema.type !== undefined) {
    const types = (Array.isArray(schema.type) ? schema.type : [schema.type]).filter((t: unknown) => typeof t === 'string') as string[];
    if (types.length && !types.some((t) => matchesType(value, t))) {
      errors.push(`${at} must be ${types.join(' or ')} (got ${typeOf(value)})`);
      return;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((e: unknown) => JSON.stringify(e) === JSON.stringify(value))) {
    errors.push(`${at} must be one of ${schema.enum.slice(0, 12).map((e: unknown) => JSON.stringify(e)).join(', ')}`);
    return;
  }
  if (schema.const !== undefined && JSON.stringify(schema.const) !== JSON.stringify(value)) {
    errors.push(`${at} must be ${JSON.stringify(schema.const)}`);
    return;
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) errors.push(`${at} must be at least ${schema.minLength} characters`);
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) errors.push(`${at} must be at most ${schema.maxLength} characters`);
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) errors.push(`${at} must be ≥ ${schema.minimum}`);
    if (typeof schema.maximum === 'number' && value > schema.maximum) errors.push(`${at} must be ≤ ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) errors.push(`${at} must have at least ${schema.minItems} items`);
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) errors.push(`${at} must have at most ${schema.maxItems} items`);
    if (schema.items && typeof schema.items === 'object' && !Array.isArray(schema.items)) {
      value.slice(0, 200).forEach((item, i) => walk(schema.items, item, `${at}[${i}]`, errors, depth + 1));
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const props = schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties) ? schema.properties as Record<string, unknown> : {};
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (typeof key === 'string' && (obj[key] === undefined)) errors.push(`${path ? `${path}.` : ''}${key} is required`);
      }
    }
    for (const [key, v] of Object.entries(obj)) {
      const child = `${path ? `${path}.` : ''}${key}`;
      if (Object.prototype.hasOwnProperty.call(props, key)) {
        walk(props[key], v, child, errors, depth + 1);
      } else if (schema.additionalProperties === false) {
        errors.push(`${child} is not an accepted argument${Object.keys(props).length ? ` (accepted: ${Object.keys(props).slice(0, 20).join(', ')})` : ''}`);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        walk(schema.additionalProperties, v, child, errors, depth + 1);
      }
    }
  }
}

/** Validate `value` against `schema`. Never throws. */
export function validateArgs(schema: unknown, value: unknown): ArgCheck {
  const errors: string[] = [];
  try {
    walk(schema, value, '', errors, 0);
  } catch {
    return { ok: true }; // a schema the walker cannot read never blocks a call
  }
  return errors.length ? { ok: false, errors } : { ok: true };
}
