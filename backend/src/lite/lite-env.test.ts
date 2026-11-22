/**
 * Digby Lite boot plan — the pure parts: secret generation / reuse rules and
 * the environment each in-container process gets (roadmap SEC-5).
 */
import { readFileSync } from 'fs';
import path from 'path';
import {
  buildLiteEnv, databaseUrl, generateSecret, isLoopbackUrl, liteDefaultPaths, litePort, litePublicUrl, LITE_SECRETS,
  parseSecretsFile, resolveLiteSecrets, serializeSecretsFile, type LiteSecretName,
} from './lite-env';

let counter = 0;
/** Deterministic "random": distinct bytes per call so generated values differ. */
const fakeRandom = (n: number) => Buffer.alloc(n, ++counter);
const SECRETS: Record<LiteSecretName, string> = {
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  GOOGLE_TOKEN_ENCRYPTION_KEY: 'c'.repeat(64),
  POSTGRES_PASSWORD: 'P4ssw0rdP4ssw0rdP4ssw0rd',
};
const paths = liteDefaultPaths('/data');

describe('secrets', () => {
  it('generates every secret as hex of its byte length on first boot', () => {
    const r = resolveLiteSecrets({}, {}, fakeRandom);
    expect(r.generated).toEqual(['JWT_SECRET', 'JWT_REFRESH_SECRET', 'GOOGLE_TOKEN_ENCRYPTION_KEY', 'POSTGRES_PASSWORD']);
    expect(r.changed).toBe(true);
    expect(r.stored.JWT_SECRET).toMatch(/^[0-9a-f]{64}$/);
    expect(r.stored.GOOGLE_TOKEN_ENCRYPTION_KEY).toMatch(/^[0-9a-f]{64}$/);
    expect(r.stored.POSTGRES_PASSWORD).toMatch(/^[0-9a-f]{48}$/);
    expect(new Set(Object.values(r.stored)).size).toBe(4);
    expect(r.effective).toEqual(r.stored);
    for (const spec of LITE_SECRETS) expect(spec.valid(r.stored[spec.name])).toBe(true);
  });

  it('reuses a complete stored set unchanged (second boot writes nothing)', () => {
    const r = resolveLiteSecrets({ ...SECRETS }, {}, fakeRandom);
    expect(r.changed).toBe(false);
    expect(r.generated).toEqual([]);
    expect(r.effective).toEqual(SECRETS);
  });

  it('fills only what is missing', () => {
    const { GOOGLE_TOKEN_ENCRYPTION_KEY: _drop, ...partial } = SECRETS;
    const r = resolveLiteSecrets(partial, {}, fakeRandom);
    expect(r.generated).toEqual(['GOOGLE_TOKEN_ENCRYPTION_KEY']);
    expect(r.stored.JWT_SECRET).toBe(SECRETS.JWT_SECRET);
  });

  it('first boot adopts an operator-set JWT secret into the file (so it sticks)', () => {
    const r = resolveLiteSecrets({}, { JWT_SECRET: 'z'.repeat(40) }, fakeRandom);
    expect(r.adopted).toEqual(['JWT_SECRET']);
    expect(r.stored.JWT_SECRET).toBe('z'.repeat(40));
    expect(r.effective.JWT_SECRET).toBe('z'.repeat(40));
  });

  it('later, an operator-set JWT secret overrides the stored one at runtime only', () => {
    const r = resolveLiteSecrets({ ...SECRETS }, { JWT_SECRET: 'y'.repeat(40) }, fakeRandom);
    expect(r.overridden).toEqual(['JWT_SECRET']);
    expect(r.effective.JWT_SECRET).toBe('y'.repeat(40));
    expect(r.stored.JWT_SECRET).toBe(SECRETS.JWT_SECRET);
    expect(r.changed).toBe(false);
  });

  it('POSTGRES_PASSWORD from the environment never replaces the one the cluster was initialised with', () => {
    const r = resolveLiteSecrets({ ...SECRETS }, { POSTGRES_PASSWORD: 'somethingElse12345678' }, fakeRandom);
    expect(r.ignored).toEqual(['POSTGRES_PASSWORD']);
    expect(r.effective.POSTGRES_PASSWORD).toBe(SECRETS.POSTGRES_PASSWORD);
    // and it is not adopted on first boot either: the DB password is always generated
    expect(resolveLiteSecrets({}, { POSTGRES_PASSWORD: 'x'.repeat(20) }, fakeRandom).generated).toContain('POSTGRES_PASSWORD');
  });

  it('refuses a malformed stored or operator value instead of silently replacing it', () => {
    expect(() => resolveLiteSecrets({ ...SECRETS, GOOGLE_TOKEN_ENCRYPTION_KEY: 'nothex' }, {}, fakeRandom)).toThrow('secrets file is malformed');
    expect(() => resolveLiteSecrets({ ...SECRETS }, { GOOGLE_TOKEN_ENCRYPTION_KEY: 'abc' }, fakeRandom)).toThrow('64 hex characters');
    expect(() => resolveLiteSecrets({}, { JWT_SECRET: 'short' }, fakeRandom)).toThrow('at least 32 characters');
  });

  it('the file format round-trips and carries no stray keys', () => {
    const text = serializeSecretsFile(SECRETS);
    expect(text.startsWith('# Digby Lite secrets')).toBe(true);
    expect(parseSecretsFile(text)).toEqual(SECRETS);
    expect(parseSecretsFile('# c\n\nA=1\n bad line \nB = two=2 \n')).toEqual({ A: '1', B: 'two=2' });
  });

  it('generateSecret uses the injected randomness', () => {
    expect(generateSecret(LITE_SECRETS[0], (n) => Buffer.alloc(n, 0xab))).toBe('ab'.repeat(32));
  });
});

