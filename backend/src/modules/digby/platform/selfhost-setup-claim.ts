/**
 * selfhost-setup-claim — fail-closed, one-time Setup Code for claiming the
 * first Administrator on a freshly unpacked self-hosted Digby instance.
 *
 * WHY THIS EXISTS
 *   Self-host first-admin auto-promotion is intentionally fail-closed by
 *   default (`SELFHOST_ADMIN_EMAIL` unset and `SELFHOST_ADMIN_FIRST_SIGNUP`
 *   off) so a stranger on a network-exposed box cannot race to become ADMIN.
 *   However, an operator who starts Docker Compose or Helm without pre-setting
 *   `SELFHOST_ADMIN_EMAIL` used to be stranded as a plain USER with no way
 *   into `/setup` except editing `.env`, restarting, and logging out/in.
 *
 * HOW IT STAYS FAIL-CLOSED
 *   - Runs ONLY on non-production instances (`!isProdInstance()`).
 *   - Active ONLY while the instance has ZERO usable admins (`isActive=true`,
 *     `deletedAt=null`, `role='ADMIN'`). Once any usable admin exists, the
 *     stored hash is deleted and claiming is permanently closed.
 *   - Generates 120 bits of CSPRNG entropy (`DIGBY-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX`),
 *     prints the plaintext code ONCE in the server startup logs (visible only
 *     to the host operator via `docker logs`), and stores ONLY its SHA-256
 *     digest in `system_settings` (`selfhost_setup_claim_hash`).
 *   - Verification uses `crypto.timingSafeEqual`, runs under the exact same
 *     `pg_advisory_xact_lock` transaction as `SELFHOST_ADMIN_EMAIL`, deletes
 *     the hash atomically on success (strictly single-use), and sits behind
 *     `authRateLimit` (20 attempts / 15 min per IP).
 */

import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { isProdInstance } from './instance-targets';
import { instancePublicUrl } from './instance-setup';
import { isDigbyLite } from '../../../lite/edition';

export const SETUP_CLAIM_SETTING_KEY = 'selfhost_setup_claim_hash';

/** Unambiguous uppercase base32 alphabet (omits 0/O and 1/I). */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_CHARS = 24; // 24 × 5 bits = 120 bits of CSPRNG entropy

/** Generate a human-readable 120-bit one-time Setup Code (`DIGBY-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX`). */
export function generateSetupClaimCode(random: (n: number) => Buffer = randomBytes): string {
  const bytes = random(CODE_CHARS);
  let raw = '';
  for (let i = 0; i < CODE_CHARS; i += 1) {
    raw += CODE_ALPHABET[bytes[i] & 31];
  }
  const groups: string[] = [];
  for (let i = 0; i < raw.length; i += 4) {
    groups.push(raw.slice(i, i + 4));
  }
  return `DIGBY-${groups.join('-')}`;
}

/**
 * Normalise user input before hashing: strip spaces/hyphens/underscores,
 * uppercase, and strip an optional leading `DIGBY` prefix so pasting either
 * `DIGBY-ABCD-...` or `ABCD-...` works identically.
 */
export function normalizeSetupClaimCode(raw: string): string {
  const compact = String(raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/[\s_-]+/g, '');
  if (!compact) return '';
  return compact.startsWith('DIGBY') && compact.length > 5 ? compact.slice(5) : compact;
}

/** SHA-256 hex digest of a normalised setup code. */
export function hashSetupClaimCode(normalized: string): string {
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

/** Constant-time verification of a raw user-entered code against a stored SHA-256 hex digest. */
export function verifySetupClaimHash(rawCode: string, storedHexHash: string): boolean {
  const normalized = normalizeSetupClaimCode(rawCode);
  if (!normalized || normalized.length < 16) return false;
  if (typeof storedHexHash !== 'string' || !/^[0-9a-f]{64}$/i.test(storedHexHash)) return false;
  const candidate = Buffer.from(hashSetupClaimCode(normalized), 'hex');
  const expected = Buffer.from(storedHexHash, 'hex');
  if (candidate.length !== expected.length) return false;
  return timingSafeEqual(candidate, expected);
}

/** Operator-friendly startup box printed when an instance boots with 0 usable admins. */
export function formatSetupClaimBanner(
  code: string,
  publicUrl: string | null,
  lite: boolean,
): string {
  const base = (publicUrl || 'http://localhost:8080').replace(/\/+$/, '');
  const container = lite ? 'digby-lite' : 'digby-backend';
  return [
    '',
    '========================================================================',
    '  Digby First-Time Admin Setup (one-time code)',
    '------------------------------------------------------------------------',
    '  No administrator account exists on this instance yet.',
    `  1. Open ${base}/login?signup=true and create your account.`,
    `  2. Open ${base}/setup and enter this one-time code:`,
    '',
    `     Setup code: ${code}`,
    '',
    `  (Re-view anytime: docker logs ${container} | grep "Setup code")`,
    '========================================================================',
    '',
  ].join('\n');
}

const USABLE_ADMIN_WHERE = { role: 'ADMIN' as const, isActive: true, deletedAt: null };

/**
 * Boot hook (called non-fatally by `server.ts` after DB connect):
 *  - No-op on production.
 *  - When >= 1 usable admin exists: removes any stale setup claim hash.
 *  - When 0 usable admins exist: mints a fresh one-time Setup Code, stores
 *    ONLY its SHA-256 hash in `system_settings`, and logs the banner once.
 */
export async function ensureSelfhostSetupClaimCode(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ generated: boolean }> {
  if (isProdInstance(env)) return { generated: false };

  const adminCount = await prisma.user.count({ where: USABLE_ADMIN_WHERE });
  if (adminCount > 0) {
    await prisma.systemSetting.deleteMany({ where: { key: SETUP_CLAIM_SETTING_KEY } });
    return { generated: false };
  }

  const code = generateSetupClaimCode();
  const hash = hashSetupClaimCode(normalizeSetupClaimCode(code));
  await prisma.systemSetting.upsert({
    where: { key: SETUP_CLAIM_SETTING_KEY },
    create: { key: SETUP_CLAIM_SETTING_KEY, value: hash },
    update: { value: hash },
  });

  logger.info(formatSetupClaimBanner(code, instancePublicUrl(env), isDigbyLite(env)));
  return { generated: true };
}
