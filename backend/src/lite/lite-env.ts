/**
 * Digby Lite boot plan (roadmap SEC-5) — the PURE half of the supervisor:
 * which secrets exist and what they look like, and the exact environment each
 * process inside the container gets. lite/supervisor.ts does the I/O.
 *
 * Near-zero config: an operator passes at most a model endpoint (or picks one
 * in the setup wizard), SELFHOST_PUBLIC_URL when the instance is not reached at
 * http://localhost:8080, and optionally SELFHOST_ADMIN_EMAIL. Everything else
 * is derived here or generated on first boot into the data volume.
 *
 * Every process gets an explicit environment (never "inherit everything"):
 *   - backend   the operator's env (so any documented backend setting works
 *               exactly as in the full stack) + the computed values below;
 *   - frontend  only the frontend's own settings — never a secret;
 *   - postgres  the digby-postgres first-run contract (POSTGRES_* + PGDATA);
 *   - migrate   DATABASE_URL only;
 *   - proxy     its three ports.
 */

export const LITE_PG_MAJOR = '16';
export const LITE_DB_USER = 'admin';
export const LITE_DB_NAME = 'admin_db';

/** In-container ports. Only the public one is published; the rest bind 127.0.0.1. */
export const LITE_PORTS = { public: 8080, backend: 4000, frontend: 3000, postgres: 5432 } as const;

export interface LitePaths {
  /** The ONE volume. */
  dataDir: string;
  pgData: string;
  secretsDir: string;
  secretsFile: string;
  /** Files the backend writes (feedback images, …), owned by the app user. */
  appDataDir: string;
  backendDir: string;
  frontendDir: string;
  postgresEntrypoint: string;
  pgBinDir: string;
}

export function liteDefaultPaths(dataDir = '/data'): LitePaths {
  return {
    dataDir,
    pgData: `${dataDir}/postgres`,
    secretsDir: `${dataDir}/secrets`,
    secretsFile: `${dataDir}/secrets/lite.env`,
    appDataDir: `${dataDir}/app`,
    backendDir: '/app/backend',
    frontendDir: '/app/frontend',
    postgresEntrypoint: '/usr/local/bin/digby-postgres-entrypoint',
    pgBinDir: `/usr/lib/postgresql/${LITE_PG_MAJOR}/bin`,
  };
}

// ── secrets ─────────────────────────────────────────────────────────────────

export type LiteSecretName = 'JWT_SECRET' | 'JWT_REFRESH_SECRET' | 'GOOGLE_TOKEN_ENCRYPTION_KEY' | 'POSTGRES_PASSWORD';

export interface LiteSecretSpec {
  name: LiteSecretName;
  /** Random bytes, written as hex. */
  bytes: number;
  /** May an operator-set env value win over the stored one? */
  envOverride: boolean;
  /** Validates a stored or operator-given value. */
  valid: (v: string) => boolean;
  why: string;
}

const HEX64 = /^[0-9a-f]{64}$/i;

export const LITE_SECRETS: readonly LiteSecretSpec[] = [
  { name: 'JWT_SECRET', bytes: 32, envOverride: true, valid: (v) => v.length >= 32 && !/\s/.test(v), why: 'signs access tokens; also derives the key that seals stored model-endpoint and coding credentials' },
  { name: 'JWT_REFRESH_SECRET', bytes: 32, envOverride: true, valid: (v) => v.length >= 32 && !/\s/.test(v), why: 'signs refresh tokens' },
  { name: 'GOOGLE_TOKEN_ENCRYPTION_KEY', bytes: 32, envOverride: true, valid: (v) => HEX64.test(v), why: 'AES-256-GCM key for OAuth tokens (Microsoft 365, Xero, Plaid, Google)' },
  // The cluster was initialised with the stored password: an env value can never replace it.
  { name: 'POSTGRES_PASSWORD', bytes: 24, envOverride: false, valid: (v) => /^[A-Za-z0-9]{16,}$/.test(v), why: 'the embedded database superuser (admin)' },
];

export type RandomBytes = (n: number) => Buffer;

export function generateSecret(spec: LiteSecretSpec, random: RandomBytes): string {
  return random(spec.bytes).toString('hex');
}

/** `KEY=value` lines; blank lines and `#` comments ignored. */
export function parseSecretsFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

