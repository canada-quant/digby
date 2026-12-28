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
 *   - Optional bearer token is AES-256-GCM encrypted at rest (`tokenEnc` via
 *     `credentials.service`) and NEVER returned raw by `getNtfyConfigPublic`
 *     (masked `hasToken: boolean` only).
 *   - Strict URL scheme (`http:` / `https:`), IPv4 + IPv6 + IPv4-mapped IPv6 +
 *     single-label host SSRF guard, async DNS pre-flight resolution check
 *     against rebinding, and `redirect: 'manual'` (3xx redirects blocked).
 *   - Cloud metadata / IMDS addresses (`169.254.169.254`, `169.254.170.2`,
 *     `100.100.100.200`, `fd00:ec2::254`, and IPv4-mapped forms) are ALWAYS
 *     blocked even when an admin enables private homelab URLs.
 *   - Private/loopback homelab URLs (e.g., same-LAN Docker ntfy) are controlled
 *     by an admin-only DB setting (`['instance', 'ntfy'] / 'settings'`), so the
 *     toggle works identically across Docker Compose, Helm, air-gap, and Lite
 *     with zero unforwarded env vars.
 *   - Bounded fetch timeout (8 s) and title/body length caps.
 */

import * as dns from 'dns';
import * as net from 'net';
import { AppError } from '../../../middleware/app-error';
import { decryptValue, encryptValue } from '../coding/credentials.service';
import { storeGet, storePut } from '../memory/context-store';

export type NtfyPriority = 1 | 2 | 3 | 4 | 5;

export interface NtfyAdminSettings {
  allowPrivateUrls: boolean;
  updatedAt?: string;
}

export interface NtfyConfigStoredRaw {
  enabled: boolean;
  serverUrl: string;
  topic: string;
  tokenEnc?: string;
  /** Legacy plaintext field — read-only compatibility; always migrated to `tokenEnc` on write. */
  token?: string;
  defaultPriority: NtfyPriority;
  defaultTags: string[];
  updatedAt: string;
}

export interface NtfyConfigResolved {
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

export type NtfyDnsLookup = (
  hostname: string,
  options: { all: true },
) => Promise<Array<{ address: string; family: number }>>;

const TOPIC_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TAG_RE = /^[A-Za-z0-9_+-]{1,32}$/;
const ADMIN_NS = ['instance', 'ntfy'];
const ADMIN_KEY = 'settings';

const METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '100.100.100.200',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'fd00:ec2::254',
]);

export function ntfyNamespace(userId: string): string[] {
  return ['ntfy-channel', 'user', userId];
}

function stripIpv6Brackets(host: string): string {
  return host.trim().toLowerCase().replace(/^\[|\]$/g, '');
}

