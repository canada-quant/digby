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

const MAX_REF_HOPS = 8;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/** Resolve a local JSON Pointer (`#/$defs/...` or `#/definitions/...`) within `root`. Pure. */
function resolveSchemaRef(schema: unknown, root: unknown): Record<string, unknown> | null {
  let cur: unknown = schema;
  for (let hop = 0; hop < MAX_REF_HOPS; hop++) {
    if (!isPlainObject(cur)) return null;
    const ref = cur.$ref;
    if (typeof ref !== 'string' || !ref.startsWith('#/')) return cur;
    if (!isPlainObject(root)) return cur;
    const segments = ref
      .slice(2)
      .split('/')
      .map((seg) => seg.replace(/~1/g, '/').replace(/~0/g, '~'));
    let target: unknown = root;
    for (const seg of segments) {
      if (!isPlainObject(target) || !Object.prototype.hasOwnProperty.call(target, seg)) {
        return cur;
      }
      target = target[seg];
    }
    if (!isPlainObject(target) || target === cur) return cur;
    cur = target;
  }
  return isPlainObject(cur) ? cur : null;
}

/**
 * Pure: true when `rawSchema` permits JSON `null` (or imposes no type/enum/
 * structure constraint at all). Conservative: any unknown or unconstrained
 * schema returns `true` so callers never strip values they do not understand.
 */
function schemaAllowsNull(rawSchema: unknown, root: unknown, depth: number): boolean {
  if (depth > MAX_DEPTH) return true;
  const s = resolveSchemaRef(rawSchema, root);
  if (!s) return true;
  if (s.nullable === true) return true;
  if (s.const !== undefined) return s.const === null;
  if (Array.isArray(s.enum)) return s.enum.includes(null);

  if (s.type !== undefined) {
    const types = (Array.isArray(s.type) ? s.type : [s.type]).filter((t): t is string => typeof t === 'string');
    if (types.length > 0) return types.includes('null');
  }
  if (Array.isArray(s.anyOf) && s.anyOf.length > 0) {
    return s.anyOf.some((branch) => schemaAllowsNull(branch, root, depth + 1));
  }
  if (Array.isArray(s.oneOf) && s.oneOf.length > 0) {
    return s.oneOf.some((branch) => schemaAllowsNull(branch, root, depth + 1));
  }
  if (Array.isArray(s.allOf) && s.allOf.length > 0) {
    return s.allOf.every((branch) => schemaAllowsNull(branch, root, depth + 1));
  }
  if (isPlainObject(s.properties) || isPlainObject(s.items)) return false;
  return true;
}

interface ExtractedObjectSchema {
  properties: Record<string, unknown>;
  required: Set<string>;
  additionalProperties: Record<string, unknown> | null;
}

function isObjectBranch(rawSchema: unknown, root: unknown): boolean {
  const s = resolveSchemaRef(rawSchema, root);
  if (!s) return false;
  if (s.type === 'object' || (Array.isArray(s.type) && s.type.includes('object'))) return true;
  return isPlainObject(s.properties) || Array.isArray(s.allOf);
}

function extractObjectSchema(rawSchema: unknown, root: unknown, depth: number): ExtractedObjectSchema | null {
  if (depth > MAX_DEPTH) return null;
  const s = resolveSchemaRef(rawSchema, root);
  if (!s) return null;

  const properties: Record<string, unknown> = {};
  const required = new Set<string>();
  let additionalProperties: Record<string, unknown> | null = null;
  let foundAny = false;

  const mergeOne = (sub: Record<string, unknown>) => {
    if (isPlainObject(sub.properties)) {
      foundAny = true;
      for (const [k, v] of Object.entries(sub.properties)) {
        properties[k] = v;
      }
    }
    if (Array.isArray(sub.required)) {
      for (const k of sub.required) {
        if (typeof k === 'string') required.add(k);
      }
    }
    if (isPlainObject(sub.additionalProperties)) {
      foundAny = true;
      additionalProperties = sub.additionalProperties;
    }
  };

  mergeOne(s);

  if (Array.isArray(s.allOf)) {
    for (const branch of s.allOf) {
      const sub = extractObjectSchema(branch, root, depth + 1);
      if (sub) {
        foundAny = true;
        Object.assign(properties, sub.properties);
        for (const k of sub.required) required.add(k);
        if (sub.additionalProperties) additionalProperties = sub.additionalProperties;
      }
    }
  }

  // Common Pydantic Optional[NestedModel] shape: `anyOf: [{ $ref: ... }, { type: 'null' }]`.
  // Recurse only when there is a single unambiguous object branch.
  if (!foundAny) {
    const union = Array.isArray(s.anyOf) ? s.anyOf : Array.isArray(s.oneOf) ? s.oneOf : null;
    if (union) {
      const objBranches = union.filter((b) => isObjectBranch(b, root));
      if (objBranches.length === 1) {
        return extractObjectSchema(objBranches[0], root, depth + 1);
      }
    }
  }

  return foundAny ? { properties, required, additionalProperties } : null;
}

