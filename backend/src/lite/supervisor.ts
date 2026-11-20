/**
 * Digby Lite supervisor (roadmap SEC-5) — PID 2 of the one-container edition,
 * under tini (PID 1, the Debian package: reaps zombies, forwards signals).
 *
 * Boot, in order (each step must succeed before the next):
 *   1. dirs     the ONE volume: postgres/ (uid 999, 0700), secrets/ (root, 0700),
 *               app/ (uid 1001) — see planLiteDirs.
 *   2. secrets  generated on first boot into secrets/lite.env (0600), reused after.
 *   3. proxy    the public port comes up first and answers "starting" (503), so
 *               a browser sees progress and the healthcheck stays red.
 *   4. postgres digby-postgres' own entrypoint (copied from docker/images/postgres):
 *               the same first-run contract, so the data directory is a drop-in
 *               for the full stack's digby-postgres volume; it drops to uid 999.
 *               Lite binds it to 127.0.0.1 on the command line, not in
 *               postgresql.conf, so the volume keeps digby-postgres' config.
 *   5. migrate  `prisma migrate deploy`, to completion, BEFORE the server starts
 *               (the race the Helm chart hit — backend up before migrations —
 *               cannot happen here).
 *   6. backend + frontend, as uid 1001, on 127.0.0.1. The backend also runs the
 *               durable cron tier in-process (DIGBY_LITE=1, see server.ts), so
 *               ONE Node process holds the in-memory Redis store.
 *
 * Any service exiting on its own stops the rest and exits non-zero: the
 * container's restart policy brings it back (`--restart unless-stopped`).
 * SIGTERM / SIGINT: Node services first (SIGTERM), then PostgreSQL with a fast
 * shutdown (SIGINT), then exit 0.
 */