describe('public URL, port, loopback', () => {
  it('defaults to http://localhost:<port> and normalises an operator URL', () => {
    expect(litePublicUrl({}, 8080)).toBe('http://localhost:8080');
    expect(litePublicUrl({ SELFHOST_PUBLIC_URL: 'https://digby.example.com/' }, 8080)).toBe('https://digby.example.com');
    expect(() => litePublicUrl({ SELFHOST_PUBLIC_URL: 'digby.example.com' }, 8080)).toThrow('is not a URL');
    expect(() => litePublicUrl({ SELFHOST_PUBLIC_URL: 'ftp://x' }, 8080)).toThrow('http:// or https://');
    expect(litePort({})).toBe(8080);
    expect(litePort({ LITE_HTTP_PORT: '9000' })).toBe(9000);
    expect(() => litePort({ LITE_HTTP_PORT: '70000' })).toThrow('is not a port');
  });

  it('isLoopbackUrl', () => {
    for (const u of ['http://localhost:8080', 'http://127.0.0.1', 'http://[::1]:8080', 'http://app.localhost']) expect(isLoopbackUrl(u)).toBe(true);
    for (const u of ['http://192.168.1.4:8080', 'https://digby.example.com', 'nonsense']) expect(isLoopbackUrl(u)).toBe(false);
  });
});

