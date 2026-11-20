/**
 * AGT-8 test fixture — a REAL Postgres (PGlite, in-process WASM, with
 * pgvector) behind the REAL Prisma Client, with the REAL work-sync migration
 * applied. The engine, retrieval and purge tests therefore run the exact SQL
 * production runs — the ACL filter, the MATERIALIZED visible set, the cascades
 * — not a fake that could agree with a bug.
 *
 * Only the handful of foreign tables the work-sync code touches are stubbed
 * (users, memberships, organizations, crossmodel_chats and the two OAuth token
 * tables), with the columns those queries read.
 *
 * PGlite (`@electric-sql/pglite`, `-socket`) is an explicit devDependency of
 * backend/, pinned to the versions the Prisma CLI's dev tooling (`@prisma/dev`)
 * also requires, so the lockfile keeps one copy. It runs in a CHILD process
 * (pglite-server.testkit.cjs — its dynamic import() cannot run inside jest's
 * VM) and Prisma connects through `@prisma/adapter-pg` to its Postgres
 * wire-protocol socket on an ephemeral localhost port.
 * Test-only; never import from app code.
 */

import { readFileSync } from 'fs';
import { join } from 'path';

export const ALICE = '11111111-1111-4111-8111-111111111111';
export const BOB = '22222222-2222-4222-8222-222222222222';
export const CAROL = '33333333-3333-4333-8333-333333333333';
export const DAVE = '44444444-4444-4444-8444-444444444444';
export const KID = '55555555-5555-4555-8555-555555555555';
export const ADMIN = '66666666-6666-4666-8666-666666666666';
export const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const STUBS = `
CREATE EXTENSION IF NOT EXISTS vector;
CREATE TABLE users (id text PRIMARY KEY, email text, "isChild" boolean NOT NULL DEFAULT false);
CREATE TABLE organizations (id text PRIMARY KEY, name text, personal boolean NOT NULL DEFAULT false);
CREATE TABLE memberships (id text PRIMARY KEY, "userId" text NOT NULL, "organizationId" text NOT NULL, "deprovisionedAt" timestamp(3));
CREATE TABLE crossmodel_chats (id text PRIMARY KEY, "userId" text NOT NULL, "ghostMode" boolean NOT NULL DEFAULT false);
CREATE TABLE google_oauth_tokens (id text PRIMARY KEY, "userId" text NOT NULL, label text NOT NULL DEFAULT 'Personal', email text, scopes text[] NOT NULL DEFAULT ARRAY[]::text[], "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE microsoft_oauth_tokens (id text PRIMARY KEY, "userId" text NOT NULL UNIQUE, email text, scopes text[] NOT NULL DEFAULT ARRAY[]::text[], "disabledFeatures" text[] NOT NULL DEFAULT ARRAY[]::text[]);
`;

export interface TestDb {
  prisma: any;
  /** Raw SQL on the same database (setup and assertions). */
  sql(text: string, params?: unknown[]): Promise<any[]>;
  /** Empty every table (between tests). */
  reset(): Promise<void>;
  stop(): Promise<void>;
}

export async function startTestDb(): Promise<TestDb> {
  /* eslint-disable @typescript-eslint/no-var-requires */
  const { spawn } = require('child_process');
  const { mkdtempSync, writeFileSync } = require('fs');
  const { tmpdir } = require('os');
  const { PrismaClient } = require('@prisma/client');
  const { PrismaPg } = require('@prisma/adapter-pg');
  /* eslint-enable @typescript-eslint/no-var-requires */
  const migration = readFileSync(join(__dirname, '..', '..', '..', '..', 'prisma', 'migrations', '20261121230000_work_sync', 'migration.sql'), 'utf8');
  const dir = mkdtempSync(join(tmpdir(), 'worksync-pg-'));
  const setup = join(dir, 'setup.sql');
  writeFileSync(setup, `${STUBS}\n${migration}`);
  const child = spawn(process.execPath, [join(__dirname, 'pglite-server.testkit.cjs'), setup], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, NODE_OPTIONS: '' },
  });
  const conn: string = await new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    const timer = setTimeout(() => reject(new Error(`PGlite did not start: ${err.slice(0, 400)}`)), 60_000);
    child.stdout.on('data', (b: Buffer) => {
      out += b.toString();
      const m = out.match(/READY (\S+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    child.stderr.on('data', (b: Buffer) => { err += b.toString(); });
    child.on('exit', (code: number) => { clearTimeout(timer); reject(new Error(`PGlite exited (${code}): ${err.slice(0, 400)}`)); });
  });
  const adapter = new PrismaPg({ connectionString: `postgresql://postgres:postgres@${conn}/postgres?sslmode=disable`, max: 4 });
  const prisma = new PrismaClient({ adapter });
  const sql = async (text: string, params: unknown[] = []) => (/^\s*(select|with)\b/i.test(text)
    ? (await prisma.$queryRawUnsafe(text, ...params)) as any[]
    : (await prisma.$executeRawUnsafe(text, ...params), []));
  return {
    prisma,
    sql,
    async reset() {
      await prisma.$executeRawUnsafe('TRUNCATE work_sync_chunks, work_sync_item_principals, work_sync_items, work_sync_sources, users, organizations, memberships, crossmodel_chats, google_oauth_tokens, microsoft_oauth_tokens CASCADE');
    },
    async stop() {
      await prisma.$disconnect().catch(() => {});
      try { child.stdin.end(); } catch { /* gone */ }
      await new Promise<void>((r) => { const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } r(); }, 5000); child.on('exit', () => { clearTimeout(t); r(); }); });
    },
  };
}

/** A unit vector along `axis` (1536 dims) — distances between test chunks are exact and readable. */
export function axisVector(axis: number, weight = 1, spill?: { axis: number; weight: number }): number[] {
  const v = new Array(1536).fill(0);
  v[axis % 1536] = weight;
  if (spill) v[spill.axis % 1536] = spill.weight;
  return v;
}

/** An in-memory stand-in for config/redis (get / set NX EX / setEx / del). */
export function memoryRedis() {
  const store = new Map<string, { v: string; until: number }>();
  const live = (k: string) => { const e = store.get(k); if (e && e.until > Date.now()) return e; store.delete(k); return undefined; };
  return {
    store,
    async get(k: string) { return live(k)?.v ?? null; },
    async set(k: string, v: string, opts?: { NX?: boolean; EX?: number }) {
      if (opts?.NX && live(k)) return null;
      store.set(k, { v, until: Date.now() + (opts?.EX ?? 3600) * 1000 });
      return 'OK';
    },
    async setEx(k: string, ttl: number, v: string) { store.set(k, { v, until: Date.now() + ttl * 1000 }); return 'OK'; },
    async del(k: string) { return store.delete(k) ? 1 : 0; },
  };
}