import { execFile, spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import readline from 'readline';
import { buildLiteEnv, liteDefaultPaths, LITE_DB_NAME, LITE_DB_USER, LITE_PG_MAJOR, LITE_PORTS, type LiteEnvPlan, type LitePaths } from './lite-env';
import { loadOrCreateLiteSecrets } from './secrets-store';
import { liteHealthy } from './healthcheck';

export const APP_UID = 1001;
export const APP_GID = 1001;
export const PG_UID = 999;
export const PG_GID = 999;

export type ServiceName = 'postgres' | 'migrate' | 'backend' | 'frontend' | 'proxy';

export interface ServiceSpec {
  name: ServiceName;
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  /** Unset = run as the supervisor (root): only the postgres entrypoint, which drops to uid 999 itself. */
  uid?: number;
  gid?: number;
}

export interface DirSpec { path: string; uid: number; gid: number; mode: number }

/** The volume layout and who owns what. Pure. */
export function planLiteDirs(paths: LitePaths): DirSpec[] {
  const app = (p: string): DirSpec => ({ path: p, uid: APP_UID, gid: APP_GID, mode: 0o750 });
  return [
    { path: paths.pgData, uid: PG_UID, gid: PG_GID, mode: 0o700 },
    { path: paths.secretsDir, uid: 0, gid: 0, mode: 0o700 },
    app(paths.appDataDir),
    app(`${paths.appDataDir}/home`),
    app(`${paths.appDataDir}/feedback-images`),
    app(`${paths.appDataDir}/coding-workspaces`),
    app(`${paths.appDataDir}/coding-session-env`),
    app(`${paths.appDataDir}/training-data`),
  ];
}

/** What runs, as whom, with which environment. Pure. */
export function planLiteServices(plan: LiteEnvPlan, paths: LitePaths, node: string = process.execPath): Record<ServiceName, ServiceSpec> {
  const app = { uid: APP_UID, gid: APP_GID };
  return {
    postgres: {
      name: 'postgres',
      command: paths.postgresEntrypoint,
      args: ['postgres', '-c', 'listen_addresses=127.0.0.1', '-c', `port=${LITE_PORTS.postgres}`],
      env: plan.postgres,
      cwd: paths.dataDir,
    },
    migrate: {
      name: 'migrate',
      command: node,
      args: [`${paths.backendDir}/node_modules/prisma/build/index.js`, 'migrate', 'deploy'],
      env: plan.migrate,
      cwd: paths.backendDir,
      ...app,
    },
    backend: { name: 'backend', command: node, args: ['dist/server.js'], env: plan.backend, cwd: paths.backendDir, ...app },
    frontend: { name: 'frontend', command: node, args: ['server.js'], env: plan.frontend, cwd: paths.frontendDir, ...app },
    proxy: { name: 'proxy', command: node, args: ['dist/lite/proxy.js'], env: plan.proxy, cwd: paths.backendDir, ...app },
  };
}

/** A data directory initialised by another PostgreSQL major is refused (it needs pg_upgrade, not a start). Pure. */
export function pgMajorMismatch(pgVersionFile: string | null): string | null {
  if (pgVersionFile === null) return null;
  const v = pgVersionFile.trim();
  return v === LITE_PG_MAJOR ? null
    : `the database in the volume was created by PostgreSQL ${v}; this image runs PostgreSQL ${LITE_PG_MAJOR}. Restore a pg_dump into a fresh volume (docs/DIGBY_LITE.md § Upgrading) instead of starting on it.`;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const log = (msg: string) => console.log(`[digby-lite] ${msg}`);

class Supervisor {
  private children = new Map<ServiceName, ChildProcess>();
  private exited = new Set<ServiceName>();
  private stopping = false;

  constructor(private readonly paths: LitePaths) {}

  private start(spec: ServiceSpec, opts: { longRunning: boolean }): ChildProcess {
    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      uid: spec.uid,
      gid: spec.gid,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const pad = spec.name.padEnd(8);
    readline.createInterface({ input: child.stdout! }).on('line', (l) => process.stdout.write(`${pad} | ${l}\n`));
    readline.createInterface({ input: child.stderr! }).on('line', (l) => process.stderr.write(`${pad} | ${l}\n`));
    this.children.set(spec.name, child);
    child.on('exit', (code, signal) => {
      this.exited.add(spec.name);
      if (this.stopping || !opts.longRunning) return;
      log(`${spec.name} exited (${signal ?? `code ${code}`}) — stopping the container so its restart policy starts it again`);
      void this.shutdown(1);
    });
    child.on('error', (err) => {
      log(`${spec.name} could not start: ${err.message}`);
      if (!this.stopping) void this.shutdown(1);
    });
    return child;
  }

  private alive(name: ServiceName): boolean {
    return this.children.has(name) && !this.exited.has(name);
  }

  private waitExit(child: ChildProcess): Promise<number | null> {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode);
    return new Promise((r) => child.once('exit', (code) => r(code)));
  }

  private pgReady(env: Record<string, string>): Promise<boolean> {
    return new Promise((resolve) => {
      execFile('pg_isready', ['-q', '-h', '127.0.0.1', '-p', String(LITE_PORTS.postgres), '-U', LITE_DB_USER, '-d', LITE_DB_NAME], { env, timeout: 5_000 }, (err) => resolve(!err));
    });
  }

  private prepareDirs(): void {
    fs.mkdirSync(this.paths.dataDir, { recursive: true });
    for (const d of planLiteDirs(this.paths)) {
      fs.mkdirSync(d.path, { recursive: true, mode: d.mode });
      fs.chownSync(d.path, d.uid, d.gid);
      fs.chmodSync(d.path, d.mode);
    }
  }

  async run(): Promise<void> {
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      throw new Error('the Lite supervisor starts as root and drops privileges per service (PostgreSQL → uid 999, Digby → uid 1001); do not pass --user');
    }
    this.prepareDirs();

    const pgVersionPath = `${this.paths.pgData}/PG_VERSION`;
    const pgVersion = fs.existsSync(pgVersionPath) ? fs.readFileSync(pgVersionPath, 'utf8') : null;
    const mismatch = pgMajorMismatch(pgVersion);
    if (mismatch) throw new Error(mismatch);
    const firstBoot = pgVersion === null;

    const secrets = loadOrCreateLiteSecrets(this.paths.secretsFile, { env: process.env });
    if (secrets.generated.length) log(`generated ${secrets.generated.join(', ')} → ${this.paths.secretsFile} (0600)`);
    if (secrets.adopted.length) log(`stored ${secrets.adopted.join(', ')} from the environment → ${this.paths.secretsFile}`);
    if (secrets.overridden.length) log(`${secrets.overridden.join(', ')}: the environment value overrides the stored one (keep it set)`);
    if (secrets.ignored.length) log(`${secrets.ignored.join(', ')} from the environment is ignored: the embedded database was initialised with the stored password`);

    const plan = buildLiteEnv({ env: process.env, secrets: secrets.effective, paths: this.paths });
    for (const n of plan.notes) log(n);
    const services = planLiteServices(plan, this.paths);

    this.start(services.proxy, { longRunning: true });

    log(firstBoot ? 'first boot: initialising the embedded PostgreSQL (one-time, ~10-30 s)' : 'starting the embedded PostgreSQL');
    const pg = this.start(services.postgres, { longRunning: true });
    const dbDeadline = Date.now() + 1000 * (Number(process.env.LITE_DB_START_TIMEOUT_SEC) || 600);
    while (!(await this.pgReady(services.postgres.env))) {
      if (this.stopping) return;
      if (pg.exitCode !== null || pg.signalCode !== null) throw new Error('PostgreSQL exited before it became ready');
      if (Date.now() > dbDeadline) throw new Error('PostgreSQL did not become ready in time (LITE_DB_START_TIMEOUT_SEC)');
      await sleep(1000);
    }
    log('PostgreSQL is ready on 127.0.0.1');

    log('applying database migrations (prisma migrate deploy)');
    const migrate = this.start(services.migrate, { longRunning: false });
    const migrateCode = await this.waitExit(migrate);
    if (this.stopping) return;
    if (migrateCode !== 0) throw new Error(`migrations failed (exit ${migrateCode}) — the server is not started on a half-migrated schema`);
    log('migrations applied');

    this.start(services.backend, { longRunning: true });
    this.start(services.frontend, { longRunning: true });

    const readyDeadline = Date.now() + 10 * 60_000;
    while (!this.stopping && Date.now() < readyDeadline) {
      if ((await liteHealthy(`http://127.0.0.1:${plan.port}`)).ok) {
        log(`Digby Lite is ready at ${plan.publicUrl}`);
        return;
      }
      await sleep(2000);
    }
    if (!this.stopping) log('still not healthy after 10 minutes — see the backend / frontend lines above');
  }

  async shutdown(code: number): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    log(`stopping (${code === 0 ? 'signal' : 'a service failed'})`);
    const nodes = (['proxy', 'frontend', 'backend', 'migrate'] as ServiceName[]).filter((n) => this.alive(n)).map((n) => this.children.get(n)!);
    for (const c of nodes) c.kill('SIGTERM');
    await Promise.race([Promise.all(nodes.map((c) => this.waitExit(c))), sleep(25_000)]);
    for (const c of nodes) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
    if (this.alive('postgres')) {
      const pg = this.children.get('postgres')!;
      pg.kill('SIGINT'); // fast shutdown: roll back open transactions, checkpoint, exit
      await Promise.race([this.waitExit(pg), sleep(30_000)]);
      if (pg.exitCode === null && pg.signalCode === null) pg.kill('SIGQUIT');
    }
    log('stopped');
    process.exit(code);
  }
}

if (require.main === module) {
  const sup = new Supervisor(liteDefaultPaths(process.env.LITE_DATA_DIR || '/data'));
  process.on('SIGTERM', () => { void sup.shutdown(0); });
  process.on('SIGINT', () => { void sup.shutdown(0); });
  sup.run().catch((err: Error) => {
    log(`cannot start: ${err.message}`);
    void sup.shutdown(1);
  });
}
