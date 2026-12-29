/**
 * AGT-4 — saved browser logins (persistence) + optional model-blind TOTP secret.
 *
 * A row exists only because the user ticked "Save this login" on the private
 * credential form. One row per user + site origin (saving again for the same
 * site replaces it). The password (and optional RFC 6238 TOTP secret) is
 * encrypted at rest with the helper that protects stored API keys
 * (coding/credentials.service encryptValue — AES-256-GCM, key derived from
 * JWT_SECRET) and is never returned by any API: the list shows the site, the
 * username and when it was last used.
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
 * TOTP STORAGE: plain password saves keep raw encrypted password in `secretEnc`
 * (100% backward compatible). When a TOTP secret is attached, we store an
 * encrypted versioned JSON envelope inside `secretEnc` (or read an explicit
 * `totpSecretEnc` field when supplied), and `generateSavedLoginTotp()` mints
 * live codes without ever returning the raw secret to any LLM surface.
 *
 * Jest-safe: prisma and the credentials helper load lazily.
 */

import { AppError } from '../../../middleware/app-error';
import { generateTotp, resolveTotpInput, type GeneratedTotp, type TotpOptions } from './totp';

type Prisma = typeof import('../../../config/database').default;
let _db: Prisma | null = null;
async function db(): Promise<Prisma> {
  if (!_db) _db = (await import('../../../config/database')).default;
  return _db;
}
async function crypto() {
  return import('../coding/credentials.service');
}

export interface SavedLoginDto {
  id: string;
  origin: string;
  username: string;
  /** The user's explicit allow for machine-triggered (unattended) runs. */
  allowUnattended: boolean;
  createdAt: Date;
  lastUsedAt: Date | null;
}

export interface SavedLoginSecretRecord {
  id: string;
  origin: string;
  username: string;
  secretEnc: string;
  /** Optional separate encrypted TOTP secret ciphertext (or carried inside v2 secretEnc envelope). */
  totpSecretEnc?: string | null;
  allowUnattended?: boolean;
}

const PUBLIC_FIELDS = { id: true, origin: true, username: true, allowUnattended: true, createdAt: true, lastUsedAt: true } as const;
const SECRET_ENVELOPE_PREFIX = 'digby_saved_login_v2:';

interface SecretEnvelopeV2 {
  password: string;
  totpSecret?: string;
}

function encodeSecretPayload(password: string, totpSecret?: string | null): string {
  const cleanTotp = typeof totpSecret === 'string' ? totpSecret.trim() : '';
  if (!cleanTotp) return password;
  // Validate the TOTP secret/URI before persisting so malformed secrets fail fast.
  resolveTotpInput(cleanTotp);
  const env: SecretEnvelopeV2 = { password, totpSecret: cleanTotp };
  return `${SECRET_ENVELOPE_PREFIX}${JSON.stringify(env)}`;
}

function decodeSecretPayload(plaintext: string): SecretEnvelopeV2 {
  if (plaintext.startsWith(SECRET_ENVELOPE_PREFIX)) {
    try {
      const parsed = JSON.parse(plaintext.slice(SECRET_ENVELOPE_PREFIX.length));
      if (parsed && typeof parsed === 'object' && typeof parsed.password === 'string') {
        return {
          password: parsed.password,
          ...(typeof parsed.totpSecret === 'string' && parsed.totpSecret.trim()
            ? { totpSecret: parsed.totpSecret.trim() }
            : {}),
        };
      }
    } catch { /* fall through to legacy raw password */ }
  }
  return { password: plaintext };
}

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
export async function findSavedLogin(userId: string, origin: string): Promise<SavedLoginSecretRecord | null> {
  return (await db()).savedLogin.findFirst({
    where: { userId, origin },
    select: { id: true, origin: true, username: true, secretEnc: true, allowUnattended: true },
  });
}

/**
 * Turn the explicit "use on unattended runs" allow on or off for one of the
 * caller's saved logins; 404 when missing or not theirs. Only the owner's own
 * authenticated request reaches this (Account → Saved logins) — no agent tool
 * can flip it.
 */
