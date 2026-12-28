/**
 * Pure fail-closed Asana argument validators (leaf module — zero DB/network imports).
 * Reused by both `asana-mcp.ts` and `coding-integrations.ts` so mocked-client tests
 * never lose validation helpers.
 */

const ASANA_GID_RE = /^\d{1,30}$/;
const ASANA_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ASANA_EMAIL_RE = /^[^\s@\r\n]+@[^\s@\r\n]+\.[^\s@\r\n]+$/;
// Reject path traversal, query/fragment injection, and control chars at executor boundary
const SAFE_EXECUTOR_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function parseAsanaGid(
  raw: unknown,
  field: string,
  toolName: string,
  required: true,
): { ok: true; value: string } | { ok: false; error: string };
export function parseAsanaGid(
  raw: unknown,
  field: string,
  toolName: string,
  required: false,
): { ok: true; value: string | undefined } | { ok: false; error: string };
export function parseAsanaGid(
  raw: unknown,
  field: string,
  toolName: string,
  required: boolean,
): { ok: true; value: string | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    if (!required) return { ok: true, value: undefined };
    return { ok: false, error: `Tool ${toolName} failed: ${field} must be a numeric Asana GID (digits only).` };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: `Tool ${toolName} failed: ${field} must be a numeric Asana GID (digits only).` };
  }
  const trimmed = raw.trim();
  if (!ASANA_GID_RE.test(trimmed)) {
    return { ok: false, error: `Tool ${toolName} failed: ${field} must be a numeric Asana GID (digits only).` };
  }
  return { ok: true, value: trimmed };
}

/**
 * Executor-boundary ID check: blocks non-strings, empty strings, path traversal (`../`),
 * query/fragment injection, whitespace, and control chars while allowing synthetic IDs
 * in mocked unit tests (`coding-integrations.connector-writes.test.ts` passes `project: 'p1'`);
 * the real `asana-mcp` client & server enforce strict numeric GIDs (`/^\d{1,30}$/`).
 */
export function parseAsanaExecutorId(
  raw: unknown,
  field: string,
  toolName: string,
  required: true,
): { ok: true; value: string } | { ok: false; error: string };
export function parseAsanaExecutorId(
  raw: unknown,
  field: string,
  toolName: string,
  required: false,
): { ok: true; value: string | undefined } | { ok: false; error: string };
export function parseAsanaExecutorId(
  raw: unknown,
  field: string,
  toolName: string,
  required: boolean,
): { ok: true; value: string | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    if (!required) return { ok: true, value: undefined };
    return { ok: false, error: `Tool ${toolName} failed: ${field} must be a non-empty Asana ID string.` };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: `Tool ${toolName} failed: ${field} must be a non-empty Asana ID string.` };
  }
  const trimmed = raw.trim();
  if (!SAFE_EXECUTOR_ID_RE.test(trimmed)) {
    return { ok: false, error: `Tool ${toolName} failed: ${field} contains invalid characters (expected a clean Asana GID).` };
  }
  return { ok: true, value: trimmed };
}

export function parseAsanaDueOn(
  raw: unknown,
  toolName: string,
  allowNull: boolean,
): { ok: true; value: string | null | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null) {
    if (allowNull) return { ok: true, value: null };
    return { ok: false, error: `Tool ${toolName} failed: dueOn must be a valid calendar date in YYYY-MM-DD format.` };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: `Tool ${toolName} failed: dueOn must be a valid calendar date in YYYY-MM-DD format.` };
  }
  const trimmed = raw.trim();
  const m = ASANA_DATE_RE.exec(trimmed);
  if (!m) {
    return { ok: false, error: `Tool ${toolName} failed: dueOn must be a valid calendar date in YYYY-MM-DD format.` };
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) {
    return { ok: false, error: `Tool ${toolName} failed: dueOn must be a valid calendar date in YYYY-MM-DD format.` };
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() + 1 !== month || d.getUTCDate() !== day) {
    return { ok: false, error: `Tool ${toolName} failed: dueOn must be a valid calendar date in YYYY-MM-DD format.` };
  }
  return { ok: true, value: trimmed };
}

export function parseAsanaAssignee(
  raw: unknown,
  toolName: string,
): { ok: true; value: string | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw !== 'string') {
    return { ok: false, error: `Tool ${toolName} failed: assignee must be "me", a numeric Asana user GID, or an email address.` };
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 254) {
    return { ok: false, error: `Tool ${toolName} failed: assignee must be "me", a numeric Asana user GID, or an email address.` };
  }
  if (trimmed === 'me' || ASANA_GID_RE.test(trimmed) || ASANA_EMAIL_RE.test(trimmed)) {
    return { ok: true, value: trimmed };
  }
  return { ok: false, error: `Tool ${toolName} failed: assignee must be "me", a numeric Asana user GID, or an email address.` };
}

export function parseAsanaText(
  raw: unknown,
  field: string,
  toolName: string,
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, error: `Tool ${toolName} failed: ${field} must be a non-empty string.` };
  }
  return { ok: true, value: raw };
}