describe('buildLiteEnv', () => {
  it('a bare `docker run`: sovereign, memory store, cookies off on http, the first registrant is admin (loopback only)', () => {
    const plan = buildLiteEnv({ env: {}, secrets: SECRETS, paths });
    expect(plan.publicUrl).toBe('http://localhost:8080');
    const b = plan.backend;
    expect(b).toMatchObject({
      NODE_ENV: 'production', PORT: '4000', BACKEND_LISTEN_HOST: '127.0.0.1', DIGBY_LITE: '1', DIGBY_INSTANCE: 'selfhost',
      REDIS_URL: 'memory://', MODEL_PROFILE: 'sovereign', COOKIE_SECURE: 'false', SELFHOST_ADMIN_FIRST_SIGNUP: '1',
      SELFHOST_PUBLIC_URL: 'http://localhost:8080', FRONTEND_URL: 'http://localhost:8080',
      CODING_WORKER_CONCURRENCY: '0', CHAT_CODE_INTERPRETER_DISABLED: '1',
      JWT_SECRET: SECRETS.JWT_SECRET, JWT_REFRESH_SECRET: SECRETS.JWT_REFRESH_SECRET, GOOGLE_TOKEN_ENCRYPTION_KEY: SECRETS.GOOGLE_TOKEN_ENCRYPTION_KEY,
      DATABASE_URL: `postgresql://admin:${SECRETS.POSTGRES_PASSWORD}@127.0.0.1:5432/admin_db?sslmode=disable`,
      FEEDBACK_IMAGES_ROOT: '/data/app/feedback-images', HOME: '/data/app/home',
      TRAINING_DATA_DIR: '/data/app/training-data',
    });
    expect(b.SELFHOST_ADMIN_EMAIL).toBeUndefined();
    expect(plan.notes.join('\n')).toContain('FIRST account registered becomes the administrator');
  });

  it('a public HTTPS URL: Secure cookies, and NO automatic admin without an email', () => {
    const plan = buildLiteEnv({ env: { SELFHOST_PUBLIC_URL: 'https://digby.example.com' }, secrets: SECRETS, paths });
    expect(plan.backend.COOKIE_SECURE).toBe('true');
    expect(plan.backend.SELFHOST_ADMIN_FIRST_SIGNUP).toBeUndefined();
    expect(plan.notes.join('\n')).toContain('Nobody becomes administrator automatically');
    const withEmail = buildLiteEnv({ env: { SELFHOST_PUBLIC_URL: 'https://digby.example.com', SELFHOST_ADMIN_EMAIL: 'me@example.com' }, secrets: SECRETS, paths });
    expect(withEmail.backend.SELFHOST_ADMIN_EMAIL).toBe('me@example.com');
    expect(withEmail.backend.SELFHOST_ADMIN_FIRST_SIGNUP).toBeUndefined();
  });

  it('operator choices win where they are the operator\'s to make', () => {
    const plan = buildLiteEnv({
      env: { MODEL_PROFILE: 'hosted', COOKIE_SECURE: 'true', REDIS_URL: 'redis://my-redis:6379', CHAT_CODE_INTERPRETER_DISABLED: '0', SELFHOST_ADMIN_FIRST_SIGNUP: '0', SOVEREIGN_BASE_URL: 'http://ollama:11434/v1', OPENAI_API_KEY: 'sk-test' },
      secrets: SECRETS, paths,
    });
    expect(plan.backend).toMatchObject({ MODEL_PROFILE: 'hosted', COOKIE_SECURE: 'true', REDIS_URL: 'redis://my-redis:6379', CHAT_CODE_INTERPRETER_DISABLED: '0', SELFHOST_ADMIN_FIRST_SIGNUP: '0', SOVEREIGN_BASE_URL: 'http://ollama:11434/v1', OPENAI_API_KEY: 'sk-test' });
  });

  it('air-gap mode (AGT-7) reaches the backend, which also runs the cron tier; the frontend does not need it', () => {
    // Lite has no air-gap notion of its own: DIGBY_AIRGAP rides the operator-env passthrough to the one
    // backend process (web + in-process worker), exactly as compose hands it to backend and worker.
    const plan = buildLiteEnv({ env: { DIGBY_AIRGAP: '1' }, secrets: SECRETS, paths });
    expect(plan.backend.DIGBY_AIRGAP).toBe('1');
    expect(plan.frontend.DIGBY_AIRGAP).toBeUndefined();
    expect(buildLiteEnv({ env: {}, secrets: SECRETS, paths }).backend.DIGBY_AIRGAP).toBeUndefined();
    // docker-compose.lite.yml is an allowlist: it must forward the flag for `DIGBY_AIRGAP=1 docker compose up` to work.
    const compose = readFileSync(path.resolve(__dirname, '..', '..', '..', 'docker-compose.lite.yml'), 'utf8');
    expect(compose).toContain('- DIGBY_AIRGAP=${DIGBY_AIRGAP:-}');
  });

  it('the single-container layout is not overridable: database, bind address, Docker, deploy, coding slots', () => {
    const plan = buildLiteEnv({
      env: { DATABASE_URL: 'postgresql://evil@elsewhere/db', BACKEND_LISTEN_HOST: '0.0.0.0', DOCKER_HOST: 'tcp://x:2375', CODING_CONTAINER_MODE: '1', DEPLOY_ENABLED: '1', CODING_WORKER_CONCURRENCY: '4', LITE_DATA_DIR: '/x', POSTGRES_PASSWORD: 'pw' },
      secrets: SECRETS, paths,
    });
    expect(plan.backend.DATABASE_URL).toBe(databaseUrl(SECRETS.POSTGRES_PASSWORD));
    expect(plan.backend.BACKEND_LISTEN_HOST).toBe('127.0.0.1');
    expect(plan.backend.CODING_WORKER_CONCURRENCY).toBe('0');
    for (const k of ['DOCKER_HOST', 'CODING_CONTAINER_MODE', 'DEPLOY_ENABLED', 'LITE_DATA_DIR', 'POSTGRES_PASSWORD']) expect(plan.backend[k]).toBeUndefined();
    expect(plan.notes.join('\n')).toContain('CODING_WORKER_CONCURRENCY is ignored');
  });

  it('the frontend never sees a secret; it gets its own settings and branding', () => {
    const plan = buildLiteEnv({ env: { DIGBY_BRAND_NAME: 'Acme AI', OPENAI_API_KEY: 'sk-x', SELFHOST_PUBLIC_URL: 'https://a.example' }, secrets: SECRETS, paths });
    const f = plan.frontend;
    expect(f).toMatchObject({ HOSTNAME: '127.0.0.1', PORT: '3000', DIGBY_INSTANCE: 'selfhost', BACKEND_URL: 'http://127.0.0.1:4000', SELFHOST_PUBLIC_URL: 'https://a.example', NEXT_PUBLIC_SITE_URL: 'https://a.example', DIGBY_BRAND_NAME: 'Acme AI' });
    const values = Object.values(f).join('\n');
    for (const secret of Object.values(SECRETS)) expect(values).not.toContain(secret);
    expect(f.OPENAI_API_KEY).toBeUndefined();
  });

  it('postgres gets the digby-postgres first-run contract; migrate gets only the database URL', () => {
    const plan = buildLiteEnv({ env: { OPENAI_API_KEY: 'sk-x' }, secrets: SECRETS, paths });
    expect(plan.postgres).toEqual(expect.objectContaining({ PGDATA: '/data/postgres', POSTGRES_USER: 'admin', POSTGRES_DB: 'admin_db', POSTGRES_PASSWORD: SECRETS.POSTGRES_PASSWORD, LANG: 'en_US.utf8' }));
    expect(plan.postgres.PATH.startsWith('/usr/lib/postgresql/16/bin:')).toBe(true);
    expect(Object.keys(plan.migrate).sort()).toEqual(['DATABASE_URL', 'HOME', 'NODE_ENV', 'PATH', 'PRISMA_HIDE_UPDATE_MESSAGE']);
    expect(plan.proxy).toMatchObject({ LITE_HTTP_PORT: '8080', LITE_BACKEND_PORT: '4000', LITE_FRONTEND_PORT: '3000', LITE_TRUSTED_PROXY_HOPS: '0' });
  });

  it('a password with URL-special characters is encoded in DATABASE_URL', () => {
    expect(databaseUrl('a/b@c')).toBe('postgresql://admin:a%2Fb%40c@127.0.0.1:5432/admin_db?sslmode=disable');
  });
});
