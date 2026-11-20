/**
 * Digby Lite supervisor — the pure plan: who owns what in the volume, what
 * runs as whom, and the PostgreSQL major-version guard (roadmap SEC-5). The
 * process wiring itself is exercised by docker/images/lite/smoke.sh.
 */
import { buildLiteEnv, liteDefaultPaths, type LiteSecretName } from './lite-env';
import { APP_UID, PG_UID, pgMajorMismatch, planLiteDirs, planLiteServices } from './supervisor';

const SECRETS: Record<LiteSecretName, string> = {
  JWT_SECRET: 'a'.repeat(64), JWT_REFRESH_SECRET: 'b'.repeat(64), GOOGLE_TOKEN_ENCRYPTION_KEY: 'c'.repeat(64), POSTGRES_PASSWORD: 'd'.repeat(48),
};
const paths = liteDefaultPaths('/data');
const plan = buildLiteEnv({ env: {}, secrets: SECRETS, paths });

it('volume layout: postgres/ is uid 999 0700, secrets/ root 0700, app/ uid 1001', () => {
  const dirs = planLiteDirs(paths);
  expect(dirs.find((d) => d.path === '/data/postgres')).toEqual({ path: '/data/postgres', uid: PG_UID, gid: 999, mode: 0o700 });
  expect(dirs.find((d) => d.path === '/data/secrets')).toEqual({ path: '/data/secrets', uid: 0, gid: 0, mode: 0o700 });
  for (const d of dirs.filter((x) => x.path.startsWith('/data/app'))) expect([d.uid, d.mode]).toEqual([APP_UID, 0o750]);
  expect(dirs.map((d) => d.path)).toContain('/data/app/home');
});

it('services: everything but the postgres entrypoint runs as uid 1001; postgres binds 127.0.0.1 on the command line', () => {
  const s = planLiteServices(plan, paths, '/usr/local/bin/node');
  expect(s.postgres).toMatchObject({ command: '/usr/local/bin/digby-postgres-entrypoint', args: ['postgres', '-c', 'listen_addresses=127.0.0.1', '-c', 'port=5432'] });
  expect(s.postgres.uid).toBeUndefined(); // the entrypoint drops to uid 999 itself (setpriv), as in digby-postgres
  for (const name of ['migrate', 'backend', 'frontend', 'proxy'] as const) {
    expect([name, s[name].uid, s[name].gid, s[name].command]).toEqual([name, 1001, 1001, '/usr/local/bin/node']);
  }
  expect(s.migrate.args).toEqual(['/app/backend/node_modules/prisma/build/index.js', 'migrate', 'deploy']);
  expect(s.migrate.cwd).toBe('/app/backend'); // prisma.config.ts lives there
  expect(s.backend.args).toEqual(['dist/server.js']);
  expect(s.frontend).toMatchObject({ args: ['server.js'], cwd: '/app/frontend' });
  expect(s.proxy.args).toEqual(['dist/lite/proxy.js']);
  expect(s.backend.env).toBe(plan.backend);
  expect(s.frontend.env).toBe(plan.frontend);
});

it('a data directory from another PostgreSQL major is refused, with the way out', () => {
  expect(pgMajorMismatch(null)).toBeNull(); // first boot
  expect(pgMajorMismatch('16\n')).toBeNull();
  expect(pgMajorMismatch('17\n')).toContain('pg_dump');
});
