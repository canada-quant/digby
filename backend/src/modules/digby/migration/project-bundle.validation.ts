/**
 * Project-bundle — PURE validation (goal 7ee40dc6 / todo 16c321e5).
 *
 * Deliberately free of any database import: `config/database` parses the
 * environment and exits the process when it is incomplete, so a validation
 * helper that lived beside the Prisma client could only be tested on a
 * fully-configured host. Validation is pure logic and must be testable anywhere
 * (a DB-free test suite is the cheapest way to pin the denylist).
 */

import { findDenylistedKeys } from './project-bundle.tables';

/** Format version so a future importer can refuse or migrate older bundles. */
export const BUNDLE_FORMAT_VERSION = 1;

export interface BundleTableSection {
  table: string;
  /** How the rows were scoped at export time (informational on import). */
  scope: 'project' | 'chat' | 'document' | 'store' | 'goalProject' | 'todoProject';
  columns: string[];
  /** Number of rows in `rows` — the verification anchor. */
  count: number;
  rows: Record<string, unknown>[];
  /** Columns deliberately dropped from the emitted rows. */
  droppedColumns: string[];
  note: string;
}

export interface ProjectBundle {
  formatVersion: number;
  kind: 'digby.project-bundle';
  exportedAt: string;
  source: {
    projectId: string;
    projectName: string;
    /** Never the hostname — bundles get moved around and logged. */
    note: string;
  };
  options: {
    includeEmbeddings: false;
    /** Store namespaces carried (the project + its ancestor chain). */
    storeNamespaces: string[];
  };
  tables: Record<string, BundleTableSection>;
  manifest: {
    totalRows: number;
    rowCountsByTable: Record<string, number>;
    /** Populated when a table cannot round-trip faithfully. */
    warnings: string[];
    requiresReembedding: boolean;
    /** Set of table keys that were skipped and why. */
    skipped: Record<string, string>;
  };
}

/**
 * Validate a bundle without touching the database. Throws on anything that must
 * not be imported (including a denylisted table, which is the whole point).
 */
export function validateBundle(bundle: unknown): { tables: Record<string, BundleTableSection> } {
  if (!bundle || typeof bundle !== 'object') throw new Error('Bundle is not an object');
  const b = bundle as Partial<ProjectBundle>;
  if (b.kind !== 'digby.project-bundle') {
    throw new Error(`Not a Digby project bundle (kind=${String(b.kind)})`);
  }
  if (typeof b.formatVersion !== 'number' || b.formatVersion > BUNDLE_FORMAT_VERSION) {
    throw new Error(
      `Unsupported bundle formatVersion=${String(b.formatVersion)} (this build understands ≤${BUNDLE_FORMAT_VERSION})`,
    );
  }
  const denylisted = findDenylistedKeys(bundle);
  if (denylisted.length > 0) {
    throw new Error(
      `Refusing bundle: it contains denylisted table(s) ${denylisted.join(', ')} — these are never portable ` +
        '(credentials/pairing/instance state). Re-export with this build.',
    );
  }
  if (!b.tables || typeof b.tables !== 'object') throw new Error('Bundle has no tables');
  if (!b.tables.project || (b.tables.project.rows?.length ?? 0) !== 1) {
    throw new Error('Bundle must contain exactly one project row');
  }
  return { tables: b.tables };
}

/** Decode a JSON-transported value back into what the driver expects. */
export function decodeValue(value: unknown): unknown {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const tagged = value as { __type?: string; base64?: string };
    if (tagged.__type === 'bytea' && typeof tagged.base64 === 'string') {
      return Buffer.from(tagged.base64, 'base64');
    }
    return value;
  }
  return value;
}

/**
 * Encode a row for JSON transport.
 * `bytea` arrives from the driver as a Buffer **or a plain Uint8Array** and must
 * become something a JSON file can carry — base64 with an explicit marker, so the
 * importer cannot mistake a text column for binary.
 *
 * The Uint8Array case is NOT theoretical: node-pg returns `bytea` as a
 * Uint8Array, and `Buffer.isBuffer(new Uint8Array(...))` is false, so a
 * Buffer-only check silently fell through to the generic branch and
 * JSON-serialised the typed array as `{"0":97,"1":44,…}`. An 11-byte
 * attachment then restored as 79 bytes of literal JSON text — silent data
 * corruption that only the scratch-DB restore drill could see.
 */
export function encodeRow(
  row: Record<string, unknown>,
  dropped: Set<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (dropped.has(key)) continue;
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
      out[key] = {
        __type: 'bytea',
        base64: Buffer.from(value as Uint8Array).toString('base64'),
      };
    } else if (value instanceof Date) {
      out[key] = value.toISOString();
    } else if (typeof value === 'bigint') {
      out[key] = Number(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}