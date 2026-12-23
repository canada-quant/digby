/**
 * Telegram Bot Service
 *
 * Single shared "Digby" bot model (created once in BotFather → TELEGRAM_BOT_TOKEN).
 * There is NO per-user OAuth token — users link by pressing Start on the bot via a
 * deep link that carries a one-time link token. We then map their Telegram chatId
 * to their Digby userId (TelegramLink) so the bot can answer them and Digby can
 * push notifications.
 *
 * This service wraps the Telegram Bot HTTP API and the Redis-backed link tokens.
 */

import axios from 'axios';
import { randomBytes } from 'crypto';
import type { Readable } from 'stream';
import redisClient from '../../../config/redis';
import logger from '../../../utils/logger';
import { telegramConnectMissing, telegramConnectReady } from '../platform/instance-setup';

const LINK_TTL_SECS = 600;                                     // 10-minute single-use link token
const TG_MSG_LIMIT  = 4000;                                    // Telegram hard limit is 4096
export const TELEGRAM_MAX_FILE_BYTES = 10 * 1024 * 1024;       // 10 MB inbound media cap
const TELEGRAM_GET_FILE_TIMEOUT_MS   = 10_000;
const TELEGRAM_DOWNLOAD_TIMEOUT_MS   = 25_000;

function botToken(): string | undefined {
  return process.env.TELEGRAM_BOT_TOKEN || undefined;
}

function botUsername(): string | undefined {
  return process.env.TELEGRAM_BOT_USERNAME || undefined;
}

export function isConfigured(): boolean {
  return !!botToken();
}

export function getBotUsername(): string | null {
  return botUsername() || null;
}

/**
 * Full connect readiness: the deep link can be minted AND completed. The bot
 * identity alone can mint a one-time link, but the only completion path is
 * Telegram's verified webhook POST — which fails closed without
 * TELEGRAM_WEBHOOK_SECRET — so a half-configured bot must never be reported
 * "available" while the Integrations page (correctly) hides its Connect
 * button. Single source of the definition: platform/instance-setup.ts
 * telegramConnectReady (the setup checklist's Telegram row).
 */
export function isConnectReady(): boolean {
  return telegramConnectReady();
}

/** The env NAMES still missing for the connect path — the reason texts on
 *  the REST bounce and the account tools derive from this (see
 *  isConnectReady for why the secret belongs to the definition). */
export function connectMissing(): string[] {
  return telegramConnectMissing();
}

/** Redact any Telegram bot token from URLs or error strings before logging. */
export function redactBotToken(input: string): string {
  let out = String(input ?? '');
  const tok = botToken();
  if (tok) out = out.split(tok).join('[REDACTED]');
  return out.replace(/\/bot[^/\s?]+/g, '/bot[REDACTED]');
}

function apiUrl(method: string): string {
  return `https://api.telegram.org/bot${botToken()}/${method}`;
}

function fileDownloadUrl(filePath: string): string {
  return `https://api.telegram.org/file/bot${botToken()}/${filePath}`;
}

export interface SendMessageOptions {
  /** Forum topic thread id for Telegram supergroup topics. */
  messageThreadId?: number;
}

export interface TelegramEditResult {
  ok: boolean;
  messageId?: string;
  status?: number;
  retryAfterMs?: number;
  error?: string;
  permanent?: boolean;
}

function parseTelegramApiError(err: any): { status?: number; retryAfterMs?: number; error: string; permanent?: boolean } {
  const status = typeof err?.response?.status === 'number' ? err.response.status : undefined;
  const data = err?.response?.data;
  const retryAfterSec = Number(data?.parameters?.retry_after);
  const retryAfterMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : undefined;
  const rawDetail = data ? JSON.stringify(data) : (err?.message ?? String(err));
  const error = redactBotToken(rawDetail);
  const permanent = status === 403 || /bot was blocked|user is deactivated|chat not found|bot was kicked/i.test(error);
  return { status, retryAfterMs, error, ...(permanent ? { permanent: true } : {}) };
}

/**
 * Send a single Telegram text message and return its `message_id` for
 * progressive `editMessageText` streaming.
 */