export function serializeSecretsFile(values: Partial<Record<LiteSecretName, string>>): string {
  const lines = [
    '# Digby Lite secrets — generated on first boot, reused on every boot after.',
    '# Back this file up with the rest of the volume. Moving to the full stack:',
    '# copy JWT_SECRET, JWT_REFRESH_SECRET and GOOGLE_TOKEN_ENCRYPTION_KEY into its .env',
    '# (stored model-endpoint keys and OAuth tokens only decrypt with these), and',
    '# POSTGRES_PASSWORD too if you reuse the database volume (docs/DIGBY_LITE.md).',
  ];
  for (const spec of LITE_SECRETS) {
    const v = values[spec.name];
    if (v !== undefined) lines.push(`${spec.name}=${v}`);
  }
  return lines.join('\n') + '\n';
}

export interface SecretsResolution {
  /** What the processes use. */
  effective: Record<LiteSecretName, string>;
  /** What the file must hold (write it when `changed`). */
  stored: Record<LiteSecretName, string>;
  changed: boolean;
  generated: LiteSecretName[];
  /** First boot: an operator-set value became the stored one. */
  adopted: LiteSecretName[];
  /** An operator-set value wins over a different stored one (not persisted). */
  overridden: LiteSecretName[];
  /** An operator-set value that cannot apply (POSTGRES_PASSWORD after init). */
  ignored: LiteSecretName[];
}

/**
 * Merge the stored file with the operator's env. Missing secrets are generated
 * (or adopted from env on first sight); a malformed STORED value refuses to
 * boot rather than being silently replaced (that would orphan every token
 * sealed with it); a malformed ENV value refuses too.
 */
export function resolveLiteSecrets(stored: Record<string, string>, env: NodeJS.ProcessEnv, random: RandomBytes): SecretsResolution {
  const out = {
    effective: {} as Record<LiteSecretName, string>,
    stored: {} as Record<LiteSecretName, string>,
    changed: false,
    generated: [] as LiteSecretName[],
    adopted: [] as LiteSecretName[],
    overridden: [] as LiteSecretName[],
    ignored: [] as LiteSecretName[],
  };
  for (const spec of LITE_SECRETS) {
    const fromFile = stored[spec.name];
    const fromEnv = (env[spec.name] ?? '').trim();
    if (fromEnv && spec.envOverride && !spec.valid(fromEnv)) {
      throw new Error(`${spec.name} from the environment is malformed (${spec.name === 'GOOGLE_TOKEN_ENCRYPTION_KEY' ? '64 hex characters' : 'at least 32 characters'} expected) — fix or unset it`);
    }
    let value: string;
    if (fromFile !== undefined && fromFile !== '') {
      if (!spec.valid(fromFile)) throw new Error(`${spec.name} in the secrets file is malformed — restore the file from a backup (it seals stored tokens) or remove that line to generate a new one`);
      value = fromFile;
    } else if (fromEnv && spec.envOverride) {
      value = fromEnv;
      out.adopted.push(spec.name);
      out.changed = true;
    } else {
      value = generateSecret(spec, random);
      out.generated.push(spec.name);
      out.changed = true;
    }
    out.stored[spec.name] = value;
    let effective = value;
    if (fromEnv && fromEnv !== value) {
      if (spec.envOverride) { effective = fromEnv; out.overridden.push(spec.name); }
      else out.ignored.push(spec.name);
    }
    out.effective[spec.name] = effective;
  }
  return out;
}

// ── the environment plan ────────────────────────────────────────────────────

export function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host);
  } catch {
    return false;
  }
}

/** SELFHOST_PUBLIC_URL (validated, trailing slash dropped) or http://localhost:<port>. */
export function litePublicUrl(env: NodeJS.ProcessEnv, port: number): string {
  const raw = (env.SELFHOST_PUBLIC_URL ?? '').trim();
  if (!raw) return `http://localhost:${port}`;
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error(`SELFHOST_PUBLIC_URL=${JSON.stringify(raw)} is not a URL (expected e.g. https://digby.example.com)`); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('SELFHOST_PUBLIC_URL must be an http:// or https:// URL');
  return raw.replace(/\/+$/, '');
}

export function litePort(env: NodeJS.ProcessEnv): number {
  const raw = (env.LITE_HTTP_PORT ?? '').trim();
  if (!raw) return LITE_PORTS.public;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`LITE_HTTP_PORT=${JSON.stringify(raw)} is not a port`);
  return n;
}

