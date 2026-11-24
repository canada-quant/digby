/**
 * Refuse to boot production on a PLACEHOLDER JWT secret.
 *
 * The example env files shipped in this repository (.env.example and
 * backend/.env.example) carry literal JWT_SECRET / JWT_REFRESH_SECRET values so
 * a developer can start the stack quickly. Those strings are public. The Zod
 * schema in env.ts only checks `min(32)`, and the placeholders are long enough,
 * so an instance whose env was copied from an example file without replacing
 * them would sign and accept tokens with a key anyone can read: a forged
 * `{ userId, role: 'admin' }` token would authenticate.
 *
 * The values below are compared LITERALLY (after trimming); they are the public
 * placeholders already in the example files, never a real secret. Only the
 * variable NAMES are ever printed. Development and test are untouched, so a
 * local setup that uses the example values keeps working.
 *
 * selfhost.env.example ships the two secrets EMPTY, which the schema already
 * refuses. config/jwt-placeholder.test.ts reads every example file and every
 * root docker-compose*.yml, so a new non-empty literal or a `:-` fallback that
 * is not in this set fails CI.
 *
 * Pure leaf — no imports, so env.ts and its test can use it directly.
 */

/** The public placeholder values (.env.example and backend/.env.example).
 *  Any of them in either secret refuses a production boot. */
export const PLACEHOLDER_JWT_SECRETS: ReadonlySet<string> = new Set([
  'your-super-secret-jwt-key-change-this-in-production-minimum-32-characters',
  'your-super-secret-refresh-key-change-this-in-production-minimum-32-characters',
  'your-super-secret-jwt-key-change-this-in-production',
  'your-super-secret-refresh-key-change-this-in-production',
]);

const JWT_SECRET_NAMES = ['JWT_SECRET', 'JWT_REFRESH_SECRET'] as const;

/**
 * Names (never values) of the JWT secrets that hold a public placeholder, when
 * NODE_ENV is 'production'. Empty for any other NODE_ENV, or when both secrets
 * are real.
 */
export function placeholderJwtSecretNames(env: {
  NODE_ENV?: string;
  JWT_SECRET?: string;
  JWT_REFRESH_SECRET?: string;
}): string[] {
  if (env.NODE_ENV !== 'production') return [];
  return JWT_SECRET_NAMES.filter((name) => {
    const v = env[name];
    return typeof v === 'string' && PLACEHOLDER_JWT_SECRETS.has(v.trim());
  });
}

/** The boot refusal line — names only, plus the fix. */
export function placeholderJwtSecretMessage(names: string[]): string {
  return `❌ Refusing to start: ${names.join(' and ')} ${names.length > 1 ? 'are' : 'is'} set to the public placeholder ` +
    'from .env.example (the value was copied from an example env file and never replaced). ' +
    'Anyone could forge login tokens with it. Set each to its own random value — generate with: openssl rand -hex 32 ' +
    '(JWT_REFRESH_SECRET must differ from JWT_SECRET) — in the instance env (.env), then restart.';
}
