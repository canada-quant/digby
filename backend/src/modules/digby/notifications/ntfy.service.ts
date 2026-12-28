/**
 * Self-hosted `ntfy` Push Notification Channel Service.
 *
 * Lets self-hosters receive mobile & desktop push notifications from Digby
 * using any self-hosted ntfy server (or ntfy.sh) with zero Apple/Google/FCM
 * dependency and zero Prisma schema migrations (config stored per-user in
 * `context-store.ts`).
 *
 * Security invariants:
 *   - Owner-scoped (`userId`), disabled by default.
 *   - Strict URL scheme (`http:` / `https:`) and SSRF guard (blocks metadata
 *     IPs 169.254.169.254 / fd00:ec2::254, loopback unless explicitly allowed
 *     via `NTFY_ALLOW_PRIVATE_URLS=1` for same-host homelab Docker ntfy).
 *   - Optional bearer token is NEVER returned raw by `getNtfyStatus` (masked
 *     `hasToken: boolean` only).
 *   - Bounded fetch timeout (8 s) and title/body length caps.
 */

import { AppError } from '../../../middleware/app-error';
import { storeGet, storePut } from '../memory/context-store';

export type NtfyPriority = 1 | 2 | 3 | 4 | 5;

export interface NtfyConfigStored {
  enabled: boolean;
  serverUrl: string;
  topic: string;
  token?: string;
  defaultPriority: NtfyPriority;
  defaultTags: string[];
  updatedAt: string;
}

export interface NtfyConfigPublic {
  enabled: boolean;
  serverUrl: string;
  topic: string;
  hasToken: boolean;
  defaultPriority: NtfyPriority;
  defaultTags: string[];
  updatedAt: string;
}

export interface NtfySendInput {
  title: string;
  message: string;
  priority?: NtfyPriority;
  tags?: string[];
  clickUrl?: string;
}

export interface NtfySendResult {
  delivered: boolean;
  status?: number;
  error?: string;
}

const TOPIC_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TAG_RE = /^[A-Za-z0-9_+-]{1,32}$/;
const METADATA_HOSTS = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  '[fd00:ec2::254]',
  'fd00:ec2::254',
]);

export function ntfyNamespace(userId: string): string[] {
  return ['ntfy-channel', 'user', userId];
}

function isPrivateOrLoopbackHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1' || h.endsWith('.localhost')) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

/** Validate an ntfy server base URL (fail-closed against SSRF / IMDS). Pure. */
export function validateNtfyServerUrl(
  rawUrl: unknown,
  opts: { allowPrivateUrls?: boolean } = {},
): { ok: true; url: string } | { ok: false; error: string } {
  if (typeof rawUrl !== 'string') return { ok: false, error: 'serverUrl must be a string.' };
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed || trimmed.length > 256) return { ok: false, error: 'serverUrl must be 1–256 characters.' };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'serverUrl is not a valid URL.' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: 'serverUrl must use http:// or https://.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Do not embed credentials in serverUrl — use the token field instead.' };
  }
  const host = parsed.hostname.toLowerCase();
  if (METADATA_HOSTS.has(host)) {
    return { ok: false, error: 'Cloud metadata addresses are never allowed for ntfy.' };
  }
  const allowPrivate = opts.allowPrivateUrls ?? process.env.NTFY_ALLOW_PRIVATE_URLS === '1';
  if (!allowPrivate && isPrivateOrLoopbackHost(host)) {
    return {
      ok: false,
      error: 'Private/loopback ntfy URLs require NTFY_ALLOW_PRIVATE_URLS=1 on the server.',
    };
  }
  return { ok: true, url: `${parsed.origin}${parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '')}` };
}

export function validateNtfyTopic(topic: unknown): { ok: true; topic: string } | { ok: false; error: string } {
  if (typeof topic !== 'string' || !TOPIC_RE.test(topic.trim())) {
    return { ok: false, error: 'topic must be 1–64 letters, digits, underscores, or hyphens.' };
  }
  return { ok: true, topic: topic.trim() };
}

function sanitizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const t = item.trim();
    if (TAG_RE.test(t) && !out.includes(t)) out.push(t);
    if (out.length >= 8) break;
  }
  return out;
}

function toPublicConfig(stored: NtfyConfigStored | null): NtfyConfigPublic | null {
  if (!stored) return null;
  return {
    enabled: stored.enabled,
    serverUrl: stored.serverUrl,
    topic: stored.topic,
    hasToken: Boolean(stored.token && stored.token.trim().length > 0),
    defaultPriority: stored.defaultPriority,
    defaultTags: stored.defaultTags,
    updatedAt: stored.updatedAt,
  };
}

