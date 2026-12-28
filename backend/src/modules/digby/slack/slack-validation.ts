/**
 * Pure fail-closed Slack argument validators (leaf module — zero DB/network imports).
 * Reused by both `slack-mcp.ts` and `coding-integrations.ts` so mocked-client tests
 * never lose validation helpers.
 */

const ALLOWED_CONVERSATION_TYPES = new Set(['public_channel', 'private_channel', 'im', 'mpim']);
const SLACK_TS_RE = /^\d+(?:\.\d+)?$/;

export function parseSlackPositiveInt(
  raw: unknown,
  field: string,
  min: number,
  max: number,
  toolName: string,
): { ok: true; value: number | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < min) {
    return { ok: false, error: `Tool ${toolName} failed: ${field} must be a positive integer (${min}..${max}).` };
  }
  return { ok: true, value: Math.min(raw, max) };
}

export function parseSlackChannel(
  raw: unknown,
  toolName: string,
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: `Tool ${toolName} failed: channel must be a non-empty channel ID or #name.` };
  }
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed) || trimmed === '#') {
    return { ok: false, error: `Tool ${toolName} failed: channel must be a non-empty channel ID or #name.` };
  }
  return { ok: true, value: trimmed };
}

export function parseSlackText(
  raw: unknown,
  field: string,
  toolName: string,
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, error: `Tool ${toolName} failed: ${field} must be a non-empty string.` };
  }
  return { ok: true, value: raw };
}

export function parseSlackThreadTs(
  raw: unknown,
  toolName: string,
): { ok: true; value: string | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw !== 'string') {
    return { ok: false, error: `Tool ${toolName} failed: thread_ts must be a numeric Slack timestamp (e.g. "1700000000.000100").` };
  }
  const trimmed = raw.trim();
  if (!SLACK_TS_RE.test(trimmed)) {
    return { ok: false, error: `Tool ${toolName} failed: thread_ts must be a numeric Slack timestamp (e.g. "1700000000.000100").` };
  }
  return { ok: true, value: trimmed };
}

export function parseSlackTypes(
  raw: unknown,
  toolName: string,
): { ok: true; value: string | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw !== 'string') {
    return { ok: false, error: `Tool ${toolName} failed: types must be a comma-separated subset of public_channel, private_channel, im, mpim.` };
  }
  const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0 || parts.some((p) => !ALLOWED_CONVERSATION_TYPES.has(p))) {
    return { ok: false, error: `Tool ${toolName} failed: types must be a comma-separated subset of public_channel, private_channel, im, mpim.` };
  }
  return { ok: true, value: [...new Set(parts)].join(',') };
}

export function parseSlackTimestampOrIso(
  raw: unknown,
  field: string,
  toolName: string,
): { ok: true; value: string | undefined; epochSec?: number } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw !== 'string') {
    return { ok: false, error: `Tool ${toolName} failed: ${field} must be a Slack epoch timestamp or ISO 8601 date/datetime.` };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: `Tool ${toolName} failed: ${field} must be a Slack epoch timestamp or ISO 8601 date/datetime.` };
  }
  if (SLACK_TS_RE.test(trimmed)) {
    return { ok: true, value: trimmed, epochSec: Number(trimmed) };
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    return { ok: false, error: `Tool ${toolName} failed: ${field} must be a Slack epoch timestamp or ISO 8601 date/datetime.` };
  }
  return { ok: true, value: trimmed, epochSec: parsed / 1000 };
}
