/**
 * AGT-4 — saved browser logins (persistence).
 *
 * A row exists only because the user ticked "Save this login" on the private
 * credential form. One row per user + site origin (saving again for the same
 * site replaces it). The password is encrypted at rest with the helper that
 * protects stored API keys (coding/credentials.service encryptValue — AES-256-GCM,
 * key derived from JWT_SECRET) and is never returned by any API: the list shows
 * the site, the username and when it was last used.
 *
 * TENANCY: every query is keyed on the caller's user id, and the ownership test
 * is part of the query itself, so another user's id behaves like a missing one
 * (404, no existence leak).
 *
 * GHOST: a ghost chat can never save (chatAllowsSave). The chat row's own flag
 * decides, read server-side — never a client claim — and the instance kill
 * switch for ghost mode does not relax it: a chat the user marked private never
 * writes a credential.
 *
 * Jest-safe: prisma and the credentials helper load lazily.
 */

import { AppError } from '../../../middleware/app-error';

type Prisma = typeof import('../../../config/database').default;
let _db: Prisma | null = null;
async function db(): Promise<Prisma> {
  if (!_db) _db = (await import('../../../config/database')).default;
  return _db;
}
async function crypto() {
  return import('../../digby/coding/credentials.service');
}

export interface SavedLoginDto {
  id: string;
  origin: string;
  username: string;
  createdAt: Date;
  lastUsedAt: Date | null;
}

const PUBLIC_FIELDS = { id: true, origin: true, username: true, createdAt: true, lastUsedAt: true } as const;

/** Saved logins per user — far above any real use; bounds the list read. */
export const SAVED_LOGIN_MAX_PER_USER = 200;

/** Canonical origin ("https://Example.com:443/x" → "https://example.com"), or null. */
export function canonicalOrigin(url: string | null | undefined): string | null {
  try {
    const u = new URL(String(url ?? ''));
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.origin.toLowerCase();
  } catch {
    return null;
  }
}

/** "https://www.example.com" → "www.example.com" (for cards and summaries). */
export function originHost(origin: string): string {
  try { return new URL(origin).host; } catch { return origin; }
}

export async function listSavedLogins(userId: string): Promise<SavedLoginDto[]> {
  return (await db()).savedLogin.findMany({
    where: { userId },
    orderBy: [{ origin: 'asc' }],
    select: PUBLIC_FIELDS,
    take: SAVED_LOGIN_MAX_PER_USER,
  });
}

/** Delete one of the caller's saved logins; 404 when missing or not theirs. */
export async function deleteSavedLogin(userId: string, id: string): Promise<void> {
  const r = await (await db()).savedLogin.deleteMany({ where: { id, userId } });
  if (r.count === 0) throw new AppError(404, 'Saved login not found');
}

/** The caller's saved login for one origin (internal — carries the ciphertext). */
export async function findSavedLogin(userId: string, origin: string): Promise<{ id: string; origin: string; username: string; secretEnc: string } | null> {
  return (await db()).savedLogin.findFirst({
    where: { userId, origin },
    select: { id: true, origin: true, username: true, secretEnc: true },
  });
}

/** Decrypt a saved login's password, or null when the key rotated (re-enter it). */
export async function revealSavedLoginSecret(secretEnc: string): Promise<string | null> {
  try {
    return (await crypto()).decryptValue(secretEnc);
  } catch {
    return null;
  }
}

/** Save (or replace) the login for user + origin. The password is encrypted here. */
export async function saveLogin(input: { userId: string; origin: string; username: string; password: string }): Promise<SavedLoginDto> {
  const secretEnc = (await crypto()).encryptValue(input.password);
  const prisma = await db();
  return prisma.savedLogin.upsert({
    where: { userId_origin: { userId: input.userId, origin: input.origin } },
    create: { userId: input.userId, origin: input.origin, username: input.username, secretEnc },
    update: { username: input.username, secretEnc },
    select: PUBLIC_FIELDS,
  });
}

/** Stamp lastUsedAt after a saved login was filled. Best-effort. */
export async function touchSavedLogin(userId: string, id: string): Promise<void> {
  try {
    await (await db()).savedLogin.updateMany({ where: { id, userId }, data: { lastUsedAt: new Date() } });
  } catch { /* the fill already happened — a missed stamp is cosmetic */ }
}

/**
 * May a login typed in this run be saved? Only for a chat the user owns that is
 * NOT a ghost chat. A chat-less run cannot prove it is not private, so it never
 * saves (fail closed).
 */
export async function chatAllowsSave(userId: string, chatId: string | null): Promise<boolean> {
  if (!chatId) return false;
  try {
    const row = await (await db()).crossModelChat.findFirst({ where: { id: chatId, userId }, select: { ghostMode: true } });
    if (!row) return false;
    return row.ghostMode !== true;
  } catch {
    return false;
  }
}