export async function sendMessageWithId(
  chatId: string | number,
  text: string,
  opts?: SendMessageOptions,
): Promise<TelegramEditResult> {
  if (!botToken()) {
    logger.warn('Telegram sendMessageWithId: TELEGRAM_BOT_TOKEN not set');
    return { ok: false, error: 'TELEGRAM_BOT_TOKEN not set' };
  }
  const chunks = splitMessage(text, TG_MSG_LIMIT);
  let lastMessageId: string | undefined;
  for (const chunk of chunks) {
    try {
      const res = await axios.post(
        apiUrl('sendMessage'),
        {
          chat_id: chatId,
          text: chunk,
          disable_web_page_preview: true,
          ...(opts?.messageThreadId ? { message_thread_id: opts.messageThreadId } : {}),
        },
        { timeout: 15000 },
      );
      const mid = res?.data?.result?.message_id;
      if (mid !== undefined && mid !== null) lastMessageId = String(mid);
    } catch (err: any) {
      const parsed = parseTelegramApiError(err);
      logger.warn(`Telegram sendMessageWithId failed: ${parsed.error}`);
      return { ok: false, ...parsed };
    }
  }
  return { ok: true, ...(lastMessageId ? { messageId: lastMessageId } : {}) };
}

/**
 * Edit an existing Telegram message in place (used by `ChannelStreamConsumer`).
 * Treats Telegram's "message is not modified" 400 as a benign no-op success.
 */
export async function editMessageText(
  chatId: string | number,
  messageId: string | number,
  text: string,
  opts?: SendMessageOptions,
): Promise<TelegramEditResult> {
  if (!botToken()) {
    return { ok: false, error: 'TELEGRAM_BOT_TOKEN not set' };
  }
  const numericId = Number(messageId);
  if (!Number.isFinite(numericId) || numericId <= 0) {
    return { ok: false, error: 'invalid Telegram messageId' };
  }
  const body = String(text ?? '').slice(0, TG_MSG_LIMIT);
  try {
    await axios.post(
      apiUrl('editMessageText'),
      {
        chat_id: chatId,
        message_id: numericId,
        text: body,
        disable_web_page_preview: true,
        ...(opts?.messageThreadId ? { message_thread_id: opts.messageThreadId } : {}),
      },
      { timeout: 15000 },
    );
    return { ok: true, messageId: String(numericId) };
  } catch (err: any) {
    const parsed = parseTelegramApiError(err);
    if (/message is not modified/i.test(parsed.error)) {
      return { ok: true, messageId: String(numericId) };
    }
    logger.warn(`Telegram editMessageText failed: ${parsed.error}`);
    return { ok: false, ...parsed };
  }
}