function extractArrayItemsSchema(rawSchema: unknown, root: unknown, depth: number): unknown | null {
  if (depth > MAX_DEPTH) return null;
  const s = resolveSchemaRef(rawSchema, root);
  if (!s) return null;
  if (isPlainObject(s.items)) return s.items;
  const union = Array.isArray(s.anyOf) ? s.anyOf : Array.isArray(s.oneOf) ? s.oneOf : null;
  if (union) {
    const arrBranches = union
      .map((b) => resolveSchemaRef(b, root))
      .filter((b): b is Record<string, unknown> => Boolean(b && isPlainObject(b.items)));
    if (arrBranches.length === 1) return arrBranches[0].items;
  }
  return null;
}

function sanitizeValue(value: unknown, rawSchema: unknown, root: unknown, depth: number): unknown {
  if (depth > MAX_DEPTH) return value;
  if (Array.isArray(value)) {
    const itemsSchema = extractArrayItemsSchema(rawSchema, root, depth);
    if (!itemsSchema) return value;
    let changed = false;
    const out = value.map((item) => {
      if (isPlainObject(item) || Array.isArray(item)) {
        const next = sanitizeValue(item, itemsSchema, root, depth + 1);
        if (next !== item) changed = true;
        return next;
      }
      return item;
    });
    return changed ? out : value;
  }
  if (!isPlainObject(value)) return value;

  const objSchema = extractObjectSchema(rawSchema, root, depth);
  if (!objSchema) return value;

  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    const propSchema = Object.prototype.hasOwnProperty.call(objSchema.properties, key)
      ? objSchema.properties[key]
      : objSchema.additionalProperties ?? undefined;
    if (v === null) {
      if (
        !objSchema.required.has(key) &&
        propSchema !== undefined &&
        !schemaAllowsNull(propSchema, root, depth + 1)
      ) {
        changed = true;
        continue;
      }
      out[key] = v;
    } else if (propSchema !== undefined && (isPlainObject(v) || Array.isArray(v))) {
      const next = sanitizeValue(v, propSchema, root, depth + 1);
      if (next !== v) changed = true;
      out[key] = next;
    } else {
      out[key] = v;
    }
  }
  return changed ? out : value;
}

/**
 * Wave B145: Recursively strip explicit `null` values from OPTIONAL,
 * NON-NULLABLE properties declared in a JSON Schema before dispatching a tool
 * call to a strict MCP / Pydantic server (e.g. `payload.body.attachmentId: null`
 * when `attachmentId` has `{ type: "string" }` and is not in `required`).
 *
 * Strictly preserves:
 *   - `required` keys (so real missing/type validation errors remain truthful),
 *   - nullable schemas (`type: ["string", "null"]`, `nullable: true`,
 *     `anyOf`/`oneOf` with `type: "null"`, `enum` containing `null`),
 *   - unknown or unconstrained `{}` properties, and
 *   - all non-null values.
 *
 * Pure, non-mutating, bounded depth, never throws.
 */
export function stripNonNullableOptionalNulls(
  schema: unknown,
  args: Record<string, unknown>,
): Record<string, unknown> {
  if (!isPlainObject(args) || !isPlainObject(schema)) return args;
  try {
    const cleaned = sanitizeValue(args, schema, schema, 0);
    return isPlainObject(cleaned) ? cleaned : args;
  } catch {
    return args;
  }
}
