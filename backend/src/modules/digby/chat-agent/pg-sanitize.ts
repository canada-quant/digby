/**
 * Postgres-safe text & JSON sanitization for message persists (ported from the
 * main product line).
 *
 * Postgres `text` and `jsonb` columns reject NUL (`\u0000`) bytes and unpaired
 * UTF-16 surrogates (e.g. from `.slice()` across a 4-byte emoji or model/web
 * output carrying half a surrogate pair), throwing 22P05 (`unsupported Unicode
 * escape sequence`) or `invalid input syntax for type json` and dropping an
 * entire completed assistant reply.
 *
 * Exports:
 *   - `sanitizePgText` — strips NUL, replaces unpaired surrogates with U+FFFD
 *     (valid pairs intact). Byte-identical no-op for already-clean strings.
 *   - `sanitizePgJson` — recursive walk with JSON.stringify parity (undefined
 *     object keys dropped, array `undefined` → null, Date → ISO string, Invalid
 *     Date → null, honors `toJSON`) plus jsonb-safety (non-finite numbers →
 *     null, bigint → string, circular refs broken, symbols/functions → null,
 *     depth-capped).
 *   - `persistAssistantRowSafe` — assistant-row persist with a bounded single
 *     fallback retry using minimal metadata on JSON/Unicode errors so replies
 *     are never dropped, and warn-level handling of the expected P2003
 *     deleted-chat foreign-key race.
 */

const PG_JSON_MAX_DEPTH = 64;

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (isHighSurrogate(code)) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (!isLowSurrogate(next)) return true;
      i++;
    } else if (isLowSurrogate(code)) {
      return true;
    }
  }
  return false;
}

function toWellFormedString(s: string): string {
  const native = (s as unknown as { toWellFormed?: () => string }).toWellFormed;
  if (typeof native === 'function') return native.call(s);
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (isHighSurrogate(code)) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (isLowSurrogate(next)) { out += s[i] + s[i + 1]; i++; continue; }
      out += '\uFFFD';
    } else if (isLowSurrogate(code)) {
      out += '\uFFFD';
    } else {
      out += s[i];
    }
  }
  return out;
}

/**
 * Postgres-safe text: strip NUL bytes and replace unpaired UTF-16 surrogates
 * with U+FFFD. Byte-identical for clean input and idempotent.
 */
export function sanitizePgText(value: string): string {
  if (typeof value !== 'string' || value.length === 0) return value;
  let out = value;
  if (out.includes('\u0000')) out = out.replace(/\u0000/g, '');
  if (out.length > 0 && hasLoneSurrogate(out)) out = toWellFormedString(out);
  return out;
}

/**
 * Recursive jsonb-safe walk of `value`. Deterministic, side-effect-free on the
 * input, and structurally faithful to JSON.stringify.
 */
export function sanitizePgJson<T>(value: T): T {
  return sanitizeNode(value, 0, new Set()) as T;
}

function sanitizeNode(value: unknown, depth: number, seen: Set<object>): unknown {
  if (value === null || value === undefined) return null;
  switch (typeof value) {
    case 'string': return sanitizePgText(value);
    case 'boolean': return value;
    case 'number': return Number.isFinite(value) ? value : null;
    case 'bigint': return value.toString();
    case 'object': break;
    default: return null;
  }
  if (depth >= PG_JSON_MAX_DEPTH) return null;
  if (seen.has(value as object)) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  const toJSON = (value as { toJSON?: unknown }).toJSON;
  if (typeof toJSON === 'function') {
    return sanitizeNode((toJSON as () => unknown).call(value), depth + 1, seen);
  }
  if (Array.isArray(value)) {
    seen.add(value);
    try {
      return value.map((item) => sanitizeNode(item, depth + 1, seen));
    } finally {
      seen.delete(value);
    }
  }
  if (value instanceof Map || value instanceof Set) return {};
  seen.add(value);
  try {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      const item = (value as Record<string, unknown>)[key];
      if (item === undefined) continue;
      out[sanitizePgText(key)] = sanitizeNode(item, depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function isPgJsonUnicodeError(err: unknown): boolean {
  if (!err) return false;
  const e = err as { code?: unknown; message?: unknown };
  const text = `${String(e.code ?? '')} ${String(e.message ?? '')}`.toLowerCase();
  return text.includes('22p05')
    || text.includes('unsupported unicode escape')
    || text.includes('invalid input syntax for type json');
}

export function isDeletedChatFkError(err: unknown): boolean {
  if (!err) return false;
  const e = err as { code?: unknown; message?: unknown };
  if (e.code === 'P2003') return true;
  return String(e.message ?? '').includes('crossmodel_messages_chatId_fkey');
}

export interface PgPersistLogger {
  info: (message: string, meta?: unknown) => void;
  warn: (message: string, meta?: unknown) => void;
  error: (message: string, meta?: unknown) => void;
}

export interface AssistantRowPersistInput {
  prisma: { crossModelMessage: { create(args: { data: any }): Promise<unknown> } };
  runId: string;
  logger: PgPersistLogger;
  data: Record<string, unknown>;
}

export async function persistAssistantRowSafe(input: AssistantRowPersistInput): Promise<unknown> {
  const { prisma, logger, runId, data } = input;
  const chatId = String(data.chatId ?? '');
  const rawMetadata = (data.metadata ?? {}) as Record<string, unknown>;
  const content = sanitizePgText(String(data.content ?? ''));
  const metadata = sanitizePgJson(rawMetadata);
  const rawParts = Array.isArray(data.parts) ? data.parts : null;
  const parts = rawParts && rawParts.length ? sanitizePgJson(rawParts) : null;
  const baseData: Record<string, unknown> = {
    ...data,
    content,
    metadata,
    ...(parts ? { parts } : {}),
  };
  const create = (payload: Record<string, unknown>) => prisma.crossModelMessage.create({ data: payload });
  try {
    return await create(baseData);
  } catch (err) {
    if (isDeletedChatFkError(err)) {
      logger.warn(`chat-agent: assistant persist skipped (chat ${chatId.slice(0, 8)} deleted mid-run) — foreign key race, run finalizes without the row`);
      return null;
    }
    if (isPgJsonUnicodeError(err)) {
      const failedKeys = Object.keys(rawMetadata).slice(0, 20).join(', ');
      logger.warn(
        `chat-agent: assistant persist hit malformed JSON/Unicode in metadata (top-level keys: ${failedKeys || '(none)'}) — retrying once with minimal metadata so the reply is never dropped: ${errMessage(err)}`,
        { source: 'chat-agent' },
      );
      const rawOrigin = rawMetadata?.origin;
      try {
        return await create({
          ...baseData,
          metadata: {
            ...(typeof rawOrigin === 'string' && rawOrigin ? { origin: sanitizePgText(rawOrigin) } : {}),
            runId,
            metadataSanitizedFallback: true,
          },
          parts: undefined,
        });
      } catch (err2) {
        if (isDeletedChatFkError(err2)) {
          logger.warn(`chat-agent: assistant persist skipped (chat ${chatId.slice(0, 8)} deleted mid-run) — foreign key race, run finalizes without the row`);
          return null;
        }
        logger.error('chat-agent: assistant persist failed even with minimal metadata:', err2);
        return null;
      }
    }
    logger.error('chat-agent: assistant persist failed:', err);
    return null;
  }
}

function errMessage(err: unknown): string {
  const e = err as { message?: unknown };
  return typeof e?.message === 'string' ? e.message : String(err);
}