export async function getNtfyConfigStored(userId: string): Promise<NtfyConfigStored | null> {
  const raw = await storeGet<NtfyConfigStored>(ntfyNamespace(userId), 'config');
  if (!raw || typeof raw !== 'object' || typeof raw.serverUrl !== 'string' || typeof raw.topic !== 'string') {
    return null;
  }
  return {
    enabled: raw.enabled === true,
    serverUrl: raw.serverUrl,
    topic: raw.topic,
    ...(typeof raw.token === 'string' && raw.token ? { token: raw.token } : {}),
    defaultPriority: ([1, 2, 3, 4, 5].includes(raw.defaultPriority) ? raw.defaultPriority : 3) as NtfyPriority,
    defaultTags: sanitizeTags(raw.defaultTags),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
  };
}

export async function getNtfyConfigPublic(userId: string): Promise<NtfyConfigPublic | null> {
  return toPublicConfig(await getNtfyConfigStored(userId));
}

export async function saveNtfyConfig(
  userId: string,
  input: {
    enabled: boolean;
    serverUrl: string;
    topic: string;
    token?: string | null;
    defaultPriority?: NtfyPriority;
    defaultTags?: string[];
  },
): Promise<NtfyConfigPublic> {
  const urlCheck = validateNtfyServerUrl(input.serverUrl);
  if (!urlCheck.ok) throw new AppError(400, urlCheck.error);
  const topicCheck = validateNtfyTopic(input.topic);
  if (!topicCheck.ok) throw new AppError(400, topicCheck.error);

  const existing = await getNtfyConfigStored(userId);
  let token: string | undefined;
  if (input.token === null || input.token === '') {
    token = undefined; // explicit clear
  } else if (typeof input.token === 'string') {
    token = input.token.trim();
  } else {
    token = existing?.token; // preserve existing token if omitted
  }

  const priority = ([1, 2, 3, 4, 5].includes(input.defaultPriority as number)
    ? input.defaultPriority
    : 3) as NtfyPriority;

  const stored: NtfyConfigStored = {
    enabled: input.enabled === true,
    serverUrl: urlCheck.url,
    topic: topicCheck.topic,
    ...(token ? { token } : {}),
    defaultPriority: priority,
    defaultTags: sanitizeTags(input.defaultTags ?? existing?.defaultTags ?? []),
    updatedAt: new Date().toISOString(),
  };
  await storePut(ntfyNamespace(userId), 'config', stored as unknown as Record<string, unknown>);
  return toPublicConfig(stored)!;
}

/** Publish a bounded push notification to the user's configured ntfy topic. */
export async function sendNtfyNotification(
  userId: string,
  input: NtfySendInput,
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<NtfySendResult> {
  const cfg = await getNtfyConfigStored(userId);
  if (!cfg || !cfg.enabled) {
    return { delivered: false, error: 'ntfy notification channel is not enabled.' };
  }
  const urlCheck = validateNtfyServerUrl(cfg.serverUrl);
  if (!urlCheck.ok) return { delivered: false, error: urlCheck.error };

  const targetUrl = `${urlCheck.url}/${encodeURIComponent(cfg.topic)}`;
  const title = String(input.title ?? 'Digby').replace(/[\r\n\u0000]/g, ' ').trim().slice(0, 120) || 'Digby';
  const body = String(input.message ?? '').replace(/\u0000/g, '').trim().slice(0, 4096);
  if (!body) return { delivered: false, error: 'Notification message cannot be empty.' };

  const priority = ([1, 2, 3, 4, 5].includes(input.priority as number)
    ? input.priority
    : cfg.defaultPriority) as NtfyPriority;
  const tags = input.tags ? sanitizeTags(input.tags) : cfg.defaultTags;

  const headers: Record<string, string> = {
    'Content-Type': 'text/plain; charset=utf-8',
    Title: title,
    Priority: String(priority),
  };
  if (tags.length > 0) headers.Tags = tags.join(',');
  if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
  if (input.clickUrl && /^https?:\/\//i.test(input.clickUrl)) {
    headers.Click = input.clickUrl.replace(/[\r\n\u0000]/g, '').slice(0, 512);
  }

  const doFetch = opts.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 8000);
  try {
    const res = await doFetch(targetUrl, {
      method: 'POST',
      headers,
      body,
      signal: controller.signal,
    });
    if (!res.ok) {
      return { delivered: false, status: res.status, error: `ntfy server returned HTTP ${res.status}.` };
    }
    return { delivered: true, status: res.status };
  } catch (err: any) {
    return { delivered: false, error: err?.name === 'AbortError' ? 'ntfy request timed out.' : String(err?.message ?? err) };
  } finally {
    clearTimeout(timer);
  }
}