/** Best-effort delete of a stale Telegram preview message. */
export async function deleteMessage(chatId: string | number, messageId: string | number): Promise<boolean> {
  if (!botToken()) return false;
  const numericId = Number(messageId);
  if (!Number.isFinite(numericId) || numericId <= 0) return false;
  try {
    await axios.post(
      apiUrl('deleteMessage'),
      { chat_id: chatId, message_id: numericId },
      { timeout: 10000 },
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Send a text message to a Telegram chat. Splits messages over the size limit.
 *
 * Returns true ONLY when every chunk was accepted by the Bot API; false when
 * the bot is unconfigured or any chunk failed (the remaining chunks are
 * skipped, as before). 2026-09-08: the return value exists for the notify_user
 * account tool (platform/account-tools.ts), which must tell the model honestly
 * whether the push landed — the pre-existing callers (telegram.controller,
 * owner-questions) ignore it, so this is backward compatible.
 */
export async function sendMessage(
  chatId: string | number,
  text: string,
  opts?: SendMessageOptions,
): Promise<boolean> {
  if (!botToken()) {
    logger.warn('Telegram sendMessage: TELEGRAM_BOT_TOKEN not set');
    return false;
  }
  const chunks = splitMessage(text, TG_MSG_LIMIT);
  for (const chunk of chunks) {
    try {
      // Plain text (no parse_mode) — avoids 400s from unescaped markdown in model output.
      await axios.post(
        apiUrl('sendMessage'),
        {
          chat_id: chatId,
          text: chunk,
          disable_web_page_preview: true,
          ...(opts?.messageThreadId ? { message_thread_id: opts.messageThreadId } : {}),
        },
        { timeout: 15000 },
      );
    } catch (err: any) {
      const detail = err?.response?.data ? JSON.stringify(err.response.data) : (err?.message ?? String(err));
      logger.warn(`Telegram sendMessage failed: ${redactBotToken(detail)}`);
      return false;
    }
  }
  return true;
}

/** Show the "typing…" indicator while Digby thinks. Best-effort. */
export async function sendTyping(chatId: string | number, opts?: SendMessageOptions): Promise<void> {
  if (!botToken()) return;
  try {
    await axios.post(
      apiUrl('sendChatAction'),
      {
        chat_id: chatId,
        action: 'typing',
        ...(opts?.messageThreadId ? { message_thread_id: opts.messageThreadId } : {}),
      },
      { timeout: 8000 },
    );
  } catch { /* non-critical */ }
}

export type TelegramFileDownloadResult =
  | { ok: true; buffer: Buffer; filePath: string; sizeBytes: number }
  | { ok: false; reason: 'not_configured' | 'too_large' | 'unavailable' | 'download_failed'; maxBytes?: number; sizeBytes?: number; error?: string };

export interface DownloadTelegramFileOptions {
  /** Hard cap on downloaded bytes (defaults to TELEGRAM_MAX_FILE_BYTES = 10 MB). */
  maxBytes?: number;
  /** File size reported in the inbound Telegram update (fast reject before network I/O). */
  declaredSize?: number;
  /** Overall download timeout in milliseconds (defaults to 25s). */
  timeoutMs?: number;
}

/** Read a Node stream with a hard byte cap and deadline so large/stalled files cannot OOM or hang. */
async function readBoundedStream(
  stream: Readable,
  maxBytes: number,
  timeoutMs: number,
  abortController: AbortController,
): Promise<{ ok: true; buffer: Buffer; sizeBytes: number } | { ok: false; reason: 'too_large' | 'download_failed'; sizeBytes?: number; error?: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (
      result:
        | { ok: true; buffer: Buffer; sizeBytes: number }
        | { ok: false; reason: 'too_large' | 'download_failed'; sizeBytes?: number; error?: string },
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      abortController.abort();
      stream.destroy();
      finish({ ok: false, reason: 'download_failed', error: `download timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    timer.unref?.();

    stream.on('data', (chunk: Buffer | Uint8Array | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        abortController.abort();
        stream.destroy();
        finish({ ok: false, reason: 'too_large', sizeBytes: totalBytes });
        return;
      }
      chunks.push(buf);
    });

    stream.on('end', () => {
      finish({ ok: true, buffer: Buffer.concat(chunks, totalBytes), sizeBytes: totalBytes });
    });

    stream.on('error', (err: any) => {
      finish({ ok: false, reason: 'download_failed', error: redactBotToken(err?.message ?? String(err)) });
    });

    stream.on('close', () => {
      if (!settled) {
        finish({ ok: false, reason: 'download_failed', error: 'download stream closed unexpectedly' });
      }
    });
  });
}

/**
 * Safely download a file from the Telegram Bot API via `getFile` + bounded stream.
 *
 * Security invariants:
 *   - Hard cap `maxBytes` (default 10 MB) checked against declared size, `getFile.file_size`,
 *     HTTP `content-length`, AND cumulative streamed bytes.
 *   - Strict timeouts on both `getFile` and the binary download.
 *   - Validates `file_path` (no path traversal or external URLs).
 *   - Never logs or returns the bot token in any URL or error message.
 */
export async function downloadTelegramFile(
  fileId: string,
  opts: DownloadTelegramFileOptions = {},
): Promise<TelegramFileDownloadResult> {
  if (!botToken()) {
    return { ok: false, reason: 'not_configured' };
  }
  const maxBytes = Math.min(Math.max(1, opts.maxBytes ?? TELEGRAM_MAX_FILE_BYTES), TELEGRAM_MAX_FILE_BYTES);
  const timeoutMs = opts.timeoutMs ?? TELEGRAM_DOWNLOAD_TIMEOUT_MS;

  if (typeof opts.declaredSize === 'number' && opts.declaredSize > maxBytes) {
    return { ok: false, reason: 'too_large', maxBytes, sizeBytes: opts.declaredSize };
  }

  let filePath = '';
  try {
    const metaRes = await axios.post(
      apiUrl('getFile'),
      { file_id: fileId },
      { timeout: TELEGRAM_GET_FILE_TIMEOUT_MS },
    );
    const result = metaRes?.data?.result;
    const rawPath = typeof result?.file_path === 'string' ? result.file_path.replace(/^\/+/, '').trim() : '';
    if (!rawPath || rawPath.includes('..') || rawPath.includes('\\') || /[?#\r\n]/.test(rawPath) || /^https?:\/\//i.test(rawPath)) {
      logger.warn('Telegram downloadTelegramFile: getFile returned missing or invalid file_path');
      return { ok: false, reason: 'unavailable' };
    }
    if (typeof result?.file_size === 'number' && result.file_size > maxBytes) {
      return { ok: false, reason: 'too_large', maxBytes, sizeBytes: result.file_size };
    }
    filePath = rawPath;
  } catch (err: any) {
    const detail = redactBotToken(err?.message ?? String(err));
    logger.warn(`Telegram getFile failed: ${detail}`);
    return { ok: false, reason: 'download_failed', error: detail };
  }

  const abortController = new AbortController();
  try {
    const res = await axios.get(fileDownloadUrl(filePath), {
      responseType: 'stream',
      timeout: timeoutMs,
      maxRedirects: 3,
      maxContentLength: maxBytes,
      maxBodyLength: maxBytes,
      signal: abortController.signal,
    });

    const contentLength = Number(res.headers?.['content-length']);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      if (typeof (res.data as any)?.destroy === 'function') (res.data as any).destroy();
      return { ok: false, reason: 'too_large', maxBytes, sizeBytes: contentLength };
    }

    // Support raw Buffer/Uint8Array payloads (e.g. from unit-test HTTP stubs) while enforcing the exact cap.
    if (Buffer.isBuffer(res.data) || res.data instanceof Uint8Array) {
      const buf = Buffer.isBuffer(res.data) ? res.data : Buffer.from(res.data);
      if (buf.length > maxBytes) {
        return { ok: false, reason: 'too_large', maxBytes, sizeBytes: buf.length };
      }
      return { ok: true, buffer: buf, filePath, sizeBytes: buf.length };
    }

    const streamed = await readBoundedStream(res.data as Readable, maxBytes, timeoutMs, abortController);
    if (!streamed.ok) {
      if (streamed.reason === 'too_large') {
        return { ok: false, reason: 'too_large', maxBytes, sizeBytes: streamed.sizeBytes };
      }
      logger.warn(`Telegram file stream failed: ${redactBotToken(streamed.error ?? 'unknown error')}`);
      return { ok: false, reason: 'download_failed', error: streamed.error };
    }

    return { ok: true, buffer: streamed.buffer, filePath, sizeBytes: streamed.sizeBytes };
  } catch (err: any) {
    const detail = redactBotToken(err?.message ?? String(err));
    if (err?.code === 'ERR_FR_MAX_BODY_LENGTH_EXCEEDED' || /maxContentLength/i.test(detail)) {
      return { ok: false, reason: 'too_large', maxBytes };
    }
    logger.warn(`Telegram file download failed: ${detail}`);
    return { ok: false, reason: 'download_failed', error: detail };
  }
}

/** Split a long message into <= limit chunks, preferring line/space boundaries. */
export function splitMessage(text: string, limit: number): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > limit) {
    let cut = remaining.lastIndexOf('\n', limit);
    if (cut < limit * 0.5) cut = remaining.lastIndexOf(' ', limit);
    if (cut < limit * 0.5) cut = limit;
    chunks.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut).replace(/^\s+/, '');
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

// ── Link tokens (Redis, single-use, 10-min TTL) ────────────────────────────────

/** Mint a one-time deep-link token bound to a Digby userId. */
export async function mintLinkToken(userId: string): Promise<string> {
  const token = randomBytes(24).toString('base64url');
  await redisClient.setEx(`telegram_link:${token}`, LINK_TTL_SECS, userId);
  return token;
}

/** Consume a deep-link token, returning the bound userId (single-use). */
export async function consumeLinkToken(token: string): Promise<string | null> {
  const key = `telegram_link:${token}`;
  const userId = await redisClient.get(key);
  if (userId) await redisClient.del(key);
  return userId || null;
}

/** Build the deep link a user taps to connect their Telegram to Digby. */
export function buildConnectUrl(token: string): string | null {
  const username = botUsername();
  if (!username) return null;
  return `https://t.me/${username}?start=${token}`;
}