const set = (v: string | undefined) => (v ?? '').trim() !== '';

/**
 * Backend settings Lite owns (computed below) or drops: a value the operator
 * passes for one of these is replaced, because the single-container layout
 * fixes it (the database, the bind address, the coding worker, Docker).
 */
const BACKEND_DROPPED = [
  'DOCKER_HOST', 'CODING_CONTAINER_MODE', 'CODING_WORKSPACE_VOLUME', 'DEPLOY_ENABLED', 'DEPLOY_STATE_DIR',
  'POSTGRES_USER', 'POSTGRES_DB', 'POSTGRES_PASSWORD', 'PGDATA', 'HOSTNAME',
];

/** Frontend settings forwarded verbatim when set (the frontend service's own list in the full stack). */
const FRONTEND_FORWARDED = /^(DIGBY_BRAND_[A-Z0-9_]+|DIGBY_BRANDING_DIR|DIGBY_OPERATOR_CONTACT_EMAIL|DIGBY_TRUSTED_PROXY_HOPS|TZ)$/;

export interface LiteEnvPlan {
  publicUrl: string;
  port: number;
  backend: Record<string, string>;
  migrate: Record<string, string>;
  frontend: Record<string, string>;
  proxy: Record<string, string>;
  postgres: Record<string, string>;
  /** Operator-facing boot notes (no secret values). */
  notes: string[];
}

export function databaseUrl(password: string): string {
  return `postgresql://${LITE_DB_USER}:${encodeURIComponent(password)}@127.0.0.1:${LITE_PORTS.postgres}/${LITE_DB_NAME}?sslmode=disable`;
}

function clean(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  return out;
}