/** Extract dotted-quad IPv4 from IPv4-mapped IPv6 forms (`::ffff:a.b.c.d` or `::ffff:xxxx:xxxx`). */
function extractMappedIpv4(raw: string): string | null {
  const h = stripIpv6Brackets(raw);
  const dotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(h);
  if (dotted) return dotted[1];
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(h);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

function isMetadataIpOrHost(raw: string): boolean {
  const h = stripIpv6Brackets(raw).replace(/\.+$/, '');
  if (METADATA_HOSTS.has(h)) return true;
  const mapped = extractMappedIpv4(h);
  if (mapped && METADATA_HOSTS.has(mapped)) return true;
  return false;
}

function isPrivateIpv4(ip: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return false;
  const [a, b, c, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (a > 255 || b > 255 || c > 255 || d > 255) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale RFC6598
  if (a === 169 && b === 254) return true; // link-local / IMDS
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isPrivateOrLoopbackIp(raw: string): boolean {
  const h = stripIpv6Brackets(raw);
  const family = net.isIP(h);
  if (family === 4) return isPrivateIpv4(h);
  if (family === 6) {
    const mapped = extractMappedIpv4(h);
    if (mapped) return isPrivateIpv4(mapped);
    const bare = h.split('%')[0];
    if (bare === '::' || bare === '::1') return true;
    // ULA fc00::/7, link-local fe80::/10, multicast ff00::/8, loopback/unspecified
    const firstGroup = bare.split(':')[0] || '0';
    const v = parseInt(firstGroup, 16);
    if (!Number.isFinite(v)) return true;
    if ((v & 0xfe00) === 0xfc00) return true; // fc00::/7
    if ((v & 0xffc0) === 0xfe80) return true; // fe80::/10
    if ((v & 0xff00) === 0xff00) return true; // ff00::/8
    if (/^0(:0)*$/.test(bare) || /^0(:0)*:1$/.test(bare)) return true;
    return false;
  }
  return false;
}

function isPrivateOrLoopbackHost(host: string): boolean {
  const h = stripIpv6Brackets(host).replace(/\.+$/, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
    return true;
  }
  if (net.isIP(h) !== 0) {
    return isPrivateOrLoopbackIp(h);
  }
  // Single-label hostnames (e.g. Docker Compose service names like `ntfy`, `redis`) are internal.
  if (!h.includes('.')) return true;
  return false;
}

/** Read admin-controlled instance ntfy settings (fail-closed: `allowPrivateUrls: false`). */
export async function getNtfyAdminSettings(): Promise<NtfyAdminSettings> {
  try {
    const raw = await storeGet<NtfyAdminSettings>(ADMIN_NS, ADMIN_KEY);
    return {
      allowPrivateUrls: raw?.allowPrivateUrls === true,
      ...(typeof raw?.updatedAt === 'string' ? { updatedAt: raw.updatedAt } : {}),
    };
  } catch {
    return { allowPrivateUrls: false };
  }
}

/** Update admin-controlled instance ntfy settings. */
export async function setNtfyAdminSettings(input: { allowPrivateUrls: boolean }): Promise<NtfyAdminSettings> {
  const next: NtfyAdminSettings = {
    allowPrivateUrls: input.allowPrivateUrls === true,
    updatedAt: new Date().toISOString(),
  };
  await storePut(ADMIN_NS, ADMIN_KEY, next as unknown as Record<string, unknown>);
  return next;
}

/** Validate an ntfy server base URL (fail-closed against SSRF / IMDS). Pure. */
export function validateNtfyServerUrl(
  rawUrl: unknown,
  opts: { allowPrivateUrls?: boolean } = {},
): { ok: true; url: string; hostname: string } | { ok: false; error: string } {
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
  const host = stripIpv6Brackets(parsed.hostname);
  if (isMetadataIpOrHost(host)) {
    return { ok: false, error: 'Cloud metadata addresses are never allowed for ntfy.' };
  }
  const allowPrivate = opts.allowPrivateUrls === true;
  if (!allowPrivate && isPrivateOrLoopbackHost(host)) {
    return {
      ok: false,
      error: 'Private/loopback ntfy URLs require an admin to enable private ntfy URLs in admin settings.',
    };
  }
  return {
    ok: true,
    url: `${parsed.origin}${parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '')}`,
    hostname: host,
  };
}

/** Async DNS pre-flight check to block DNS-rebinding SSRF to IMDS or private ranges. */
async function verifyResolvedHostSafe(
  hostname: string,
  allowPrivate: boolean,
  lookupImpl?: NtfyDnsLookup,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const bare = stripIpv6Brackets(hostname);
  if (net.isIP(bare) !== 0) {
    if (isMetadataIpOrHost(bare)) return { ok: false, error: 'Cloud metadata addresses are never allowed for ntfy.' };
    if (!allowPrivate && isPrivateOrLoopbackIp(bare)) {
      return { ok: false, error: 'Private/loopback ntfy URLs are blocked by SSRF policy.' };
    }
    return { ok: true };
  }
  const doLookup: NtfyDnsLookup = lookupImpl ?? ((h, o) => dns.promises.lookup(h, o));
  let records: Array<{ address: string; family: number }>;
  try {
    records = await doLookup(bare, { all: true });
  } catch {
    return { ok: false, error: `Could not resolve ntfy host "${bare}".` };
  }
  if (!Array.isArray(records) || records.length === 0) {
    return { ok: false, error: `Could not resolve ntfy host "${bare}".` };
  }
  for (const rec of records) {
    const addr = String(rec?.address ?? '').trim();
    if (!addr) continue;
    if (isMetadataIpOrHost(addr)) {
      return { ok: false, error: 'ntfy host resolved to a blocked cloud metadata address.' };
    }
    if (!allowPrivate && isPrivateOrLoopbackIp(addr)) {
      return { ok: false, error: 'ntfy host resolved to a private/loopback IP blocked by SSRF policy.' };
    }
  }
  return { ok: true };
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

function safeDecryptToken(enc: string | undefined): string | undefined {
  if (!enc) return undefined;
  try {
    const v = decryptValue(enc);
    return typeof v === 'string' && v.trim() ? v.trim() : undefined;
  } catch {
    return undefined;
  }
}

function toPublicConfig(stored: NtfyConfigResolved | null): NtfyConfigPublic | null {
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

export async function getNtfyConfigStored(userId: string): Promise<NtfyConfigResolved | null> {
  const raw = await storeGet<NtfyConfigStoredRaw>(ntfyNamespace(userId), 'config');
  if (!raw || typeof raw !== 'object' || typeof raw.serverUrl !== 'string' || typeof raw.topic !== 'string') {
    return null;
  }
  const token =
    typeof raw.tokenEnc === 'string' && raw.tokenEnc
      ? safeDecryptToken(raw.tokenEnc)
      : (typeof raw.token === 'string' && raw.token.trim() ? raw.token.trim() : undefined);
  return {
    enabled: raw.enabled === true,
    serverUrl: raw.serverUrl,
    topic: raw.topic,
    ...(token ? { token } : {}),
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
  const adminSettings = await getNtfyAdminSettings();
  const urlCheck = validateNtfyServerUrl(input.serverUrl, { allowPrivateUrls: adminSettings.allowPrivateUrls });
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

  const updatedAt = new Date().toISOString();
  const toStore: NtfyConfigStoredRaw = {
    enabled: input.enabled === true,
    serverUrl: urlCheck.url,
    topic: topicCheck.topic,
    ...(token ? { tokenEnc: encryptValue(token) } : {}),
    defaultPriority: priority,
    defaultTags: sanitizeTags(input.defaultTags ?? existing?.defaultTags ?? []),
    updatedAt,
  };
  await storePut(ntfyNamespace(userId), 'config', toStore as unknown as Record<string, unknown>);
  return toPublicConfig({
    enabled: toStore.enabled,
    serverUrl: toStore.serverUrl,
    topic: toStore.topic,
    ...(token ? { token } : {}),
    defaultPriority: toStore.defaultPriority,
    defaultTags: toStore.defaultTags,
    updatedAt,
  })!;
}

/** Publish a bounded push notification to the user's configured ntfy topic. */
export async function sendNtfyNotification(
  userId: string,
  input: NtfySendInput,
  opts: { fetchImpl?: typeof fetch; dnsLookup?: NtfyDnsLookup; timeoutMs?: number } = {},
): Promise<NtfySendResult> {
  const cfg = await getNtfyConfigStored(userId);
  if (!cfg || !cfg.enabled) {
    return { delivered: false, error: 'ntfy notification channel is not enabled.' };
  }
  const adminSettings = await getNtfyAdminSettings();
  const urlCheck = validateNtfyServerUrl(cfg.serverUrl, { allowPrivateUrls: adminSettings.allowPrivateUrls });
  if (!urlCheck.ok) return { delivered: false, error: urlCheck.error };

  const dnsCheck = await verifyResolvedHostSafe(urlCheck.hostname, adminSettings.allowPrivateUrls, opts.dnsLookup);
  if (!dnsCheck.ok) return { delivered: false, error: dnsCheck.error };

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
      redirect: 'manual',
      signal: controller.signal,
    });
    if (res.status >= 300 && res.status < 400) {
      return { delivered: false, status: res.status, error: `ntfy server attempted a redirect (HTTP ${res.status}) — blocked for SSRF safety.` };
    }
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