export async function setAllowUnattended(userId: string, id: string, allow: boolean): Promise<void> {
  const r = await (await db()).savedLogin.updateMany({ where: { id, userId }, data: { allowUnattended: allow === true } });
  if (r.count === 0) throw new AppError(404, 'Saved login not found');
}

/** Encrypt a validated Base32 / otpauth://totp secret at rest. */
export async function encryptTotpSecret(totpSecret: string): Promise<string> {
  const clean = String(totpSecret ?? '').trim();
  resolveTotpInput(clean);
  return (await crypto()).encryptValue(clean);
}

/** Decrypt a saved login's password, or null when the key rotated (re-enter it). */
export async function revealSavedLoginSecret(secretEnc: string): Promise<string | null> {
  try {
    const raw = (await crypto()).decryptValue(secretEnc);
    return decodeSecretPayload(raw).password;
  } catch {
    return null;
  }
}

/** Decrypt a saved login's optional TOTP secret (from `totpSecretEnc` or v2 `secretEnc` envelope), or null. */
export async function revealSavedLoginTotpSecret(
  record: { secretEnc?: string | null; totpSecretEnc?: string | null },
): Promise<string | null> {
  try {
    const c = await crypto();
    if (typeof record.totpSecretEnc === 'string' && record.totpSecretEnc) {
      const dec = c.decryptValue(record.totpSecretEnc).trim();
      return dec || null;
    }
    if (typeof record.secretEnc === 'string' && record.secretEnc) {
      const dec = c.decryptValue(record.secretEnc);
      return decodeSecretPayload(dec).totpSecret ?? null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Mint a live RFC 6238 TOTP code model-blind from a saved login record (reading
 * either `totpSecretEnc` or a v2 `secretEnc` envelope). Returns `null` when no
 * TOTP secret is configured or decryption fails.
 */
export async function generateSavedLoginTotp(
  record: { secretEnc?: string | null; totpSecretEnc?: string | null },
  opts: TotpOptions = {},
): Promise<GeneratedTotp | null> {
  const secret = await revealSavedLoginTotpSecret(record);
  if (!secret) return null;
  try {
    return generateTotp(secret, opts);
  } catch {
    return null;
  }
}

/**
 * Attach, replace, or clear the encrypted TOTP secret on one of the caller's
 * saved logins (scoped by `userId`, 404 when missing). Preserves the existing
 * encrypted password cleanly.
 */
export async function setSavedLoginTotp(userId: string, id: string, totpSecret: string | null): Promise<void> {
  const prisma = await db();
  const existing = await prisma.savedLogin.findFirst({
    where: { id, userId },
    select: { id: true, secretEnc: true },
  });
  if (!existing) throw new AppError(404, 'Saved login not found');
  const password = await revealSavedLoginSecret(existing.secretEnc);
  if (password === null) throw new AppError(409, 'Saved login secret cannot be read — re-save the login first');
  const nextSecretEnc = (await crypto()).encryptValue(encodeSecretPayload(password, totpSecret));
  const r = await prisma.savedLogin.updateMany({ where: { id, userId }, data: { secretEnc: nextSecretEnc } });
  if (r.count === 0) throw new AppError(404, 'Saved login not found');
}

/** Save (or replace) the login for user + origin. The password (and optional TOTP secret) is encrypted here. */
export async function saveLogin(input: {
  userId: string;
  origin: string;
  username: string;
  password: string;
  totpSecret?: string | null;
}): Promise<SavedLoginDto> {
  const payload = encodeSecretPayload(input.password, input.totpSecret);
  const secretEnc = (await crypto()).encryptValue(payload);
  const prisma = await db();
  return prisma.savedLogin.upsert({
    where: { userId_origin: { userId: input.userId, origin: input.origin } },
    create: { userId: input.userId, origin: input.origin, username: input.username, secretEnc },
    update: { username: input.username, secretEnc, allowUnattended: false },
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