export function buildLiteEnv(input: { env: NodeJS.ProcessEnv; secrets: Record<LiteSecretName, string>; paths: LitePaths }): LiteEnvPlan {
  const { env, secrets, paths } = input;
  const port = litePort(env);
  const publicUrl = litePublicUrl(env, port);
  const notes: string[] = [];
  const basePath = `${paths.pgBinDir}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`;
  const appHome = `${paths.appDataDir}/home`;
  const dbUrl = databaseUrl(secrets.POSTGRES_PASSWORD);

  // ── admin bootstrap ─────────────────────────────────────────────────────
  const adminEmail = (env.SELFHOST_ADMIN_EMAIL ?? '').trim();
  let firstSignup = (env.SELFHOST_ADMIN_FIRST_SIGNUP ?? '').trim();
  if (!adminEmail && !firstSignup) {
    if (isLoopbackUrl(publicUrl)) {
      firstSignup = '1';
      notes.push(`SELFHOST_ADMIN_EMAIL is unset and this instance is reached at ${publicUrl}, so the FIRST account registered becomes the administrator. Set SELFHOST_ADMIN_EMAIL before you expose it on a network.`);
    } else {
      notes.push('Nobody becomes administrator automatically: set SELFHOST_ADMIN_EMAIL=you@example.com (or SELFHOST_ADMIN_FIRST_SIGNUP=1 on a private network) and restart before registering.');
    }
  }

  const cookieSecure = set(env.COOKIE_SECURE) ? String(env.COOKIE_SECURE).trim() : (publicUrl.startsWith('https://') ? 'true' : 'false');
  const redisUrl = set(env.REDIS_URL) ? String(env.REDIS_URL).trim() : 'memory://';
  if (redisUrl !== 'memory://' && !/^memory:/i.test(redisUrl)) notes.push('REDIS_URL is set: using that Redis instead of the in-process store.');
  if (!set(env.MODEL_PROFILE)) notes.push('MODEL_PROFILE unset: using sovereign (model traffic stays on endpoints you run). Set MODEL_PROFILE=hosted to use a hosted provider key.');
  if (set(env.CODING_WORKER_CONCURRENCY) && env.CODING_WORKER_CONCURRENCY !== '0') notes.push('CODING_WORKER_CONCURRENCY is ignored: Digby Lite has no coding sandbox, so its in-process worker runs the background jobs only.');

  const passthrough: Record<string, string | undefined> = { ...env };
  for (const k of Object.keys(passthrough)) {
    if (k.startsWith('LITE_') || BACKEND_DROPPED.includes(k)) delete passthrough[k];
  }

  const backend = clean({
    ...passthrough,
    PATH: basePath,
    HOME: appHome,
    NODE_ENV: 'production',
    PORT: String(LITE_PORTS.backend),
    BACKEND_LISTEN_HOST: '127.0.0.1',
    DIGBY_LITE: '1',
    DIGBY_INSTANCE: 'selfhost',
    DATABASE_URL: dbUrl,
    REDIS_URL: redisUrl,
    JWT_SECRET: secrets.JWT_SECRET,
    JWT_REFRESH_SECRET: secrets.JWT_REFRESH_SECRET,
    GOOGLE_TOKEN_ENCRYPTION_KEY: secrets.GOOGLE_TOKEN_ENCRYPTION_KEY,
    JWT_EXPIRES_IN: env.JWT_EXPIRES_IN || '15m',
    JWT_REFRESH_EXPIRES_IN: env.JWT_REFRESH_EXPIRES_IN || '7d',
    SELFHOST_PUBLIC_URL: publicUrl,
    FRONTEND_URL: env.FRONTEND_URL || publicUrl,
    COOKIE_SECURE: cookieSecure,
    DEPLOY_HEALTH_PROBE_BASE_URL: env.DEPLOY_HEALTH_PROBE_BASE_URL || `http://127.0.0.1:${port}`,
    MODEL_PROFILE: env.MODEL_PROFILE || 'sovereign',
    SELFHOST_ADMIN_EMAIL: adminEmail || undefined,
    SELFHOST_ADMIN_FIRST_SIGNUP: firstSignup || undefined,
    // The chat code interpreter runs in a sandbox container Lite does not have:
    // off unless the operator explicitly turns it back on.
    CHAT_CODE_INTERPRETER_DISABLED: env.CHAT_CODE_INTERPRETER_DISABLED ?? '1',
    // In-process worker: the durable cron tier only (no coding slots).
    CODING_WORKER_CONCURRENCY: '0',
    CODING_WORKSPACE_ROOT: `${paths.appDataDir}/coding-workspaces`,
    CODING_ENV_ROOT: `${paths.appDataDir}/coding-session-env`,
    FEEDBACK_IMAGES_ROOT: `${paths.appDataDir}/feedback-images`,
    // ENG-17: training-data exports + the rolling capture live on the one volume (backed up with it).
    TRAINING_DATA_DIR: `${paths.appDataDir}/training-data`,
    NODE_OPTIONS: env.LITE_BACKEND_NODE_OPTIONS || '--max-old-space-size=1536',
  });

  const frontend: Record<string, string> = {
    PATH: basePath,
    HOME: appHome,
    NODE_ENV: 'production',
    HOSTNAME: '127.0.0.1',
    PORT: String(LITE_PORTS.frontend),
    DIGBY_INSTANCE: 'selfhost',
    SELFHOST_PUBLIC_URL: publicUrl,
    NEXT_PUBLIC_SITE_URL: env.NEXT_PUBLIC_SITE_URL || publicUrl,
    BACKEND_URL: `http://127.0.0.1:${LITE_PORTS.backend}`,
    NEXT_TELEMETRY_DISABLED: '1',
    NODE_OPTIONS: env.LITE_FRONTEND_NODE_OPTIONS || '--max-old-space-size=512',
  };
  for (const [k, v] of Object.entries(env)) if (v !== undefined && FRONTEND_FORWARDED.test(k)) frontend[k] = v;

  const migrate: Record<string, string> = {
    PATH: basePath,
    HOME: appHome,
    NODE_ENV: 'production',
    DATABASE_URL: dbUrl,
    PRISMA_HIDE_UPDATE_MESSAGE: '1',
  };

  const proxy: Record<string, string> = {
    PATH: basePath,
    NODE_ENV: 'production',
    LITE_HTTP_PORT: String(port),
    LITE_BACKEND_PORT: String(LITE_PORTS.backend),
    LITE_FRONTEND_PORT: String(LITE_PORTS.frontend),
    LITE_TRUSTED_PROXY_HOPS: (env.LITE_TRUSTED_PROXY_HOPS ?? '').trim() || '0',
  };

  const postgres: Record<string, string> = {
    PATH: basePath,
    LANG: 'en_US.utf8',
    PGDATA: paths.pgData,
    POSTGRES_USER: LITE_DB_USER,
    POSTGRES_PASSWORD: secrets.POSTGRES_PASSWORD,
    POSTGRES_DB: LITE_DB_NAME,
  };

  return { publicUrl, port, backend, migrate, frontend, proxy, postgres, notes };
}
